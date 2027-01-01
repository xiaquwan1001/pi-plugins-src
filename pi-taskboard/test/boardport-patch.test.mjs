import assert from "node:assert/strict";
import test from "node:test";

import { tempBoard, cliAsync, deadPid } from "./helpers.mjs";
import { main } from "../src/cli.mjs";
import {
	blockTask,
	claimTask,
	completeTask,
	createTask,
	failTask,
	heartbeatTask,
	handoffTask,
	progressTask,
	reclaimTask,
	releaseTask,
	showTask,
} from "../src/core.mjs";

function fixture(t) {
	const g = tempBoard();
	t.after(() => g.cleanup());
	return g;
}

async function cliMain(env, args, now) {
	const result = await main([...args, "--json"], { env, now });
	let json = null;
	try {
		json = JSON.parse(result.stdout);
	} catch {
		/* not json */
	}
	return { code: result.code, stdout: result.stdout, stderr: result.stderr, json };
}

test("expectedVersion is enforced atomically for progress/done/fail/block/release", async t => {
	const g = fixture(t);
	const now = 100_000;
	const created = createTask({ title: "versioned", cwd: g.cwd, acceptance: "ok" }, { env: g.env, now }).task;
	const claimed = claimTask({ id: created.id, owner: "w", pid: null, ttl: "10m" }, { env: g.env, now: now + 1 });
	assert.equal(claimed.ok, true);
	assert.equal(claimed.task.version, 1);

	// progress: stale revision is a stable version-conflict and performs no write.
	const staleProgress = progressTask(created.id, claimed.token, { percent: 10, expectedVersion: 0 }, { env: g.env, now: now + 2 });
	assert.equal(staleProgress.ok, false);
	assert.equal(staleProgress.reason, "version-conflict");
	assert.equal(showTask(created.id, { env: g.env, now: now + 3 }).task.version, 1);
	const progressed = progressTask(created.id, claimed.token, { percent: 20, expectedVersion: 1 }, { env: g.env, now: now + 4 });
	assert.equal(progressed.ok, true);
	assert.equal(progressed.task.version, 2);
	assert.equal(progressed.task.progress, 20);
	assert.equal(progressTask(created.id, claimed.token, { percent: 30, expectedVersion: "bogus" }, { env: g.env, now: now + 5 }).reason, "invalid-expected-version");

	// done via CLI flags.
	const staleDone = await cliMain(g.env, ["done", created.id, "--token", claimed.token, "--gate", "pass", "--summary", "ok", "--evidence", "proof", "--expected-version", "1"], now + 6);
	assert.equal(staleDone.code, 3);
	assert.equal(staleDone.json.reason, "version-conflict");
	const done = await cliMain(g.env, ["done", created.id, "--token", claimed.token, "--gate", "pass", "--summary", "ok", "--evidence", "proof", "--expected-version", "2"], now + 7);
	assert.equal(done.code, 0, done.stderr);
	assert.equal(done.json.task.version, 3);
	assert.equal(done.json.task.state, "done");

	// fail
	const failTaskRow = createTask({ title: "fail", cwd: g.cwd, acceptance: "ok" }, { env: g.env, now }).task;
	const failClaim = claimTask({ id: failTaskRow.id, owner: "w", pid: null, ttl: "10m" }, { env: g.env, now });
	assert.equal(failTask(failTaskRow.id, failClaim.token, { error: "x", expectedVersion: 0 }, { env: g.env, now }).reason, "version-conflict");
	const failed = failTask(failTaskRow.id, failClaim.token, { error: "x", expectedVersion: 1 }, { env: g.env, now });
	assert.equal(failed.ok, true);
	assert.equal(failed.task.state, "failed");
	assert.equal(failed.task.version, 2);

	// block via CLI flag
	const blockRow = createTask({ title: "block", cwd: g.cwd, acceptance: "ok" }, { env: g.env, now }).task;
	const blockClaim = claimTask({ id: blockRow.id, owner: "w", pid: null, ttl: "10m" }, { env: g.env, now });
	const staleBlock = await cliMain(g.env, ["block", blockRow.id, "--token", blockClaim.token, "--needs", "wait", "--expected-version", "0"], now);
	assert.equal(staleBlock.json.reason, "version-conflict");
	const blocked = await cliMain(g.env, ["block", blockRow.id, "--token", blockClaim.token, "--needs", "wait", "--expected-version", "1"], now);
	assert.equal(blocked.code, 0, blocked.stderr);
	assert.equal(blocked.json.task.state, "blocked");
	assert.equal(blocked.json.task.version, 2);

	// release via CLI flag
	const releaseRow = createTask({ title: "release", cwd: g.cwd, acceptance: "ok" }, { env: g.env, now }).task;
	const releaseClaim = claimTask({ id: releaseRow.id, owner: "w", pid: null, ttl: "10m" }, { env: g.env, now });
	assert.equal(releaseTask(releaseRow.id, releaseClaim.token, { env: g.env, now, expectedVersion: 0 }).reason, "version-conflict");
	const released = await cliMain(g.env, ["release", releaseRow.id, "--token", releaseClaim.token, "--expected-version", "1"], now);
	assert.equal(released.code, 0, released.stderr);
	assert.equal(released.json.task.state, "todo");
	assert.equal(released.json.task.version, 2);
	assert.equal(blockTask(blockRow.id, blockClaim.token, { needs: "late", expectedVersion: 2 }, { env: g.env, now }).reason, "invalid-token");
});

