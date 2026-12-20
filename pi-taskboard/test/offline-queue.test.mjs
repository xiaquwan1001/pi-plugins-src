// Q2：session 目标通知/复用投递默认 `--queue-if-offline` + `notify.deferred` + outbox 封存保留审计 +
// waiting(source:"mailbox", ref=message id, deadline=queuedAt+7d) 写/撤 + outbox deadline 随 lease 续期（不动 7d waiting）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { claimTask, completeTask, createTask, failTask, heartbeatTask, reopenTask, showTask } from "../src/core.mjs";
import { describeSession, readWaitingEntriesForSession } from "../../pi-auto-core/index.mjs";
import { openDb } from "../src/db.mjs";
import { MAILBOX_PENDING_GC_MS, NOTIFY_OUTBOX_DEADLINE_MS, NOTIFY_OUTBOX_SEALED_AT } from "../src/core/notify.mjs";
import { sendNotificationMessage, sendReuseDispatch } from "../src/mailbox.mjs";
import { pumpOnce } from "../src/pump.mjs";
import { argValue, tempBoard, writeFakeMailbox as writeFakeMailbox } from "./helpers.mjs";

const T0 = 1_700_000_000_000;
const MIN = 60_000;

function eventsOf(env, id) {
	return showTask(id, { env }).events;
}

function outboxRows(env) {
	const db = openDb({ env });
	try {
		return db.prepare("SELECT * FROM notify_outbox ORDER BY id").all();
	} finally {
		db.close();
	}
}

function isolatedAutoRoot(g, sessionId) {
	g.env.PI_AUTO_AGENT_STATE = path.join(g.dir, "auto");
	fs.mkdirSync(g.env.PI_AUTO_AGENT_STATE, { recursive: true });
	fs.writeFileSync(
		path.join(g.env.PI_AUTO_AGENT_STATE, `session-${process.pid}.json`),
		JSON.stringify({ pid: process.pid, cwd: g.cwd, sessionId, keepAlive: false, phase: "idle", updatedAt: new Date(T0).toISOString() }),
	);
}

test("Q2 正控：离线 session 目标 done ⇒ --queue-if-offline + pending 落盘 + notify.deferred + waiting(mailbox) + contract waiting:true", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	isolatedAutoRoot(g, "sess-off");
	const mb = writeFakeMailbox(g, { offline: true });
	const now = T0;
	const task = createTask({ title: "offline notify", cwd: g.cwd, notifySession: "sess-off" }, { env: g.env, now }).task;
	const claimed = claimTask({ id: task.id, ttl: "10m" }, { env: g.env, now: now + 1000 });
	assert.equal(claimed.ok, true);
	const doneNow = now + 2000;
	const done = completeTask(task.id, claimed.token, { summary: "all green" }, { env: g.env, now: doneNow });
	assert.equal(done.ok, true);

	const sends = mb.sends();
	assert.equal(sends.length, 1);
	const args = sends[0];
	assert.equal(argValue(args, "--session-id"), "sess-off");
	assert.ok(args.includes("--queue-if-offline"), "session target must pass --queue-if-offline");
	const messageId = argValue(args, "--id");
	assert.equal(messageId, `taskboard:${task.id}:1:done:v${done.task.version}`);

	// pending 文件落盘（邮件交 7d GC 窗口，不再受 outbox 30min deadline 约束）
	const pending = mb.pendingFiles("sess-off");
	assert.equal(pending.length, 1);
	const pendingDoc = JSON.parse(fs.readFileSync(path.join(g.env.PI_MAILBOX_DIR, "pending", "sess-off", pending[0]), "utf8"));
	assert.equal(pendingDoc.id, messageId);

	const expectedDeadline = new Date(doneNow + NOTIFY_OUTBOX_DEADLINE_MS).toISOString();
	const expectedWaitingDeadline = new Date(doneNow + MAILBOX_PENDING_GC_MS).toISOString();
	const deferred = eventsOf(g.env, task.id).filter((e) => e.event === "notify.deferred");
	assert.equal(deferred.length, 1, "must record frozen event name notify.deferred");
	assert.equal(deferred[0].detail.id, messageId);
	assert.equal(deferred[0].detail.queued, true);
	assert.equal(deferred[0].detail.offline, true);
	assert.equal(deferred[0].detail.deadline, expectedDeadline);
	assert.equal(deferred[0].detail.target, "session:sess-off");
	// 排队成功不得误记 notify.sent / 不写 outbox
	assert.equal(eventsOf(g.env, task.id).filter((e) => e.event === "notify.sent").length, 0, "queued must not record notify.sent");
	assert.equal(eventsOf(g.env, task.id).filter((e) => e.event === "notify.failed" || e.event === "notify.queued").length, 0);
	assert.equal(outboxRows(g.env).length, 0, "queued success needs no outbox row");

	// waiting 条目：source:"mailbox", ref:message id, deadline=queuedAt+7d（pending GC 窗口）
	const entries = readWaitingEntriesForSession(null, "sess-off", { env: g.env, now: doneNow });
	assert.equal(entries.length, 1);
	assert.equal(entries[0].source, "mailbox");
	assert.equal(entries[0].ref, messageId);
	assert.equal(entries[0].deadline, expectedWaitingDeadline);
	assert.equal(entries[0].since, new Date(doneNow).toISOString());

	// contract waiting:true（hub 只经 contract 读）
	const desc = describeSession({ pid: process.pid, sessionId: "sess-off", env: g.env, now: doneNow });
	assert.equal(desc.waiting, true);
	assert.equal(desc.parked, true);
	assert.equal(desc.expectWake.length, 1);
	assert.equal(desc.expectWake[0].source, "mailbox");
});

