import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import { cli, tempBoard } from "./helpers.mjs";
import {
	checkTask,
	claimTask,
	createTask,
	listResourceProbes,
	listTasks,
	removeResourceProbe,
	setResourceProbe,
	showTask,
	updateTask,
} from "../src/core.mjs";

function ctx(t) {
	const g = tempBoard();
	t.after(() => g.cleanup());
	return g;
}

function writeBin(g, name, body) {
	const file = path.join(g.dir, name);
	fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return file;
}

function setupBudgetBins(g) {
	g.env.PI_TASKBOARD_BUILD_SLOT_BIN = writeBin(g, "fake-build-slot", 'printf "%s\\n" "${FAKE_BUILD_FREE:-0}"');
	g.env.PI_TASKBOARD_MEM_SLOT_BIN = writeBin(g, "fake-mem-slot", 'printf "%s\\n" "${FAKE_MEM_AVAIL:-0}"');
	g.env.PI_TASKBOARD_DEV_LEASE_BIN = writeBin(g, "fake-dev-lease", 'printf "%s\\n" "$FAKE_DEV_JSON"');
}

test("constraints: create/update/idempotency/decorate", (t) => {
	const { env, cwd } = ctx(t);
	const now = 1000;
	const created = createTask(
		{ title: "needs cpu", cwd, constraints: ["mem:1G", "cpu:8", "device", "cpu:8"] },
		{ env, now },
	);
	assert.equal(created.ok, true);
	assert.deepEqual(created.task.constraints, ["cpu:8", "device", "mem:1G"]);
	assert.equal(showTask(created.task.id, { env, now }).task.constraints.length, 3);
	assert.deepEqual(listTasks({ cwd }, { env, now }).tasks[0].constraints, ["cpu:8", "device", "mem:1G"]);

	const bad = createTask({ title: "bad", cwd, constraints: ["bad name:x"] }, { env, now });
	assert.equal(bad.ok, false);
	assert.equal(bad.reason, "invalid-constraint");

	const tooMany = createTask(
		{ title: "many", cwd, constraints: Array.from({ length: 17 }, (_, i) => `p${i}`) },
		{ env, now },
	);
	assert.equal(tooMany.ok, false);
	assert.equal(tooMany.reason, "invalid-constraint");

	// 幂等键比较含 constraints
	const k1 = createTask({ title: "idem", cwd, key: "k-constraint", constraints: ["cpu:2"] }, { env, now });
	assert.equal(k1.ok, true);
	const replay = createTask({ title: "idem", cwd, key: "k-constraint", constraints: ["cpu:2"] }, { env, now });
	assert.equal(replay.ok, true);
	assert.equal(replay.idempotent_replay, true);
	const conflict = createTask({ title: "idem", cwd, key: "k-constraint", constraints: ["cpu:4"] }, { env, now });
	assert.equal(conflict.ok, false);
	assert.equal(conflict.reason, "idem-conflict");

	const upd = updateTask(created.task.id, { constraints: ["mem:2G"] }, { env, now: now + 1, actor: "tester" });
	assert.equal(upd.ok, true);
	assert.deepEqual(upd.task.constraints, ["mem:2G"]);
	const cleared = updateTask(created.task.id, { constraints: [] }, { env, now: now + 2, actor: "tester" });
	assert.equal(cleared.ok, true);
	assert.deepEqual(cleared.task.constraints, []);
});

test("constraints: builtin cpu gate skips blocked task in auto-claim, explicit claim is resource-blocked, force bypasses", (t) => {
	const { env, cwd } = ctx(t);
	setupBudgetBins({ env, dir: path.dirname(cwd) });
	const now = 1000;
	const constrained = createTask({ title: "cpu heavy", cwd, constraints: ["cpu:8"] }, { env, now });
	const light = createTask({ title: "light", cwd }, { env, now });

	env.FAKE_BUILD_FREE = "4";
	const auto = claimTask({ cwd }, { env, now: now + 1 });
	assert.equal(auto.ok, true);
	assert.equal(auto.task.id, light.task.id, "auto-claim must skip task whose constraints fail");
	assert.equal(showTask(constrained.task.id, { env, now: now + 1 }).task.state, "todo");
	assert.equal(showTask(constrained.task.id, { env, now: now + 1 }).task.lease, undefined);

	const blocked = claimTask({ id: constrained.task.id }, { env, now: now + 2 });
	assert.equal(blocked.ok, false);
	assert.equal(blocked.reason, "resource-blocked");
	assert.equal(blocked.exitCode, 3);
	assert.equal(blocked.constraints[0].status, "busy");
	const check = checkTask(constrained.task.id, { env });
	assert.equal(check.ok, false);
	assert.equal(check.reason, "resource-blocked");

	env.FAKE_BUILD_FREE = "16";
	const ok = claimTask({ id: constrained.task.id }, { env, now: now + 3 });
	assert.equal(ok.ok, true);
	assert.equal(ok.task.id, constrained.task.id);

	// force 越过约束但仍受正常 claim 流程约束
	const forcedTask = createTask({ title: "forced", cwd, constraints: ["cpu:99"] }, { env, now: now + 4 });
	env.FAKE_BUILD_FREE = "1";
	const forced = claimTask({ id: forcedTask.task.id, force: true }, { env, now: now + 5 });
	assert.equal(forced.ok, true);
});

