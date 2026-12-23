// 旁路通知失败只记 notify.failed（单次 best-effort，无 outbox 重试）；
// 以及 Q4 taskboard waiting 联动（claim/heartbeat 写续，done 撤）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { claimTask, completeTask, createTask, heartbeatTask, showTask } from "../src/core.mjs";
import { readWaitingEntriesForSession } from "../../pi-auto-unified/pi-auto-core/index.mjs";
import { tempBoard, writeFakeMailbox } from "./helpers.mjs";

test("通知失败：只记 notify.failed（主路径一次、不写 outbox/waiting/notify.queued）", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g, { sendExit: 3, sendStderr: "no such session" });
	const now = 1_000_000;
	const task = createTask({ title: "notify failure", cwd: g.cwd, notifySession: "sess-dead" }, { env: g.env, now }).task;
	const claimed = claimTask({ id: task.id }, { env: g.env, now: now + 1000 });
	assert.equal(claimed.ok, true);
	const done = completeTask(task.id, claimed.token, { summary: "all green" }, { env: g.env, now: now + 2000 });
	assert.equal(done.ok, true);
	assert.equal(mb.sends().length, 1, "主路径只尝试一次");
	const events = showTask(task.id, { env: g.env }).events;
	const failed = events.filter((e) => e.event === "notify.failed");
	assert.equal(failed.length, 1);
	assert.equal(failed[0].detail.target, "session:sess-dead");
	assert.equal(events.filter((e) => e.event === "notify.queued").length, 0, "无 outbox 重试：不再记 notify.queued");
	assert.equal(events.filter((e) => e.event === "notify.deferred").length, 0);
	assert.equal(readWaitingEntriesForSession(null, "sess-dead", { env: g.env, now: now + 2000 }).length, 0, "失败不写 waiting");
});

test("Q4 taskboard waiting：claim 写 expectWake(deadline=lease.expires_at)，heartbeat 续期，done 撤条目", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	// 本用例只验 taskboard lease waiting，用在线成功的 fake mailbox 隔离通知副作用
	writeFakeMailbox(g);
	g.env.PI_AUTO_AGENT_STATE = path.join(g.dir, "auto");
	const autoRoot = g.env.PI_AUTO_AGENT_STATE;
	fs.mkdirSync(autoRoot, { recursive: true });
	fs.writeFileSync(
		path.join(autoRoot, `session-${process.pid}.json`),
		JSON.stringify({ pid: process.pid, cwd: g.cwd, sessionId: "sess-wait", keepAlive: false, phase: "idle", updatedAt: new Date().toISOString() }),
	);
	const t0 = 2_000_000;
	const task = createTask({ title: "waiting target", cwd: g.cwd, notifySession: "sess-wait" }, { env: g.env, now: t0 }).task;
	assert.equal(readWaitingEntriesForSession(process.pid, "sess-wait", { env: g.env, now: t0 + 1000 }).length, 0, "未租约不写 waiting");
	const claimed = claimTask({ id: task.id, ttl: "10m" }, { env: g.env, now: t0 + 1000 });
	assert.equal(claimed.ok, true);
	let entries = readWaitingEntriesForSession(process.pid, "sess-wait", { env: g.env, now: t0 + 1000 });
	assert.equal(entries.length, 1);
	assert.equal(entries[0].source, "taskboard");
	assert.equal(entries[0].ref, task.id);
	assert.equal(entries[0].deadline, claimed.task.lease.expires_at);

	const hb = heartbeatTask(task.id, claimed.token, { env: g.env, now: t0 + 2000, ttl: "1h" });
	assert.equal(hb.ok, true);
	entries = readWaitingEntriesForSession(process.pid, "sess-wait", { env: g.env, now: t0 + 2000 });
	assert.equal(entries.length, 1);
	assert.equal(entries[0].deadline, hb.expiresAt);

	const done = completeTask(task.id, claimed.token, { summary: "ok" }, { env: g.env, now: t0 + 3000 });
	assert.equal(done.ok, true);
	entries = readWaitingEntriesForSession(process.pid, "sess-wait", { env: g.env, now: t0 + 3000 });
	assert.equal(entries.length, 0, "done 撤 waiting 条目");
});
