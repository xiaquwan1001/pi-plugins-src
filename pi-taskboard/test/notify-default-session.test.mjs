import assert from "node:assert/strict";
import test from "node:test";

import { claimTask, completeTask, createTask, showTask } from "../src/core.mjs";
import { argValue, cli, tempBoard, writeFakeMailbox } from "./helpers.mjs";

function eventsOf(env, id) {
	return showTask(id, { env }).events;
}

test("default notify target: env PI_SESSION_ID binds create without notify flags and done records notify.sent", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const env = { ...g.env, PI_SESSION_ID: "creator-session" };
	const created = cli(env, ["create", "auto bound", "--cwd", g.cwd, "--json"]);
	assert.equal(created.code, 0);
	const id = created.json.task.id;
	assert.equal(created.json.task.notify_session, "creator-session");
	assert.equal(created.json.task.notify_label, null);
	assert.equal(created.json.task.notify_delivery, undefined);

	const shown = cli(env, ["show", id, "--json"]);
	assert.equal(shown.code, 0);
	assert.equal(shown.json.task.notify_session, "creator-session");

	const claimed = cli({ ...g.env, PI_SESSION_ID: "worker-session" }, ["claim", "--cwd", g.cwd, "--json"]);
	assert.equal(claimed.code, 0);
	const done = cli(env, ["done", id, "--token", claimed.json.token, "--summary", "all green", "--json"]);
	assert.equal(done.code, 0);
	assert.equal(done.json.task.state, "done");
	const sends = mb.sends();
	assert.equal(sends.length, 1);
	assert.equal(argValue(sends[0], "--session-id"), "creator-session");
	const sent = eventsOf(env, id).filter((e) => e.event === "notify.sent");
	assert.equal(sent.length, 1);
	assert.equal(sent[0].detail.target, "session:creator-session");
});

test("default notify target: offline auto-bound session queues and records notify.deferred", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g, { offline: true });
	const env = { ...g.env, PI_SESSION_ID: "offline-creator" };
	const task = cli(env, ["create", "offline auto", "--cwd", g.cwd, "--json"]).json.task;
	assert.equal(task.notify_session, "offline-creator");
	const claimed = cli({ ...g.env, PI_SESSION_ID: "worker" }, ["claim", task.id, "--json"]);
	assert.equal(claimed.code, 0);
	const done = cli(env, ["done", task.id, "--token", claimed.json.token, "--summary", "queued", "--json"]);
	assert.equal(done.code, 0);
	assert.equal(done.json.task.state, "done");
	const deferred = eventsOf(env, task.id).filter((e) => e.event === "notify.deferred");
	assert.equal(deferred.length, 1);
	assert.equal(deferred[0].detail.target, "session:offline-creator");
	assert.equal(mb.pendingFiles("offline-creator").length, 1);
});

test("default notify target: explicit session overrides label and env default; label alone stays explicit", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const env = { ...g.env, PI_SESSION_ID: "env-creator" };

	const both = cli(env, ["create", "both targets", "--cwd", g.cwd, "--notify-session", "explicit-session", "--notify-label", "lane:L1", "--json"]).json.task;
	assert.equal(both.notify_session, "explicit-session");
	assert.equal(both.notify_label, "lane:L1");
	let claimed = cli(g.env, ["claim", both.id, "--json"]).json;
	assert.equal(cli(env, ["done", both.id, "--token", claimed.token, "--summary", "ok", "--json"]).code, 0);
	assert.equal(argValue(mb.sends()[0], "--session-id"), "explicit-session");
	assert.equal(mb.sends()[0].includes("--to"), false);

	const labelOnly = cli(env, ["create", "label wins", "--cwd", g.cwd, "--notify-label", "lane:L2", "--json"]).json.task;
	assert.equal(labelOnly.notify_session, null);
	assert.equal(labelOnly.notify_label, "lane:L2");
	claimed = cli(g.env, ["claim", labelOnly.id, "--json"]).json;
	assert.equal(cli(env, ["done", labelOnly.id, "--token", claimed.token, "--summary", "ok", "--json"]).code, 0);
	assert.equal(argValue(mb.sends()[1], "--to"), "lane:L2");
	assert.equal(mb.sends()[1].includes("--session-id"), false);
});

