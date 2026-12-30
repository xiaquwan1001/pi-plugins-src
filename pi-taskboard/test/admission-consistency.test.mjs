import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { tempBoard } from "./helpers.mjs";
import {
	checkTask,
	checkTaskConstraints,
	claimTask,
	createTask,
	dispatchTasks,
	openDb,
	setResourceProbe,
	showTask,
	updateTask,
} from "../src/core.mjs";

const CORE_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/core.mjs");

function ctx(t) {
	const g = tempBoard();
	t.after(() => g.cleanup());
	return g;
}

function fakeSpawn(handler) {
	const calls = [];
	const fn = async (name, args) => {
		calls.push({ name, args });
		if (typeof handler === "function") return handler(name, args, calls.length);
		return { details: { runIds: [`run-${calls.length}`] }, content: [{ type: "text", text: "ok" }] };
	};
	return { fn, calls };
}

function leaseAndLocks(g, taskId) {
	const db = new DatabaseSync(path.join(g.env.PI_TASKBOARD_STATE, "board.db"), { readOnly: true });
	try {
		return {
			lease: db.prepare("SELECT * FROM leases WHERE task_id = ?").get(taskId) ?? null,
			locks: db.prepare("SELECT * FROM resource_locks WHERE task_id = ?").all(taskId),
		};
	} finally {
		db.close();
	}
}

test("admission: registered probe is task-scoped and not shared across tasks", async (t) => {
	const g = ctx(t);
	const now = 1_000_000;
	const a = createTask({ title: "A", cwd: g.cwd, constraints: ["only_a"] }, { env: g.env, now }).task;
	const b = createTask({ title: "B", cwd: g.cwd, constraints: ["only_a"] }, { env: g.env, now }).task;
	assert.equal(a.board, b.board);
	setResourceProbe(
		"only_a",
		{ board: a.board, cmd: `[ "$TASKBOARD_TASK_ID" = "${a.id}" ]`, timeout: "1s" },
		{ env: g.env, now },
	);

	const checkA = checkTask(a.id, { env: g.env, now, clock: () => now });
	assert.equal(checkA.ok, true);
	const checkB = checkTask(b.id, { env: g.env, now, clock: () => now });
	assert.equal(checkB.ok, false);
	assert.equal(checkB.reason, "resource-blocked");

	const spawnHandle = fakeSpawn();
	const res = await dispatchTasks(
		{ cwd: g.cwd, transport: "subagent" },
		{ env: g.env, now, clock: () => now, executeTool: spawnHandle.fn, host: "h" },
	);
	assert.equal(res.ok, true);
	assert.deepEqual(res.dispatched.map((entry) => entry.taskId), [a.id]);
	assert.equal(spawnHandle.calls.length, 1);
	const shownB = showTask(b.id, { env: g.env, now }).task;
	assert.equal(shownB.state, "todo");
	assert.equal(shownB.queue_reason, "resource-blocked");
	assert.equal(leaseAndLocks(g, b.id).lease, null);
});

test("admission: advancing clock rechecks task expiry and finalizes leases at admission time", async (t) => {
	const g = ctx(t);
	g.env.PI_TASKBOARD_RESERVATION_TTL_MS = "10000";
	const base = 2_000_000;
	let clockNow = base;
	const a = createTask({ title: "A", cwd: g.cwd }, { env: g.env, now: base }).task;
	const b = createTask(
		{ title: "B", cwd: g.cwd, expiresAt: new Date(base + 5000).toISOString() },
		{ env: g.env, now: base },
	).task;
	const starts = [];
	const peerRun = () => {
		starts.push(clockNow);
		clockNow += 6000;
		return { status: 0, stdout: JSON.stringify({ ok: true, sessionId: `peer-${starts.length}` }), stderr: "" };
	};
	const res = await dispatchTasks(
		{ board: a.board, transport: "peer" },
		{ env: g.env, clock: () => clockNow, host: "h", peerRun },
	);
	assert.equal(res.ok, true);
	assert.deepEqual(res.dispatched.map((entry) => entry.taskId), [a.id]);
	assert.equal(starts.length, 1);
	const shownB = showTask(b.id, { env: g.env, now: clockNow }).task;
	assert.equal(shownB.state, "todo");
	assert.equal(shownB.queue_reason, "task-stale");
	const shownA = showTask(a.id, { env: g.env, now: clockNow }).task;
	assert.equal(shownA.state, "doing");
	assert.equal(shownA.lease.heartbeat_at, new Date(base + 6000).toISOString());
	assert.ok(Date.parse(shownA.lease.expires_at) > base + 6000, "lease must be valid at its admission clock");
});