test("constraints: auto-claim returns resource-blocked when only constrained tasks remain; list --dispatchable filters", (t) => {
	const { env, cwd, dir } = ctx(t);
	setupBudgetBins({ env, dir });
	env.FAKE_BUILD_FREE = "0";
	const now = 2000;
	const blockedTask = createTask({ title: "blocked", cwd, constraints: ["cpu:2"] }, { env, now });
	const freeTask = createTask({ title: "free", cwd }, { env, now });

	const ready = listTasks({ cwd, ready: true }, { env, now });
	assert.equal(ready.tasks.length, 2);
	const dispatchable = listTasks({ cwd, dispatchable: true }, { env, now });
	assert.deepEqual(dispatchable.tasks.map((x) => x.id), [freeTask.task.id]);
	assert.equal(dispatchable.tasks[0].constraint_check.ok, true);

	const none = claimTask({ cwd, role: "researcher" }, { env, now }); // role 不匹配
	assert.equal(none.reason, "no-ready");
	claimTask({ id: freeTask.task.id, force: true }, { env, now });
	const after = claimTask({ cwd }, { env, now: now + 1 });
	assert.equal(after.ok, false);
	assert.equal(after.reason, "resource-blocked");
	assert.equal(after.blocked.length, 1);
	assert.equal(after.blocked[0].id, blockedTask.task.id);
});

test("constraints: device resolves the default, honors scoped aliases and rejects invalid probes", (t) => {
	const g = ctx(t);
	const { env, cwd } = g;
	env.PI_TASKBOARD_DEV_LEASE_BIN = writeBin(g, "device-probe", `
case "$*" in
  serial) echo "$DEFAULT_TARGET"; exit "$SERIAL_RC" ;;
  'status --json --serial PHONE-A') echo '{"leases":[],"free":1}' ;;
  'status --json --serial secondary') echo "$REPORT"; exit "$STATUS_RC" ;;
  *) exit 2 ;;
esac`);
	Object.assign(env, { DEFAULT_TARGET: "PHONE-A", SERIAL_RC: "0", STATUS_RC: "0" });
	const check = (constraint) => {
		const { task } = createTask({ cwd, title: constraint, constraints: [constraint] }, { env });
		return () => checkTask(task.id, { env }).constraints[0].status;
	};
	const primary = check("device");
	const other = check("device:secondary");
	env.REPORT = JSON.stringify({ leases: [{ serial: "PHONE-B", state: "recovery" }] });
	assert.equal(primary(), "ok");
	assert.equal(other(), "busy");
	env.REPORT = JSON.stringify({ leases: [], queue: [{ serial: "PHONE-B" }] });
	assert.equal(other(), "busy");
	env.DEFAULT_TARGET = "";
	assert.equal(primary(), "error");
	env.DEFAULT_TARGET = "PHONE-A";
	env.SERIAL_RC = "2";
	assert.equal(primary(), "error");
	for (const bad of ["{}", "null", "not-json", '{"leases":[],"leased":1}']) {
		env.REPORT = bad;
		assert.equal(other(), "error");
	}
	env.REPORT = '{"leases":[],"queue":[],"free":1}';
	assert.equal(other(), "ok");
	env.STATUS_RC = "1";
	assert.equal(other(), "error");
});

