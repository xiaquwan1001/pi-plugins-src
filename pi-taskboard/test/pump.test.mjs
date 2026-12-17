import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { cli, tempBoard, writeAllow } from "./helpers.mjs";
import { claimTask, createTask, showTask } from "../src/core.mjs";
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
