// `session_start` 共享纯函数：策略判定 / 收养计划 / 审计载荷拼装（不写盘、不发审计）。
import assert from "node:assert/strict";
import test from "node:test";

import {
	bgAdoptedAudit,
	bgPruneAudit,
	planAdoptWaiting,
	sessionStartAudit,
	sessionStartPolicy,
	statePruneAudit,
	timerAdoptedAudit,
	timerPruneAudit,
	waitAdoptedAudit,
} from "../index.mjs";

import { withWaitingAdoption } from "../src/policy.mjs";

test("收养来源只在同步作用域内有效；嵌套、异常、同 id 的 shared 均不串归属", () => {
	const entries = [
		{ id: "x", sessionId: "A" },
		{ id: "x", sessionId: "B" },
		{ id: "x", sessionId: "B", origin: "shared" },
	];
	const plan = () => planAdoptWaiting(entries, "C");
	withWaitingAdoption("C", "B", () => {
		assert.deepEqual(plan().entries.map(e => e.sessionId), ["A", "C", "B"]);
		assert.throws(() => withWaitingAdoption("C", "A", () => {
			assert.deepEqual(plan().from, ["A"]);
			throw new Error("interrupt");
		}), /interrupt/);
		assert.deepEqual(plan().from, ["B"]);
	});
	assert.equal(withWaitingAdoption("C", undefined, plan).entries, entries);
	assert.equal(withWaitingAdoption("D", "A", plan).entries, entries);
	assert.deepEqual(plan().from, ["A", "B"]);
});

const ctxWith = (parentSession) => ({ sessionManager: { getHeader: () => ({ parentSession }) } });

test("sessionStartPolicy：reason 缺省归一 startup，parentSession 只认非空字符串", () => {
	assert.deepEqual(sessionStartPolicy(undefined, ctxWith(undefined)), {
		reason: "startup",
		parentSession: undefined,
		policy: "none",
	});
	assert.deepEqual(sessionStartPolicy({ reason: "reload" }, ctxWith(undefined)), {
		reason: "reload",
		parentSession: undefined,
		policy: "own",
	});
	assert.deepEqual(sessionStartPolicy({ reason: "fork" }, ctxWith(undefined)), {
		reason: "fork",
		parentSession: undefined,
		policy: "adopt",
	});
	assert.deepEqual(sessionStartPolicy({ reason: "new" }, ctxWith("/tmp/parent.jsonl")), {
		reason: "new",
		parentSession: "/tmp/parent.jsonl",
		policy: "adopt",
	});
	assert.deepEqual(sessionStartPolicy({ reason: "new" }, ctxWith("")), {
		reason: "new",
		parentSession: undefined,
		policy: "none",
	});
	// 旧 ctx/stale：一碰就抛 ⇒ parentSession undefined，按无血缘保守处理。
	const throwing = { sessionManager: { getHeader: () => { throw new Error("stale ctx"); } } };
	assert.deepEqual(sessionStartPolicy({ reason: "new" }, throwing), {
		reason: "new",
		parentSession: undefined,
		policy: "none",
	});
});

test("planAdoptWaiting：跳过 shared / 同会话 / 无归属条目，改写命中条目的 sessionId 并给出 ids/from", () => {
	const entries = [
		{ id: "a", sessionId: "s1", origin: "session" },
		{ id: "b", sessionId: "s1", origin: "shared" },
		{ id: "c", sessionId: "s3", origin: "session" },
		{ id: "d", origin: "session" },
		{ id: "e", sessionId: "s2", origin: "session" },
	];
	const plan = planAdoptWaiting(entries, "s2");
	assert.deepEqual(plan.ids, ["a", "c"]);
	assert.deepEqual(plan.from, ["s1", "s3"]);
	assert.deepEqual(plan.entries.map((e) => [e.id, e.sessionId, e.origin]), [
		["a", "s2", "session"],
		["b", "s1", "shared"],
		["c", "s2", "session"],
		["d", undefined, "session"],
		["e", "s2", "session"],
	]);
	assert.notEqual(plan.entries, entries, "有命中时返回新数组（不改入参）");
	assert.equal(entries[0].sessionId, "s1", "入参数组里的条目不被就地改写");
});

test("planAdoptWaiting：无候选时原样返回、ids/from 为空", () => {
	const entries = [
		{ id: "b", sessionId: "s1", origin: "shared" },
		{ id: "e", sessionId: "s2", origin: "session" },
	];
	const plan = planAdoptWaiting(entries, "s2");
	assert.equal(plan.entries, entries);
	assert.deepEqual(plan.ids, []);
	assert.deepEqual(plan.from, []);
	assert.deepEqual(planAdoptWaiting(undefined, "s2"), { entries: [], ids: [], from: [] });
});

test("审计载荷拼装：形状/字段与各扩展内联版一致，无内容可报返 null", () => {
	assert.deepEqual(sessionStartAudit({ cwd: "/p", resumed: undefined, sessionId: "s2", policy: "adopt", parentSession: "/tmp/p.jsonl" }), {
		kind: "session-start",
		cwd: "/p",
		resumed: false,
		sessionId: "s2",
		policy: "adopt",
		parentSession: "/tmp/p.jsonl",
	});
	assert.deepEqual(sessionStartAudit({ cwd: "/p", resumed: true, sessionId: "s2", policy: "own", parentSession: undefined }), {
		kind: "session-start",
		cwd: "/p",
		resumed: true,
		sessionId: "s2",
		policy: "own",
		parentSession: null,
	});

	assert.equal(waitAdoptedAudit("fork", { timers: 0, jobs: 0 }, "/p"), null);
	assert.deepEqual(waitAdoptedAudit("new", { timers: 2, jobs: 1 }, "/p"), {
		kind: "wait-adopted",
		by: "new",
		timers: 2,
		jobs: 1,
		cwd: "/p",
	});

	assert.deepEqual(timerAdoptedAudit("fork", ["t1"], "s2", ["s1"]), {
		kind: "timer-adopted",
		by: "fork",
		ids: ["t1"],
		sessionId: "s2",
		from: ["s1"],
	});
	assert.deepEqual(bgAdoptedAudit("fork", ["b1", "b2"], "s2"), {
		kind: "bg-adopted",
		by: "fork",
		ids: ["b1", "b2"],
		sessionId: "s2",
	});

	assert.equal(timerPruneAudit(0, "/p"), null);
	assert.deepEqual(timerPruneAudit(3, "/p"), { kind: "timer-prune", removed: 3, cwd: "/p" });

	assert.equal(bgPruneAudit({ jobs: 0, dirs: 0 }, "/p"), null);
	assert.equal(bgPruneAudit(undefined, "/p"), null);
	assert.deepEqual(bgPruneAudit({ jobs: 1, dirs: 2 }, "/p"), { kind: "bg-prune", jobs: 1, dirs: 2, cwd: "/p" });

	assert.equal(statePruneAudit(0, "/p"), null);
	assert.deepEqual(statePruneAudit(1, "/p"), { kind: "state-prune", removed: 1, cwd: "/p" });
});