test("constraints: builtin mem / device / lockfile adapters", async (t) => {
	const { env, cwd, dir } = ctx(t);
	setupBudgetBins({ env, dir });
	const now = 3000;
	env.FAKE_MEM_AVAIL = "1000";
	const memTask = createTask({ title: "mem", cwd, constraints: ["mem:12G"] }, { env, now });
	const memBlocked = claimTask({ id: memTask.task.id }, { env, now });
	assert.equal(memBlocked.ok, false);
	assert.match(memBlocked.constraints[0].reason, /mem need 12288MB > avail 1000MB/);
	env.FAKE_MEM_AVAIL = "16384";
	assert.equal(claimTask({ id: memTask.task.id }, { env, now }).ok, true);

	env.FAKE_DEV_JSON = JSON.stringify({ leased: 1, leases: [{ key: "MDX1", owner: "proj:job" }] });
	const devTask = createTask({ title: "dev", cwd, constraints: ["device:MDX1"] }, { env, now });
	const devBlocked = claimTask({ id: devTask.task.id }, { env, now });
	assert.equal(devBlocked.ok, false);
	assert.match(devBlocked.constraints[0].reason, /device MDX1 busy by proj:job/);
	env.FAKE_DEV_JSON = JSON.stringify({ leased: 0, leases: [] });
	assert.equal(claimTask({ id: devTask.task.id }, { env, now }).ok, true);

	// lockfile：真实 flock 持有期间约束不通过
	const lockPath = path.join(dir, "demo.lock");
	fs.writeFileSync(lockPath, "");
	const holder = spawn("flock", [lockPath, "sleep", "5"], { stdio: "ignore", detached: true });
	t.after(() => {
		try {
			process.kill(-holder.pid, "SIGKILL");
		} catch {
			/* already gone */
		}
	});
	await new Promise((resolve) => setTimeout(resolve, 200));
	const lockTask = createTask({ title: "lock", cwd, constraints: [`lockfile:${lockPath}`] }, { env, now });
	const lockBlocked = claimTask({ id: lockTask.task.id }, { env, now });
	assert.equal(lockBlocked.ok, false);
	assert.match(lockBlocked.constraints[0].reason, /lockfile busy/);
	process.kill(-holder.pid, "SIGKILL");
	await new Promise((resolve) => setTimeout(resolve, 150));
	const lockOk = claimTask({ id: lockTask.task.id }, { env, now });
	assert.equal(lockOk.ok, true);
});

test("constraints: named probe registry, exit codes/JSON, env passthrough, timeout, unknown/removed fail-closed", (t) => {
	const { env, cwd, dir } = ctx(t);
	const now = 4000;
	const created = createTask({ title: "probe", cwd, constraints: ["busy:arg1"] }, { env, now });
	const board = created.task.board;

	const set = setResourceProbe("busy", { board, cmd: "printf 'busy-now\\n' >&2; exit 3", timeout: "1s" }, { env, now });
	assert.equal(set.ok, true);
	assert.equal(set.probe.timeout_ms, 1000);
	assert.deepEqual(listResourceProbes({ board }, { env, now }).probes.map((p) => p.name), ["busy"]);
	const blocked = claimTask({ id: created.task.id }, { env, now });
	assert.equal(blocked.ok, false);
	assert.equal(blocked.reason, "resource-blocked");
	assert.match(blocked.constraints[0].reason, /busy-now/);

	// JSON ok:false + exit 0 也算不通过
	setResourceProbe("busy", { board, cmd: 'printf \'{"ok":false,"reason":"json-nope"}\\n\'' }, { env, now });
	const jsonBlocked = checkTask(created.task.id, { env });
	assert.equal(jsonBlocked.reason, "resource-blocked");
	assert.match(jsonBlocked.constraints[0].reason, /json-nope/);

	// 环境变量与 cwd 透传：通过后任务可领取
	const envProbeTask = createTask({ title: "envprobe", cwd, constraints: ["envprobe:VAL"] }, { env, now });
	setResourceProbe(
		"envprobe",
		{ board, cmd: 'printf "%s|%s|%s|%s" "$TASKBOARD_RESOURCE_ARG" "$TASKBOARD_RESOURCE_SPEC" "$TASKBOARD_TASK_ID" "$TASKBOARD_BOARD" > envprobe.txt' },
		{ env, now },
	);
	const envClaim = claimTask({ id: envProbeTask.task.id }, { env, now });
	assert.equal(envClaim.ok, true);
	const seen = fs.readFileSync(path.join(cwd, "envprobe.txt"), "utf8");
	assert.ok(seen.includes("VAL|envprobe:VAL|" + envProbeTask.task.id + "|" + board));

	// 超时 fail-closed
	const slowTask = createTask({ title: "slow", cwd, constraints: ["slow"] }, { env, now });
	setResourceProbe("slow", { board, cmd: "sleep 2", timeout: "100ms" }, { env, now });
	const started = Date.now();
	const slowCheck = checkTask(slowTask.task.id, { env });
	assert.equal(slowCheck.ok, false);
	assert.match(slowCheck.constraints[0].reason, /timed out/);
	assert.ok(Date.now() - started < 1500);

	// 未知 probe fail-closed；删除 probe 后回到 unknown
	const unknownTask = createTask({ title: "unknown", cwd, constraints: ["ghost"] }, { env, now });
	const unknownCheck = checkTask(unknownTask.task.id, { env });
	assert.equal(unknownCheck.ok, false);
	assert.match(unknownCheck.constraints[0].reason, /unknown resource probe/);
	assert.equal(removeResourceProbe("busy", { board }, { env, now }).ok, true);
	assert.equal(checkTask(created.task.id, { env }).constraints[0].reason.includes("unknown resource probe"), true);
});

