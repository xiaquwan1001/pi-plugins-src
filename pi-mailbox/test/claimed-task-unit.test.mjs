// `pi-mailbox/tasks` 纯读面单元：来源优先级 / 单来源失败继续下一个 / 全失败 fail-open null /
// kill switch 零调用 / annotate 按会话去重且不改入参。
import assert from "node:assert/strict";
import test from "node:test";

import { CLAIMED_TASK_API_VERSION, annotateClaimedTasks, readClaimedTask } from "../src/claimed-task.mjs";

test("来源优先级：taskboard 命中则不调用 handoff；taskboard 失败/空时回退 handoff", async () => {
	assert.equal(CLAIMED_TASK_API_VERSION, 1);
	const calls = [];
	const entry = { sessionId: "sid-1", pid: 123, cwd: "/repo" };
	const taskboard = () => {
		calls.push("taskboard");
		return { source: "taskboard", taskId: "t-1", title: "任务", state: "doing", attempt: 2 };
	};
	const handoff = () => {
		calls.push("handoff");
		return { source: "handoff", title: "交接任务", briefFile: "/x.md" };
	};
	const first = await readClaimedTask(entry, { loaders: { taskboard, handoff } });
	assert.equal(first.source, "taskboard");
	assert.equal(first.taskId, "t-1");
	assert.deepEqual(calls, ["taskboard"]);

	calls.length = 0;
	const second = await readClaimedTask(entry, {
		loaders: {
			taskboard: () => {
				throw new Error("db unavailable");
			},
			handoff,
		},
	});
	assert.equal(second.source, "handoff");
	assert.equal(second.title, "交接任务");
	assert.equal(second.attempt, null);
	assert.deepEqual(calls, ["handoff"]);
});

test("fail-open：全部来源抛错/缺失 ⇒ null；kill switch 不调用任何来源", async () => {
	const entry = { sessionId: "sid-2", pid: 5 };
	const none = await readClaimedTask(entry, {
		loaders: {
			taskboard: () => {
				throw new Error("boom");
			},
			handoff: null,
		},
	});
	assert.equal(none, null);
	const missing = await readClaimedTask({}, { loaders: { taskboard: () => ({ title: "x" }) } });
	assert.equal(missing, null, "没有 sessionId/pid 不查");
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
});

test("annotateClaimedTasks：派生字段不修改入参、同会话缓存复用、标题规范化", async () => {
	const entries = [
		{ pid: 1, sessionId: "sid-a" },
		{ pid: 2, sessionId: "sid-b" },
		{ pid: 3, sessionId: "sid-a" },
	];
	let calls = 0;
	const out = await annotateClaimedTasks(entries, {
		loaders: {
			taskboard: (target) => {
				calls += 1;
				return target.sessionId === "sid-a" ? { taskId: "t-a", title: "  标题\n换行  ", state: "doing" } : null;
			},
		},
	});
	assert.equal(calls, 2, "同一会话只查一次（按 sessionId+pid 缓存）");
	assert.equal(entries[0].claimedTask, undefined, "入参对象不被改写");
	assert.equal(out[0].claimedTask.title, "标题 换行");
	assert.equal(out[0].claimedTask.taskId, "t-a");
	assert.equal(out[1].claimedTask, null);
	assert.equal(out[2].claimedTask.taskId, "t-a");
});
