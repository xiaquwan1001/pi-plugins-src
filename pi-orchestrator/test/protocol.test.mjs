import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
	LIMITS,
	clampSummary,
	formatDigest,
	formatTaskTag,
	parseOrchTags,
	validateGoal,
	validatePlan,
	validateResult,
} from "../src/protocol.mjs";
import { makeIsolation, makeTmpCwd, taskInput } from "./helpers.mjs";

test("goal 校验：缺省预算、长度硬闸、goalId 形状", () => {
	const iso = makeIsolation();
	try {
		const cwd = makeTmpCwd(iso);
		const ok = validateGoal({ objective: "ship it", main: { sessionId: "s1", pid: 1, cwd } }, { now: 1_700_000_000_000 });
		assert.equal(ok.ok, true);
		assert.match(ok.value.goalId, /^g-\d{8}-[a-z0-9]{8}$/);
		assert.deepEqual(ok.value.budget, { maxMinutes: 60, maxTasks: 16, maxParallel: 4, maxDigestLines: 12 });
		const tooLong = validateGoal({ objective: "x".repeat(2001), main: { cwd } });
		assert.equal(tooLong.ok, false);
		assert.equal(tooLong.reason, "invalid-objective");
		const badBudget = validateGoal({ objective: "x", main: { cwd }, budget: { maxDigestLines: 99 } });
		assert.equal(badBudget.ok, false);
		assert.equal(badBudget.reason, "invalid-budget");
	} finally {
		iso.cleanup();
	}
});

test("plan 校验：brief 闸 / 同 cwd peer 闸 / 依赖深度与环 / ready-waiting", () => {
	const iso = makeIsolation();
	try {
		const cwd = makeTmpCwd(iso);
		const goal = validateGoal({ objective: "plan", main: { sessionId: "s", pid: 1, cwd } }).value;
		const empty = validatePlan({ goal, tasks: [taskInput("t01", { brief: "   " })], existingTasks: [] });
		assert.equal(empty.ok, false);
		assert.equal(empty.reason, "empty-brief");
		const tooBig = validatePlan({ goal, tasks: [taskInput("t01", { brief: "x".repeat(LIMITS.briefSubagentBytes + 1) })], existingTasks: [] });
		assert.equal(tooBig.ok, false);
		assert.equal(tooBig.reason, "brief-too-large");
		const sameCwdPeer = validatePlan({
			goal,
			tasks: [taskInput("t01", { kind: "peer", role: "researcher", cwd })],
			existingTasks: [],
		});
		assert.equal(sameCwdPeer.ok, false);
		assert.equal(sameCwdPeer.reason, "peer-same-cwd");
		const deep = validatePlan({
			goal,
			tasks: [
				taskInput("t01"),
				taskInput("t02", { deps: ["t01"] }),
				taskInput("t03", { deps: ["t02"] }),
				taskInput("t04", { deps: ["t03"] }),
			],
			existingTasks: [],
		});
		assert.equal(deep.ok, false);
		assert.equal(deep.reason, "depth-exceeded");
		const cyclic = validatePlan({
			goal,
			tasks: [taskInput("t01", { deps: ["t02"] }), taskInput("t02", { deps: ["t01"] })],
			existingTasks: [],
		});
		assert.equal(cyclic.ok, false);
		assert.equal(cyclic.reason, "dependency-cycle");
		const good = validatePlan({
			goal,
			tasks: [
				taskInput("t01"),
				taskInput("t02"),
				taskInput("t03", { deps: ["t01"] }),
				taskInput("t04", { role: "worker", writeScope: ["pi-mailbox/**"] }),
				taskInput("t05", { role: "worker", writeScope: ["pi-mailbox/src/**"] }),
			],
			existingTasks: [],
		});
		assert.equal(good.ok, true);
		assert.deepEqual(good.ready, ["t01", "t02", "t04", "t05"].map((x) => `${goal.goalId}-${x}`));
		assert.ok(good.waiting.includes(`${goal.goalId}-t03`));
		assert.ok(good.warnings.some((w) => w.includes("writeScope")));
	} finally {
		iso.cleanup();
	}
});

test("result 校验：summary 截断不整条拒、blocked needs 前缀、auto-captured 仅内部可写", () => {
	const task = { taskId: "g-20261215-aaaaaaaa-t01" };
	const r = validateResult(
		{
			taskId: task.taskId,
			attempt: 1,
			status: "done",
			summary: "line\n".repeat(10) + "x".repeat(700),
		},
		{ task, now: 1_700_000_000_000 },
	);
	assert.equal(r.ok, true);
	assert.ok(r.value.summary.length <= LIMITS.summaryChars);
	assert.ok(r.value.summary.split("\n").length <= LIMITS.summaryLines);
	assert.ok(r.warnings.includes("summary_truncated"));
	assert.equal(r.value.verification, "worker-submitted");
	const auto = validateResult({ taskId: task.taskId, attempt: 1, status: "done", summary: "ok", verification: "auto-captured" }, { task });
	assert.equal(auto.ok, false);
	const autoOk = validateResult({ taskId: task.taskId, attempt: 1, status: "done", summary: "ok", verification: "auto-captured" }, { task, allowAutoCaptured: true });
	assert.equal(autoOk.ok, true);
	const blocked = validateResult({ taskId: task.taskId, attempt: 1, status: "blocked", summary: "waiting on a human" }, { task });
	assert.equal(blocked.ok, true);
	assert.match(blocked.value.summary, /^needs:/);
	assert.ok(blocked.warnings.includes("needs_missing"));
	assert.equal(clampSummary("", {}), "(empty summary)");
});

test("标签解析与 digest 截断（行/字符/字节三闸 + unverified 前缀）", () => {
	const tag = formatTaskTag({ taskId: "g-20261215-aaaaaaaa-t01", attempt: 2, goalId: "g-20261215-aaaaaaaa" });
	assert.deepEqual(parseOrchTags(`hello\n${tag}\nworld`), {
		kind: "task",
		taskId: "g-20261215-aaaaaaaa-t01",
		attempt: 2,
		goalId: "g-20261215-aaaaaaaa",
	});
	const goal = { goalId: "g-20261215-aaaaaaaa", state: "running", budget: { maxDigestLines: 12 } };
	const empty = formatDigest({ goal, tasks: [{ taskId: `${goal.goalId}-t01`, state: "delivered" }], seq: 1 });
	assert.equal(empty.text, "");
	const tasks = [];
	for (let i = 1; i <= 20; i += 1) {
		const id = `${goal.goalId}-t${String(i).padStart(2, "0")}`;
		tasks.push({
			taskId: id,
			state: "done",
			result: {
				status: "done",
				summary: `summary-${i} ` + "x".repeat(300),
				evidence: [`cmd: ${"e".repeat(120)}`],
				artifacts: [`/tmp/${"a".repeat(200)}`],
				verification: i === 1 ? "auto-captured" : "worker-submitted",
			},
			timestamps: { deliveredAt: "2026-12-15T00:00:00.000Z" },
			dispatch: { attempt: 1 },
		});
	}
	const d = formatDigest({ goal, tasks, seq: 2, unverifiedTaskIds: new Set([tasks[0].taskId]), ledgerPath: "/abs/goal.json" });
	assert.ok(d.lines <= 12, `lines=${d.lines}`);
	assert.ok(d.bytes <= 2560, `bytes=${d.bytes}`);
	assert.ok(d.text.split("\n").every((line) => Array.from(line).length <= 140));
	assert.match(d.text, /done\? \(unverified\)/);
});