test("Q2 正控/阴控：label 目标保持不可排队（无 --queue-if-offline、queued stdout 不映射、到 deadline 走 expired 删行）", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g, { offline: true });
	const now = T0;
	const task = createTask({ title: "label notify", cwd: g.cwd, notifyLabel: "lane:L1" }, { env: g.env, now }).task;
	const claimed = claimTask({ id: task.id, ttl: "10m" }, { env: g.env, now: now + 1000 });
	const doneNow = now + 2000;
	const done = completeTask(task.id, claimed.token, { summary: "ok" }, { env: g.env, now: doneNow });
	assert.equal(done.ok, true);

	const args = mb.sends()[0];
	assert.equal(argValue(args, "--to"), "lane:L1");
	assert.equal(args.includes("--queue-if-offline"), false, "label target must NOT pass --queue-if-offline");
	assert.equal(args.includes("--session-id"), false);
	assert.equal(fs.existsSync(path.join(g.env.PI_MAILBOX_DIR, "pending")), false, "label target must not write pending");
	const failed = eventsOf(g.env, task.id).filter((e) => e.event === "notify.failed");
	assert.equal(failed.length, 1);
	assert.equal(failed[0].detail.target, "label:lane:L1");
	assert.equal(eventsOf(g.env, task.id).filter((e) => e.event === "notify.deferred").length, 0);
	const rows = outboxRows(g.env);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].target_kind, "label");

	// 到 deadline：label 不可排队 ⇒ 删行 + notify.expired（不记 deferred）
	pumpOnce({ env: g.env, now: doneNow + NOTIFY_OUTBOX_DEADLINE_MS + 1 });
	assert.equal(outboxRows(g.env).length, 0, "label expired removes row (not queueable)");
	const expired = eventsOf(g.env, task.id).filter((e) => e.event === "notify.expired");
	assert.equal(expired.length, 1);
	assert.equal(expired[0].detail.target, "label:lane:L1");
	assert.equal(eventsOf(g.env, task.id).filter((e) => e.event === "notify.deferred").length, 0);
	for (const sentArgs of mb.sends()) {
		assert.equal(sentArgs.includes("--queue-if-offline"), false, "label target never queues");
	}

	// 直测：label 目标即使 stdout 打了 queued 回执也不映射（防御）；session 目标映射 {queued:true,offline:true}
	const calls = [];
	const queuedStdout = "queued id=msg-q session=sess-x file=/tmp/q.json\n";
	const labelOutcome = sendNotificationMessage({
		env: g.env,
		id: "msg-q",
		targetKind: "label",
		targetValue: "lane:L1",
		text: "hi",
		runFn: (_bin, a) => {
			calls.push(a);
			return { status: 0, stdout: queuedStdout, stderr: "" };
		},
	});
	assert.equal(labelOutcome.ok, true);
	assert.equal(labelOutcome.queued, undefined, "label stdout queued receipt must not map");
	assert.equal(labelOutcome.offline, undefined);
	assert.equal(calls[0].includes("--queue-if-offline"), false);

	const sessionOutcome = sendNotificationMessage({
		env: g.env,
		id: "msg-q2",
		targetKind: "session",
		targetValue: "sess-x",
		text: "hi",
		runFn: (_bin, a) => {
			calls.push(a);
			return { status: 0, stdout: queuedStdout, stderr: "" };
		},
	});
	assert.equal(sessionOutcome.ok, true);
	assert.equal(sessionOutcome.queued, true);
	assert.equal(sessionOutcome.offline, true);
	assert.equal(calls[1].includes("--queue-if-offline"), true);
});