test("admission: reservation expiring during spawn goes back to queue/cooldown without an expired lease", async (t) => {
	const g = ctx(t);
	g.env.PI_TASKBOARD_RESERVATION_TTL_MS = "10000";
	g.env.PI_TASKBOARD_SPAWN_COOLDOWN_MS = "5000";
	const base = 3_000_000;
	let clockNow = base;
	const task = createTask({ title: "slow", cwd: g.cwd, locks: ["r:slow"] }, { env: g.env, now: base }).task;
	let calls = 0;
	const peerRun = () => {
		calls += 1;
		clockNow += 12000;
		return { status: 0, stdout: JSON.stringify({ ok: true, sessionId: "peer-slow" }), stderr: "" };
	};
	const res = await dispatchTasks(
		{ board: task.board, transport: "peer" },
		{ env: g.env, clock: () => clockNow, host: "h", peerRun },
	);
	assert.equal(res.ok, true);
	assert.equal(calls, 1);
	assert.equal(res.dispatched.length, 0);
	assert.ok(res.queued.some((entry) => entry.taskId === task.id));
	const shown = showTask(task.id, { env: g.env, now: clockNow }).task;
	assert.equal(shown.state, "todo");
	assert.equal(shown.lease, undefined);
	assert.match(shown.queue_reason, /^spawn:reservation-expired@\d+$/);
	const state = leaseAndLocks(g, task.id);
	assert.equal(state.lease, null);
	assert.equal(state.locks.length, 0);
});

