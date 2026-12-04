import assert from "node:assert/strict";
import test from "node:test";

import {
	REVIEW_SCHEMA,
	buildScript,
	resolveResource,
	validateArgs,
} from "../extensions/pi-review-chain.ts";

// ------------------------------------------------------------ 参数校验

test("validateArgs: 默认值", () => {
	const checked = validateArgs({ task: "复核当前 diff" });
	assert.ok("args" in checked);
	assert.deepEqual(checked.args, { task: "复核当前 diff", fix: true, rounds: 1, reviewer: "reviewer" });
});

test("validateArgs: 拒绝未知字段 / 空 task / 越界 rounds / 未知 reviewer", () => {
	assert.ok("error" in validateArgs({ task: "x", gate: "rm -rf /" }));
	assert.ok("error" in validateArgs({ task: "   " }));
	assert.ok("error" in validateArgs({ task: "x", rounds: 3 }));
	assert.ok("error" in validateArgs({ task: "x", reviewer: "worker" }));
	assert.ok("error" in validateArgs({ task: "x".repeat(5000) }));
	assert.ok("error" in validateArgs({ task: "x", fix: "yes" }));
});

test("resolveResource: 错误透传成 { error }，不含未捕获异常", () => {
	const bad = resolveResource({ task: "x", rounds: 9 });
	assert.ok("error" in bad);
	const good = resolveResource({ task: "x" });
	assert.ok("script" in good);
});

// --------------------------------------------------- 用假 runs 执行生成的脚本

/** 执行 workflow 脚本（顶层 return + await），返回 { value, calls }。 */
async function runScript(script, fakeRuns) {
	const factory = new Function("runs", `return (async () => {\n${script}\n})()`);
	return { value: await factory(fakeRuns), calls: fakeRuns.calls };
}

function fakeRuns(plan) {
	const calls = [];
	return {
		calls,
		async run(key, params) {
			calls.push({ key, params });
			const step = plan[key];
			if (!step) throw new Error(`unexpected child '${key}'`);
			return step(params, calls);
		},
	};
}

const blocked = {
	ok: true,
	structuredOutput: { verdict: "blocked", p0: ["missing null check"], p1: ["no test for retry"] },
	output: "full review prose that must not reach the parent",
	outputReference: "/tmp/review.md",
};

test("ok verdict: 只跑 review，父侧返回值不含 findings 正文", async () => {
	const runs = fakeRuns({
		review1: () => ({ ok: true, structuredOutput: { verdict: "ok" }, output: "prose", outputReference: "/tmp/r.md" }),
	});
	const { value, calls } = await runScript(buildScript({ task: "t", fix: true, rounds: 1, reviewer: "reviewer" }), runs);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].key, "review1");
	assert.equal(calls[0].params.agent, "reviewer");
	assert.equal(calls[0].params.outputSchema.properties.verdict.enum.join(), REVIEW_SCHEMA.properties.verdict.enum.join());
	assert.deepEqual(value, { verdict: "ok", round: 1, blockers: 0, review: "/tmp/r.md" });
	assert.ok(!JSON.stringify(value).includes("prose"), "父侧返回值不得带 review 正文");
});

test("blocked + fix: findings 只拼进 fix 的 task，返回只有计数", async () => {
	const runs = fakeRuns({
		review1: () => blocked,
		fix: () => ({ ok: true, output: "changed a.ts", outputReference: "/tmp/fix.md" }),
	});
	const { value, calls } = await runScript(buildScript({ task: "t", fix: true, rounds: 1, reviewer: "reviewer" }), runs);
	assert.deepEqual(calls.map((c) => c.key), ["review1", "fix"]);
	assert.match(calls[1].params.task, /missing null check/);
	assert.match(calls[1].params.task, /no test for retry/);
	assert.match(calls[1].params.task, /\/tmp\/review\.md/);
	assert.equal(calls[1].params.agent, "worker");
	assert.deepEqual(value, {
		verdict: "fixed",
		round: 1,
		fixed: 2,
		review: "/tmp/review.md",
		fixReport: "/tmp/fix.md",
		next: "rounds=1: 未再复核",
	});
	assert.ok(!JSON.stringify(value).includes("null check"));
});

test("blocked + fix=false: 不派 worker，交回父会话决定", async () => {
	const runs = fakeRuns({ review1: () => blocked });
	const { value, calls } = await runScript(buildScript({ task: "t", fix: false, rounds: 1, reviewer: "reviewer" }), runs);
	assert.deepEqual(calls.map((c) => c.key), ["review1"]);
	assert.equal(value.verdict, "blocked");
	assert.equal(value.blockers, 2);
	assert.match(value.next, /parent decides/);
});

test("rounds=2: 修复后再复核，仍未清空则 verdict=blocked", async () => {
	const runs = fakeRuns({
		review1: () => blocked,
		fix: () => ({ ok: true, output: "fixed two", outputReference: "/tmp/fix.md" }),
		review2: () => ({ ok: true, structuredOutput: { verdict: "blocked", p0: [], p1: ["edge case untested"] } }),
	});
	const { value, calls } = await runScript(buildScript({ task: "t", fix: true, rounds: 2, reviewer: "reviewer" }), runs);
	assert.deepEqual(calls.map((c) => c.key), ["review1", "fix", "review2"]);
	assert.match(calls[2].params.task, /fixed two/, "第二轮 review 的 task 要带上一轮修复摘要");
	assert.equal(value.verdict, "blocked");
	assert.equal(value.round, 2);
	assert.equal(value.blockers, 1);
	assert.equal(value.fixed, 2);
});

test("rounds=2 且第二轮清空: verdict=fixed", async () => {
	const runs = fakeRuns({
		review1: () => blocked,
		fix: () => ({ ok: true, output: "done" }),
		review2: () => ({ ok: true, structuredOutput: { verdict: "ok" } }),
	});
	const { value } = await runScript(buildScript({ task: "t", fix: true, rounds: 2, reviewer: "reviewer" }), runs);
	assert.equal(value.verdict, "fixed");
	assert.equal(value.blockers, 0);
});

test("子代理失败: 抛错而不是静默返回 ok", async () => {
	const runs = fakeRuns({ review1: () => ({ ok: false, status: "failed", error: "boom" }) });
	await assert.rejects(
		() => runScript(buildScript({ task: "t", fix: true, rounds: 1, reviewer: "reviewer" }), runs),
		/review child failed: boom/,
	);
});

test("output 参数: 只有给了路径才 file-only", async () => {
	const withOut = fakeRuns({ review1: () => ({ ok: true, structuredOutput: { verdict: "ok" } }) });
	await runScript(buildScript({ task: "t", fix: true, rounds: 1, reviewer: "reviewer", output: "reports/review.md" }), withOut);
	assert.equal(withOut.calls[0].params.outputMode, "file-only");
	assert.equal(withOut.calls[0].params.output, "reports/review.md");

	const plain = fakeRuns({ review1: () => ({ ok: true, structuredOutput: { verdict: "ok" } }) });
	await runScript(buildScript({ task: "t", fix: true, rounds: 1, reviewer: "reviewer" }), plain);
	assert.equal(plain.calls[0].params.outputMode, undefined);
});

test("task 文本里的引号/反引号不会破坏生成的脚本", async () => {
	const task = 'fix `a` and "b" \\ ${process.exit(1)} </script>';
	const runs = fakeRuns({ review1: () => ({ ok: true, structuredOutput: { verdict: "ok" } }) });
	const { calls } = await runScript(buildScript({ task, fix: true, rounds: 1, reviewer: "reviewer" }), runs);
	assert.ok(calls[0].params.task.startsWith(task));
});