test("Q2 正控/阴控：outbox 重试排队成功 ⇒ 封存保留审计 + notify.deferred（不记 notify.sent）+ 同 id 单文件不双投", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	isolatedAutoRoot(g, "sess-retry");
	const mb = writeFakeMailbox(g, { sendExit: 4, sendStderr: "temporary io" });
	const now = T0;
	const task = createTask({ title: "outbox deferred", cwd: g.cwd, notifySession: "sess-retry" }, { env: g.env, now }).task;
	const claimed = claimTask({ id: task.id, ttl: "10m" }, { env: g.env, now: now + 1000 });
	const doneNow = now + 2000;
	const done = completeTask(task.id, claimed.token, { summary: "ok" }, { env: g.env, now: doneNow });
	assert.equal(done.ok, true);
	const rows = outboxRows(g.env);
	assert.equal(rows.length, 1);
	const row = rows[0];

	// notify.queued 已写 waiting（source mailbox，deadline=outbox.deadline）
	let entries = readWaitingEntriesForSession(null, "sess-retry", { env: g.env, now: doneNow });
	assert.equal(entries.length, 1);
	assert.equal(entries[0].source, "mailbox");
	assert.equal(entries[0].ref, row.message_id);
	assert.equal(entries[0].deadline, row.deadline);

	// 目标离线：重试一拍 ⇒ 排队成功
	mb.setOffline(true);
	const res = pumpOnce({ env: g.env, now: doneNow + 15_000 });
	assert.equal(res.ok, true);
	assert.equal(res.outbox.deferred, 1);
	assert.equal(res.outbox.sent, 0, "queued success must not count as sent");

	// outbox 行封存（保留审计），不删行
	const sealed = outboxRows(g.env);
	assert.equal(sealed.length, 1, "queued success must seal outbox row, not delete it");
	assert.equal(sealed[0].message_id, row.message_id);
	assert.equal(sealed[0].next_retry_at, NOTIFY_OUTBOX_SEALED_AT);
	assert.equal(sealed[0].last_error, "sealed:deferred");
	assert.equal(sealed[0].attempts, 2);

	const events = eventsOf(g.env, task.id);
	assert.equal(events.filter((e) => e.event === "notify.deferred").length, 1);
	assert.equal(events.filter((e) => e.event === "notify.sent").length, 0, "queued must not be recorded as notify.sent");
	const deferred = events.find((e) => e.event === "notify.deferred");
	assert.equal(deferred.detail.retried, true);
	assert.equal(deferred.detail.offline, true);
	assert.equal(deferred.detail.target, "session:sess-retry");
	assert.equal(deferred.detail.deadline, row.deadline);

	// 同一 message id 落单个 pending 文件；outbox 行 deadline 仍 30min，waiting deadline=retryNow+7d
	const retryNow = doneNow + 15_000;
	assert.equal(sealed[0].deadline, row.deadline, "sealed outbox row keeps its 30min deadline");
	const pending = mb.pendingFiles("sess-retry");
	assert.equal(pending.length, 1);
	const pendingDoc = JSON.parse(fs.readFileSync(path.join(g.env.PI_MAILBOX_DIR, "pending", "sess-retry", pending[0]), "utf8"));
	assert.equal(pendingDoc.id, row.message_id);
	entries = readWaitingEntriesForSession(null, "sess-retry", { env: g.env, now: retryNow });
	assert.equal(entries.length, 1);
	assert.equal(entries[0].deadline, new Date(retryNow + MAILBOX_PENDING_GC_MS).toISOString());
	assert.equal(entries[0].since, new Date(retryNow).toISOString());

	// 封存后不再被选中：后续拍不重复排队/不双投
	const sendsBefore = mb.sends().length;
	const res2 = pumpOnce({ env: g.env, now: doneNow + 40 * MIN });
	assert.equal(res2.ok, true);
	assert.equal(mb.sends().length, sendsBefore, "sealed row must not be retried");
	assert.equal(mb.pendingFiles("sess-retry").length, 1, "same id keeps a single pending file");
});

