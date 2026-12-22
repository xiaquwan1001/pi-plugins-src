// ticket 04 —— 显式 model/thinking 覆盖的端到端（fake 宿主）。钉的是 spec §6.1/§6.3/§5.1 落在
// 接缝上的每一段：
//   1. **tool schema**：`model`/`thinking` 两个可选、相互独立的参数；`thinking` 是封闭枚举
//      （off|minimal|low|medium|high|xhigh|max，无别名无数字）；既有参数语义不动。
//   2. **显式只替换该维**（explicit > inherit）：设一维 ⇒ 该维 `explicit`、另一维仍 `inherit`
//      捕获值；两维都设 ⇒ 都 `explicit`。model 引用字节精确（首个 `/` 分割，id 可含 `/`，
//      不归一化不小写化 —— `unsloth/Qwen4-35B-A3B-GGUF` round-trip）。
//   3. **目标门次序**（spec §6.1）：brief 门之后、结构门之前 —— rpc 会话 + 坏 thinking ⇒
//      `thinking-invalid`（不是 `not-tui`）；合法目标 + rpc ⇒ 仍是 `not-tui`（结构门 intact）。
//      拒收词表：`thinking-invalid` / `model-unknown` / `model-no-auth`，**零状态**：无 pending、
//      无 brief 落盘、无去抖戳、无 dispatch 审计。
//   4. **命令道复验**（spec §6.1：submit 与落定之间吊销不得漏过）：auth 吊销 / model 从注册表
//      消失 ⇒ `take()`/stamp 之前拒收；pending 原样留在（不 take、不回滚），换手一次都没发生。
//   5. **验证矩阵**（spec §6.3，经 ticket 03 的 `configOutcome` latch，不另立 boolean）：
//      显式 thinking 被钳 ⇒ withhold（钳掉显式意图不可接受）；继承+model 覆盖的下钳 ⇒ 容忍
//      （`config-clamped` 审计 + 大声报告 + kickoff 照常入队）；纯继承漂移 ⇒ withhold。
//   6. **成功报告**（spec §6.4）：`config-applied` 带 provenance（explicit 与 inherit 同样覆盖）
//      + 一条 info notify 报生效值与出处；kickoff 字节恒等（配置信息绝不进 kickoff 正文）。
//   7. **契约守卫**：`HANDOFF_API_VERSION` 保持 1（additive）；last-handoff.json 携带显式目标
//      与 provenance。
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { auditPath } from "../src/audit-log.ts";
import { HANDOFF_API_VERSION, lookupHandoffProvider } from "../src/provider.ts";
import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"Ship the explicit model/thinking overrides for pi-agent-handoff: the tool must accept optional " +
	"provider/id and thinking-level arguments, validate them at submit, and carry them into the " +
	"replacement session. Read docs/model-selection-spec.md §5–§7 first, then verify with " +
	"`npm test && npm run typecheck`.";

const HOST_MODEL = { provider: "anthropic", id: "claude-opus-4-1" };
// 含斜杠的 id（spec §5.1 文法：首个 `/` 分割，其余原样是 id）。
const TARGET_MODEL = { provider: "unsloth", id: "Qwen4-35B-A3B-GGUF" };
const TARGET_REF = `${TARGET_MODEL.provider}/${TARGET_MODEL.id}`;

async function setup(options = {}) {
	const agent = makeAgentDir();
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), { model: HOST_MODEL, thinkingLevel: "high", ...options });
	const provider = lookupHandoffProvider();
	const audit = () => {
		const file = auditPath(join(agent.dir, "state", "agent-handoff"));
		if (!existsSafe(file)) return [];
		return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	};
	return { agent, mod, host, provider, audit };
}

function existsSafe(file) {
	return fs.existsSync(file);
}

// ---------------------------------------------------------------- tool schema

