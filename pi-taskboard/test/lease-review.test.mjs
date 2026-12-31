import assert from "node:assert/strict";
import test from "node:test";
import * as board from "../src/core.mjs";
import { main } from "../src/cli.mjs";
import { tempBoard } from "./helpers.mjs";

function fixture(t) {
	const g = tempBoard();
	t.after(g.cleanup);
	const { env, cwd } = g;
	const at = now => ({ env, now });
	const create = (title, extra = {}) => board.createTask({ cwd, title, ...extra }, at(100)).task;
	return { env, cwd, at, create };
}

test("expiry independently fences a live writer, its resources and slot even when the first late finish rolls back", async t => {
	const { at, create, cwd } = fixture(t);
	const { id, board: name } = create("live", { locks: ["src"] });
	const sibling = create("same", { locks: ["src"] });
	const other = create("other");
	const { token } = board.claimTask({ id, ttl: "1s", sessionId: "old" }, at(1000));
	const past = at(2000);
	assert.equal(board.touchSessionLeases("old", past).renewed, 0);
	assert.equal(board.showTask(id, past).task.leaseExpired, true);
	assert.equal(board.brief({ cwd, ...past }).counts.expired, 1);
	assert.equal(board.completeTask(id, token, { summary: "late" }, past).reason, "review-required");
	const shown = board.showTask(id, past).task;
	assert.equal(shown.state, "review-required");
	assert.equal(shown.lease, undefined);
	assert.equal(shown.review.writers[0].sessionId, "old");
	assert.equal(JSON.stringify(shown).includes(token), false);
	assert.deepEqual(board.reapExpired({ ...past, force: true }).reaped, []);
	const forced = { ...past, force: true };
	for (const result of [board.claimTask({ id, force: true }, past), board.completeTask(id, token, { summary: "late", force: true }, past),
		board.failTask(id, token, { force: true }, past), board.releaseTask(id, token, forced), board.cancelTask(id, { force: true }, past),
		board.reopenTask(id, "retry", forced), board.reopenTask(id, "unblock", forced), board.heartbeatTask(id, token, past),
		board.progressTask(id, token, { percent: 90 }, past)]) assert.equal(result.ok, false);
	board.setResourceCapacity("src", 4, past);
	assert.equal(board.claimTask({ id: sibling.id, force: true }, past).reason, "lock-busy");
	const plan = await board.dispatchTasks({ cwd, dryRun: true, transport: "headless" }, past);
	assert.deepEqual(plan.wouldDispatch.map(r => r.taskId), [other.id]);
	board.setBoardConfig(name, { maxParallel: 1 }, past);
	assert.equal(board.claimTask({ id: other.id, force: true }, past).reason, "max_parallel");
	const review = { actor: "dispatcher", eventId: shown.review.eventId, evidence: "unconfirmed" };
	assert.equal(board.reviewTask(id, review, past).reason, "writer-live");
	assert.equal(board.showTask(id, past).task.review.eventId, review.eventId);
});

test("manual review requires evidence of exit and the exact event, not a recycled attempt; it never dispatches", async t => {
	const { at, create, env } = fixture(t);
	const { id, board: name } = create("unknown", { locks: ["shared"] });
	const first = board.claimTask({ id, pid: null, ttl: "1s" }, at(100));
	const [{ eventId }] = board.reapExpired(at(1100)).reaped;
	const check = { actor: "verifier", eventId, evidence: "isolated runner finished" };
	assert.equal(board.reviewTask(id, { ...check, evidence: " " }, at(1101)).reason, "invalid-review");
	assert.equal(board.reviewTask(id, check, { env: { ...env, PI_TASKBOARD_WORKER: "1" } }).reason, "worker-review");
	board.setBoardConfig(name, { autoDispatch: true }, at(1102));
	const answer = await main(["review", id, "--event", String(eventId), "--owner", check.actor, "--evidence", check.evidence, "--json"], at(1103));
	assert.equal(answer.code, 0, answer.stderr);
	const result = JSON.parse(answer.stdout);
	assert.equal(result.task.state, "blocked");
	assert.equal(result.autoDispatch, undefined);
	assert.equal(board.listResources(at(1104)).resources.flatMap(r => r.holders).length, 0);
	const audit = board.showTask(id, at(1104)).events.at(-1);
	assert.equal(audit.actor, check.actor);
	assert.deepEqual(audit.detail, { eventId, evidence: check.evidence });
	assert.equal(board.reopenTask(id, "retry", at(1105)).ok, true);
	const second = board.claimTask({ id, pid: null, ttl: "1s" }, at(1200));
	assert.equal(second.attempt, first.attempt);
	assert.equal(board.reapExpired(at(2200)).reaped.length, 1);
	assert.equal(board.reviewTask(id, check, at(2201)).reason, "stale-review");
	assert.equal(board.listResources(at(2202)).resources[0].holders.length, 1);
});

test("expired member cannot be renewed or let siblings release shared locks", t => {
	const { at, create } = fixture(t);
	const { id } = create("members", { members: [{ id: "a" }, { id: "b" }], locks: ["team"] });
	const a = board.claimTask({ id, member: "a", sessionId: "A", ttl: "1s" }, at(200));
	const b = board.claimTask({ id, member: "b", sessionId: "B", ttl: "1m" }, at(300));
	assert.ok(a.ok && b.ok);
	assert.equal(board.touchSessionLeases("A", at(1200)).renewed, 0);
	assert.equal(board.completeTask(id, b.token, { member: "b", summary: "done" }, at(1200)).ok, false);
	assert.equal(board.touchSessionLeases("B", at(1201)).renewed, 0);
	assert.equal(board.showTask(id, at(1202)).task.review.writers.length, 2);
	assert.equal(board.listResources(at(1202)).resources[0].holders.length, 1);
});

test("dispatcher cannot refresh a reservation; a concurrent reap wins over a late successful spawn", async t => {
	const { at, create, cwd } = fixture(t);
	const { id } = create("race", { locks: ["race"] });
	const executeTool = async () => {
		assert.equal(board.touchSessionLeases("parent", at(1100)).renewed, 0);
		assert.equal(board.releaseTask(id, null, { ...at(1100), force: true }).ok, false);
		assert.equal(board.reapExpired(at(400000)).reaped[0].state, "review-required");
		return { details: { runIds: ["late"] } };
	};
	const result = await board.dispatchTasks({ cwd, sessionId: "parent", transport: "subagent" }, { ...at(1000), executeTool });
	assert.equal(result.dispatched.length, 0);
	assert.equal(board.showTask(id, at(400001)).task.state, "review-required");
	assert.equal(board.listResources(at(400001)).resources[0].holders.length, 1);
});
