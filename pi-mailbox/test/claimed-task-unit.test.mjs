// `pi-mailbox/tasks` 纯读面单元：
//   - claimedTask 只来自 pi-taskboard/contract 的当前有效认领（保留观测时间/过期信息）；
//   - 交接审计历史上下文走独立字段 handoffContext，永不进入 claimedTask / 排除集合；
//   - 非当前有效/历史形状不进入 claimedTask；来源缺失/读失败/未来 schema 一律 fail-open null；
//   - kill switch 零调用；annotate 按会话去重且不改入参。
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import {
	CLAIMED_TASK_API_VERSION,
	annotateClaimedTasks,
	readClaimedTask,
	readHandoffContext,
} from "../src/claimed-task.mjs";

test("old peer falls back to deduplicated single reads; a broken batch never fans out or loses history", async t => {
	const entries = [{ sessionId: "a" }, { sessionId: "a" }, { sessionId: "b" }];
	const source = code => ({ shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) });
	let peer = "export let calls = 0; export function readTaskboardClaim(t) { calls++; return {title: t.sessionId}; }";
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			if (specifier === "pi-taskboard/contract") return source(peer);
			if (specifier === "pi-agent-handoff/contract") return source('export function readHandoffContext() { return {title: "history"}; }');
			return next(specifier, context);
		},
	});
	t.after(() => hooks.deregister());
	const old = await import("../src/claimed-task.mjs?old-peer");
	const rows = await old.annotateClaimedTasks(entries);
	assert.deepEqual(rows.map(r => r.claimedTask.title), ["a", "a", "b"]);
	assert.equal((await import(source(peer).url)).calls, 2);
	peer += ' export function readTaskboardClaims() { throw new Error("unavailable"); }';
	const broken = await import("../src/claimed-task.mjs?broken-batch");
	const fallback = await broken.annotateClaimedTasks(entries);
	assert.equal((await import(source(peer).url)).calls, 0);
	assert.ok(fallback.every(r => r.claimedTask === null && r.handoffContext.title === "history"));
});

test("claimedTask 只来自 taskboard 有效认领并保留观测/过期信息；taskboard 空时不回退 handoff", async () => {
	assert.equal(CLAIMED_TASK_API_VERSION, 2);
	const calls = [];
	const entry = { sessionId: "sid-1", pid: 123, cwd: "/repo" };
	const observedAt = "2026-12-30T00:00:00.000Z";
	const expiresAt = "2026-12-30T01:00:00.000Z";
	const taskboard = () => {
		calls.push("taskboard");
		return {
			source: "taskboard",
			taskId: "t-1",
			title: "任务",
			state: "doing",
			attempt: 2,
			observedAt,
			expiresAt,
			valid: true,
			status: "active",
			matchedBy: "sessionId",
		};
	};
	const handoff = () => {
		calls.push("handoff");
		return { source: "handoff", title: "交接任务", briefFile: "/x.md" };
	};
	const first = await readClaimedTask(entry, { loaders: { taskboard, handoff } });
	assert.equal(first.source, "taskboard");
	assert.equal(first.taskId, "t-1");
	assert.equal(first.state, "doing");
	assert.equal(first.observedAt, observedAt);
	assert.equal(first.expiresAt, expiresAt);
	assert.equal(first.valid, true);
	assert.equal(first.status, "active");
	assert.equal(first.matchedBy, "sessionId");
	assert.deepEqual(calls, ["taskboard"], "有效 taskboard 认领不查 handoff");

	calls.length = 0;
	const second = await readClaimedTask(entry, {
		loaders: {
			taskboard: () => {
				calls.push("taskboard");
				return null;
			},
			handoff,
		},
	});
	assert.equal(second, null, "taskboard 无当前认领时不得回退到 handoff");
	assert.deepEqual(calls, ["taskboard"], "handoff 不参与 claimedTask");
});

