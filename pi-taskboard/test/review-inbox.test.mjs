import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { claimTask, completeTask, createTask, dispatchTasks, listResources, openDb, progressTask, reapExpired, reopenTask, reviewTask, showTask } from "../src/core.mjs";
import { workspaceInbox } from "../src/core/inbox.mjs";
import { argValue, cli, tempBoard, writeFakeMailbox } from "./helpers.mjs";

function fixture(t) {
	const g = tempBoard();
	t.after(g.cleanup);
	const { env, cwd } = g;
	const target = path.join(g.dir, "worker");
	fs.mkdirSync(target);
	const at = now => ({ env, now });
	const create = extra => createTask({ cwd: target, originCwd: cwd, title: "check", locks: ["repo"], ...extra }, at(10)).task.id;
	const inbox = (args = {}) => workspaceInbox({ cwd, ...args }, { env });
	return { env, cwd, target, at, create, inbox, fake: writeFakeMailbox(g) };
}

test("freeze notifies once, ack keeps locks, and both review and another freeze invalidate old receipts", async t => {
	const { env, cwd, target, at, create, inbox, fake } = fixture(t);
	fake.setOffline(true);
	const id = create({ notifySession: "parent" });
	const first = claimTask({ id, sessionId: "writer", pid: null, ttl: "1s" }, at(100));
	assert.ok(progressTask(id, first.token, { percent: 30, note: "working" }, at(200)).ok);
	assert.equal(completeTask(id, first.token, { summary: "late" }, at(1200)).reason, "review-required");
	assert.deepEqual(reapExpired(at(1201)).reaped, []);
	const before = showTask(id, at(1201));
	const { eventId } = before.task.review;
	const result = cli(env, ["inbox", "--json"], { cwd });
	assert.equal(result.json.pending, 1);
	assert.equal(result.stdout.includes(first.token), false);
	const [row] = result.json.items;
	assert.equal(row.state, "review-required");
	assert.equal(row.reviewEventId, eventId);
	assert.equal(row.summary, `review event ${eventId}: expired`);
	assert.equal(row.delivery, "queued");
	assert.equal(row.session, "writer");
	assert.match(row.receipt, /^task-[a-f0-9]{24}$/);
	assert.match(cli(env, ["inbox"], { cwd }).stdout, /ack 仅确认已读，不解锁/);
	const [send] = fake.sends();
	assert.equal(argValue(send, "--session-id"), "parent");
	assert.equal(argValue(send, "--id"), `taskboard:${id}:1:review-required:v${before.task.version}`);
	assert.ok(send.at(-1).includes(`review-required (event ${eventId}) · taskboard show ${id}`));
	assert.equal((await inbox({ cwd: target, ack: row.receipt })).reason, "stale-receipt");
	assert.equal(cli(env, ["ack", row.receipt], { cwd }).code, 0);
	assert.equal((await inbox({ ack: row.receipt })).idempotent_replay, true);
	assert.equal((await inbox()).pending, 0);
	assert.equal((await inbox({ all: true })).items[0].acked, true);
	assert.deepEqual(showTask(id, at(1201)), before);
	assert.equal(listResources(at(1201)).resources[0].holders.length, 1);
	assert.equal(reviewTask(id, { eventId, actor: "operator", evidence: "runner exited" }, at(1300)).ok, true);
	const [blocked] = (await inbox()).items;
	assert.equal(blocked.state, "blocked");
	assert.ok(blocked.receipt && blocked.receipt !== row.receipt);
	assert.equal(blocked.delivery, null);
	assert.equal((await inbox({ ack: row.receipt })).reason, "stale-receipt");
	assert.equal(fake.sends().length, 1);

	assert.ok(reopenTask(id, "retry", at(1400)).ok);
	const second = claimTask({ id, pid: null, ttl: "1s" }, at(1500));
	assert.equal(second.attempt, first.attempt);
	fake.setOffline(false);
	const next = reapExpired(at(2500)).reaped[0];
	assert.equal(fake.sends().length, 2);
	assert.notEqual(argValue(fake.sends()[1], "--id"), argValue(send, "--id"));
	// A delayed audit from the first generation must not replace the second delivery.
	const db = openDb({ env });
	try {
		db.exec("INSERT INTO events(ts,board,task_id,event,attempt,detail) SELECT ts,board,task_id,event,attempt,detail FROM events WHERE event='notify.deferred'");
	} finally { db.close(); }
	const again = await inbox();
	assert.equal(again.pending, 1);
	assert.equal(again.items[0].delivery, "sent");
	assert.equal(again.items[0].reviewEventId, next.eventId);
	for (const ack of [row.receipt, blocked.receipt]) {
		assert.notEqual(again.items[0].receipt, ack);
		assert.equal((await inbox({ ack })).reason, "stale-receipt");
	}
});

test("a frozen group gets one label notification; failure does not retry or unfreeze", async t => {
	const { create, at, inbox, fake } = fixture(t);
	fake.setSendExit(3);
	const id = create({ members: [{ id: "a" }, { id: "b" }], notifyLabel: "lane:L1" });
	for (const member of ["a", "b"]) assert.ok(claimTask({ id, member, ttl: "1s" }, at(100)).ok);
	const result = reapExpired(at(1100));
	assert.equal(result.reaped.length, 1);
	assert.equal(result.notifications[0].ok, false);
	assert.deepEqual(reapExpired(at(1101)).reaped, []);
	assert.equal(showTask(id, at(1102)).task.review.writers.length, 2);
	assert.equal((await inbox()).items[0].delivery, "failed");
	assert.equal(fake.sends().length, 1);
	assert.equal(argValue(fake.sends()[0], "--to"), "lane:L1");
});

test("late spawn enters the same review path without a second notification on reap", async t => {
	const { create, at, inbox, fake, target, env } = fixture(t);
	const id = create({ notifySession: "origin" });
	let now = 1000;
	await dispatchTasks({ cwd: target, transport: "subagent" }, {
		env, clock: () => now,
		executeTool: async () => { now += 400000; return { details: { runIds: ["late"] } }; },
	});
	assert.equal(showTask(id, at(now)).task.state, "review-required");
	assert.deepEqual(reapExpired(at(now)).reaped, []);
	assert.equal(fake.sends().length, 1);
	assert.equal((await inbox()).items[0].delivery, "sent");
});
