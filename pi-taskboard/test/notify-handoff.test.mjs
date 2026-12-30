import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { readWaitingEntriesForSession } from "pi-auto-core/waiting";
import { claimTask, completeTask, createTask, heartbeatTask, reapExpired, showTask } from "../src/core.mjs";
import { workspaceInbox } from "../src/core/inbox.mjs";
import { argValue, tempBoard, writeFakeMailbox } from "./helpers.mjs";

function fixture(t, offline = true) {
	const g = tempBoard();
	t.after(g.cleanup);
	const { env, cwd } = g;
	delete env.PI_MAILBOX_RESUME_IF_OFFLINE;
	env.PI_AUTO_AGENT_STATE = path.join(g.dir, "auto");
	const mailbox = writeFakeMailbox(g, { offline });
	const state = path.join(env.PI_CODING_AGENT_DIR, "state", "agent-handoff");
	fs.mkdirSync(state, { recursive: true });
	const start = Date.now();
	const at = ms => ({ env, now: start + ms });
	const handoff = (overrides = {}) => fs.appendFileSync(path.join(state, "audit.log"), JSON.stringify({
		event: "dispatch", provider: "hub", sessionId: "old", toSessionId: "replacement", cwd,
		ts: new Date(start + 200).toISOString(), oldStop: "local-abort-requested", ...overrides,
	}) + "\n");
	const create = (opts = {}, ms = 0) => createTask({ title: "test", cwd, originCwd: cwd, sessionId: "old", notifySession: "old", ...opts }, at(ms)).task.id;
	const claim = (id, ms = 300) => claimTask({ id, sessionId: "worker" }, at(ms)).token;
	const waiting = ms => readWaitingEntriesForSession(null, "old", at(ms)).filter(e => e.source === "taskboard");
	return { ...g, at, create, claim, handoff, mailbox, waiting };
}

test("a reaped attempt and a queued task completed by later claimants never reactivate a departed creator", async t => {
	const { env, cwd, dir, at, create, handoff, mailbox, waiting } = fixture(t);
	env.PI_MAILBOX_RESUME_IF_OFFLINE = "1"; // even a global opt-in cannot revive a revoked subscription
	const a = create({ cwd: dir }); // worker cwd is not the caller's workspace
	const b = create({ owner: "project-lead" });
	assert.ok(claimTask({ id: a, sessionId: "first", ttl: "1s" }, at(100)).ok);
	assert.equal(waiting(150).length, 1);
	handoff();
	assert.equal(reapExpired(at(1200)).reaped.length, 1);
	for (const [id, worker] of [[a, "second"], [b, "third"]]) {
		const { token, attempt } = claimTask({ id, sessionId: worker }, at(1300));
		assert.equal(attempt, id === a ? 2 : 1);
		assert.equal(waiting(1350).length, 0);
		const done = completeTask(id, token, { summary: "verified" }, at(1400));
		assert.equal(done.ok, true);
		assert.equal(done.notifications[0].skipped, true);
		assert.equal(completeTask(id, token, {}, at(1500)).idempotent_replay, true);
		const shown = showTask(id, at(1600));
		assert.equal(shown.task.report.session, worker);
		assert.equal(shown.task.notify_session, "old");
		const notices = shown.events.filter(e => e.event.startsWith("notify."));
		assert.deepEqual(notices.map(e => e.event), ["notify.skipped"]);
		const { detail } = notices[0];
		assert.equal(detail.id, `taskboard:${id}:${attempt}:done:v${done.task.version}`);
		assert.equal(detail.reason, "creator-handed-off");
		assert.equal(detail.target, "session:old");
		assert.equal(detail.departure.toSessionId, "replacement");
	}
	assert.deepEqual(mailbox.calls(), []);
	const inbox = await workspaceInbox({ cwd }, { env });
	assert.equal(inbox.pending, 2);
	for (const item of inbox.items) {
		assert.equal(item.delivery, "skipped");
		assert.ok((await workspaceInbox({ cwd, ack: item.receipt }, { env })).ok);
	}
});

test("TUI swap retires the old subscription even online, including heartbeat and reap-to-blocked", t => {
	const { at, create, claim, handoff, mailbox, waiting } = fixture(t, false);
	const id = create({ maxAttempts: 1 });
	const token = claim(id, 100);
	assert.equal(waiting(150).length, 1);
	handoff({ event: "swapped", provider: undefined, toSessionId: undefined, replacementSessionId: "new" });
	assert.ok(heartbeatTask(id, token, { ...at(300), ttl: "1s" }).ok);
	assert.equal(waiting(400).length, 0);
	const result = reapExpired(at(1500));
	assert.equal(result.reaped[0].state, "blocked");
	assert.equal(result.notifications[0].reason, "creator-handed-off");
	assert.deepEqual(mailbox.calls(), []);
});

test("offline is not a transfer: queue without auto-resume; preserve opt-in, pinned third parties and overrides", t => {
	const { env, at, create, claim, handoff, mailbox } = fixture(t);
	const complete = (id, input = {}) => completeTask(id, claim(id), { summary: "ok", ...input }, at(400));
	handoff({ event: "refuse", reason: "prompt-failed" });
	assert.equal(complete(create()).notifications[0].queued, true);
	assert.equal(env.PI_MAILBOX_RESUME_IF_OFFLINE, undefined);
	const early = create();
	handoff();
	assert.equal(complete(early, { notifySession: "supervisor" }).notifications[0].queued, true);
	assert.equal(complete(create({ sessionId: "other", owner: "old" })).notifications[0].queued, true);
	assert.equal(complete(create({}, 250)).notifications[0].queued, true); // a new subscription after resume
	env.PI_MAILBOX_RESUME_IF_OFFLINE = "1";
	assert.equal(complete(create({}, 250)).notifications[0].queued, true);
	assert.deepEqual(mailbox.sends().map(args => argValue(args, "--session-id")), ["old", "supervisor", "old", "old", "old"]);
	const lines = fs.readFileSync(mailbox.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
	assert.deepEqual(lines.map(r => r.resume), ["0", "1", "1", "0", "1"]);
});
