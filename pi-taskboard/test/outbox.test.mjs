// C1 notify_outbox：失败持久化 + 15s→1min→5min 退避重试至 deadline；成功记 notify.sent(retried)；
// 以及 Q4 taskboard waiting 联动（claim/heartbeat 写续，done 撤）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { claimTask, completeTask, createTask, heartbeatTask, retryOutbox, showTask } from "../src/core.mjs";
import { openDb } from "../src/db.mjs";
import { readWaitingEntriesForSession } from "../../pi-auto-unified/pi-auto-core/index.mjs";
import { argValue, tempBoard, writeFakeMailbox } from "./helpers.mjs";

function pumpOnce({ env, now }) {
	const db = openDb({ env });
	try {
		return { ok: true, outbox: retryOutbox(db, { env, now }) };
	} finally {
		db.close();
	}
}

function outboxRows(env) {
	const db = openDb({ env });
	try {
		return db.prepare("SELECT * FROM notify_outbox ORDER BY id").all();
	} finally {
		db.close();
	}
}

test("C1 outbox：notify.failed 写行 + notify.queued；到期 pump 重试成功删行并记 notify.sent(retried)", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g, { sendExit: 3, sendStderr: "no such session" });
	const now = 1_000_000;
	const task = createTask({ title: "outbox retry", cwd: g.cwd, notifySession: "sess-dead" }, { env: g.env, now }).task;
	const claimed = claimTask({ id: task.id }, { env: g.env, now: now + 1000 });
	assert.equal(claimed.ok, true);
	const done = completeTask(task.id, claimed.token, { summary: "all green" }, { env: g.env, now: now + 2000 });
	assert.equal(done.ok, true);
	assert.equal(mb.sends().length, 1, "主路径只尝试一次");
	const failed = showTask(task.id, { env: g.env }).events.filter((e) => e.event === "notify.failed");
	assert.equal(failed.length, 1);
	const queued = showTask(task.id, { env: g.env }).events.filter((e) => e.event === "notify.queued");
	assert.equal(queued.length, 1);
	assert.equal(queued[0].detail.nextRetryAt, new Date(now + 2000 + 15_000).toISOString());
	const rows = outboxRows(g.env);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].attempts, 1);
	assert.equal(rows[0].message_id, failed[0].detail.id);
	assert.equal(rows[0].target_kind, "session");
	assert.equal(rows[0].target_value, "sess-dead");

	mb.setSendExit(0);
	// 未到期（+14.999s）不重试
	pumpOnce({ env: g.env, now: now + 2000 + 14_999 });
	assert.equal(mb.sends().length, 1, "未到 next_retry_at 不重试");
	// 到期（+15s）重试成功
	const res = pumpOnce({ env: g.env, now: now + 2000 + 15_000 });
	assert.equal(res.ok, true);
	assert.equal(res.outbox.sent, 1);
	assert.equal(mb.sends().length, 2);
	const retryArgs = mb.sends()[1];
	assert.equal(argValue(retryArgs, "--session-id"), "sess-dead");
	assert.equal(argValue(retryArgs, "--id"), rows[0].message_id);
	assert.equal(outboxRows(g.env).length, 0, "成功后删行");
	const sent = showTask(task.id, { env: g.env }).events.filter((e) => e.event === "notify.sent" && e.detail?.retried === true);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].detail.attempts, 2);
});

test("C1 outbox：失败退避 15s→1min→5min→5min，到 deadline 删行记 notify.expired（label 不可排队目标）", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g, { sendExit: 3, sendStderr: "offline" });
	const t0 = 5_000_000;
	const task = createTask({ title: "outbox backoff", cwd: g.cwd, notifyLabel: "lane:L1" }, { env: g.env, now: t0 }).task;
	const claimed = claimTask({ id: task.id }, { env: g.env, now: t0 + 1000 });
	const done = completeTask(task.id, claimed.token, { summary: "done" }, { env: g.env, now: t0 + 2000 });
	assert.equal(done.ok, true);
	const base = t0 + 2000;
	let row = outboxRows(g.env)[0];
	assert.equal(row.attempts, 1);
	assert.equal(row.next_retry_at, new Date(base + 15_000).toISOString());

	// 第 2 次失败（+15s）⇒ 退避 1min
	pumpOnce({ env: g.env, now: base + 15_000 });
	row = outboxRows(g.env)[0];
	assert.equal(row.attempts, 2);
	assert.equal(row.next_retry_at, new Date(base + 15_000 + 60_000).toISOString());
	// 第 3 次失败 ⇒ 退避 5min
	pumpOnce({ env: g.env, now: base + 15_000 + 60_000 });
	row = outboxRows(g.env)[0];
	assert.equal(row.attempts, 3);
	assert.equal(row.next_retry_at, new Date(base + 15_000 + 60_000 + 300_000).toISOString());
	// 第 4 次失败 ⇒ 封顶 5min
	pumpOnce({ env: g.env, now: base + 15_000 + 60_000 + 300_000 });
	row = outboxRows(g.env)[0];
	assert.equal(row.attempts, 4);
	assert.equal(row.next_retry_at, new Date(base + 15_000 + 60_000 + 300_000 + 300_000).toISOString());
	// 第 5 次失败（再 +5min）⇒ 封顶仍 5min
	pumpOnce({ env: g.env, now: base + 15_000 + 60_000 + 300_000 + 300_000 });
	row = outboxRows(g.env)[0];
	assert.equal(row.attempts, 5);
	assert.equal(row.next_retry_at, new Date(base + 15_000 + 60_000 + 300_000 + 300_000 + 300_000).toISOString());
	assert.equal(mb.sends().length, 5, "主路径 1 次 + 重试 4 次");

	// 下一拍到 deadline 之后 ⇒ 过期删行
	pumpOnce({ env: g.env, now: base + 30 * 60_000 + 1 });
	assert.equal(outboxRows(g.env).length, 0);
	const expired = showTask(task.id, { env: g.env }).events.filter((e) => e.event === "notify.expired");
	assert.equal(expired.length, 1);
	assert.equal(expired[0].detail.id, row.message_id);
});

test("Q4 taskboard waiting：claim 写 expectWake(deadline=lease.expires_at)，heartbeat 续期，done 撤条目", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	// Q2：通知默认带 --queue-if-offline；本用例只验 taskboard lease waiting，用在线成功的 fake mailbox 隔离通知副作用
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
