// ticket 03 —— Race & timeout discipline：一次**失败**的配置应用永远不踢起（never silent fallback 的时序加固半部）。
//
// ticket 02 之后 happy path 与同步 mismatch 已经能工作；本文件把每一个**异步**出口都变诚实：
// 迟到确认、错误、取消、上界超时 —— 任何一条都绝不能在配置应用失败（或已被宣告失败）之后把 kickoff 排进队。
// 无人值守的链要么可见地停住，要么把配额花在错误 model 上 —— 二者都不允许。
//
// 本文件钉三件事（spec §6.2.1 / §7 / ticket 03 状态纪律）：
//   1. **apply-timeout 竞态**：替换侧 apply 挂在不可取消的 `setModel` 上、越过外层上界才 resolve ⇒ 旧侧
//      经审计 verdict 通道认出「换手已落地、应用未达终态」，记 `swapped`(lateConfirm) + 另落
//      `config-apply-failed(reason:"apply-timeout")`，**不**落 `config-applied`、**不**踢起；迟到的成功
//      resolve 不许把已宣告的失败「复活」（`failed` 是终态，`failed → verified` 永不发生，失败宣告之后
//      不再 setThinkingLevel）。
//   2. **扣下编排**（readback 漂移）：替换侧回读漂移 ⇒ kickoff 整体扣下 + 审计 `swapped` **加上**
//      `config-apply-failed`(readback-mismatch, target-vs-actual) + 替换侧 UI 一条 error notify
//      （target-vs-actual + brief 落盘路径 + 就地恢复程序），**不**建议重跑 handoff 命令。
//   3. **faithful happy path**：保真 `session_start` 顺序下应用+验证通过 ⇒ `config-applied` + kickoff 注入
//      （configOutcome 单向态不破坏成功路径）。
//
// 竞态形状靠 harness 的 opt-in `faithfulSessionStart`（默认 OFF = 今日行为，故 handoff/last-handoff 测试
// 不受影响）：`newSession` 在 withSession **之前**发出替换侧 `session_start`（真宿主
// `finishSessionReplacement` → `rebindSession` → `await emit(session_start)` → `await withSession` 的顺序保真）。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { auditPath } from "../src/audit-log.ts";
import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"Ship the release notes for pi-agent-handoff 0.1.0: read /home/me/pi-agent-handoff/CHANGELOG.md, " +
	"add the 0.1.0 section, then verify with `npm run validate` and report the exit code.";

const MODEL = { provider: "anthropic", id: "claude-opus-4-1" };
const DRIFT_MODEL = { provider: "openai", id: "gpt-5-codex" };

/** 外层上界：比 wait-timeout 的 25 还短，保证竞态里 `setModel` 还没 resolve 上界就到点。 */
const WAIT_MS = 25;
/** 挂住的 `setModel` 在 200ms 后才 resolve —— 远晚于上界，造出「迟到成功」的竞态形状。 */
const HANG_MS = 200;
/** 等迟到 resolve + 替换侧 stop rule + 孤儿 withSession 全部跑完的余量。 */
const SETTLE_MS = 500;

async function setup(options = {}) {
	const agent = makeAgentDir();
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), options);
	const stateDir = join(agent.dir, "state", "agent-handoff");
	const read = () => {
		const file = auditPath(stateDir);
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	};
	return { agent, host, read, lastHandoffFile: join(stateDir, "last-handoff.json") };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 轮询直到 `done` 为真（或到 maxMs 兜底），再留一小段让 resolve 之后的同步收尾（stop rule、孤儿
 * withSession）跑完。比裸 sleep 稳：不依赖定时器精度，也不会把整轮测试挂住。
 */
async function waitFor(done, maxMs = 2000) {
	const start = Date.now();
	while (!done() && Date.now() - start < maxMs) await delay(10);
	await delay(30); // resolve 之后的同步收尾窗口
}

