import test from "node:test";
import assert from "node:assert/strict";

import { cli, tempBoard } from "./helpers.mjs";
import {
	claimTask,
	completeTask,
	createTask,
	failTask,
	heartbeatTask,
	listResources,
	releaseTask,
	reopenTask,
	setResourceCapacity,
	showTask,
} from "../src/core.mjs";

function ctx(t) {
	const g = tempBoard();
	t.after(() => g.cleanup());
	return g;
}

function workerClaim(env, cwd, now, sessionId = "worker-session") {
	const created = createTask({ title: "worker task", cwd, acceptance: "npm test rc=0" }, { env, now });
	const claimed = claimTask({ id: created.task.id, sessionId, owner: sessionId, ttl: "30m" }, { env, now: now + 1 });
	assert.equal(claimed.ok, true);
	return { id: created.task.id, token: claimed.token, task: claimed.task };
}

test("takeover: done --force closes a doing task without token (gate rules kept, audit records previous lease)", (t) => {
	const { env, cwd } = ctx(t);
	const now = 10_000;
	const w = workerClaim(env, cwd, now);
	const shown = showTask(w.id, { env, now: now + 2 }).task;
	assert.equal(shown.state, "doing");
	assert.equal(shown.lease.owner, "worker-session");

	// force 仍执行 gate pass 门禁
	const missingEvidence = completeTask(w.id, undefined, { gate: "pass", summary: "ok", force: true, actor: "parent" }, { env, now: now + 3 });
	assert.equal(missingEvidence.ok, false);
	assert.equal(missingEvidence.reason, "verification-required");

	const done = completeTask(
		w.id,
		undefined,
		{ gate: "pass", summary: "父会话收口", evidence: ["gate PASS"], force: true, actor: "parent" },
		{ env, now: now + 4 },
	);
	assert.equal(done.ok, true);
	assert.equal(done.task.state, "done");
	const after = showTask(w.id, { env, now: now + 5 });
	assert.equal(after.task.lease, undefined);
	assert.equal(after.task.result_summary, "父会话收口");
	const ev = after.events.filter((e) => e.event === "done").at(-1);
	assert.equal(ev.detail.forced, true);
	assert.equal(ev.detail.previousOwner, "worker-session");

	// 旧 worker token 已失效
	assert.equal(heartbeatTask(w.id, w.token, { env, now: now + 6 }).ok, false);
	// 已终态不允许再 force fail/done
	assert.equal(failTask(w.id, undefined, { error: "late", force: true }, { env, now: now + 7 }).ok, false);
});

test("takeover: fail --force closes doing task without token", (t) => {
	const { env, cwd } = ctx(t);
	const now = 20_000;
	const w = workerClaim(env, cwd, now);
	const failed = failTask(w.id, undefined, { error: "收口判失败", force: true, actor: "parent" }, { env, now: now + 2 });
	assert.equal(failed.ok, true);
	assert.equal(failed.task.state, "failed");
	assert.equal(failed.task.last_error, "收口判失败");
});

test("takeover: claim --force on doing reissues token, fences old token, preserves/rebinds locks", (t) => {
	const { env, cwd } = ctx(t);
	const now = 30_000;
	setResourceCapacity("repo:heavy", 1, { env });
	const created = createTask({ title: "locked", cwd, acceptance: "true", locks: ["repo:heavy"] }, { env, now });
	const worker = claimTask({ id: created.task.id, sessionId: "worker", owner: "worker" }, { env, now: now + 1 });
	assert.equal(worker.ok, true);
	assert.equal(listResources({ env }).resources.find((r) => r.resource === "repo:heavy").used, 1);

	// 非 force 仍拒绝
	const plain = claimTask({ id: created.task.id, sessionId: "parent", owner: "parent" }, { env, now: now + 2 });
	assert.equal(plain.ok, false);
	assert.equal(plain.reason, "invalid-state");

	const taken = claimTask({ id: created.task.id, sessionId: "parent", owner: "parent", force: true }, { env, now: now + 3 });
	assert.equal(taken.ok, true, JSON.stringify(taken));
	assert.equal(taken.task.id, created.task.id);
	assert.equal(taken.attempt, 2);
	assert.notEqual(taken.token, worker.token);
	assert.equal(taken.task.state, "doing");
	assert.equal(listResources({ env }).resources.find((r) => r.resource === "repo:heavy").used, 1);
	const after = showTask(created.task.id, { env, now: now + 4 });
	assert.equal(after.task.lease.owner, "parent");
	const ev = after.events.filter((e) => e.event === "claim").at(-1);
	assert.equal(ev.detail.takeover.previousOwner, "worker");
	assert.equal(ev.detail.takeover.previousSessionId, "worker");

	// 旧 token 不能 progress/done/release；新 token 可以收口
	assert.equal(heartbeatTask(created.task.id, worker.token, { env, now: now + 5 }).ok, false);
	const oldDone = completeTask(created.task.id, worker.token, { gate: "unverified", summary: "x" }, { env, now: now + 5 });
	assert.equal(oldDone.ok, false);
	const done = completeTask(created.task.id, taken.token, { gate: "pass", summary: "ok", evidence: ["e"] }, { env, now: now + 6 });
	assert.equal(done.ok, true);
	assert.equal(listResources({ env }).resources.find((r) => r.resource === "repo:heavy").used, 0);
});

