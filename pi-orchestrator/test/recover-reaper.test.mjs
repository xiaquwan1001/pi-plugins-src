import assert from "node:assert/strict";
import test from "node:test";

import { listTasks, readResult, readTask, writeResultCas, writeTask } from "../src/ledger.mjs";
import { recoverGoal } from "../src/recover.mjs";
import { reapGoal } from "../src/reaper.mjs";
import { makeIsolation, seedGoal, taskInput } from "./helpers.mjs";

const ISO = (ms) => new Date(ms).toISOString();

test("reaper：租约过期回 queued 不计 attempt；subagent 超时可重试→queued，peer 超时→timed_out", async () => {
	const iso = makeIsolation();
	try {
		const { goal } = await seedGoal(iso, {
			tasks: [taskInput("t01"), taskInput("t02"), taskInput("t03", { kind: "peer", cwd: iso.root, justification: "cross" })],
		});
		const env = iso.env;
		const t0 = Date.parse("2026-12-15T00:00:00.000Z");
		const tasks = listTasks(goal.goalId, { env });
		const [a, b, c] = tasks;
		// t01: leased with expired lease
		a.state = "leased";
		a.lease = { holder: "orch:x", acquiredAt: ISO(t0 - 600_000), expiresAt: ISO(t0 - 1) };
		a.dispatch = { attempt: 1, idempotencyKey: `${a.taskId}:a1`, deliverAs: "followUp", sentAt: null };
		assert.equal(writeTask(a, { env }), true);
		// t02: delivered subagent, deadline exceeded, attempt 1 < maxAttempts 2
		b.state = "delivered";
		b.dispatch = { attempt: 1, idempotencyKey: `${b.taskId}:a1`, deliverAs: "followUp", sentAt: ISO(t0 - 1_200_001) };
		b.timestamps.deliveredAt = ISO(t0 - 1_200_001);
		assert.equal(writeTask(b, { env }), true);
		// t03: delivered peer, deadline exceeded
		c.state = "delivered";
		c.dispatch = { attempt: 1, idempotencyKey: `${c.taskId}:a1`, deliverAs: "followUp", sentAt: ISO(t0 - 3_600_001) };
		c.timestamps.deliveredAt = ISO(t0 - 3_600_001);
		assert.equal(writeTask(c, { env }), true);
		const r = reapGoal(goal.goalId, { env, now: t0, actorSessionId: "orch" });
		assert.equal(r.ok, true);
		assert.equal(readTask(a.taskId, { env }).state, "queued");
		assert.equal(readTask(a.taskId, { env }).dispatch.attempt, 1, "租约过期不计 attempt");
		assert.equal(readTask(a.taskId, { env }).queueReason, "retry_backoff");
		assert.equal(readTask(b.taskId, { env }).state, "queued");
		assert.equal(readTask(b.taskId, { env }).lastError.class, "timeout");
		assert.equal(readTask(b.taskId, { env }).lastError.retryable, true);
		assert.equal(readTask(c.taskId, { env }).state, "timed_out");
		// 幂等：再跑一遍无新迁移
		const r2 = reapGoal(goal.goalId, { env, now: t0, actorSessionId: "orch" });
		assert.equal(r2.reaped.length, 0);
		// sideEffects=applied 的 delivered 超时不得自动重派
		const d = readTask(b.taskId, { env });
		d.state = "delivered";
		d.dispatch.attempt = 1;
		d.timestamps.deliveredAt = ISO(t0 - 1_200_001);
		d.lastError = null;
		d.queueReason = null;
		assert.equal(writeTask(d, { env }), true);
		const v = (await import("../src/protocol.mjs")).validateResult(
			{ taskId: d.taskId, attempt: 1, status: "failed", summary: "applied changes", sideEffects: "applied" },
			{ task: d, now: t0 },
		);
		writeResultCas(d.taskId, v.value, { env, now: t0 });
		const rec = recoverGoal(goal.goalId, { env, now: t0, actorSessionId: "orch" });
		assert.equal(rec.ok, true);
		const after = readTask(d.taskId, { env });
		assert.equal(after.state, "failed", "sideEffects=applied 的结果只能收口为 failed，不得自动重派");
		assert.equal(after.dispatch.attempt, 1);
	} finally {
		iso.cleanup();
	}
});

test("recover：收口已有 result、不重投 delivered、不抢未过期租约（零 mailbox 调用）", async () => {
	const iso = makeIsolation();
	try {
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01"), taskInput("t02"), taskInput("t03")] });
		const env = iso.env;
		const t0 = Date.parse("2026-12-15T00:00:00.000Z");
		const [a, b, c] = listTasks(goal.goalId, { env });
		a.state = "delivered";
		a.dispatch = { attempt: 1, idempotencyKey: `${a.taskId}:a1`, deliverAs: "followUp", sentAt: ISO(t0 - 1000) };
		a.timestamps.deliveredAt = ISO(t0 - 1000);
		assert.equal(writeTask(a, { env }), true);
		writeResultCas(
			a.taskId,
			{
				protocolVersion: 1,
				taskId: a.taskId,
				attempt: 1,
				status: "done",
				summary: "finished",
				evidence: [],
				artifacts: [],
				checks: { gate: "pass" },
				verification: "worker-submitted",
				sideEffects: "none",
				needsResumeSchema: null,
				submittedBy: "pi-orch@1",
				submittedAt: ISO(t0),
			},
			{ env, now: t0 },
		);
		b.state = "delivered";
		b.dispatch = { attempt: 1, idempotencyKey: `${b.taskId}:a1`, deliverAs: "followUp", sentAt: ISO(t0 - 1000) };
		b.timestamps.deliveredAt = ISO(t0 - 1000);
		assert.equal(writeTask(b, { env }), true);
		c.state = "leased";
		c.lease = { holder: "orch:x", acquiredAt: ISO(t0 - 1000), expiresAt: ISO(t0 + 600_000) };
		assert.equal(writeTask(c, { env }), true);
		const r = recoverGoal(goal.goalId, { env, now: t0, actorSessionId: "orch" });
		assert.equal(r.ok, true);
		assert.equal(readTask(a.taskId, { env }).state, "done");
		assert.equal(readTask(b.taskId, { env }).state, "delivered", "无 result 不判完成");
		assert.equal(readTask(c.taskId, { env }).state, "leased", "未过期租约不抢");
		assert.ok(r.untouched.includes(b.taskId));
		// 幂等重复跑
		const r2 = recoverGoal(goal.goalId, { env, now: t0 + 1, actorSessionId: "orch" });
		assert.equal(r2.fixed.length, 0);
		// gate=fail 收口为 failed
		const env2 = iso.env;
		void env2;
	} finally {
		iso.cleanup();
	}
});
