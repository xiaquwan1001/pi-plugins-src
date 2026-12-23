// Q2：session 目标通知/复用投递默认 `--queue-if-offline` + `notify.deferred` +
// waiting(source:"mailbox", ref=message id, deadline=queuedAt+7d) 写/撤；label 目标不可排队、失败只记 notify.failed。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { claimTask, completeTask, createTask, showTask } from "../src/core.mjs";
import { describeSession, readWaitingEntriesForSession } from "../../pi-auto-unified/pi-auto-core/index.mjs";
import { MAILBOX_PENDING_GC_MS, NOTIFY_OUTBOX_DEADLINE_MS } from "../src/core/notify.mjs";
import { sendNotificationMessage } from "../src/mailbox.mjs";
import { argValue, tempBoard, writeFakeMailbox } from "./helpers.mjs";

const T0 = 1_700_000_000_000;

function eventsOf(env, id) {
	return showTask(id, { env }).events;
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

test("Q2 正控/阴控：label 目标保持不可排队（无 --queue-if-offline、queued stdout 不映射、失败不写 waiting）", (t) => {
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
	assert.equal(eventsOf(g.env, task.id).filter((e) => e.event === "notify.queued").length, 0);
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