test("takeover: release --force returns doing task to todo (keeps attempt), old token invalid", (t) => {
	const { env, cwd } = ctx(t);
	const now = 40_000;
	const w = workerClaim(env, cwd, now);
	const rel = releaseTask(w.id, undefined, { env, now: now + 2, force: true, actor: "parent" });
	assert.equal(rel.ok, true);
	assert.equal(rel.task.state, "todo");
	assert.equal(rel.task.attempt, 1);
	assert.equal(showTask(w.id, { env, now: now + 3 }).task.lease, undefined);
	assert.equal(heartbeatTask(w.id, w.token, { env, now: now + 4 }).ok, false);

	const next = claimTask({ cwd, sessionId: "worker2", owner: "worker2" }, { env, now: now + 5 });
	assert.equal(next.ok, true);
	assert.equal(next.task.id, w.id);
	assert.equal(next.attempt, 2);
});

test("takeover: retry --force resets doing task to todo; without force still rejected", (t) => {
	const { env, cwd } = ctx(t);
	const now = 50_000;
	const w = workerClaim(env, cwd, now);
	const strict = reopenTask(w.id, "retry", { env, now: now + 2, actor: "parent" });
	assert.equal(strict.ok, false);
	assert.equal(strict.reason, "invalid-state");

	const forced = reopenTask(w.id, "retry", { env, now: now + 3, actor: "parent", force: true });
	assert.equal(forced.ok, true);
	assert.equal(forced.task.state, "todo");
	assert.equal(forced.task.attempt, 0);
	assert.equal(forced.task.progress, 0);
	assert.equal(showTask(w.id, { env, now: now + 4 }).task.lease, undefined);
});

test("takeover: member-slot claim --force takes over a doing member slot", (t) => {
	const { env, cwd } = ctx(t);
	const now = 60_000;
	const created = createTask({ title: "multi", cwd, members: [{ id: "a" }] }, { env, now });
	const first = claimTask({ id: created.task.id, member: "a", sessionId: "worker", owner: "worker" }, { env, now: now + 1 });
	assert.equal(first.ok, true);
	const plain = claimTask({ id: created.task.id, member: "a", sessionId: "parent", owner: "parent" }, { env, now: now + 2 });
	assert.equal(plain.ok, false);
	assert.equal(plain.reason, "member-not-ready");
	const taken = claimTask({ id: created.task.id, member: "a", sessionId: "parent", owner: "parent", force: true }, { env, now: now + 3 });
	assert.equal(taken.ok, true);
	assert.notEqual(taken.token, first.token);
	assert.equal(taken.member.owner, "parent");
	assert.equal(heartbeatTask(created.task.id, first.token, { env, now: now + 4, member: "a" }).ok, false);
	const ev = showTask(created.task.id, { env, now: now + 5 }).events.filter((e) => e.event === "member.claim").at(-1);
	assert.equal(ev.detail.takeover.previousOwner, "worker");
});

test("takeover: CLI done/claim/release/retry --force flows", (t) => {
	const { env, cwd } = ctx(t);
	const created = cli(env, ["create", "cli stuck", "--cwd", cwd, "--acceptance", "true", "--json"]);
	assert.equal(created.code, 0, created.stderr);
	const id = created.json.task.id;
	const worker = cli(env, ["claim", id, "--session-id", "worker", "--json"]);
	assert.equal(worker.code, 0, worker.stderr);

	// done --force 无 token
	const done = cli(env, [
		"done",
		id,
		"--force",
		"--gate",
		"pass",
		"--summary",
		"父会话收口",
		"--evidence",
		"gate PASS",
		"--json",
	]);
	assert.equal(done.code, 0, done.stderr);
	assert.equal(done.json.task.state, "done");
	const ev = cli(env, ["show", id, "--json"]).json.events.filter((e) => e.event === "done").at(-1);
	assert.equal(ev.detail.forced, true);

	const c2 = cli(env, ["create", "cli retry", "--cwd", cwd, "--json"]);
	const id2 = c2.json.task.id;
	assert.equal(cli(env, ["claim", id2, "--session-id", "w2", "--json"]).code, 0);
	assert.equal(cli(env, ["retry", id2, "--json"]).code, 3);
	const retried = cli(env, ["retry", id2, "--force", "--json"]);
	assert.equal(retried.code, 0, retried.stderr);
	assert.equal(retried.json.task.state, "todo");

	assert.equal(cli(env, ["claim", id2, "--session-id", "w3", "--json"]).code, 0);
	const released = cli(env, ["release", id2, "--force", "--json"]);
	assert.equal(released.code, 0, released.stderr);
	assert.equal(released.json.task.state, "todo");

	const taken = cli(env, ["claim", id2, "--force", "--session-id", "parent", "--json"]);
	assert.equal(taken.code, 0, taken.stderr);
	assert.ok(taken.json.token);
	const done2 = cli(env, ["done", id2, "--token", taken.json.token, "--summary", "ok", "--json"]);
	assert.equal(done2.code, 0, done2.stderr);
	assert.equal(done2.json.task.state, "done");
});