test("default notify target: core and extension-style caller sessionId bind without CLI flags", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	writeFakeMailbox(g);

	const ext = createTask({ title: "extension path", cwd: g.cwd, sessionId: "extension-session" }, { env: g.env, now: 1000 }).task;
	assert.equal(ext.notify_session, "extension-session");
	const c1 = claimTask({ id: ext.id }, { env: g.env, now: 2000 });
	const d1 = completeTask(ext.id, c1.token, { summary: "ok" }, { env: g.env, now: 3000 });
	assert.equal(d1.ok, true);
	assert.equal(eventsOf(g.env, ext.id).filter((e) => e.event === "notify.sent").length, 1);

	const coreEnv = createTask({ title: "core env path", cwd: g.cwd }, { env: { ...g.env, PI_SESSION_ID: "core-env-session" }, now: 1000 }).task;
	assert.equal(coreEnv.notify_session, "core-env-session");
	const c2 = claimTask({ id: coreEnv.id }, { env: g.env, now: 2000 });
	const d2 = completeTask(coreEnv.id, c2.token, { summary: "ok" }, { env: g.env, now: 3000 });
	assert.equal(d2.ok, true);
	assert.equal(eventsOf(g.env, coreEnv.id).filter((e) => e.event === "notify.sent").length, 1);
});

test("default notify target: headless worker PI_SESSION_ID never becomes a parent target", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const workerEnv = {
		...g.env,
		PI_TASKBOARD_WORKER: "1",
		PI_TASKBOARD_TASK_ID: "t-parent",
		PI_TASKBOARD_RUN_ID: "worker-session",
		PI_SESSION_ID: "worker-session",
	};
	const created = cli(workerEnv, ["create", "worker created", "--cwd", g.cwd, "--json"]);
	assert.equal(created.code, 0);
	const task = created.json.task;
	assert.equal(task.notify_session, null);
	assert.equal(task.notify_label, null);
	assert.equal(task.notify_delivery, "delivery-unbound");
	assert.equal(task.notify_unbound_reason, "worker-context");

	const claimed = cli(g.env, ["claim", task.id, "--json"]).json;
	const done = cli(workerEnv, ["done", task.id, "--token", claimed.token, "--summary", "ok", "--json"]);
	assert.equal(done.code, 0);
	assert.equal(done.json.task.state, "done");
	assert.equal(mb.sends().length, 0);
	const unbound = eventsOf(workerEnv, task.id).filter((e) => e.event === "notify.unbound");
	assert.equal(unbound.length, 1);
	assert.equal(unbound[0].detail.reason, "delivery-unbound");
	assert.equal(unbound[0].detail.cause, "worker-context");

	const coreWorker = createTask({ title: "worker core", cwd: g.cwd, sessionId: "worker-session" }, { env: workerEnv, now: 1000 }).task;
	assert.equal(coreWorker.notify_session, null);
	assert.equal(coreWorker.notify_delivery, "delivery-unbound");
	assert.equal(coreWorker.notify_unbound_reason, "worker-context");
});

test("default notify target: no trusted session creates/completes with queryable delivery-unbound", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const mb = writeFakeMailbox(g);
	const created = cli(g.env, ["create", "unbound task", "--cwd", g.cwd, "--json"], { cwd: g.cwd });
	assert.equal(created.code, 0);
	const task = created.json.task;
	assert.equal(task.notify_session, null);
	assert.equal(task.notify_label, null);
	assert.equal(task.notify_delivery, "delivery-unbound");
	assert.equal(task.notify_unbound_reason, "no-session");

	const claimed = cli(g.env, ["claim", task.id, "--json"]).json;
	const done = cli(g.env, ["done", task.id, "--token", claimed.token, "--summary", "still done", "--json"]);
	assert.equal(done.code, 0);
	assert.equal(done.json.task.state, "done");
	assert.equal(mb.calls().length, 0);

	const shown = cli(g.env, ["show", task.id, "--json"]);
	assert.equal(shown.json.task.notify_session, null);
	assert.equal(shown.json.task.notify_delivery, "delivery-unbound");
	assert.equal(shown.json.task.notify_unbound_reason, "no-session");
	const unbound = shown.json.events.filter((e) => e.event === "notify.unbound");
	assert.equal(unbound.length, 1);
	assert.equal(unbound[0].detail.reason, "delivery-unbound");
	assert.equal(unbound[0].detail.cause, "no-session");
	assert.equal(unbound[0].detail.event, "done");
	const text = cli(g.env, ["show", task.id]);
	assert.match(text.stdout, /notify: delivery-unbound \(no-session\)/);

	const inbox = cli(g.env, ["inbox", "--json"], { cwd: g.cwd });
	assert.equal(inbox.code, 0);
	assert.equal(inbox.json.items.length, 1);
	assert.equal(inbox.json.items[0].delivery, null);
	assert.equal(inbox.json.items[0].notifyDelivery, "delivery-unbound");
	assert.equal(inbox.json.items[0].notifyUnboundReason, "no-session");
});
