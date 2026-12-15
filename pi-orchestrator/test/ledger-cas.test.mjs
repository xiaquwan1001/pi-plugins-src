import assert from "node:assert/strict";
import test from "node:test";

import { readResult, writeResultCas } from "../src/ledger.mjs";
import { submitResult } from "../src/ops.mjs";
import { validateResult } from "../src/protocol.mjs";
import { makeIsolation, seedGoal, taskInput } from "./helpers.mjs";

function envelope(taskId, attempt, summary = "done") {
	return {
		protocolVersion: 1,
		taskId,
		attempt,
		status: "done",
		summary,
		evidence: [],
		artifacts: [],
		checks: { gate: "skip" },
		verification: "worker-submitted",
		sideEffects: "none",
		needsResumeSchema: null,
		submittedBy: "pi-orch@1",
		submittedAt: "2026-12-15T00:00:00.000Z",
	};
}

test("result CAS：首次写胜、重复被拒、旧 attempt 拒、新 attempt 可覆盖", async () => {
	const iso = makeIsolation();
	try {
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01")] });
		const taskId = `${goal.goalId}-t01`;
		const env = iso.env;
		const now = Date.now();
		const first = writeResultCas(taskId, envelope(taskId, 1, "first"), { env, now });
		assert.equal(first.ok, true);
		const dup = writeResultCas(taskId, envelope(taskId, 1, "second"), { env, now });
		assert.equal(dup.ok, false);
		assert.equal(dup.reason, "duplicate");
		assert.equal(readResult(taskId, { env }).summary, "first", "首次保留");
		const overwrite = writeResultCas(taskId, envelope(taskId, 2, "attempt2"), { env, now });
		assert.equal(overwrite.ok, true);
		const stale = writeResultCas(taskId, envelope(taskId, 1, "stale"), { env, now });
		assert.equal(stale.ok, false);
		assert.equal(stale.reason, "stale-attempt");
		assert.equal(readResult(taskId, { env }).attempt, 2);
	} finally {
		iso.cleanup();
	}
});

test("submitResult：attempt 必须等于 dispatch.attempt（否则 stale-attempt），校验失败零写盘", async () => {
	const iso = makeIsolation();
	try {
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01")] });
		const taskId = `${goal.goalId}-t01`;
		const env = iso.env;
		const now = Date.now();
		const { readTask, writeTask } = await import("../src/ledger.mjs");
		const t = readTask(taskId, { env });
		t.dispatch = { attempt: 2, idempotencyKey: `${taskId}:a2`, deliverAs: "followUp", sentAt: new Date(now).toISOString() };
		t.state = "delivered";
		t.timestamps.deliveredAt = new Date(now).toISOString();
		assert.equal(writeTask(t, { env }), true);
		const stale = submitResult({ taskId, attempt: 1, payload: { status: "done", summary: "old" }, env, now, notify: false });
		assert.equal(stale.ok, false);
		assert.equal(stale.code, 3);
		assert.equal(stale.reason, "stale-attempt");
		const bad = submitResult({ taskId, attempt: 2, payload: { status: "bogus", summary: "x" }, env, now, notify: false });
		assert.equal(bad.ok, false);
		assert.equal(bad.code, 2);
		assert.equal(readResult(taskId, { env }), undefined, "校验失败零写盘");
		const good = submitResult({ taskId, attempt: 2, payload: { status: "done", summary: "ok" }, env, now, notify: false });
		assert.equal(good.ok, true);
		assert.equal(readResult(taskId, { env }).summary, "ok");
		// 校验器直接测 unknown field / auto-captured 拒绝
		const v = validateResult({ taskId, attempt: 2, status: "done", summary: "x", bogus: 1 }, { task: t });
		assert.equal(v.ok, false);
	} finally {
		iso.cleanup();
	}
});
