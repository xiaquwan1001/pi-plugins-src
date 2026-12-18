import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { argValue, cli, tempBoard, writeAllow } from "./helpers.mjs";
import { claimTask, createTask, setBoardConfig, showTask } from "../src/core.mjs";
import { pumpOnce, parseAllowDocument, countSpawnsThisHour } from "../src/pump.mjs";
import { openDb } from "../src/db.mjs";

function okSpawn(output = { ok: true, sessionId: "sess-1", pid: 4242 }) {
	return () => ({ status: 0, stdout: JSON.stringify(output), stderr: "" });
}

test("pump dry-run plans without writing; allowlist gates dispatch", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const task = createTask({ title: "p", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const blocked = pumpOnce({ env: g.env, now: 2000, dryRun: true });
	assert.equal(blocked.ok, true);
	assert.equal(blocked.planned[0].action, "skip");
	assert.equal(blocked.planned[0].queueReason, "cwd_not_allowed");

	writeAllow(g.env, g.cwd, true);
	const planned = pumpOnce({ env: g.env, now: 2000, dryRun: true });
	assert.equal(planned.planned[0].action, "would-spawn");
	const after = showTask(task.id, { env: g.env });
	assert.equal(after.task.state, "todo");
	assert.equal(after.task.reservation, undefined);
});

test("pump reserves and spawns; worker claims with reservation; reuse/expired reservation rejected", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	writeAllow(g.env, g.cwd, true);
	const task = createTask({ title: "dispatch me", cwd: g.cwd, spec: "spec body" }, { env: g.env, now: 1000 }).task;
	const result = pumpOnce({ env: g.env, now: 2000, spawnFn: okSpawn() });
	assert.equal(result.ok, true);
	assert.equal(result.dispatched[0].action, "reserved");
	const reserved = showTask(task.id, { env: g.env });
	assert.equal(reserved.task.state, "reserved");
	assert.equal(reserved.task.reservation.worker_session_id, "sess-1");

	// 没有 reservation token 不能领
	const wrong = claimTask({ id: task.id }, { env: g.env, now: 2100 });
	assert.equal(wrong.ok, false);
	const resToken = openDb({ env: g.env });
	const row = resToken.prepare("SELECT token FROM reservations WHERE task_id = ?").get(task.id);
	resToken.close();
	const claimed = claimTask({ id: task.id, reserve: row.token }, { env: g.env, now: 2200 });
	assert.equal(claimed.ok, true);
	assert.equal(claimed.attempt, 1);
	// CLI claim 无 sessionId 时从 reservation.worker_session_id 补 lease.session_id（供工具自动续租）
	assert.equal(claimed.task.lease.session_id, "sess-1");
	const replayReserve = claimTask({ id: task.id, reserve: row.token }, { env: g.env, now: 2300 });
	assert.equal(replayReserve.ok, false);
});

test("pump spawn kickoff is a short pointer to the on-disk full brief (no spec/acceptance inlined)", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	writeAllow(g.env, g.cwd, true);
	const task = createTask(
		{ title: "compact kickoff", cwd: g.cwd, spec: `SPEC-BODY-${Array.from({ length: 400 }, () => "x").join("")}`, acceptance: "npm test rc=0" },
		{ env: g.env, now: 1000 },
	).task;
	let spawnArgs = null;
	const result = pumpOnce({
		env: g.env,
		now: 2000,
		spawnFn: (args) => {
			spawnArgs = args;
			return okSpawn()();
		},
	});
	assert.equal(result.ok, true);
	assert.ok(Array.isArray(spawnArgs), "spawn must receive argv");
	const kickoffFile = argValue(spawnArgs, "--kickoff-file");
	assert.ok(kickoffFile, "spawn must pass --kickoff-file");
	const kickoff = fs.readFileSync(kickoffFile, "utf8");
	assert.match(kickoff, /【pi:taskboard:task】/);
	assert.match(kickoff, /claim .* --reserve /);
	assert.ok(kickoff.length < 700, `kickoff must stay short, got ${kickoff.length} chars`);
	assert.doesNotMatch(kickoff, /SPEC-BODY/, "kickoff must not inline the task spec body");
	const briefFile = /先读 ([^\s（]+)（/.exec(kickoff)?.[1];
	assert.ok(briefFile, "kickoff must point at the on-disk brief file");
	const fullBrief = fs.readFileSync(briefFile, "utf8");
	assert.match(fullBrief, /SPEC-BODY/);
	assert.match(fullBrief, /npm test rc=0/);
	assert.match(fullBrief, /你是任务板派出的 worker/);
});