test("Q2 阴控：到期不得删行丢 session 目标（deadline 最终排队成功 ⇒ deferred+封存）；未 queued 失败 ⇒ expired 但行封存保留", (t) => {
	// 场景 1：deadline 到点仍可离线排队 ⇒ 不得走旧「删行丢件」路径
	const g1 = tempBoard();
	t.after(() => g1.cleanup());
	const mb1 = writeFakeMailbox(g1, { sendExit: 4, sendStderr: "io" });
	const task1 = createTask({ title: "deadline queue", cwd: g1.cwd, notifySession: "sess-dl" }, { env: g1.env, now: T0 }).task;
	const c1 = claimTask({ id: task1.id, ttl: "10m" }, { env: g1.env, now: T0 + 1000 });
	assert.equal(completeTask(task1.id, c1.token, { summary: "ok" }, { env: g1.env, now: T0 + 2000 }).ok, true);
	const row1 = outboxRows(g1.env)[0];
	mb1.setOffline(true);
	const res1 = pumpOnce({ env: g1.env, now: T0 + 2000 + NOTIFY_OUTBOX_DEADLINE_MS + 1 });
	assert.equal(res1.ok, true);
	assert.equal(res1.outbox.deferred, 1);
	assert.equal(res1.outbox.expired, 0);
	const kept1 = outboxRows(g1.env);
	assert.equal(kept1.length, 1, "session target row must be sealed, not deleted at deadline");
	assert.equal(kept1[0].message_id, row1.message_id);
	assert.equal(kept1[0].next_retry_at, NOTIFY_OUTBOX_SEALED_AT);
	assert.equal(kept1[0].last_error, "sealed:deferred");
	const ev1 = eventsOf(g1.env, task1.id);
	assert.equal(ev1.filter((e) => e.event === "notify.deferred").length, 1);
	assert.equal(ev1.filter((e) => e.event === "notify.expired").length, 0);
	assert.equal(mb1.pendingFiles("sess-dl").length, 1, "message must survive into pending");

	// 场景 2：session 目标到 deadline 仍未 queued（mailbox 不可用）⇒ expired，但行封存保留审计、撤 waiting
	const g2 = tempBoard();
	t.after(() => g2.cleanup());
	isolatedAutoRoot(g2, "sess-dl2");
	writeFakeMailbox(g2, { sendExit: 4, sendStderr: "io" });
	const task2 = createTask({ title: "deadline unqueued", cwd: g2.cwd, notifySession: "sess-dl2" }, { env: g2.env, now: T0 }).task;
	const c2 = claimTask({ id: task2.id, ttl: "10m" }, { env: g2.env, now: T0 + 1000 });
	assert.equal(completeTask(task2.id, c2.token, { summary: "ok" }, { env: g2.env, now: T0 + 2000 }).ok, true);
	assert.equal(readWaitingEntriesForSession(null, "sess-dl2", { env: g2.env, now: T0 + 2000 }).length, 1);
	const res2 = pumpOnce({ env: g2.env, now: T0 + 2000 + NOTIFY_OUTBOX_DEADLINE_MS + 1 });
	assert.equal(res2.ok, true);
	assert.equal(res2.outbox.expired, 1);
	const kept2 = outboxRows(g2.env);
	assert.equal(kept2.length, 1, "unqueued session target row is sealed for audit, not deleted");
	assert.equal(kept2[0].next_retry_at, NOTIFY_OUTBOX_SEALED_AT);
	assert.match(kept2[0].last_error, /^sealed:expired:/);
	const ev2 = eventsOf(g2.env, task2.id);
	assert.equal(ev2.filter((e) => e.event === "notify.expired").length, 1);
	assert.equal(ev2.filter((e) => e.event === "notify.deferred").length, 0);
	assert.equal(readWaitingEntriesForSession(null, "sess-dl2", { env: g2.env, now: T0 + 2000 }).length, 0, "expired removes waiting");
});