test("apply-timeout 竞态：setModel 越过上界才 resolve ⇒ swapped(lateConfirm) + config-apply-failed(apply-timeout)，无 config-applied、无 kickoff、failed 保持终态", async () => {
	let setModelResolved = false;
	const { agent, host, read } = await setup({
		model: MODEL,
		thinkingLevel: "high",
		faithfulSessionStart: true,
		// 替换侧 apply 挂在 setModel 上、200ms 后才成功 resolve —— 晚于上界（25ms）⇒ 迟到成功。
		setModel: async () => {
			await delay(HANG_MS);
			setModelResolved = true;
			return true;
		},
	});
	process.env.PI_AGENT_HANDOFF_WAIT_MS = String(WAIT_MS);
	try {
		await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });

		// 上界在替换侧 apply 还挂在 setModel 时就到点 ⇒ 旧侧命令返回（超时分支）。
		await host.command("");

		// 此刻旧侧已返回；换手已由替换侧 session_start 的 recordSwapOnStart 经审计确认。
		const events = read();
		const lateConfirmed = events.filter((e) => e.event === "swapped" && e.lateConfirm === true);
		const failed = events.filter((e) => e.event === "config-apply-failed");
		const applied = events.filter((e) => e.event === "config-applied");
		assert.equal(lateConfirmed.length, 1, "换手如实上报（迟到确认口径）");
		assert.equal(failed.length, 1, "并**单独**宣告一条配置应用失败");
		assert.equal(failed[0].reason, "apply-timeout", "上界到点而应用未达终态");
		assert.equal(failed[0].target?.model?.id, MODEL.id, "failed 行带目标（对账用）");
		assert.equal(failed[0].actual, undefined, "apply-timeout 形状替换侧从未完成 session_start ⇒ 无实况可比，不猜");
		assert.equal(applied.length, 0, "绝不可落 config-applied：应用未达终态");
		assert.equal(events.filter((e) => e.event === "refuse" && e.reason === "timeout").length, 0, "竞态路径不回滚、不拒收");
		assert.equal(host.calls.sendUserMessage.length, 0, "无 kickoff 入队");

		// 迟到的成功 resolve 不许把已宣告的失败「复活」：failed 是终态。
		await waitFor(() => setModelResolved);
		assert.deepEqual(
			host.configCalls,
			["setModel"],
			`失败宣告之后不再 setThinkingLevel（configOutcome=failed 终态；实际：${host.configCalls.join("→")}）`,
		);
		assert.equal(read().filter((e) => e.event === "config-applied").length, 0, "迟到成功不复活成 config-applied");
		assert.equal(host.calls.sendUserMessage.length, 0, "始终无 kickoff");
		assert.equal(
			read().filter((e) => e.event === "config-apply-failed" && e.reason !== "apply-timeout").length,
			0,
			"失败宣告之后不再落任何其它配置审计",
		);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("扣下编排：替换侧回读 model 漂移 ⇒ kickoff 整体扣下、审计 swapped + config-apply-failed(readback-mismatch)、error notify 带 target-vs-actual + brief 路径 + 就地恢复（不建议重跑）", async () => {
	const { agent, host, read } = await setup({
		model: MODEL,
		thinkingLevel: "high",
		replacementModel: DRIFT_MODEL, // 替换侧回读漂移 ⇒ 旧侧扣下
	});
	try {
		const recorded = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		await host.command("");

		assert.equal(host.calls.sendUserMessage.length, 0, "漂移 ⇒ kickoff 绝不入队");
		const events = read();
		const swapped = events.filter((e) => e.event === "swapped");
		const failed = events.filter((e) => e.event === "config-apply-failed");
		assert.equal(swapped.length, 1, "换手仍然发生（正常出口记 swapped）");
		assert.equal(failed.length, 1, "扣下被如实宣告");
		assert.equal(failed[0].reason, "readback-mismatch", "旧侧 §6.3 验证矩阵漂移宣告");
		assert.deepEqual(failed[0].target?.model, MODEL, "target-vs-actual：目标是捕获的 model");
		assert.deepEqual(failed[0].actual?.model, DRIFT_MODEL, "target-vs-actual：actual 是替换侧实况读回");
		assert.equal(events.filter((e) => e.event === "config-applied").length, 0, "漂移 ⇒ 不落 config-applied");

		const errNotify = host.notes.find((n) => n.kind === "error");
		assert.ok(errNotify, "扣下在替换侧 UI 上报一条 error notify");
		assert.match(errNotify.message, /Inherited config did not apply/);
		assert.match(errNotify.message, new RegExp(`${MODEL.provider}/${MODEL.id}`), "notify 带 target");
		assert.match(errNotify.message, new RegExp(`${DRIFT_MODEL.provider}/${DRIFT_MODEL.id}`), "notify 带 actual");
		assert.match(errNotify.message, /recover in place/, "notify 给就地恢复程序");
		assert.ok(errNotify.message.includes(recorded.details.briefFile), "notify 带 brief 落盘路径");
		assert.doesNotMatch(errNotify.message, /handoff-new/, "明确**不**建议重跑 handoff 命令");
		assert.equal(host.notes.filter((n) => /Handoff done/.test(n.message)).length, 0, "扣下的换手不打『完成』notify");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("faithful happy path：保真 session_start 下应用+验证通过 ⇒ config-applied + kickoff 注入（configOutcome=verified 不破坏成功路径）", async () => {
	const { agent, host, read } = await setup({
		model: MODEL,
		thinkingLevel: "high",
		faithfulSessionStart: true,
	});
	try {
		await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		await host.command("");

		assert.equal(host.calls.sendUserMessage.length, 1, "验证通过 ⇒ kickoff 注入");
		assert.deepEqual(host.configCalls, ["setModel", "setThinkingLevel"], "先 model 后 thinking（ticket 02 硬性顺序）");
		const applied = read().filter((e) => e.event === "config-applied");
		assert.equal(applied.length, 1, "应用并验证通过 ⇒ 恰好一条 config-applied");
		assert.deepEqual(applied[0].target?.model, MODEL);
		assert.equal(applied[0].target?.thinking, "high");
		assert.equal(read().filter((e) => e.event === "config-apply-failed").length, 0, "成功路径不落 failed");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});