test("concurrent progress with the same expectedVersion has exactly one winner", async t => {
	const g = fixture(t);
	const now = Date.now();
	const created = createTask({ title: "atomic", cwd: g.cwd, acceptance: "ok" }, { env: g.env, now }).task;
	const claimed = claimTask({ id: created.id, owner: "w", pid: null, ttl: "10m" }, { env: g.env, now: now + 1 });
	assert.equal(claimed.ok, true);
	const results = await Promise.all([
		cliAsync(g.env, ["progress", created.id, "--token", claimed.token, "--percent", "30", "--expected-version", "1", "--json"]),
		cliAsync(g.env, ["progress", created.id, "--token", claimed.token, "--percent", "40", "--expected-version", "1", "--json"]),
	]);
	const winners = results.filter(r => r.code === 0);
	const losers = results.filter(r => r.code !== 0);
	assert.equal(winners.length, 1, JSON.stringify(results));
	assert.equal(losers.length, 1, JSON.stringify(results));
	assert.equal(losers[0].json.reason, "version-conflict");
	const final = showTask(created.id, { env: g.env }).task;
	assert.equal(final.version, 2);
	assert.equal(final.progress, winners[0].json.task.progress);
});

test("handoff preserves attempt/progress/locks, replaces lease atomically and fences the old token", async t => {
	const g = fixture(t);
	const now = 300_000;
	const created = createTask({ title: "handoff", cwd: g.cwd, acceptance: "ok", locks: ["lock-a:1"] }, { env: g.env, now }).task;
	const claimed = claimTask({ id: created.id, owner: "worker-a", pid: null, ttl: "10m" }, { env: g.env, now: now + 1 });
	assert.equal(claimed.ok, true);
	const progressed = progressTask(created.id, claimed.token, { percent: 40, note: "half", expectedVersion: 1 }, { env: g.env, now: now + 2 });
	assert.equal(progressed.ok, true);
	assert.equal(progressed.task.version, 2);

	// Missing/incorrect revision does not replace the lease.
	const stale = await cliMain(g.env, ["handoff", created.id, "--token", claimed.token, "--expected-version", "1"], now + 3);
	assert.equal(stale.code, 3);
	assert.equal(stale.json.reason, "version-conflict");
	assert.equal(heartbeatTask(created.id, claimed.token, { env: g.env, now: now + 4 }).ok, true);

	const moved = await cliMain(g.env, ["handoff", created.id, "--token", claimed.token, "--ttl", "60s", "--owner", "worker-b", "--expected-version", "2"], now + 5);
	assert.equal(moved.code, 0, moved.stderr);
	assert.equal(moved.json.token && moved.json.token !== claimed.token, true);
	assert.equal(moved.json.attempt, 1);
	assert.equal(moved.json.task.attempt, 1);
	assert.equal(moved.json.task.progress, 40);
	assert.equal(moved.json.task.progress_note, "half");
	assert.equal(moved.json.task.state, "doing");
	assert.equal(moved.json.task.version, 3);
	assert.deepEqual(moved.json.task.locks, [{ resource: "lock-a", amount: 1 }]);
	assert.equal(moved.json.task.lease.owner, "worker-b");
	assert.equal(moved.json.task.lease.token, undefined, "token never appears in read model");

	// Old token is immediately invalid for every write path.
	for (const call of [
		heartbeatTask(created.id, claimed.token, { env: g.env, now: now + 6 }),
		progressTask(created.id, claimed.token, { percent: 50, expectedVersion: 3 }, { env: g.env, now: now + 6 }),
		completeTask(created.id, claimed.token, { gate: "pass", summary: "x", evidence: ["e"], expectedVersion: 3 }, { env: g.env, now: now + 6 }),
		releaseTask(created.id, claimed.token, { env: g.env, now: now + 6, expectedVersion: 3 }),
		handoffTask(created.id, claimed.token, { expectedVersion: 3 }, { env: g.env, now: now + 6 }),
	]) {
		assert.equal(call.ok, false);
		assert.equal(call.reason, "invalid-token");
	}

	// New token continues the same attempt without claiming again.
	const next = progressTask(created.id, moved.json.token, { percent: 60, expectedVersion: 3 }, { env: g.env, now: now + 7 });
	assert.equal(next.ok, true);
	assert.equal(next.task.attempt, 1);
	assert.equal(next.task.progress, 60);
	assert.equal(next.task.version, 4);
	const shown = showTask(created.id, { env: g.env, now: now + 8 });
	assert.equal(shown.events.filter(e => e.event === "handoff").length, 1);
	assert.equal(shown.events.find(e => e.event === "handoff").detail.fromOwner, "worker-a");
	assert.equal(shown.events.find(e => e.event === "handoff").detail.owner, "worker-b");
});