test("Q2 阴控：notify.sent（outbox 重试在线成功）必须撤 waiting；成功后不再有 mailbox waiting", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	isolatedAutoRoot(g, "sess-sent");
	const mb = writeFakeMailbox(g, { sendExit: 4, sendStderr: "io" });
	const task = createTask({ title: "sent removes waiting", cwd: g.cwd, notifySession: "sess-sent" }, { env: g.env, now: T0 }).task;
	const c = claimTask({ id: task.id, ttl: "10m" }, { env: g.env, now: T0 + 1000 });
	const doneNow = T0 + 2000;
	assert.equal(completeTask(task.id, c.token, { summary: "ok" }, { env: g.env, now: doneNow }).ok, true);
	assert.equal(readWaitingEntriesForSession(null, "sess-sent", { env: g.env, now: doneNow }).length, 1, "queued/failed writes waiting");
	// 目标恢复在线（普通成功，无 queued 回执）⇒ notify.sent 且撤 waiting
	mb.setSendExit(0);
	const res = pumpOnce({ env: g.env, now: doneNow + 15_000 });
	assert.equal(res.ok, true);
	assert.equal(res.outbox.sent, 1);
	assert.equal(outboxRows(g.env).length, 0);
	const sent = eventsOf(g.env, task.id).filter((e) => e.event === "notify.sent" && e.detail?.retried === true);
	assert.equal(sent.length, 1);
	assert.equal(readWaitingEntriesForSession(null, "sess-sent", { env: g.env, now: doneNow + 15_000 }).length, 0, "notify.sent must remove waiting");
	const desc = describeSession({ pid: process.pid, sessionId: "sess-sent", env: g.env, now: doneNow + 15_000 });
	assert.equal(desc.waiting, false);
});