test("非当前有效 / 历史形状不进入 claimedTask；handoff 上下文独立字段且明确标注历史", async () => {
	const entry = { sessionId: "sid-2", pid: 5 };
	const inactive = await readClaimedTask(entry, {
		loaders: {
			taskboard: () => ({ source: "taskboard", taskId: "t-exp", title: "过期任务", valid: false, status: "expired" }),
		},
	});
	assert.equal(inactive, null, "valid:false 不进入 claimedTask");
	const released = await readClaimedTask(entry, {
		loaders: {
			taskboard: () => ({ source: "taskboard", taskId: "t-rel", title: "已释放", status: "released" }),
		},
	});
	assert.equal(released, null, "status != active 不进入 claimedTask");
	const historical = await readClaimedTask(entry, {
		loaders: {
			taskboard: () => ({ source: "handoff", kind: "handoff-history", historical: true, active: false, title: "旧交接" }),
		},
	});
	assert.equal(historical, null, "历史交接形状不进入 claimedTask");

	const context = await readHandoffContext(entry, {
		loaders: {
			handoff: () => ({
				kind: "handoff-history",
				source: "handoff",
				historical: true,
				active: false,
				activeClaim: false,
				claimStatus: "historical",
				title: "交接任务",
				goal: "交接目标",
				at: "2026-01-01T00:00:00.000Z",
				event: "dispatch",
			}),
		},
	});
	assert.equal(context.kind, "handoff-history");
	assert.equal(context.source, "handoff");
	assert.equal(context.historical, true);
	assert.equal(context.active, false);
	assert.equal(context.activeClaim, false);
	assert.equal(context.claimStatus, "historical");
	assert.equal(context.title, "交接任务");
	assert.equal("taskId" in context, false, "历史上下文不是任务认领");
});

test("fail-open：来源抛错/缺失/未来 schema ⇒ null；kill switch 不调用任何来源", async () => {
	const entry = { sessionId: "sid-3", pid: 5 };
	const none = await readClaimedTask(entry, {
		loaders: {
			taskboard: () => {
				throw new Error("boom");
			},
		},
	});
	assert.equal(none, null);
	const missing = await readClaimedTask({}, { loaders: { taskboard: () => ({ title: "x" }) } });
	assert.equal(missing, null, "没有 sessionId/pid 不查");
	const futureSchema = await readClaimedTask(entry, {
		loaders: {
			taskboard: () => ({
				available: false,
				status: "unavailable",
				reason: "unsupported-schema",
				claims: [],
			}),
		},
	});
	assert.equal(futureSchema, null, "未来 schema / 不可用快照 fail-open 为无认领");
	let called = 0;
	const off = await readClaimedTask(entry, {
		env: { PI_MAILBOX_CLAIMED_TASKS: "0" },
		loaders: {
			taskboard: () => {
				called += 1;
				return { title: "不该命中" };
			},
		},
	});
	assert.equal(off, null);
	assert.equal(called, 0);
	const handoffOff = await readHandoffContext(entry, {
		env: { PI_MAILBOX_CLAIMED_TASKS: "0" },
		loaders: {
			handoff: () => {
				called += 1;
				return { title: "不该命中" };
			},
		},
	});
	assert.equal(handoffOff, null);
	assert.equal(called, 0);
	const noSession = await readHandoffContext({ pid: 9 }, { loaders: { handoff: () => ({ title: "x" }) } });
	assert.equal(noSession, null, "没有 sessionId 不查交接历史");
});

test("annotateClaimedTasks：派生字段不修改入参、同会话缓存复用、标题规范化、handoff 独立字段", async () => {
	const entries = [
		{ pid: 1, sessionId: "sid-a" },
		{ pid: 2, sessionId: "sid-b" },
		{ pid: 3, sessionId: "sid-a" },
	];
	let taskboardCalls = 0;
	let handoffCalls = 0;
	const out = await annotateClaimedTasks(entries, {
		loaders: {
			taskboard: (target) => {
				taskboardCalls += 1;
				return target.sessionId === "sid-a"
					? {
							taskId: "t-a",
							title: "  标题\n换行  ",
							state: "doing",
							observedAt: "2026-12-30T00:00:00.000Z",
							expiresAt: "2026-12-30T01:00:00.000Z",
						}
					: null;
			},
			handoff: (target) => {
				handoffCalls += 1;
				return target.sessionId === "sid-b"
					? { historical: true, active: false, title: "历史交接", event: "swapped" }
					: null;
			},
		},
	});
	assert.equal(taskboardCalls, 2, "同一会话只查一次（按 sessionId+pid 缓存）");
	assert.equal(handoffCalls, 2, "handoff 历史上下文也按会话去重");
	assert.equal(entries[0].claimedTask, undefined, "入参对象不被改写");
	assert.equal(out[0].claimedTask.title, "标题 换行");
	assert.equal(out[0].claimedTask.taskId, "t-a");
	assert.equal(out[0].claimedTask.observedAt, "2026-12-30T00:00:00.000Z");
	assert.equal(out[0].claimedTask.expiresAt, "2026-12-30T01:00:00.000Z");
	assert.equal(out[0].handoffContext, null);
	assert.equal(out[1].claimedTask, null, "只有 handoff 历史的会话没有 claimedTask");
	assert.equal(out[1].handoffContext.historical, true);
	assert.equal(out[1].handoffContext.active, false);
	assert.equal(out[1].handoffContext.title, "历史交接");
	assert.equal(out[2].claimedTask.taskId, "t-a");
});
