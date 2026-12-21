// ticket 02 —— 继承 tracer bullet：交接让替换会话继续跑「交棒会话此刻正在用的 model + 思考级别」，
// 绝不是 Pi 配置的默认值。这组用例钉的是整条链路在 fake 宿主里的每一段接缝：
//   1. **submit 时捕获**（两条通道）：tool 通道读 `ctx.model` + `pi.getThinkingLevel()`；provider 通道
//      读 `ctx.model` + `ctx.thinkingLevel`。捕获进 pending.target，provenance 一律 "inherit"。
//   2. **捕获不全 ⇒ 拒收** `config-unavailable`（任一维缺就拒），零状态变更：无 pending、无 brief、
//      一条 `refuse` 审计。绝不退化成默认值（那正是本 spec 要修的 bug）。
//   3. **替换侧应用**（session_start）：先 `setModel` 再 `setThinkingLevel`（顺序硬性：Pi 换模型时会
//      重新解析 thinking），回读验证，落一条 `config-applied` 审计（带 target + provenance）+ 一条 info notify。
//      解析不出 / auth 没配 ⇒ 不应用、不落审计（旧侧的 withSession 二次实况检查会扣下 kickoff）。
//   4. **旧侧扣下**（withSession 二次实况检查）：替换会话回读漂移（model 或 thinking）⇒ kickoff
//      **整体扣下、绝不入队**，也不打 "Handoff done" 的 notify。完整扣下编排归 ticket 03。
//   5. **kickoff 字节恒等**：配置信息（audit + notify）绝不进 kickoff 正文。
// 真 Pi 生命周期的端到端证据见 `scripts/manual-verify-inheritance.sh`（本 harness 的 newSession 桩不跑
// 替换侧 session_start，故替换侧应用与旧侧扣下在这里分开钉）。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { auditPath } from "../src/audit-log.ts";
import { lookupHandoffProvider } from "../src/provider.ts";
import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"Ship the inheritance tracer bullet for pi-agent-handoff: the replacement session must keep running the " +
	"handed-off session's active provider+model and effective thinking level, never Pi's configured defaults. " +
	"Read docs/model-selection-spec.md §4–§7 first, then verify with `npm test && npm run typecheck`.";

const MODEL = { provider: "anthropic", id: "claude-opus-4-1" };

async function setup(options = {}) {
	const agent = makeAgentDir();
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), options);
	const provider = lookupHandoffProvider();
	const audit = () => {
		const file = auditPath(join(agent.dir, "state", "agent-handoff"));
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	};
	return { agent, mod, host, provider, audit };
}

// ---------------------------------------------------------------- 捕获（submit 时）