test("tool schema：model/thinking 可选新增；thinking 封闭枚举；既有参数不动", async () => {
	const { agent, host } = await setup();
	try {
		const def = host.registrations.tools.session_handoff;
		const props = def.parameters.properties;
		assert.ok(props.model, "model 参数必须存在");
		assert.ok(props.thinking, "thinking 参数必须存在");
		assert.deepEqual(
			props.thinking.enum,
			["off", "minimal", "low", "medium", "high", "xhigh", "max"],
			"thinking 是封闭枚举（无别名、无数字、无 default/none 哨兵）",
		);
		const required = def.parameters.required ?? [];
		assert.ok(!required.includes("model") && !required.includes("thinking"), "两个参数都可选（省略 = 继承）");
		for (const name of ["brief", "goal", "done", "todo", "human", "acceptance"]) {
			assert.ok(props[name], `既有参数 ${name} 必须原样保留`);
		}
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 显式捕获（explicit > inherit）

test("tool：显式 model + 显式 thinking ⇒ 两维 explicit，含斜杠 id 字节精确", async () => {
	const { agent, host, provider } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.tool({ brief: BRIEF, model: TARGET_REF, thinking: "xhigh" });
		const pending = provider.pending();
		assert.ok(pending, "合法覆盖必须落 pending");
		assert.deepEqual(pending.target?.model, TARGET_MODEL, "id 原样捕获（首个 / 分割，不归一化不小写化）");
		assert.equal(pending.target?.thinking, "xhigh");
		assert.equal(pending.target?.modelSource, "explicit");
		assert.equal(pending.target?.thinkingSource, "explicit");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("tool：只显式 model ⇒ thinking 仍继承捕获电平（显式只替换该维）", async () => {
	const { agent, host, provider } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.tool({ brief: BRIEF, model: TARGET_REF });
		const pending = provider.pending();
		assert.ok(pending);
		assert.deepEqual(pending.target?.model, TARGET_MODEL);
		assert.equal(pending.target?.modelSource, "explicit");
		assert.equal(pending.target?.thinkingSource, "inherit", "未设的维度仍走继承");
		assert.equal(pending.target?.thinking, "high", "继承的是捕获电平");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("tool：只显式 thinking ⇒ model 仍字节精确继承宿主 model", async () => {
	const { agent, host, provider } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.tool({ brief: BRIEF, thinking: "minimal" });
		const pending = provider.pending();
		assert.ok(pending);
		assert.deepEqual(pending.target?.model, HOST_MODEL);
		assert.equal(pending.target?.modelSource, "inherit");
		assert.equal(pending.target?.thinkingSource, "explicit");
		assert.equal(pending.target?.thinking, "minimal");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("provider 通道：submit input 的 model/thinking 走同一个目标门（additive 字段）", async () => {
	const { agent, host, provider } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		const submitted = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF, model: TARGET_REF, thinking: "low" });
		assert.equal(submitted.ok, true);
		const pending = provider.pending();
		assert.ok(pending);
		assert.deepEqual(pending.target?.model, TARGET_MODEL);
		assert.equal(pending.target?.thinking, "low");
		assert.equal(pending.target?.modelSource, "explicit");
		assert.equal(pending.target?.thinkingSource, "explicit");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("tool：裸 id —— 目录里唯一 ⇒ 解析出 provider；未知 ⇒ model-unknown；歧义 ⇒ model-unknown 列选项", async () => {
	// 唯一：目录（hostModel + registryModels）里恰好一条 ⇒ provider 由目录解析。
	{
		const { agent, host, provider } = await setup({ registryModels: [{ provider: "openai", id: "gpt-5-codex" }] });
		try {
			await host.tool({ brief: BRIEF, model: "gpt-5-codex" });
			const pending = provider.pending();
			assert.ok(pending);
			assert.deepEqual(pending.target?.model, { provider: "openai", id: "gpt-5-codex" });
			assert.equal(pending.target?.modelSource, "explicit");
		} finally {
			agent.cleanup();
			clearSwitchEnv();
		}
	}
	// 未知：0 条候选 ⇒ model-unknown。
	{
		const { agent, host, provider, audit } = await setup();
		try {
			const result = await host.tool({ brief: BRIEF, model: "no-such-model" });
			assert.equal(result.isError, true);
			assert.match(result.content[0].text, /not in this session's model registry/);
			assert.ok(!provider.pending());
			assert.equal(audit().filter((e) => e.event === "refuse" && e.reason === "model-unknown").length, 1);
		} finally {
			agent.cleanup();
			clearSwitchEnv();
		}
	}
	// 歧义：>1 条候选 ⇒ 必须传全 provider/id 形式（文案列出选项）。
	{
		const { agent, host, provider, audit } = await setup({
			registryModels: [
				{ provider: "openai", id: "shared" },
				{ provider: "other", id: "shared" },
			],
		});
		try {
			const result = await host.tool({ brief: BRIEF, model: "shared" });
			assert.equal(result.isError, true);
			assert.match(result.content[0].text, /openai\/shared or other\/shared/, "歧义文案必须列出 provider/id 选项");
			assert.ok(!provider.pending());
			assert.equal(audit().filter((e) => e.event === "refuse" && e.reason === "model-unknown").length, 1);
		} finally {
			agent.cleanup();
			clearSwitchEnv();
		}
	}
});

// ---------------------------------------------------------------- 拒收词表 + 零状态

test("tool：坏 thinking ⇒ thinking-invalid 拒收，零状态（无 pending、无 brief、无去抖戳、无 dispatch）", async () => {
	const { agent, host, provider, audit } = await setup();
	try {
		const result = await host.tool({ brief: BRIEF, thinking: "ultra" });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /not one of/);
		assert.ok(!provider.pending(), "拒收 ⇒ 无 pending");
		const events = audit();
		assert.equal(events.filter((e) => e.event === "dispatch").length, 0, "拒收 ⇒ 无 dispatch 审计");
		assert.equal(events.filter((e) => e.event === "refuse" && e.reason === "thinking-invalid").length, 1);
		assert.equal(fs.existsSync(join(agent.dir, "state", "agent-handoff", "last-handoff.json")), false, "拒收不得盖去抖时钟");
		assert.equal(fs.existsSync(join(agent.dir, "state", "agent-handoff", "briefs")), false, "拒收不得落盘 brief");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("tool：显式 model 解析不出 ⇒ model-unknown 拒收（可重试文案），零状态", async () => {
	const { agent, host, provider, audit } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		const result = await host.tool({ brief: BRIEF, model: "openai/gpt-5-codex" });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /not in this session's model registry/);
		assert.ok(!provider.pending());
		assert.equal(audit().filter((e) => e.event === "refuse" && e.reason === "model-unknown").length, 1);
		assert.equal(fs.existsSync(join(agent.dir, "state", "agent-handoff", "last-handoff.json")), false);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("tool：显式 model 没有已配置 auth ⇒ model-no-auth 拒收（可重试文案），零状态", async () => {
	const { agent, host, provider, audit } = await setup({ registryModels: [TARGET_MODEL], authOk: false });
	try {
		const result = await host.tool({ brief: BRIEF, model: TARGET_REF });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /No configured auth/, "文案点名 auth 缺失并给出重试出路");
		assert.ok(!provider.pending());
		assert.equal(audit().filter((e) => e.event === "refuse" && e.reason === "model-no-auth").length, 1);
		assert.equal(fs.existsSync(join(agent.dir, "state", "agent-handoff", "briefs")), false);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 门次序（brief → target → structural）

test("门次序：坏 thinking 先于结构门 —— rpc 会话报 thinking-invalid（不是 not-tui）", async () => {
	const { agent, host, audit } = await setup({ mode: "rpc" });
	try {
		const result = await host.tool({ brief: BRIEF, thinking: "ultra" });
		assert.equal(result.isError, true);
		const refusals = audit().filter((e) => e.event === "refuse");
		assert.equal(refusals.length, 1);
		assert.equal(refusals[0].reason, "thinking-invalid", "spec §6.1：target 门在 structural 门之前");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("门次序：合法目标 + rpc ⇒ 仍是 not-tui（结构门 intact，target 门不吞结构拒收）", async () => {
	const { agent, host, audit } = await setup({ mode: "rpc" });
	try {
		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.isError, true);
		const refusals = audit().filter((e) => e.event === "refuse");
		assert.equal(refusals.length, 1);
		assert.equal(refusals[0].reason, "not-tui");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 命令道复验（submit 与落定之间）

test("命令道：submit 后 auth 被吊销 ⇒ take()/stamp 之前拒收 model-no-auth；pending 原样、换手未发生", async () => {
	let authOk = true;
	const { agent, host, provider, audit } = await setup({ registryModels: [TARGET_MODEL], authOk: (model) => authOk });
	try {
		await host.tool({ brief: BRIEF, model: TARGET_REF });
		assert.ok(provider.pending(), "auth 在场时 submit 必须落 pending");
		authOk = false; // submit 与落定之间凭证被吊销
		await host.command("");
		const refusals = audit().filter((e) => e.event === "refuse");
		assert.equal(refusals.at(-1)?.reason, "model-no-auth", "命令道必须在 take()/stamp 之前复验");
		assert.ok(provider.pending(), "拒收 ⇒ pending 原样留下（不 take、不回滚）");
		assert.equal(host.calls.newSession.length, 0, "换手一次都没发生");
		assert.equal(host.calls.sendUserMessage.length, 0);
		assert.deepEqual(host.configCalls, [], "命令道拒收不碰配置");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("命令道：submit 后 model 从注册表消失 ⇒ 复验拒收 model-unknown；pending 原样、换手未发生", async () => {
	// harness 的 find 读的是这个数组的实时内容（同一引用）：splice 掉 ⇒ 注册表「失去」该 model。
	const universe = [{ provider: "unsloth", id: "Qwen4-35B-A3B-GGUF" }];
	const { agent, host, provider, audit } = await setup({ registryModels: universe });
	try {
		await host.tool({ brief: BRIEF, model: TARGET_REF });
		assert.ok(provider.pending());
		universe.length = 0; // provider 配置变化：注册表里没有这个 model 了
		await host.command("");
		const refusals = audit().filter((e) => e.event === "refuse");
		assert.equal(refusals.at(-1)?.reason, "model-unknown");
		assert.ok(provider.pending(), "拒收 ⇒ pending 原样留下");
		assert.equal(host.calls.newSession.length, 0);
		assert.equal(host.calls.sendUserMessage.length, 0);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 验证矩阵（经 ticket 03 的 configOutcome latch）

test("旧侧：显式 thinking 被钳 ⇒ withhold（钳掉显式意图不可接受）+ config-apply-failed 带 actual", async () => {
	const { agent, host, audit } = await setup({
		registryModels: [TARGET_MODEL],
		clampThinkingTo: "medium",
		faithfulSessionStart: true,
	});
	try {
		await host.tool({ brief: BRIEF, model: TARGET_REF, thinking: "xhigh" });
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 0, "显式 thinking 被钳 ⇒ kickoff 绝不入队");
		const failed = audit().filter((e) => e.event === "config-apply-failed");
		assert.equal(failed.length, 1);
		assert.equal(failed[0].reason, "thinking-mismatch");
		assert.equal(failed[0].actual?.thinking, "medium", "actual 记录生效（post-clamp）电平");
		assert.equal(host.notes.filter((n) => /Handoff done/.test(n.message)).length, 0, "扣下的换手不打『完成』notify");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("旧侧：显式 model + 继承 thinking 下钳 ⇒ 容忍（config-clamped + 大声报告 + kickoff 照常入队）", async () => {
	const { agent, host, provider, audit } = await setup({
		registryModels: [TARGET_MODEL],
		clampThinkingTo: "low",
		faithfulSessionStart: true,
	});
	try {
		await host.tool({ brief: BRIEF, model: TARGET_REF }); // thinking 继承 "high"
		assert.equal(provider.pending()?.target?.modelSource, "explicit");
		assert.equal(provider.pending()?.target?.thinkingSource, "inherit");
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 1, "唯一放宽行：下钳 ⇒ kickoff 必须照常入队");
		const clamped = audit().filter((e) => e.event === "config-clamped");
		assert.equal(clamped.length, 1, "spec §6.4：容忍下钳落 config-clamped");
		assert.equal(clamped[0].target?.modelSource, "explicit");
		assert.equal(clamped[0].target?.thinkingSource, "inherit");
		assert.equal(clamped[0].actual?.thinking, "low", "config-clamped 带生效电平");
		assert.ok(
			host.notes.some((n) => n.kind === "info" && /clamp/i.test(n.message)),
			"大声报告：替换侧 notify 点名钳低",
		);
		const kickoff = host.calls.sendUserMessage[0].text;
		assert.ok(!kickoff.includes("Qwen4"), "kickoff 字节恒等：配置信息绝不进 kickoff 正文");
		assert.ok(!kickoff.includes("unsloth"));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("旧侧：纯继承 + 下钳 ⇒ 无容忍 ⇒ withhold（漂移 = 应用没生效）", async () => {
	const { agent, host, audit } = await setup({ clampThinkingTo: "low", faithfulSessionStart: true });
	try {
		await host.tool({ brief: BRIEF }); // 两维都继承（high）
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 0, "继承维被钳 ⇒ kickoff 扣下");
		const failed = audit().filter((e) => e.event === "config-apply-failed");
		assert.equal(failed.length, 1);
		assert.equal(failed[0].reason, "thinking-mismatch");
		assert.equal(failed[0].actual?.thinking, "low");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("旧侧：显式 model + 继承 thinking、无钳 ⇒ applied ⇒ kickoff 入队 + config-applied 带 explicit provenance", async () => {
	const { agent, host, audit } = await setup({ registryModels: [TARGET_MODEL], faithfulSessionStart: true });
	try {
		await host.tool({ brief: BRIEF, model: TARGET_REF });
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 1);
		const applied = audit().filter((e) => e.event === "config-applied");
		assert.equal(applied.length, 1);
		assert.equal(applied[0].target?.modelSource, "explicit");
		assert.equal(applied[0].target?.thinkingSource, "inherit");
		assert.ok(
			host.notes.some((n) => n.kind === "info" && /explicit/i.test(n.message)),
			"成功报告（spec §6.4）：notify 报 provenance，explicit 与 inherit 同样覆盖",
		);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 替换侧应用（session_start 直接）

test("替换侧 session_start：显式目标 ⇒ config-applied 带 explicit provenance + 出处感知的 notify", async () => {
	const { agent, host, audit } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		agent.writeLastHandoff(Date.now(), {
			fromPid: process.pid,
			fromSessionId: "old-session",
			target: { model: TARGET_MODEL, thinking: "xhigh", modelSource: "explicit", thinkingSource: "explicit" },
		});
		await host.emit("session_start", { reason: "new" });
		const applied = audit().filter((e) => e.event === "config-applied");
		assert.equal(applied.length, 1, "显式目标同样走成功路径");
		assert.equal(applied[0].target?.modelSource, "explicit");
		assert.equal(applied[0].target?.thinkingSource, "explicit");
		assert.deepEqual(host.configCalls, ["setModel", "setThinkingLevel"], "顺序硬性不变");
		assert.ok(host.notes.some((n) => n.kind === "info" && /explicit/i.test(n.message)));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- last-handoff.json 携带显式目标

test("last-handoff.json 携带显式目标与 provenance（stamp 之后可被替换侧读出）", async () => {
	// 不开 faithfulSessionStart：替换侧 session_start 会 consume 记录（一次性交接凭证），
	// 这里钉的是 stamp 把显式目标盖进同一条记录 —— 命令道 line 129 带 `attempt?.target`。
	const { agent, host } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.tool({ brief: BRIEF, model: TARGET_REF, thinking: "low" });
		await host.command("");
		const file = join(agent.dir, "state", "agent-handoff", "last-handoff.json");
		const record = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.deepEqual(record.target, { model: TARGET_MODEL, thinking: "low", modelSource: "explicit", thinkingSource: "explicit" });
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 契约守卫

test("HANDOFF_API_VERSION 保持 1（additive 契约；provider 等价检查与桥镜像常量不受影响）", async () => {
	const { agent, provider } = await setup();
	try {
		assert.equal(HANDOFF_API_VERSION, 1);
		assert.equal(provider?.version, 1, "lookupHandoffProvider 的版本检查仍认它");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});