test("constraints: member-slot claim also enforces task constraints", (t) => {
	const { env, cwd } = ctx(t);
	const now = 5000;
	const multi = createTask({ title: "multi", cwd, constraints: ["nosuch"], members: [{ id: "w1" }] }, { env, now });
	const blocked = claimTask({ id: multi.task.id, member: "w1" }, { env, now });
	assert.equal(blocked.ok, false);
	assert.equal(blocked.reason, "resource-blocked");
	// 自动 claim 需要 cwd 才走 pickMemberSlot
	const auto = claimTask({ cwd }, { env, now });
	assert.equal(auto.ok, false);
	assert.equal(auto.reason, "resource-blocked");
	assert.equal(auto.blocked[0].member, "w1");
});

test("constraints: CLI create --require / check / probe set-list-rm / list --dispatchable", (t) => {
	const { env, cwd, dir } = ctx(t);
	setupBudgetBins({ env, dir });
	env.FAKE_BUILD_FREE = "2";
	const c1 = cli(env, ["create", "cli constrained", "--cwd", cwd, "--require", "cpu:8", "--json"]);
	assert.equal(c1.code, 0, c1.stderr);
	assert.deepEqual(c1.json.task.constraints, ["cpu:8"]);
	const id = c1.json.task.id;

	const claim = cli(env, ["claim", id, "--json"]);
	assert.equal(claim.code, 3);
	assert.equal(claim.json.reason, "resource-blocked");
	const check = cli(env, ["check", id, "--json"]);
	assert.equal(check.code, 3);
	assert.equal(check.json.reason, "resource-blocked");

	const probeSet = cli(env, ["probe", "set", "myprobe", "--cwd", cwd, "--cmd", "exit 0", "--timeout", "2s", "--json"]);
	assert.equal(probeSet.code, 0, probeSet.stderr);
	assert.equal(probeSet.json.probe.timeout_ms, 2000);
	const probeList = cli(env, ["probe", "list", "--cwd", cwd, "--json"]);
	assert.equal(probeList.json.probes.length, 1);
	const probeRm = cli(env, ["probe", "rm", "myprobe", "--cwd", cwd, "--json"]);
	assert.equal(probeRm.code, 0, probeRm.stderr);

	const c2 = cli(env, ["create", "unconstrained", "--cwd", cwd, "--json"]);
	assert.equal(c2.code, 0);
	const dispatchable = cli(env, ["list", "--cwd", cwd, "--dispatchable", "--json"]);
	assert.equal(dispatchable.code, 0, dispatchable.stderr);
	assert.deepEqual(dispatchable.json.tasks.map((x) => x.id), [c2.json.task.id]);

	const upd = cli(env, ["update", id, "--require", "cpu:1", "--json"]);
	assert.equal(upd.code, 0, upd.stderr);
	assert.deepEqual(upd.json.task.constraints, ["cpu:1"]);
	const okCheck = cli(env, ["check", id, "--json"]);
	assert.equal(okCheck.code, 0, okCheck.stderr);
	assert.equal(okCheck.json.ok, true);

	const bad = cli(env, ["create", "bad", "--cwd", cwd, "--require", "bad name:x", "--json"]);
	assert.equal(bad.code, 2);
	assert.equal(bad.json.reason, "invalid-constraint");
});