test("Q2 正控：heartbeat 续 lease 延长 outbox deadline，但不动已入 pending 的 mailbox waiting（仍 queuedAt+7d）", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	isolatedAutoRoot(g, "sess-hb");
	const mb = writeFakeMailbox(g, { sendExit: 4, sendStderr: "io" });
	const task = createTask({ title: "lease sync", cwd: g.cwd, notifySession: "sess-hb" }, { env: g.env, now: T0 }).task;
	const c1 = claimTask({ id: task.id, ttl: "10m" }, { env: g.env, now: T0 + 1000 });
	const failed = failTask(task.id, c1.token, { error: "boom" }, { env: g.env, now: T0 + 2000 });
	assert.equal(failed.ok, true);
	const row = outboxRows(g.env)[0];
	const oldDeadline = row.deadline;
	// 主路径失败（尚未入 pending）：waiting 保持 outbox.deadline
	const beforeEntries = readWaitingEntriesForSession(null, "sess-hb", { env: g.env, now: T0 + 2000 });
	assert.equal(beforeEntries.length, 1);
	assert.equal(beforeEntries[0].deadline, oldDeadline);

	// 重开并重新 claim（活 lease 与未结 outbox 行并存）；目标离线时重试转排队成功（waiting 变成 queuedAt+7d）
	const reopened = reopenTask(task.id, "retry", { env: g.env, now: T0 + 3000 });
	assert.equal(reopened.ok, true);
	const c2 = claimTask({ id: task.id, ttl: "10m" }, { env: g.env, now: T0 + 4000 });
	assert.equal(c2.ok, true);
	mb.setOffline(true);
	const retryNow = T0 + 2000 + 15_000;
	const res = pumpOnce({ env: g.env, now: retryNow });
	assert.equal(res.ok, true);
	assert.equal(res.outbox.deferred, 1);
	const pendingDeadline = new Date(retryNow + MAILBOX_PENDING_GC_MS).toISOString();
	const queuedEntries = readWaitingEntriesForSession(null, "sess-hb", { env: g.env, now: retryNow });
	const queuedMailbox = queuedEntries.find((e) => e.source === "mailbox" && e.ref === row.message_id);
	assert.equal(queuedMailbox?.deadline, pendingDeadline, "queued pending waiting deadline = queuedAt+7d");

	// heartbeat 延长 lease 1h（lease deadline < 7d）：outbox 行 deadline 跟着 lease 走，mailbox waiting 仍 7d 不被缩短
	const hbNow = retryNow + 1000;
	const hb = heartbeatTask(task.id, c2.token, { env: g.env, ttl: "1h", now: hbNow });
	assert.equal(hb.ok, true);
	assert.ok(Date.parse(hb.expiresAt) > Date.parse(oldDeadline), "lease deadline must exceed old outbox deadline");
	assert.ok(Date.parse(hb.expiresAt) < Date.parse(pendingDeadline), "lease deadline is shorter than the 7d pending window");
	const after = outboxRows(g.env)[0];
	assert.equal(after.deadline, hb.expiresAt, "outbox deadline follows lease expiry");
	const entries = readWaitingEntriesForSession(process.pid, "sess-hb", { env: g.env, now: hbNow });
	const mailboxEntry = entries.find((e) => e.source === "mailbox" && e.ref === row.message_id);
	assert.ok(mailboxEntry, "mailbox waiting entry exists");
	assert.equal(mailboxEntry.deadline, pendingDeadline, "heartbeat must not shorten the 7d mailbox waiting");
	const taskEntry = entries.find((e) => e.source === "taskboard" && e.ref === task.id);
	assert.equal(taskEntry?.deadline, hb.expiresAt);
});

test("Q2 正控：复用投递 sendReuseDispatch 默认带 --queue-if-offline 且 queued 回执映射 {queued:true,offline:true}", () => {
	const calls = [];
	const r = sendReuseDispatch({
		env: {},
		sessionId: "sess-reuse",
		taskId: "T1",
		attempt: 1,
		reservationToken: "abcdef1234567890",
		brief: "hello",
		runFn: (_bin, args) => {
			calls.push(args);
			return {
				status: 0,
				stdout: "queued id=taskboard:dispatch:T1:1:abcdef12 session=sess-reuse file=/tmp/p.json\n",
				stderr: "",
			};
		},
	});
	assert.equal(r.ok, true);
	assert.equal(r.id, "taskboard:dispatch:T1:1:abcdef12");
	assert.equal(r.queued, true);
	assert.equal(r.offline, true);
	assert.equal(r.queuedFile, "/tmp/p.json");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].includes("--queue-if-offline"), true, "reuse dispatch must pass --queue-if-offline");
	assert.equal(argValue(calls[0], "--session-id"), "sess-reuse");
});