test("reclaim is task-scoped and revision-conditional; expired lease removal fences old binding", async t => {
	const g = fixture(t);
	const now = 400_000;
	const make = title => createTask({ title, cwd: g.cwd, acceptance: "ok" }, { env: g.env, now }).task.id;
	const a = make("a");
	const b = make("b");
	const c = make("c");
	const ca = claimTask({ id: a, owner: "wa", pid: deadPid(), ttl: "1s" }, { env: g.env, now: now + 1 });
	const cb = claimTask({ id: b, owner: "wb", pid: deadPid(), ttl: "1s" }, { env: g.env, now: now + 1 });
	const cc = claimTask({ id: c, owner: "wc", pid: null, ttl: "10m" }, { env: g.env, now: now + 1 });
	assert.equal(ca.ok && cb.ok && cc.ok, true);
	const pa = progressTask(a, ca.token, { percent: 25, expectedVersion: 1 }, { env: g.env, now: now + 2 });
	assert.equal(pa.ok, true);

	// Not expired yet.
	const early = reclaimTask(a, { expectedVersion: 2, env: g.env, now: now + 500 });
	assert.equal(early.ok, false);
	assert.equal(early.reason, "lease-not-expired");

	// Stale revision is rejected and leaves the lease intact.
	const stale = await cliMain(g.env, ["reclaim", a, "--expected-version", "1"], now + 2000);
	assert.equal(stale.code, 3);
	assert.equal(stale.json.reason, "version-conflict");
	assert.equal(showTask(a, { env: g.env, now: now + 2000 }).task.lease.owner, "wa");

	// Reclaim only task a: attempt/progress preserved, lease removed, old token fenced, b/c untouched.
	const reclaimed = await cliMain(g.env, ["reclaim", a, "--expected-version", "2"], now + 2000);
	assert.equal(reclaimed.code, 0, reclaimed.stderr);
	assert.equal(reclaimed.json.task.id, a);
	assert.equal(reclaimed.json.task.attempt, 1);
	assert.equal(reclaimed.json.task.progress, 25);
	assert.equal(reclaimed.json.task.lease, undefined);
	assert.notEqual(reclaimed.json.task.state, "doing");
	assert.equal(reclaimed.json.task.version, 3);
	assert.equal(reclaimed.json.reaped.task_id, a);
	assert.equal(showTask(b, { env: g.env, now: now + 2001 }).task.state, "doing");
	assert.equal(showTask(b, { env: g.env, now: now + 2001 }).task.lease.owner, "wb");
	assert.equal(showTask(c, { env: g.env, now: now + 2001 }).task.state, "doing");

	// Second expired task reclaims independently; repeated reclaim has no active lease.
	const reclaimedB = reclaimTask(b, { expectedVersion: 1, env: g.env, now: now + 2000 });
	assert.equal(reclaimedB.ok, true);
	assert.equal(reclaimedB.task.state, "todo");
	assert.equal(reclaimedB.task.attempt, 1);
	assert.equal(reclaimTask(b, { expectedVersion: 2, env: g.env, now: now + 2000 }).reason, "no-active-lease");
	assert.equal(reclaimTask(a, { env: g.env, now: now + 2000 }).reason, "invalid-expected-version");
	assert.equal(progressTask(a, ca.token, { percent: 30, expectedVersion: 3 }, { env: g.env, now: now + 2001 }).reason, "invalid-token");
	assert.equal(heartbeatTask(b, cb.token, { env: g.env, now: now + 2000 }).reason, "invalid-token");
});
