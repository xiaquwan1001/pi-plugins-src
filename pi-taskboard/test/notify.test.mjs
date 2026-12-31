import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { argValue, cli, followUpText, deadPid, tempBoard, writeFakeMailbox } from "./helpers.mjs";
import { claimTask, completeTask, createTask, reapExpired, showTask } from "../src/core.mjs";
import { parseNotifyInput, sendTaskNotification } from "../src/mailbox.mjs";

function eventsOf(env, id) {
	return showTask(id, { env }).events;
}

test("notify: done sends mailbox-send with id/pin/steer and records notify.sent", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const created = cli(g.env, ["create", "notified", "--cwd", g.cwd, "--notify-session", "sess-abc", "--json"]);
	assert.equal(created.code, 0);
	const id = created.json.task.id;
	assert.equal(created.json.task.notify_session, "sess-abc");
	const claimed = cli(g.env, ["claim", "--cwd", g.cwd, "--session-id", "worker-abc", "--json"]);
	assert.equal(claimed.code, 0);
	const done = cli(g.env, ["done", id, "--token", claimed.json.token, "--summary", "all green", "--json"]);
	assert.equal(done.code, 0);
	assert.equal(done.json.task.state, "done");

	const sends = mb.sends();
	assert.equal(sends.length, 1);
	const args = sends[0];
	assert.equal(argValue(args, "--session-id"), "sess-abc");
	assert.equal(argValue(args, "--id"), `taskboard:${id}:1:done:v${done.json.task.version}`);
	assert.ok(args.includes("--pin"), "must pass --pin");
	assert.equal(args.includes("--follow-up"), false, "completion notices must not wait behind the current turn");
	const text = followUpText(args);
	assert.equal(text, "【pi:taskboard】 goal“notified” done · pi --session worker-abc");

	const notifyEvents = eventsOf(g.env, id).filter((e) => e.event.startsWith("notify."));
	assert.equal(notifyEvents.length, 1);
	assert.equal(notifyEvents[0].event, "notify.sent");
	assert.equal(notifyEvents[0].detail.id, `taskboard:${id}:1:done:v${done.json.task.version}`);
	assert.equal(notifyEvents[0].detail.target, "session:sess-abc");
	// show 文本也暴露订阅目标
	const shown = cli(g.env, ["show", id]);
	assert.match(shown.stdout, /notify: session=sess-abc/);
});

test("notify: label target uses --to; gate fail/block/cancel produce failed/blocked/cancelled ids", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);

	// done --gate fail ⇒ 任务 failed，事件 failed
	const a = cli(g.env, ["create", "gate fail", "--cwd", g.cwd, "--notify-label", "lane:L1", "--json"]).json.task;
	const c1 = cli(g.env, ["claim", a.id, "--json"]).json;
	const failed = cli(g.env, ["done", a.id, "--token", c1.token, "--gate", "fail", "--summary", "tests red", "--json"]);
	assert.equal(failed.code, 0);
	assert.equal(failed.json.task.state, "failed");
	assert.equal(argValue(mb.sends()[0], "--to"), "lane:L1");
	assert.equal(argValue(mb.sends()[0], "--id"), `taskboard:${a.id}:1:failed:v${failed.json.task.version}`);
	assert.equal(mb.sends()[0].includes("--pin"), true);

	// block
	const b = cli(g.env, ["create", "blocked one", "--cwd", g.cwd, "--notify-label", "lane:L1", "--json"]).json.task;
	const c2 = cli(g.env, ["claim", b.id, "--json"]).json;
	const blocked = cli(g.env, ["block", b.id, "--token", c2.token, "--needs", "human approval", "--json"]);
	assert.equal(blocked.code, 0);
	const blockSend = mb.sends()[1];
	assert.equal(argValue(blockSend, "--to"), "lane:L1");
	assert.equal(argValue(blockSend, "--id"), `taskboard:${b.id}:1:blocked:v${blocked.json.task.version}`);
	assert.equal(followUpText(blockSend), `【pi:taskboard】 goal“blocked one” blocking · taskboard show ${b.id}`);

	// cancel（创建者 owner）
	const c = cli(g.env, ["create", "cancel me", "--cwd", g.cwd, "--notify-label", "lane:L1", "--json"]).json.task;
	const cancelled = cli(g.env, ["cancel", c.id, "--owner", c.created_by, "--json"]);
	assert.equal(cancelled.code, 0);
	assert.equal(cancelled.json.task.state, "cancelled");
	assert.equal(argValue(mb.sends()[2], "--id"), `taskboard:${c.id}:0:cancelled:v${cancelled.json.task.version}`);
});