test("pump spawn failure requeues task with queue_reason and no reservation leak", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	writeAllow(g.env, g.cwd, true);
	const task = createTask({ title: "fail spawn", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const failSpawn = () => ({ status: 3, stdout: JSON.stringify({ ok: false, reason: "quota", retryable: false }), stderr: "" });
	const result = pumpOnce({ env: g.env, now: 2000, spawnFn: failSpawn });
	assert.equal(result.dispatched[0].action, "requeued");
	const after = showTask(task.id, { env: g.env });
	assert.equal(after.task.state, "todo");
	assert.equal(after.task.queue_reason, "spawn:quota");
	assert.equal(after.task.reservation, undefined);
});

test("pump timeout keeps reservation; expired reservation returns to todo", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	writeAllow(g.env, g.cwd, true);
	const task = createTask({ title: "timeout", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const timeoutSpawn = () => ({ status: null, stdout: "", stderr: "", error: { code: "ETIMEDOUT" } });
	const result = pumpOnce({ env: g.env, now: 2000, spawnFn: timeoutSpawn });
	assert.equal(result.dispatched[0].action, "spawn-unknown");
	assert.equal(showTask(task.id, { env: g.env }).task.state, "reserved");

	// reservation TTL 5 min；过期后下一拍 pump 先 reap 回 todo
	const later = pumpOnce({ env: g.env, now: 2000 + 6 * 60 * 1000, dryRun: true });
	assert.equal(later.ok, true);
	const stale = showTask(task.id, { env: g.env });
	// dry-run 不写盘：仍 reserved；显式 reap 才回收
	assert.equal(stale.task.state, "reserved");
	assert.equal(cli(g.env, ["reap", "--json"]).json.reaped.length, 1);
	assert.equal(showTask(task.id, { env: g.env }).task.state, "todo");
});

test("pump returns to todo when quota exhausted", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	writeAllow(g.env, g.cwd, true);
	g.env.PI_SPAWN_MAX_PER_HOUR = "1";
	const t1 = createTask({ title: "a", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const t2 = createTask({ title: "b", cwd: g.cwd }, { env: g.env, now: 1001 }).task;
	const result = pumpOnce({ env: g.env, now: 2000, spawnFn: okSpawn() });
	assert.equal(result.dispatched.length, 1);
	assert.equal(showTask(t1.id, { env: g.env }).task.state, "reserved");
	assert.equal(showTask(t2.id, { env: g.env }).task.state, "todo");
});


test("pump allow parser is fail-closed and matches peer-agent precedence", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	// 坏文档（缺 version / 坏条目）一律全关，不因 defaultEnabled:true 半开
	assert.deepEqual(parseAllowDocument({ defaultEnabled: true, workspaces: [] }), { defaultEnabled: false, workspaces: {} });
	assert.deepEqual(parseAllowDocument({ version: 1, defaultEnabled: true, workspaces: [{ path: "/x", enabled: "yes" }] }), {
		defaultEnabled: false,
		workspaces: {},
	});
	// PI_SPAWN_ALLOW_FILE 优先于 PI_TASKBOARD_ALLOW_FILE
	const task = createTask({ title: "precedence", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const spawnAllow = `${g.dir}/spawn-allow.json`;
	fs.writeFileSync(spawnAllow, JSON.stringify({ version: 1, defaultEnabled: false, workspaces: [{ path: g.cwd, enabled: true }] }));
	writeAllow(g.env, g.cwd, true);
	g.env.PI_SPAWN_ALLOW_FILE = spawnAllow;
	const planned = pumpOnce({ env: g.env, now: 2000, dryRun: true });
	assert.equal(planned.planned[0].action, "would-spawn");
	fs.rmSync(spawnAllow);
	// 显式路径指向坏/缺失文件 ⇒ fail-closed（不回落到较低优先级）
	assert.equal(pumpOnce({ env: g.env, now: 2000, dryRun: true }).planned[0].queueReason, "cwd_not_allowed");
	g.env.PI_SPAWN_ALLOW_FILE = "";
	const closed = pumpOnce({ env: g.env, now: 2000, dryRun: true });
	// 回落到 PI_TASKBOARD_ALLOW_FILE，仍按白名单放行
	assert.equal(closed.planned[0].action, "would-spawn");
	// 尾斜杠/未 realpath 的条目不允许
	const badAllow = `${g.dir}/bad-allow.json`;
	fs.writeFileSync(badAllow, JSON.stringify({ version: 1, defaultEnabled: false, workspaces: [{ path: `${g.cwd}/`, enabled: true }] }));
	g.env.PI_SPAWN_ALLOW_FILE = badAllow;
	assert.equal(pumpOnce({ env: g.env, now: 2000, dryRun: true }).planned[0].queueReason, "cwd_not_allowed");
	g.env.PI_SPAWN_ALLOW_FILE = "";
	assert.equal(task.state, "todo");
});

test("pump too_many_peer failure cools down: no 15s retry/event spam, other tasks still dispatch, retry after 60s", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	writeAllow(g.env, g.cwd, true);
	const t0 = 100_000;
	const task = createTask({ title: "peer full", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	let failCalls = 0;
	const failPeer = () => {
		failCalls += 1;
		return {
			status: 3,
			stdout: JSON.stringify({ ok: false, reason: "too_many_peer", message: "2 live peer session(s) in this cwd", retryable: false }),
			stderr: "",
		};
	};
	const first = pumpOnce({ env: g.env, now: t0, spawnFn: failPeer });
	assert.equal(first.dispatched[0].action, "requeued");
	assert.equal(first.dispatched[0].cooldownUntil, new Date(t0 + 60_000).toISOString());
	let after = showTask(task.id, { env: g.env }).task;
	assert.equal(after.state, "todo");
	assert.equal(after.queue_reason, `spawn:too_many_peer@${t0 + 60_000}`);
	const db = openDb({ env: g.env });
	const eventCount = (event) => Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND event = ?").get(task.id, event).n);
	assert.equal(eventCount("pump.spawn_failed"), 1);
	assert.equal(eventCount("pump.reserved"), 1);
	db.close();

	// 阴性控制 1：另一条 ready 任务在冷却期内仍可派发（冷却只跳过这一条，不堵队列）
	const task2 = createTask({ title: "other work", cwd: g.cwd }, { env: g.env, now: t0 + 1 }).task;
	const mid = pumpOnce({ env: g.env, now: t0 + 15_000, spawnFn: okSpawn() });
	assert.deepEqual(mid.dispatched.map((d) => d.taskId), [task2.id]);
	assert.equal(showTask(task2.id, { env: g.env }).task.state, "reserved");

	// 阴性控制 2：冷却期内不重派、不新增 spawn_failed/reserved event，dry-run 明确给出冷却原因
	const dry = pumpOnce({ env: g.env, now: t0 + 16_000, dryRun: true });
	assert.equal(dry.planned.length, 1);
	assert.equal(dry.planned[0].taskId, task.id);
	assert.equal(dry.planned[0].action, "skip");
	assert.equal(dry.planned[0].queueReason, "budget:spawn_cooldown");
	assert.equal(pumpOnce({ env: g.env, now: t0 + 59_999, spawnFn: okSpawn() }).dispatched.length, 0);
	assert.equal(failCalls, 1);
	after = showTask(task.id, { env: g.env }).task;
	assert.equal(after.state, "todo");
	assert.equal(after.queue_reason, `spawn:too_many_peer@${t0 + 60_000}`);
	const db2 = openDb({ env: g.env });
	assert.equal(Number(db2.prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND event = 'pump.spawn_failed'").get(task.id).n), 1);
	assert.equal(Number(db2.prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND event = 'pump.reserved'").get(task.id).n), 1);
	db2.close();

	// 冷却到期后可重派
	const retry = pumpOnce({ env: g.env, now: t0 + 60_000, spawnFn: okSpawn() });
	assert.equal(retry.dispatched[0].taskId, task.id);
	assert.equal(retry.dispatched[0].action, "reserved");
	assert.equal(showTask(task.id, { env: g.env }).task.state, "reserved");
});

test("pump retryable too_many_live failure backs off; no spawn during cooldown, redispatches after", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	writeAllow(g.env, g.cwd, true);
	const t0 = 200_000;
	const task = createTask({ title: "hub full", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	let calls = 0;
	const failHub = () => {
		calls += 1;
		return {
			status: 3,
			stdout: JSON.stringify({ ok: false, reason: "too_many_live", message: "hub at MAX_LIVE", retryable: true }),
			stderr: "",
		};
	};
	const first = pumpOnce({ env: g.env, now: t0, spawnFn: failHub });
	assert.equal(first.dispatched[0].action, "requeued");
	assert.equal(first.dispatched[0].retryable, true);
	assert.equal(first.dispatched[0].cooldownUntil, new Date(t0 + 60_000).toISOString());
	assert.equal(showTask(task.id, { env: g.env }).task.queue_reason, `spawn:too_many_live@${t0 + 60_000}`);

	const quiet = pumpOnce({ env: g.env, now: t0 + 15_000, spawnFn: failHub });
	assert.equal(quiet.dispatched.length, 0);
	assert.equal(calls, 1);
	assert.equal(showTask(task.id, { env: g.env }).task.state, "todo");

	const after = pumpOnce({ env: g.env, now: t0 + 60_000, spawnFn: okSpawn() });
	assert.equal(after.dispatched[0].action, "reserved");
	assert.equal(showTask(task.id, { env: g.env }).task.state, "reserved");
});

test("pump spawn quota counts ledger at-window and excludes reused (matches peer-agent)", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const dir = path.join(g.env.PI_CODING_AGENT_DIR, "state", "session-spawn", "spawns");
	fs.mkdirSync(dir, { recursive: true });
	const now = 10_000_000;
	const write = (name, rec) => fs.writeFileSync(path.join(dir, name), typeof rec === "string" ? rec : JSON.stringify(rec));
	write("fresh.json", { sessionId: "fresh", at: now - 10 * 60 * 1000, reused: false });
	write("reused.json", { sessionId: "reused", at: now - 10 * 60 * 1000, reused: true });
	write("old.json", { sessionId: "old", at: now - 2 * 60 * 60 * 1000, reused: false });
	write("future.json", { sessionId: "future", at: now + 10 * 60 * 1000, reused: false });
	write("broken.json", "{not json");
	assert.equal(countSpawnsThisHour(g.env, now), 1);
	writeAllow(g.env, g.cwd, true);
	g.env.PI_SPAWN_MAX_PER_HOUR = "2";
	const t1 = createTask({ title: "q1", cwd: g.cwd }, { env: g.env, now }).task;
	const t2 = createTask({ title: "q2", cwd: g.cwd }, { env: g.env, now: now + 1 }).task;
	const result = pumpOnce({ env: g.env, now, spawnFn: okSpawn() });
	assert.equal(result.dispatched.length, 1);
	assert.equal(showTask(t1.id, { env: g.env }).task.state, "reserved");
	assert.equal(showTask(t2.id, { env: g.env }).task.state, "todo");
});


test("pump parallel: board max_parallel=N dispatches N peers in one tick (no double counting); dry-run matches", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	writeAllow(g.env, g.cwd, true);
	const tasks = [];
	for (let i = 0; i < 4; i++) {
		tasks.push(createTask({ title: `parallel-${i}`, cwd: g.cwd }, { env: g.env, now: 1000 + i }).task);
	}
	setBoardConfig(tasks[0].board, { maxParallel: 3 }, { env: g.env, now: 1100 });

	// dry-run 必须和真实 picks 同口径：3 个 would-spawn，第 4 个 budget:board_parallel
	const dry = pumpOnce({ env: g.env, now: 2000, dryRun: true });
	assert.equal(dry.planned.filter((p) => p.action === "would-spawn").length, 3);
	assert.equal(dry.planned.filter((p) => p.queueReason === "budget:board_parallel").length, 1);

	const seen = [];
	const spawnFn = (_bin, args) => {
		seen.push(args);
		const id = `sess-par-${seen.length}`;
		return { status: 0, stdout: JSON.stringify({ ok: true, sessionId: id, pid: 5000 + seen.length }), stderr: "" };
	};
	// spawnFn 由 pump 按 (args) 调用；用包装把当前调用序号映射成唯一 sessionId
	const wrapped = (args) => spawnFn(null, args);
	const r1 = pumpOnce({ env: g.env, now: 2000, spawnFn: wrapped });
	assert.equal(r1.ok, true);
	assert.equal(seen.length, 3, "board cap=3 must spawn 3 peers in the same tick");
	const states1 = tasks.map((task) => showTask(task.id, { env: g.env }).task.state);
	assert.deepEqual(states1.filter((x) => x === "reserved").length, 3);
	assert.deepEqual(states1.filter((x) => x === "todo").length, 1);
	// 已满员时下一拍不再派发
	const r2 = pumpOnce({ env: g.env, now: 2500, spawnFn: wrapped });
	assert.equal(r2.dispatched.length, 0);
	assert.equal(seen.length, 3);
});

test("pump parallel: global PI_TASKBOARD_MAX_PARALLEL caps peers across boards in one tick", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	writeAllow(g.env, g.cwd, true);
	g.env.PI_TASKBOARD_MAX_PARALLEL = "2";
	const tasks = [];
	for (let i = 0; i < 3; i++) {
		tasks.push(createTask({ title: `global-${i}`, cwd: g.cwd }, { env: g.env, now: 1000 + i }).task);
	}
	setBoardConfig(tasks[0].board, { maxParallel: 0 }, { env: g.env, now: 1100 });
	const dry = pumpOnce({ env: g.env, now: 2000, dryRun: true });
	assert.equal(dry.planned.filter((p) => p.action === "would-spawn").length, 2);
	assert.equal(dry.planned.filter((p) => p.queueReason === "budget:global_parallel").length, 1);
	let calls = 0;
	const r = pumpOnce({
		env: g.env,
		now: 2000,
		spawnFn: () => {
			calls += 1;
			return { status: 0, stdout: JSON.stringify({ ok: true, sessionId: `sess-g-${calls}`, pid: 6000 + calls }), stderr: "" };
		},
	});
	assert.equal(calls, 2, "global max_parallel=2 must cap concurrent dispatches at 2");
	assert.equal(r.dispatched.length, 2);
});
