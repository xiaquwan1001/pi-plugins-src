import test from "node:test";
import assert from "node:assert/strict";

import { cli, tempBoard, writeAllow } from "./helpers.mjs";
import { claimTask, createTask, showTask } from "../src/core.mjs";
import { pumpOnce } from "../src/pump.mjs";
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
	const replayReserve = claimTask({ id: task.id, reserve: row.token }, { env: g.env, now: 2300 });
	assert.equal(replayReserve.ok, false);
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