test("notify: failure is fail-soft (event only, board state unchanged, no retry)", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g, { sendExit: 3, sendStderr: "no such session" });
	const a = cli(g.env, ["create", "fail-soft", "--cwd", g.cwd, "--notify-session", "sess-gone", "--json"]).json.task;
	const c = cli(g.env, ["claim", a.id, "--json"]).json;
	const done = cli(g.env, ["done", a.id, "--token", c.token, "--summary", "still done", "--json"]);
	assert.equal(done.code, 0, "notification failure must not flip board result/exit code");
	assert.equal(done.json.task.state, "done");
	assert.equal(mb.sends().length, 1, "must not retry mailbox-send");
	const failedEvents = eventsOf(g.env, a.id).filter((e) => e.event === "notify.failed");
	assert.equal(failedEvents.length, 1);
	assert.equal(failedEvents[0].detail.exitCode, 3);
	assert.equal(failedEvents[0].detail.reason, "mailbox-failed");
	assert.match(failedEvents[0].detail.message, /no such session/);
});

test("notify: missing mailbox-send binary also fails soft with notify.failed", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	g.env.PI_TASKBOARD_MAILBOX_BIN = `${g.dir}/no-such-mailbox-send`;
	const a = cli(g.env, ["create", "missing-bin", "--cwd", g.cwd, "--notify-session", "sess-1", "--json"]).json.task;
	const c = cli(g.env, ["claim", a.id, "--json"]).json;
	const done = cli(g.env, ["done", a.id, "--token", c.token, "--summary", "ok", "--json"]);
	assert.equal(done.code, 0);
	assert.equal(done.json.task.state, "done");
	const failedEvents = eventsOf(g.env, a.id).filter((e) => e.event === "notify.failed");
	assert.equal(failedEvents.length, 1);
	assert.equal(failedEvents[0].detail.reason, "mailbox-missing");
});

test("notify: unknown failure reason falls back to mailbox-failed", () => {
	let called = 0;
	const result = sendTaskNotification({
		env: {}, taskId: "t", attempt: 1, event: "done", version: 1, label: "",
		runFn: () => {
			called += 1;
			return { status: 0, stdout: "", stderr: "" };
		},
	});
	assert.equal(result.ok, false);
	assert.equal(result.reason, "mailbox-failed");
	assert.equal(called, 0, "invalid event must not invoke CLI");
});

test("notify: no target means no mailbox-send call; terminal records delivery-unbound degradation", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const a = cli(g.env, ["create", "quiet", "--cwd", g.cwd, "--json"]).json.task;
	assert.equal(a.notify_session, null);
	assert.equal(a.notify_delivery, "delivery-unbound");
	const c = cli(g.env, ["claim", a.id, "--json"]).json;
	const done = cli(g.env, ["done", a.id, "--token", c.token, "--summary", "ok", "--json"]);
	assert.equal(done.code, 0);
	assert.equal(mb.calls().length, 0, "no notify target ⇒ mailbox-send must not be invoked");
	const notices = eventsOf(g.env, a.id).filter((e) => e.event.startsWith("notify."));
	assert.deepEqual(notices.map((e) => e.event), ["notify.unbound"]);
	assert.equal(notices[0].detail.reason, "delivery-unbound");
	assert.equal(notices[0].detail.cause, "no-session");
});

test("notify: 20-character goal instead of result summary; no session falls back to task id", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const long = "x".repeat(500);
	const a = cli(g.env, ["create", long.slice(0, 100), "--cwd", g.cwd, "--notify-session", "sess-long", "--json"]).json.task;
	const c = cli(g.env, ["claim", a.id, "--json"]).json;
	const done = cli(g.env, ["done", a.id, "--token", c.token, "--summary", long, "--json"]);
	assert.equal(done.code, 0);
	const text = followUpText(mb.sends()[0]);
	assert.equal(text, `【pi:taskboard】 goal“${"x".repeat(20)}…” done · taskboard show ${a.id}`);
	assert.equal(parseNotifyInput({ notifyLabel: "LANE:L1" }).label, "LANE:L1");
	assert.match(parseNotifyInput({ notifyLabel: "Bad Label!" }).error, /label/);
});

test("notify: override flags on terminal ops; invalid notify input rejected before state change", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const a = cli(g.env, ["create", "override", "--cwd", g.cwd, "--json"]).json.task;
	const c = cli(g.env, ["claim", a.id, "--json"]).json;
	// 非法 label：exit 2 且不改任务状态
	const bad = cli(g.env, ["done", a.id, "--token", c.token, "--notify-label", "Bad Label!", "--json"]);
	assert.equal(bad.code, 2);
	assert.equal(bad.json.reason, "invalid-notify");
	assert.equal(cli(g.env, ["show", a.id, "--json"]).json.task.state, "doing");
	assert.equal(cli(g.env, ["create", "bad", "--cwd", g.cwd, "--notify-label", "nope", "--json"]).code, 2);

	const done = cli(g.env, ["done", a.id, "--token", c.token, "--summary", "ok", "--notify-label", "ROLE:ReV", "--json"]);
	assert.equal(done.code, 0);
	assert.equal(argValue(mb.sends()[0], "--to"), "ROLE:ReV");
	assert.equal(argValue(mb.sends()[0], "--id"), `taskboard:${a.id}:1:done:v${done.json.task.version}`);
});

