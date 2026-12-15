import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { listDigests, readDigest, readGoal } from "../src/ledger.mjs";
import { digestBuild, tickGoal } from "../src/ops.mjs";
import { formatDigest } from "../src/protocol.mjs";
import { makeIsolation, seedGoal, taskInput } from "./helpers.mjs";

test("formatDigest 三闸：≤12 行 / 每行 ≤140 字符 / 总 ≤2560 字节；空夹具不发", () => {
	const goal = { goalId: "g-20261215-aaaaaaaa", state: "running", budget: { maxDigestLines: 12 } };
	assert.equal(formatDigest({ goal, tasks: [{ taskId: `${goal.goalId}-t01`, state: "queued" }], seq: 1 }).text, "");
	const tasks = [];
	for (let i = 1; i <= 30; i += 1) {
		const id = `${goal.goalId}-t${String(i).padStart(2, "0")}`;
		tasks.push({
			taskId: id,
			state: "done",
			result: {
				status: "done",
				summary: "s".repeat(400),
				evidence: [`cmd: ${"e".repeat(200)}`],
				artifacts: [`/${"a".repeat(300)}`],
				verification: "worker-submitted",
			},
			timestamps: { deliveredAt: "2026-12-15T00:00:00.000Z" },
			dispatch: { attempt: 1 },
		});
	}
	const d = formatDigest({ goal, tasks, seq: 3, ledgerPath: "/abs/goal.json" });
	assert.ok(d.lines <= 12);
	assert.ok(d.bytes <= 2560);
	for (const line of d.text.split("\n")) assert.ok(Array.from(line).length <= 140, `line too long: ${line.length}`);
	assert.equal(d.truncated, true);
});

test("digest build：无终态任务拒绝（exit 3 语义），有终态后落盘且 seq 单调", async () => {
	const iso = makeIsolation();
	try {
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01")] });
		const env = iso.env;
		const none = digestBuild({ goalId: goal.goalId, env, now: Date.now() });
		assert.equal(none.ok, false);
		assert.equal(none.reason, "nothing-to-digest");
		const { readTask, writeTask, readResult } = await import("../src/ledger.mjs");
		const taskId = `${goal.goalId}-t01`;
		const t = readTask(taskId, { env });
		t.state = "done";
		t.result = { path: "/tmp/x", status: "done", summary: "finished", sha256: "0".repeat(64), verification: "worker-submitted" };
		t.timestamps.finishedAt = new Date().toISOString();
		t.timestamps.proposedAt = t.timestamps.proposedAt ?? new Date().toISOString();
		assert.equal(writeTask(t, { env }), true);
		const now = Date.now();
		const first = digestBuild({ goalId: goal.goalId, env, now });
		assert.equal(first.ok, true);
		assert.equal(first.seq, 1);
		assert.ok(first.lines <= 12 && first.bytes <= 2560);
		assert.equal(fs.existsSync(first.path), true);
		assert.equal(readDigest(goal.goalId, 1, { env }).text, first.text);
		assert.equal(readGoal(goal.goalId, { env }).lastDigestSeq, 1);
		const second = digestBuild({ goalId: goal.goalId, env, now: now + 1 });
		assert.equal(second.seq, 2);
	} finally {
		iso.cleanup();
	}
});

test("5 分钟内多个终态合并为 1 条 digest（tickGoal 不再重复发）", async () => {
	const iso = makeIsolation();
	try {
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01"), taskInput("t02")] });
		const env = iso.env;
		const now = Date.now();
		const { listTasks, readTask, writeTask } = await import("../src/ledger.mjs");
		for (const t of listTasks(goal.goalId, { env })) {
			const cur = readTask(t.taskId, { env });
			cur.state = "done";
			cur.result = { path: "/tmp/r", status: "done", summary: `done ${t.taskId.slice(-3)}`, sha256: "0".repeat(64), verification: "worker-submitted" };
			cur.timestamps.finishedAt = new Date(now).toISOString();
			assert.equal(writeTask(cur, { env }), true);
		}
		const r1 = await tickGoal({ goalId: goal.goalId, env, now, dispatch: false });
		assert.equal(r1.ok, true);
		assert.equal(r1.digests.length, 1, "一条 digest 合并两个终态");
		assert.equal(readDigest(goal.goalId, 1, { env }).lines <= 12, true);
		const r2 = await tickGoal({ goalId: goal.goalId, env, now: now + 1000, dispatch: false });
		assert.equal(r2.digests.length, 0, "5 分钟内无新终态不得重复发");
		assert.equal(readGoal(goal.goalId, { env }).state, "complete");
		assert.equal(listDigests(goal.goalId, { env }).length, 1);
	} finally {
		iso.cleanup();
	}
});
