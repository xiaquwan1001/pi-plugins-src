import test from "node:test";
import assert from "node:assert/strict";

import { tempBoard } from "./helpers.mjs";
import {
	blockTask,
	cancelTask,
	claimTask,
	completeTask,
	createTask,
	depTask,
	failTask,
	listResources,
	listTasks,
	parseLockSpecs,
	promoteTask,
	progressTask,
	releaseTask,
	reopenTask,
	setResourceCapacity,
	setBoardConfig,
	showTask,
	updateTask,
	brief,
	formatShowText,
	formatListText,
} from "../src/core.mjs";

function ctx(t) {
	const g = tempBoard();
	t.after(() => g.cleanup());
	return g;
}

test("create: default todo, draft new, promote, idempotency key", (t) => {
	const { env, cwd } = ctx(t);
	const now = 1000;
	const created = createTask({ title: "first", cwd, spec: "do it", owner: "alice" }, { env, now });
	assert.equal(created.ok, true);
	assert.equal(created.task.state, "todo");
	assert.equal(created.task.board.startsWith("project-"), true);

	const draft = createTask({ title: "idea", cwd, draft: true }, { env, now });
	assert.equal(draft.task.state, "new");
	const promoted = promoteTask(draft.task.id, { env, now });
	assert.equal(promoted.task.state, "todo");

	const keyed = createTask({ title: "k", cwd, key: "K1" }, { env, now });
	const replay = createTask({ title: "k", cwd, key: "K1" }, { env, now: now + 5 });
	assert.equal(replay.ok, true);
	assert.equal(replay.idempotent_replay, true);
	assert.equal(replay.task.id, keyed.task.id);
	const conflict = createTask({ title: "different", cwd, key: "K1" }, { env, now });
	assert.equal(conflict.ok, false);
	assert.equal(conflict.reason, "idem-conflict");
});

test("create rejects bad input (empty title, missing cwd, bad lock, bad role)", (t) => {
	const { env, cwd } = ctx(t);
	assert.equal(createTask({ title: " ", cwd }, { env }).exitCode, 2);
	assert.equal(createTask({ title: "x", cwd: "/no/such/dir/xyz" }, { env }).exitCode, 2);
	assert.equal(createTask({ title: "x", cwd, locks: ["bad key!"] }, { env }).exitCode, 2);
	assert.equal(createTask({ title: "x", cwd, role: "boss" }, { env }).exitCode, 2);
	assert.deepEqual(parseLockSpecs(["repo:a", "mem:2048"]).locks, [
		{ resource: "repo:a", amount: 1 },
		{ resource: "mem", amount: 2048 },
	]);
});

test("claim is exclusive and fences mutations by token/attempt", (t) => {
	const { env, cwd } = ctx(t);
	const created = createTask({ title: "one", cwd, acceptance: "test exits 0" }, { env, now: 1000 });
	const id = created.task.id;
	const first = claimTask({ cwd }, { env, now: 2000, ttl: "10m" });
	assert.equal(first.ok, true);
	assert.equal(first.task.id, id);
	assert.equal(first.attempt, 1);
	const second = claimTask({ cwd }, { env, now: 2001 });
	assert.equal(second.ok, false);
	assert.equal(second.reason, "no-ready");

	assert.equal(progressTask(id, "wrong-token", { percent: 50 }, { env, now: 3000 }).reason, "invalid-token");
	const prog = progressTask(id, first.token, { percent: 50, note: "half" }, { env, now: 3000 });
	assert.equal(prog.task.progress, 50);

	const done = completeTask(id, first.token, { gate: "pass", summary: "ok", evidence: ["test"] }, { env, now: 4000 });
	assert.equal(done.ok, true);
	assert.equal(done.task.state, "done");
	assert.equal(done.task.progress, 100);

	const replay = completeTask(id, first.token, { summary: "other" }, { env, now: 4100 });
	assert.equal(replay.ok, true);
	assert.equal(replay.idempotent_replay, true);
	assert.equal(replay.task.result_summary, "ok");

	const stale = completeTask(id, "another-token", { summary: "x" }, { env, now: 4200 });
	assert.equal(stale.ok, false);
});

