import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import extension from "../extensions/pi-orchestrator.ts";
import { listTasks, readResult, readTask, upsertOrchestrator, writeTask } from "../src/ledger.mjs";
import { planGoal } from "../src/ops.mjs";
import { formatTaskTag } from "../src/protocol.mjs";
import { makeIsolation, makeTmpCwd, seedGoal, taskInput, withEnv } from "./helpers.mjs";

function createHost() {
	const tools = {};
	const commands = {};
	const events = {};
	const api = {
		registerTool: (def) => (tools[def.name] = def),
		registerCommand: (name, def) => (commands[name] = def),
		on: (event, handler) => ((events[event] ??= []).push(handler), undefined),
	};
	return { api, tools, commands, events };
}

function fakeCtx(cwd, sessionId, executeTool) {
	return {
		cwd,
		mode: "tui",
		ui: { notify: () => {} },
		sessionManager: { getSessionId: () => sessionId, getCwd: () => cwd },
		...(executeTool ? { executeTool } : {}),
	};
}

test("扩展：子进程（PI_SUBAGENT_CHILD=1）整包零注册", async () => {
	const host = createHost();
	await withEnv({ PI_SUBAGENT_CHILD: "1" }, async () => {
		extension(host.api);
	});
	assert.deepEqual(Object.keys(host.tools), []);
	assert.deepEqual(Object.keys(host.commands), []);
});

test("扩展：正常注册 5 工具 + /orch + 事件；orch_plan 非编排者被拒；orch_tick 批量派发", async () => {
	const iso = makeIsolation();
	try {
		const cwd = makeTmpCwd(iso);
		await withEnv(iso.env, async () => {
			const host = createHost();
			extension(host.api);
			assert.deepEqual(Object.keys(host.tools).sort(), ["delegate_goal", "orch_plan", "orch_status", "orch_submit_result", "orch_tick"]);
			assert.ok(host.commands.orch);
			assert.ok(host.events.session_start?.length);
			assert.ok(host.events.agent_end?.length);
			assert.ok(host.events.session_shutdown?.length);

			const { goal } = await seedGoal(iso, { tasks: [taskInput("t01")] });
			upsertOrchestrator(cwd, { sessionId: "orch-1", pid: 55, goalIds: [goal.goalId], lastSeenAt: new Date().toISOString() }, { env: process.env });
			const otherCtx = fakeCtx(cwd, "other-session");
			const denied = await host.tools.orch_plan.execute("id", { goalId: goal.goalId, tasks: [] }, undefined, undefined, otherCtx);
			assert.equal(denied.isError, true);
			assert.equal(denied.details.reason, "not-orchestrator");

			const calls = [];
			const executeTool = async (name, args) => {
				calls.push({ name, args });
				return { isError: false, result: { content: [{ type: "text", text: "started" }], details: { runs: [{ runId: "r-1" }] } } };
			};
			const orchCtx = fakeCtx(cwd, "orch-1", executeTool);
			const tick = await host.tools.orch_tick.execute("id", { goalId: goal.goalId, dispatch: true }, undefined, undefined, orchCtx);
			assert.equal(tick.isError, undefined);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].args.tasks.length, 1);
			const task = readTask(`${goal.goalId}-t01`, { env: process.env });
			assert.equal(task.state, "delivered");
			assert.equal(task.dispatch.runId, "r-1");

			const st = await host.tools.orch_status.execute("id", { goalId: goal.goalId }, undefined, undefined, orchCtx);
			assert.match(st.content[0].text, /goal g-/);
		});
	} finally {
		iso.cleanup();
	}
});

test("扩展 agent_end 兜底：未 submit 写 auto-captured；已有结果不覆盖", async () => {
	const iso = makeIsolation();
	try {
		const cwd = makeTmpCwd(iso);
		const other = makeTmpCwd(iso, "other-repo");
		await withEnv(iso.env, async () => {
			const host = createHost();
			extension(host.api);
			const { goal } = await seedGoal(iso, { tasks: [] });
			planGoal({
				goalId: goal.goalId,
				tasks: [taskInput("t01", { kind: "peer", role: "worker", cwd: other, brief: "long enough brief for peer task " + "x".repeat(40) })],
				env: process.env,
				now: Date.now(),
				actorSessionId: "orch-1",
			});
			const taskId = `${goal.goalId}-t01`;
			const t = readTask(taskId, { env: process.env });
			t.state = "delivered";
			t.dispatch = { attempt: 1, idempotencyKey: `${taskId}:a1`, deliverAs: "followUp", sentAt: new Date().toISOString() };
			t.timestamps.deliveredAt = new Date().toISOString();
			assert.equal(writeTask(t, { env: process.env }), true);
			upsertOrchestrator(cwd, { sessionId: "orch-1", pid: 55, goalIds: [goal.goalId], lastSeenAt: new Date().toISOString() }, { env: process.env });
			const messages = [
				{ role: "user", content: formatTaskTag({ taskId, attempt: 1, goalId: goal.goalId }) },
				{ role: "assistant", content: [{ type: "text", text: "finished the peer task" }] },
			];
			await host.events.agent_end[0]({ messages });
			const result = readResult(taskId, { env: process.env });
			assert.equal(result.verification, "auto-captured");
			assert.equal(result.checks.gate, "skip");
			assert.match(result.summary, /finished the peer task/);
			assert.equal(result.submittedBy.startsWith("pi-orch-auto@"), true);
			// 再跑一次不会覆盖
			await host.events.agent_end[0]({ messages: [messages[0], { role: "assistant", content: "second text" }] });
			assert.equal(readResult(taskId, { env: process.env }).summary, "finished the peer task");
			// unverified 在 status/digest 可见
			const st = await host.tools.orch_status.execute("id", { goalId: goal.goalId }, undefined, undefined, fakeCtx(cwd, "orch-1"));
			assert.match(st.content[0].text, /unverified=1/);
		});
	} finally {
		iso.cleanup();
	}
});
