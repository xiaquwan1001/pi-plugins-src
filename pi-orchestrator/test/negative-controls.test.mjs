import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { listTasks, readResult, readTask, writeTask } from "../src/ledger.mjs";
import { planGoal, submitResult, tickGoal } from "../src/ops.mjs";
import { makeIsolation, seedGoal, taskInput } from "./helpers.mjs";

test("阴性控制：空/超长 brief 整批拒且零写盘（无 brief 文件、无 task 文件）", async () => {
	const iso = makeIsolation();
	try {
		const { goal } = await seedGoal(iso, { tasks: [] });
		const r1 = planGoal({ goalId: goal.goalId, tasks: [taskInput("t01", { brief: "" })], env: iso.env, now: Date.now() });
		assert.equal(r1.ok, false);
		assert.equal(r1.reason, "empty-brief");
		const r2 = planGoal({ goalId: goal.goalId, tasks: [taskInput("t01", { brief: "x".repeat(13 * 1024) })], env: iso.env, now: Date.now() });
		assert.equal(r2.ok, false);
		assert.equal(r2.reason, "brief-too-large");
		assert.equal(listTasks(goal.goalId, { env: iso.env }).length, 0);
		const briefs = path.join(iso.root, "agent", "state", "orchestrator", "briefs");
		assert.equal(fs.existsSync(briefs) ? fs.readdirSync(briefs).length : 0, 0);
	} finally {
		iso.cleanup();
	}
});

test("阴性控制：mailbox 通知失败不影响 result 落盘；delivered 无 result 不算 done", async () => {
	const iso = makeIsolation();
	try {
		const { goal, cwd } = await seedGoal(iso, { tasks: [taskInput("t01")] });
		const env = { ...iso.env };
		const { upsertOrchestrator } = await import("../src/ledger.mjs");
		upsertOrchestrator(cwd, { sessionId: "orch-1", pid: 1, goalIds: [goal.goalId], lastSeenAt: new Date().toISOString() }, { env });
		const taskId = `${goal.goalId}-t01`;
		const t = readTask(taskId, { env });
		t.state = "delivered";
		t.dispatch = { attempt: 1, idempotencyKey: `${taskId}:a1`, deliverAs: "followUp", sentAt: new Date().toISOString() };
		t.timestamps.deliveredAt = new Date().toISOString();
		assert.equal(writeTask(t, { env }), true);
		// 通知失败（stub exit 4）
		const prev = env.FAKE_MAILBOX_EXIT;
		env.FAKE_MAILBOX_EXIT = "4";
		const r = submitResult({ taskId, attempt: 1, payload: { status: "done", summary: "ok" }, env, now: Date.now(), notify: true });
		if (prev === undefined) delete env.FAKE_MAILBOX_EXIT;
		else env.FAKE_MAILBOX_EXIT = prev;
		assert.equal(r.ok, true);
		assert.equal(r.notified, false);
		assert.equal(readResult(taskId, { env }).status, "done");
		// delivered 且没有 result 的任务不算 done
		const { goal: goal2 } = await seedGoal(iso, { objective: "second", tasks: [taskInput("t02")] });
		const tid2 = `${goal2.goalId}-t02`;
		const t2 = readTask(tid2, { env });
		t2.state = "delivered";
		t2.dispatch = { attempt: 1, idempotencyKey: `${tid2}:a1`, deliverAs: "followUp", sentAt: new Date().toISOString() };
		t2.timestamps.deliveredAt = new Date().toISOString();
		assert.equal(writeTask(t2, { env }), true);
		const tr = await tickGoal({ goalId: goal2.goalId, env, now: Date.now(), dispatch: false });
		assert.equal(tr.ok, true);
		assert.equal(readTask(tid2, { env }).state, "delivered");
	} finally {
		iso.cleanup();
	}
});

test("阴性控制：spawn 失败不写 session-spawn 账本（本包不写它），peer 任务按分类回队/失败", async () => {
	const iso = makeIsolation();
	try {
		const other = path.join(iso.root, "other-repo");
		fs.mkdirSync(other, { recursive: true });
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01", { kind: "peer", cwd: other })] });
		const provider = { version: 1, async spawn() { return { ok: false, reason: "cwd_not_allowed", message: "denied" }; } };
		const r = await tickGoal({ goalId: goal.goalId, env: iso.env, now: Date.now(), actorSessionId: "orch", dispatch: true, executeTool: async () => ({ isError: false }), provider });
		assert.equal(r.ok, true);
		const t = listTasks(goal.goalId, { env: iso.env })[0];
		assert.equal(t.state, "failed");
		assert.equal(t.lastError.retryable, false);
		const spawnsDir = path.join(iso.root, "agent", "state", "session-spawn");
		assert.equal(fs.existsSync(spawnsDir), false, "本包不写 session-spawn（spawn 失败零写盘）");
	} finally {
		iso.cleanup();
	}
});
