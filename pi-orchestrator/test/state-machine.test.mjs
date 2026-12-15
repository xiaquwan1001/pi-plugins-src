import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { appendAudit, canTransition, readTask, transitionTask, writeTask } from "../src/ledger.mjs";
import { makeIsolation, seedGoal, taskInput } from "./helpers.mjs";

test("状态机白名单：合法迁移通过，非法迁移拒绝并写 audit，终态不可逆", async () => {
	const iso = makeIsolation();
	try {
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01")] });
		const taskId = `${goal.goalId}-t01`;
		assert.equal(canTransition("proposed", "queued"), true);
		assert.equal(canTransition("queued", "submitted"), false);
		for (const terminal of ["done", "blocked", "failed", "timed_out", "cancelled"]) {
			for (const to of ["queued", "leased", "delivered", "submitted"]) {
				assert.equal(canTransition(terminal, to), false, `${terminal} -> ${to} must be illegal`);
			}
		}
		const env = iso.env;
		const now = Date.now();
		const before = readTask(taskId, { env });
		const bad = transitionTask(taskId, "submitted", { reason: "test", env, now, actorSessionId: "orch" });
		assert.equal(bad.ok, false);
		assert.equal(bad.reason, "illegal-transition");
		const after = readTask(taskId, { env });
		assert.equal(after.state, before.state, "非法迁移不得改文件");
		const audit = fs.readFileSync(path.join(iso.root, "agent", "state", "orchestrator", "audit.log"), "utf8");
		assert.match(audit, /transition\.rejected/);

		const r1 = transitionTask(taskId, "queued", { reason: "ready", env, now, actorSessionId: "orch" });
		assert.equal(r1.ok, true);
		const r2 = transitionTask(taskId, "leased", { reason: "slot", env, now, actorSessionId: "orch" });
		assert.equal(r2.ok, true);
		assert.equal(r2.task.dispatch?.attempt ?? 0, 0, "leased 本身不改 dispatch");
		const r3 = transitionTask(taskId, "delivered", {
			reason: "sent",
			env,
			now,
			actorSessionId: "orch",
			patch: { dispatch: { attempt: 1, idempotencyKey: `${taskId}:a1`, deliverAs: "followUp", sentAt: new Date(now).toISOString() } },
		});
		assert.equal(r3.ok, true);
		assert.ok(r3.task.timestamps.deliveredAt);
		const r4 = transitionTask(taskId, "submitted", {
			reason: "result",
			env,
			now,
			actorSessionId: "orch",
			patch: { result: { path: "/tmp/x", status: "done", summary: "ok", sha256: "0".repeat(64), verification: "worker-submitted" } },
		});
		assert.equal(r4.ok, true);
		const r5 = transitionTask(taskId, "done", { reason: "result", env, now, actorSessionId: "orch" });
		assert.equal(r5.ok, true);
		assert.ok(r5.task.timestamps.finishedAt);
		const r6 = transitionTask(taskId, "queued", { reason: "reopen", env, now, actorSessionId: "orch" });
		assert.equal(r6.ok, false, "终态不可逆");
	} finally {
		iso.cleanup();
	}
});

test("writeTask 拒绝未知顶层字段（不写 model 字段）与不完整终态", () => {
	const iso = makeIsolation();
	try {
		const ok = writeTask({
			protocolVersion: 1,
			taskId: "g-20261215-aaaaaaaa-t01",
			goalId: "g-20261215-aaaaaaaa",
			state: "proposed",
			timestamps: { proposedAt: "2026-12-15T00:00:00.000Z", queuedAt: null, deliveredAt: null, submittedAt: null, finishedAt: null },
			model: "forbidden",
		}, { env: iso.env });
		assert.equal(ok, false);
		const incomplete = writeTask({
			protocolVersion: 1,
			taskId: "g-20261215-aaaaaaaa-t01",
			goalId: "g-20261215-aaaaaaaa",
			state: "done",
			timestamps: { proposedAt: "2026-12-15T00:00:00.000Z", queuedAt: null, deliveredAt: null, submittedAt: null, finishedAt: null },
		}, { env: iso.env });
		assert.equal(incomplete, false, "终态缺 finishedAt 必须拒写");
		assert.equal(appendAudit({ event: "test", goalId: "g" }, { env: iso.env, now: Date.now() }), true);
	} finally {
		iso.cleanup();
	}
});