test("notify: idempotent done replay does not resend; reap-to-blocked notifies blocked", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const a = createTask({ title: "replay", cwd: g.cwd, notifySession: "sess-r" }, { env: g.env, now: 1000 }).task;
	const c1 = claimTask({ id: a.id }, { env: g.env, now: 2000 });
	const d1 = completeTask(a.id, c1.token, { summary: "ok" }, { env: g.env, now: 3000 });
	assert.equal(d1.ok, true);
	const d2 = completeTask(a.id, c1.token, { summary: "ok" }, { env: g.env, now: 4000 });
	assert.equal(d2.ok, true);
	assert.equal(d2.idempotent_replay, true);
	assert.equal(mb.sends().length, 1, "replay must not re-send notification");

	const b = createTask({ title: "exhaust", cwd: g.cwd, maxAttempts: 1, notifyLabel: "lane:L1" }, { env: g.env, now: 1000 }).task;
	const c2 = claimTask({ id: b.id, pid: deadPid(), ttl: "1s" }, { env: g.env, now: 2000 });
	assert.equal(c2.ok, true);
	const reaped = reapExpired({ env: g.env, now: 4000 });
	assert.equal(reaped.reaped.length, 1);
	const after = showTask(b.id, { env: g.env }).task;
	assert.equal(after.state, "blocked");
	const blockSend = mb.sends()[1];
	assert.equal(argValue(blockSend, "--to"), "lane:L1");
	assert.equal(argValue(blockSend, "--id"), `taskboard:${b.id}:1:blocked:v${after.version}`);
	assert.equal(followUpText(blockSend), `【pi:taskboard】 goal“exhaust” blocking · taskboard show ${b.id}`);
	const notifyEvents = eventsOf(g.env, b.id).filter((e) => e.event === "notify.sent");
	assert.equal(notifyEvents.length, 1);
});

test("notify: CLI --notify flags work for fail", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const a = cli(g.env, ["create", "fail override", "--cwd", g.cwd, "--json"]).json.task;
	const c = cli(g.env, ["claim", a.id, "--json"]).json;
	const fail = cli(g.env, ["fail", a.id, "--token", c.token, "--error", "boom", "--notify-session", "sess-f", "--json"]);
	assert.equal(fail.code, 0);
	assert.equal(argValue(mb.sends()[0], "--session-id"), "sess-f");
	assert.equal(argValue(mb.sends()[0], "--id"), `taskboard:${a.id}:1:failed:v${fail.json.task.version}`);
	// fs 至少可读到 notice 文件不相关；这里仅确认 fake log 存在且一行
	assert.equal(fs.existsSync(mb.log), true);
	assert.equal(followUpText(mb.sends()[0]).length > 0, true);
});

test("notify: same attempt after retry produces a new versioned id", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const a = cli(g.env, ["create", "retry de-dupe", "--cwd", g.cwd, "--notify-session", "sess-retry", "--json"]).json.task;
	const c1 = cli(g.env, ["claim", a.id, "--json"]).json;
	const f1 = cli(g.env, ["fail", a.id, "--token", c1.token, "--error", "first boom", "--json"]);
	assert.equal(f1.code, 0);
	const retry = cli(g.env, ["retry", a.id, "--json"]);
	assert.equal(retry.code, 0);
	const c2 = cli(g.env, ["claim", a.id, "--json"]).json;
	assert.equal(c2.attempt, 1, "retry resets attempt back to 1");
	const f2 = cli(g.env, ["fail", a.id, "--token", c2.token, "--error", "second boom", "--json"]);
	assert.equal(f2.code, 0);
	assert.equal(f2.json.task.attempt, 1, "same attempt number as the first failure");
	assert.notEqual(f2.json.task.version, f1.json.task.version, "write version must advance across retry");
	const sends = mb.sends();
	assert.equal(sends.length, 2);
	const id1 = argValue(sends[0], "--id");
	const id2 = argValue(sends[1], "--id");
	assert.equal(id1, `taskboard:${a.id}:1:failed:v${f1.json.task.version}`);
	assert.equal(id2, `taskboard:${a.id}:1:failed:v${f2.json.task.version}`);
	assert.notEqual(id1, id2, "same attempt but new version must not collide");
});

test("notify: sendTaskNotification maps pi-notify-core failure vocab to existing tokens", () => {
	const base = { env: {}, taskId: "t", attempt: 1, version: 1, title: "hi", event: "done", session: "sess-1" };
	const timeout = sendTaskNotification({
		...base,
		runFn: () => ({ signal: "SIGTERM", stdout: "", stderr: "" }),
	});
	assert.equal(timeout.ok, false);
	assert.equal(timeout.reason, "timeout");
	assert.deepEqual(timeout.target, { kind: "session", value: "sess-1" });
	assert.equal(timeout.text, "【pi:taskboard】 goal“hi” done · taskboard show t");

	const failed = sendTaskNotification({
		...base,
		runFn: () => {
			throw new Error("boom");
		},
	});
	assert.equal(failed.ok, false);
	assert.equal(failed.reason, "mailbox-failed");
	assert.match(failed.message, /boom/);
	assert.deepEqual(failed.target, { kind: "session", value: "sess-1" });
});