test("admission: slow claim probe releases no write lock and preserves concurrent task update", async (t) => {
	const g = ctx(t);
	const base = 4_000_000;
	const task = createTask(
		{ title: "before-update", cwd: g.cwd, locks: ["r:slowprobe"], constraints: ["slowprobe"] },
		{ env: g.env, now: base },
	).task;
	setResourceProbe("slowprobe", { board: task.board, cmd: "sleep 0.6; exit 0", timeout: "2s" }, { env: g.env, now: base });
	const childFile = path.join(g.dir, "update-during-probe.mjs");
	fs.writeFileSync(
		childFile,
		`import { updateTask } from ${JSON.stringify(`file://${CORE_PATH}`)};
const [id, envJson, now] = process.argv.slice(2);
const env = JSON.parse(envJson);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
const started = Date.now();
const res = updateTask(id, { title: "updated-during-probe" }, { env, now: Number(now) });
process.stdout.write(JSON.stringify({ ok: res.ok, title: res.task?.title, elapsed: Date.now() - started, reason: res.reason }));
`,
	);
	const child = spawn(process.execPath, [childFile, task.id, JSON.stringify(g.env), String(base)], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let childOut = "";
	let childErr = "";
	child.stdout.on("data", (d) => (childOut += d));
	child.stderr.on("data", (d) => (childErr += d));
	const exited = new Promise((resolve) => child.on("close", (code) => resolve({ code })));
	const claim = claimTask({ id: task.id }, { env: g.env, now: base, clock: () => base });
	const childRes = await exited;
	assert.equal(childRes.code, 0, childErr);
	const childJson = JSON.parse(childOut);
	assert.equal(childJson.ok, true, JSON.stringify(childJson));
	assert.ok(childJson.elapsed < 250, `concurrent update blocked for ${childJson.elapsed}ms`);
	assert.equal(childJson.title, "updated-during-probe");
	assert.equal(claim.ok, false);
	const shown = showTask(task.id, { env: g.env, now: base }).task;
	assert.equal(shown.title, "updated-during-probe");
	assert.equal(shown.state, "todo");
	assert.equal(shown.lease, undefined);
	assert.equal(leaseAndLocks(g, task.id).locks.length, 0);
});

test("admission: slow spawn keeps no write transaction and preserves concurrent update", async (t) => {
	const g = ctx(t);
	const base = 5_000_000;
	const task = createTask({ title: "before-spawn", cwd: g.cwd }, { env: g.env, now: base }).task;
	const executeTool = async () => {
		await new Promise((resolve) => setTimeout(resolve, 250));
		return { details: { runIds: ["run-slow-spawn"] }, content: [{ type: "text", text: "ok" }] };
	};
	const pending = dispatchTasks(
		{ cwd: g.cwd, transport: "subagent" },
		{ env: g.env, now: base, clock: () => base, executeTool, host: "h" },
	);
	await new Promise((resolve) => setTimeout(resolve, 60));
	const started = Date.now();
	const updated = updateTask(task.id, { title: "updated-during-spawn" }, { env: g.env, now: base + 1 });
	const elapsed = Date.now() - started;
	assert.equal(updated.ok, true);
	assert.ok(elapsed < 150, `update blocked for ${elapsed}ms during spawn`);
	const res = await pending;
	assert.equal(res.ok, true);
	assert.equal(res.dispatched.length, 1);
	const shown = showTask(task.id, { env: g.env, now: base + 1 }).task;
	assert.equal(shown.state, "doing");
	assert.equal(shown.title, "updated-during-spawn");
});

test("admission: failed or truncated probe result changes neither task nor locks", async (t) => {
	const g = ctx(t);
	const now = 6_000_000;
	const task = createTask(
		{ title: "probe-fail", cwd: g.cwd, locks: ["r:probe"], constraints: ["truncated"] },
		{ env: g.env, now },
	).task;
	setResourceProbe(
		"truncated",
		{ board: task.board, cmd: "head -c 200000 /dev/zero", timeout: "2s" },
		{ env: g.env, now },
	);
	const before = showTask(task.id, { env: g.env, now }).task;
	const claim = claimTask({ id: task.id }, { env: g.env, now, clock: () => now });
	assert.equal(claim.ok, false);
	assert.equal(claim.reason, "resource-blocked");
	const after = showTask(task.id, { env: g.env, now }).task;
	assert.equal(after.state, "todo");
	assert.equal(after.version, before.version);
	assert.equal(after.attempt, 0);
	assert.equal(after.lease, undefined);
	const state = leaseAndLocks(g, task.id);
	assert.equal(state.lease, null);
	assert.equal(state.locks.length, 0);

	const spawnHandle = fakeSpawn();
	const res = await dispatchTasks(
		{ board: task.board, transport: "subagent" },
		{ env: g.env, now, clock: () => now, executeTool: spawnHandle.fn, host: "h" },
	);
	assert.equal(res.ok, true);
	assert.equal(spawnHandle.calls.length, 0);
	assert.equal(res.dispatched.length, 0);
	assert.equal(checkTask(task.id, { env: g.env, now }).reason, "resource-blocked");
});

test("admission: probe config change invalidates cached admission result within one dispatch", async (t) => {
	const g = ctx(t);
	const now = 7_000_000;
	const a = createTask({ title: "cfg-A", cwd: g.cwd, constraints: ["cfgprobe"] }, { env: g.env, now }).task;
	const b = createTask({ title: "cfg-B", cwd: g.cwd, constraints: ["cfgprobe"] }, { env: g.env, now }).task;
	setResourceProbe("cfgprobe", { board: a.board, cmd: "exit 0", timeout: "1s" }, { env: g.env, now });
	let calls = 0;
	const executeTool = async () => {
		calls += 1;
		setResourceProbe("cfgprobe", { board: a.board, cmd: "exit 3", timeout: "1s" }, { env: g.env, now: now + 1 });
		return { details: { runIds: ["run-cfg-a"] }, content: [{ type: "text", text: "ok" }] };
	};
	const res = await dispatchTasks(
		{ board: a.board, transport: "subagent" },
		{ env: g.env, now, clock: () => now, executeTool, host: "h" },
	);
	assert.equal(res.ok, true);
	assert.deepEqual(res.dispatched.map((entry) => entry.taskId), [a.id]);
	assert.equal(calls, 1);
	const shownB = showTask(b.id, { env: g.env, now }).task;
	assert.equal(shownB.state, "todo");
	assert.equal(shownB.queue_reason, "resource-blocked");
	const cfgCheck = checkTask(b.id, { env: g.env, now, clock: () => now });
	assert.equal(cfgCheck.reason, "resource-blocked");
});

test("admission: builtin observations are shared with observedAt only within freshness", (t) => {
	const g = ctx(t);
	const now = 8_000_000;
	const counter = path.join(g.dir, "mem-count");
	const bin = path.join(g.dir, "fake-mem-slot");
	fs.writeFileSync(bin, `#!/bin/sh\necho call >> ${JSON.stringify(counter)}\necho 4096\n`, { mode: 0o755 });
	g.env.PI_TASKBOARD_MEM_SLOT_BIN = bin;
	const task = createTask({ title: "mem-shared", cwd: g.cwd, constraints: ["mem:1G"] }, { env: g.env, now }).task;
	const db = openDb({ env: g.env });
	try {
		const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
		const cache = new Map();
		let clockNow = now;
		const r1 = checkTaskConstraints(db, row, { env: g.env, cache, clock: () => clockNow });
		assert.equal(r1.ok, true);
		assert.equal(r1.results[0].observedAt, now);
		assert.equal(r1.results[0].observed_at, new Date(now).toISOString());
		const r2 = checkTaskConstraints(db, row, { env: g.env, cache, clock: () => clockNow });
		assert.equal(r2.results[0].observedAt, now);
		assert.equal(fs.readFileSync(counter, "utf8").trim().split("\n").length, 1, "fresh builtin observation reused");
		clockNow = now + 6000;
		const r3 = checkTaskConstraints(db, row, { env: g.env, cache, clock: () => clockNow });
		assert.equal(r3.results[0].observedAt, now + 6000);
		assert.equal(fs.readFileSync(counter, "utf8").trim().split("\n").length, 2, "stale builtin observation refreshed");
	} finally {
		db.close();
	}
});