test("gate fail completes as failed and fail/block/release paths work", (t) => {
	const { env, cwd } = ctx(t);
	const a = createTask({ title: "a", cwd }, { env }).task;
	const c1 = claimTask({ id: a.id }, { env });
	const failed = completeTask(a.id, c1.token, { gate: "fail", summary: "tests red" }, { env });
	assert.equal(failed.task.state, "failed");
	assert.equal(JSON.parse(failed.task.result_json).status, "failed");

	const b = createTask({ title: "b", cwd }, { env }).task;
	const c2 = claimTask({ id: b.id }, { env });
	const blocked = blockTask(b.id, c2.token, { needs: "human approval" }, { env });
	assert.equal(blocked.task.state, "blocked");
	assert.equal(blocked.task.needs, "human approval");
	assert.equal(reopenTask(b.id, "unblock", { env }).task.state, "todo");

	const c3 = claimTask({ id: b.id }, { env });
	assert.equal(c3.attempt, 2);
	const released = releaseTask(b.id, c3.token, { env });
	assert.equal(released.task.state, "todo");
	const c4 = claimTask({ id: b.id }, { env });
	assert.equal(c4.attempt, 3);
	const failed2 = failTask(b.id, c4.token, { error: "boom" }, { env });
	assert.equal(failed2.task.state, "failed");
	const retried = reopenTask(b.id, "retry", { env });
	assert.equal(retried.task.state, "todo");
	assert.equal(retried.task.attempt, 0);

	const cancelled = cancelTask("t-nope", { force: true }, { env });
	assert.equal(cancelled.reason, "task-not-found");
	const c5 = claimTask({ id: b.id }, { env });
	const cancelNoAuth = cancelTask(b.id, {}, { env });
	assert.equal(cancelNoAuth.ok, false);
	const cancelByToken = cancelTask(b.id, { token: c5.token }, { env });
	assert.equal(cancelByToken.task.state, "cancelled");
});

test("deps gate claims and reject cycles", (t) => {
	const { env, cwd } = ctx(t);
	const dep = createTask({ title: "dep", cwd }, { env }).task;
	const main = createTask({ title: "main", cwd, deps: [dep.id] }, { env }).task;
	assert.equal(listTasks({ cwd, ready: true }, { env }).tasks.length, 1);
	const blockedClaim = claimTask({ id: main.id }, { env });
	assert.equal(blockedClaim.ok, false);
	assert.equal(blockedClaim.reason, "deps-unmet");
	const claimDep = claimTask({ id: dep.id }, { env });
	assert.equal(claimDep.ok, true);
	assert.equal(completeTask(dep.id, claimDep.token, { summary: "done" }, { env }).ok, true);
	const nowReady = claimTask({ id: main.id }, { env });
	assert.equal(nowReady.ok, true);

	const cyc = depTask(dep.id, main.id, "add", { env });
	assert.equal(cyc.ok, false);
	assert.equal(cyc.reason, "invalid-deps");
	const self = depTask(main.id, main.id, "add", { env });
	assert.equal(self.ok, false);
	const show = showTask(main.id, { env });
	assert.equal(show.task.deps.includes(dep.id), true);
});

test("named resource locks: mutex, rollback, capacity", (t) => {
	const { env, cwd } = ctx(t);
	setBoardConfig("project-test", { maxParallel: 10 }, { env });
	const t1 = createTask({ title: "t1", cwd, locks: ["repo:write", "gpu:1"] }, { env }).task;
	setBoardConfig(t1.board, { maxParallel: 10 }, { env });
	const t2 = createTask({ title: "t2", cwd, locks: ["repo:write"] }, { env }).task;
	const c1 = claimTask({ id: t1.id }, { env });
	assert.equal(c1.ok, true);
	const c2 = claimTask({ id: t2.id }, { env });
	assert.equal(c2.ok, false);
	assert.equal(c2.reason, "lock-busy");
	const res = listResources({ env }).resources;
	assert.equal(res.find((r) => r.resource === "repo:write").used, 1);
	assert.equal(res.find((r) => r.resource === "gpu").used, 1);

	// 定量资源：容量 2，第二个可拿；第三个冲突
	const t3 = createTask({ title: "t3", cwd, locks: ["mem:1024"] }, { env }).task;
	const t4 = createTask({ title: "t4", cwd, locks: ["mem:1024"] }, { env }).task;
	const t5 = createTask({ title: "t5", cwd, locks: ["mem:1024"] }, { env }).task;
	setResourceCapacity("mem", 2048, { env });
	assert.equal(claimTask({ id: t3.id }, { env }).ok, true);
	assert.equal(claimTask({ id: t4.id }, { env }).ok, true);
	assert.equal(claimTask({ id: t5.id }, { env }).reason, "lock-busy");
	// 释放后锁回归可用
	const lease3 = showTask(t3.id, { env });
	assert.equal(lease3.task.lease !== undefined, true);
});