test("tool 通道：submit 把宿主实时 model + thinking 捕获进 pending.target（provenance=inherit）", async () => {
	const { agent, host, provider } = await setup({ model: MODEL, thinkingLevel: "high" });
	try {
		await host.tool({ brief: BRIEF });
		const pending = provider.pending();
		assert.ok(pending, "有效 brief 必须落一个 pending");
		assert.deepEqual(pending.target?.model, MODEL, "model 必须字节精确捕获（provider+id，不归一化不小写化）");
		assert.equal(pending.target?.thinking, "high", "tool 通道的 thinking 来自 pi.getThinkingLevel()");
		assert.equal(pending.target?.modelSource, "inherit");
		assert.equal(pending.target?.thinkingSource, "inherit");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("provider 通道：submit 读 ctx.model + ctx.thinkingLevel 捕获进 pending.target", async () => {
	const { agent, host, provider } = await setup({ model: MODEL, thinkingLevel: "xhigh" });
	try {
		const submitted = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF });
		assert.equal(submitted.ok, true);
		const pending = provider.pending();
		assert.deepEqual(pending?.target?.model, MODEL, "provider 通道同样字节精确捕获 model");
		assert.equal(pending?.target?.thinking, "xhigh", "provider 通道的 thinking 来自 ctx.thinkingLevel（活 getter）");
		assert.equal(pending?.target?.modelSource, "inherit");
		assert.equal(pending?.target?.thinkingSource, "inherit");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 捕获不全 ⇒ 拒收

test("tool 通道：缺 model ⇒ 拒收 config-unavailable，零状态变更", async () => {
	const { agent, host, provider, audit } = await setup({ noModel: true });
	try {
		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.isError, true, "工具必须把拒收浮出来");
		assert.match(result.content[0].text, /refusing instead of falling back/, "拒收文案必须点名『不退化成默认值』");
		assert.ok(!provider.pending(), "拒收 ⇒ 无 pending");
		const refusals = audit().filter((e) => e.event === "refuse" && e.reason === "config-unavailable");
		assert.equal(refusals.length, 1, "恰好一条 config-unavailable 拒收审计");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("provider 通道：缺 thinking ⇒ 拒收 config-unavailable，零状态变更", async () => {
	const { agent, host, provider, audit } = await setup({ noThinking: true });
	try {
		const submitted = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF });
		assert.equal(submitted.ok, false);
		assert.equal(submitted.reason, "config-unavailable");
		assert.ok(!provider.pending(), "拒收 ⇒ 无 pending");
		const refusals = audit().filter((e) => e.event === "refuse" && e.reason === "config-unavailable");
		assert.equal(refusals.length, 1);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 替换侧应用（session_start）

test("替换侧 session_start：先 setModel 再 setThinkingLevel，落 config-applied 审计（target+provenance）+ 一条 info notify", async () => {
	const { agent, host, audit } = await setup({ model: MODEL });
	try {
		agent.writeLastHandoff(Date.now(), {
			fromPid: process.pid,
			fromSessionId: "old-session",
			target: { model: MODEL, thinking: "high", modelSource: "inherit", thinkingSource: "inherit" },
		});
		await host.emit("session_start", { reason: "new" });
		const configApplied = audit().filter((e) => e.event === "config-applied");
		assert.equal(configApplied.length, 1, "恰好一条 config-applied 审计");
		assert.deepEqual(configApplied[0].target?.model, MODEL);
		assert.equal(configApplied[0].target?.thinking, "high");
		assert.equal(configApplied[0].target?.modelSource, "inherit");
		assert.equal(configApplied[0].target?.thinkingSource, "inherit");
		// 顺序硬性：必须先 setModel、再 setThinkingLevel（Pi 换模型时会重新解析 thinking）。
		assert.deepEqual(host.configCalls, ["setModel", "setThinkingLevel"]);
		const infoNotifies = host.notes.filter(
			(n) => n.kind === "info" && /carried over from the handing-off session/.test(n.message),
		);
		assert.equal(infoNotifies.length, 1, "替换侧 UI 恰好一条 info notify 报告生效配置");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("替换侧 session_start：目标 model 不在注册表 ⇒ 不应用、落 config-apply-failed 宣告失败（旧侧扣下）", async () => {
	const { agent, host, audit } = await setup();
	try {
		// 宿主 model 是默认值；目标要的是一个注册表里没有的 model ⇒ find 返回 undefined ⇒ 早退。
		agent.writeLastHandoff(Date.now(), {
			fromPid: process.pid,
			fromSessionId: "old-session",
			target: { model: { provider: "anthropic", id: "does-not-exist" }, thinking: "high", modelSource: "inherit", thinkingSource: "inherit" },
		});
		await host.emit("session_start", { reason: "new" });
		assert.deepEqual(host.configCalls, [], "解析不出 model ⇒ 一次配置变更都不做");
		assert.equal(audit().filter((e) => e.event === "config-applied").length, 0);
		// ticket 03 扣下编排（spec §7.1）：换手确认（recordSwapOnStart 的 swapped）+ 替换侧宣告应用失败。
		// model 一次都没应用 ⇒ 无实况可比，actual 缺省（target-vs-actual 只带 target 侧）。
		const swapped = audit().filter((e) => e.event === "swapped");
		const failed = audit().filter((e) => e.event === "config-apply-failed");
		assert.equal(swapped.length, 1, "recordSwapOnStart 确认换手落地");
		assert.equal(failed.length, 1, "替换侧落一条 config-apply-failed 宣告失败");
		assert.equal(failed[0].reason, "model-unresolvable");
		assert.equal(failed[0].actual, undefined, "model 没应用 ⇒ 无实况可比");
		assert.deepEqual(failed[0].target?.model, { provider: "anthropic", id: "does-not-exist" }, "failed 行带目标");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("替换侧 session_start：setModel 报 auth 没配（false）⇒ 不碰 thinking、落 config-apply-failed 宣告失败（旧侧扣下）", async () => {
	const { agent, host, audit } = await setup({ model: MODEL, setModelOk: false });
	try {
		agent.writeLastHandoff(Date.now(), {
			fromPid: process.pid,
			fromSessionId: "old-session",
			target: { model: MODEL, thinking: "high", modelSource: "inherit", thinkingSource: "inherit" },
		});
		await host.emit("session_start", { reason: "new" });
		assert.deepEqual(host.configCalls, ["setModel"], "model 应用失败 ⇒ thinking 一步都不碰");
		assert.equal(audit().filter((e) => e.event === "config-applied").length, 0);
		// ticket 03 扣下编排（spec §7.1）：换手确认 + 替换侧宣告应用失败（model 没落地 ⇒ actual 缺省）。
		const swapped = audit().filter((e) => e.event === "swapped");
		const failed = audit().filter((e) => e.event === "config-apply-failed");
		assert.equal(swapped.length, 1, "recordSwapOnStart 确认换手落地");
		assert.equal(failed.length, 1, "替换侧落一条 config-apply-failed 宣告失败");
		assert.equal(failed[0].reason, "set-model-failed");
		assert.deepEqual(failed[0].target?.model, MODEL, "failed 行带目标");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 旧侧扣下（withSession 二次实况检查）

test("旧侧 withSession：替换侧回读 model 漂移 ⇒ kickoff 整体扣下、绝不入队", async () => {
	const { agent, host } = await setup({ model: MODEL, replacementModel: { provider: "openai", id: "gpt-5-codex" } });
	try {
		await host.tool({ brief: BRIEF });
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 0, "model 漂移 ⇒ kickoff 绝不入队");
		assert.equal(host.notes.filter((n) => /Handoff done/.test(n.message)).length, 0, "扣下的换手不打『完成』notify");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("旧侧 withSession：替换侧回读 thinking 漂移 ⇒ kickoff 整体扣下、绝不入队", async () => {
	const { agent, host } = await setup({ model: MODEL, replacementThinkingLevel: "low" });
	try {
		await host.tool({ brief: BRIEF });
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 0, "thinking 漂移 ⇒ kickoff 绝不入队");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- happy 路径 + kickoff 字节恒等

test("旧侧 withSession：精确匹配 ⇒ kickoff 注入，且字节恒等、不含任何配置信息", async () => {
	const { agent, host, provider } = await setup({ model: MODEL, thinkingLevel: "high" });
	try {
		await host.tool({ brief: BRIEF });
		const plannedKickoff = provider.pending()?.kickoff;
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 1, "精确匹配 ⇒ kickoff 必须投递");
		assert.equal(host.calls.sendUserMessage[0].text, plannedKickoff, "kickoff 正文必须与计划字节恒等");
		assert.equal(plannedKickoff.includes(MODEL.id), false, "kickoff 正文不得携带 model");
		assert.equal(/thinking/i.test(plannedKickoff), false, "kickoff 正文不得携带 thinking 级别");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("盖印把捕获的 target 写进 last-handoff.json（供替换侧 session_start 读出应用）", async () => {
	const { agent, host } = await setup({ model: MODEL, thinkingLevel: "high" });
	try {
		await host.tool({ brief: BRIEF });
		await host.command("");
		const recordPath = join(agent.dir, "state", "agent-handoff", "last-handoff.json");
		assert.ok(existsSync(recordPath), "换手成功后盖印记录必须在盘上");
		const record = JSON.parse(readFileSync(recordPath, "utf8"));
		assert.deepEqual(record.target?.model, MODEL, "盖印记录里的 target.model 字节精确");
		assert.equal(record.target?.thinking, "high");
		assert.equal(record.target?.modelSource, "inherit");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("手敲 /handoff-new（无 pending）不验配置，照旧注入 kickoff", async () => {
	const { agent, host } = await setup();
	try {
		await host.command(`Continue the release work: ${BRIEF}`);
		assert.equal(host.calls.sendUserMessage.length, 1, "手敲交接必须照常投递 kickoff");
		assert.equal(host.configCalls.length, 0, "旧侧自己从不应用配置（应用只在替换侧 session_start）");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});