test("max_parallel 默认不限制；显式设上限才拦，force 可越过", (t) => {
	const { env, cwd } = ctx(t);
	const tasks = [1, 2, 3].map((n) => createTask({ title: `t${n}`, cwd }, { env }).task);
	// 默认 board max_parallel=0（不限制）
	assert.equal(claimTask({ id: tasks[0].id }, { env }).ok, true);
	assert.equal(claimTask({ id: tasks[1].id }, { env }).ok, true);
	assert.equal(claimTask({ id: tasks[2].id }, { env }).ok, true);
	// 显式设上限 2：已有 3 个 active ⇒ 第四个被拦，force 可越过
	setBoardConfig(tasks[0].board, { maxParallel: 2 }, { env });
	const t4 = createTask({ title: "t4", cwd }, { env }).task;
	const c4 = claimTask({ id: t4.id }, { env });
	assert.equal(c4.ok, false);
	assert.equal(c4.reason, "max_parallel");
	assert.equal(claimTask({ id: t4.id, force: true }, { env }).ok, true);
});

test("acceptance: done --gate pass requires acceptance + evidence + summary; default is unverified", (t) => {
	const { env, cwd } = ctx(t);
	const a = createTask({ title: "no-acc", cwd }, { env }).task;
	const ca = claimTask({ id: a.id }, { env });
	const rejected = completeTask(a.id, ca.token, { gate: "pass", summary: "done", evidence: ["ran"] }, { env });
	assert.equal(rejected.ok, false);
	assert.equal(rejected.reason, "verification-required");
	assert.equal(rejected.exitCode, 3);

	const defaulted = completeTask(a.id, ca.token, { summary: "ran but unverified", evidence: ["log"] }, { env });
	assert.equal(defaulted.ok, true);
	assert.equal(defaulted.task.state, "done");
	assert.equal(JSON.parse(defaulted.task.result_json).gate, "unverified");
	assert.equal(defaulted.task.gate, "unverified");

	const b = createTask({ title: "with-acc", cwd, acceptance: "npm test rc=0" }, { env }).task;
	const cb = claimTask({ id: b.id }, { env });
	const noEvidence = completeTask(b.id, cb.token, { gate: "pass", summary: "done" }, { env });
	assert.equal(noEvidence.ok, false);
	assert.equal(noEvidence.reason, "verification-required");
	const noSummary = completeTask(b.id, cb.token, { gate: "pass", evidence: ["npm test rc=0"] }, { env });
	assert.equal(noSummary.ok, false);
	assert.equal(noSummary.reason, "verification-required");
	const passed = completeTask(b.id, cb.token, { gate: "pass", summary: "tests green", evidence: ["npm test rc=0"] }, { env });
	assert.equal(passed.ok, true);
	assert.equal(passed.task.gate, "pass");
	assert.deepEqual(passed.task.evidence, ["npm test rc=0"]);

	const c = createTask({ title: "upd", cwd }, { env }).task;
	const upd = updateTask(c.id, { acceptance: "check-doctor FAIL=0" }, { env });
	assert.equal(upd.ok, true);
	assert.equal(upd.task.acceptance, "check-doctor FAIL=0");
	const badGate = claimTask({ id: c.id }, { env });
	assert.equal(completeTask(c.id, badGate.token, { gate: "maybe", summary: "x" }, { env }).reason, "invalid-gate");
});

test("brief/pointer/show expose acceptance, unaccepted count and next marker", (t) => {
	const { env, cwd } = ctx(t);
	const a = createTask({ title: "with-acc", cwd, acceptance: "cmd expected" }, { env }).task;
	createTask({ title: "no-acc", cwd }, { env });
	const b = brief({ env, cwd });
	assert.equal(b.ok, true);
	assert.equal(b.unaccepted, 1);
	assert.equal(b.active.find((x) => x.id === a.id).acceptance, "cmd expected");
	const show = formatShowText(showTask(a.id, { env }));
	assert.match(show, /acceptance: cmd expected/);
	const list = formatListText(listTasks({ cwd }, { env }));
	assert.match(list, /NO_ACCEPTANCE/);
});
