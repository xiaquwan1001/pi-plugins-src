// `src/target-config.ts` 是交接目标配置（model + thinking）的**纯判定**模块（spec §10）：
// 无磁盘 / 无环境 / 无 pi 依赖 —— 与 `handoff-api.ts` 同构，调用方组装事实，这里只做结构与判定。
//
// ticket 02（继承 tracer bullet）只走「全继承」一支：捕获值完整 ⇒ 目标（两个维度都标 `inherit`）；
// 不完整 ⇒ `config-unavailable`（绝不退化成 Pi 配置的默认值）。ticket 04 接进显式覆盖
//（引用解析 / 枚举校验 / 门次序 / 复验 / clamp 容忍），ticket 05 再接 typed 覆盖道。
//
// 钉的事：
//   1. 捕获完整 ⇒ 解析成目标，provenance 两维都是 `inherit`，且 provider/id **字节精确**（不归一化、不小写化）；
//   2. 捕获不完整（缺 model 或缺 thinking）⇒ `config-unavailable`，绝不给目标；
//   3. 判定（§6.3）：回读与目标逐项相等 ⇒ `applied`；漂移 ⇒ `mismatch`；唯一放宽行
//     （显式 model + 继承 thinking 的下钳）⇒ `clamped`；
//   4. 显式覆盖门（§6.1/§9）：config-unavailable → thinking-invalid → model-unknown → model-no-auth，
//     显式只替换该维；命令道复验（吊销不得漏过）。
import assert from "node:assert/strict";
import test from "node:test";

import {
	asTargetConfig,
	classifyTargetApply,
	evaluateTargetGate,
	parseHandoffCommandArgs,
	parseModelRef,
	revalidateStoredTarget,
	resolveInheritedTarget,
} from "../src/target-config.ts";

const MODEL = { provider: "opencode-go", id: "gemini-4-argon" };
// 带斜杠的 model id（HF 仓库式）：解析/捕获不得把它拆开或归一化（spec §5.1 的 round-trip 规则）。
const SLASHY = { provider: "unsloth", id: "Qwen4-35B-A3B-GGUF" };

test("继承解析：捕获完整 ⇒ 目标，两维 provenance 都是 inherit", () => {
	const r = resolveInheritedTarget({ model: MODEL, thinkingLevel: "high" });
	assert.equal(r.ok, true);
	assert.equal(r.target.model.provider, "opencode-go");
	assert.equal(r.target.model.id, "gemini-4-argon");
	assert.equal(r.target.thinking, "high");
	assert.equal(r.target.modelSource, "inherit");
	assert.equal(r.target.thinkingSource, "inherit");
});

test("继承解析：provider/id 字节精确（带斜杠的 id 原样保留，不小写化）", () => {
	const r = resolveInheritedTarget({ model: { provider: "unsloth", id: "Some-Model/quant" }, thinkingLevel: "xhigh" });
	assert.equal(r.ok, true);
	assert.equal(r.target.model.provider, "unsloth");
	assert.equal(r.target.model.id, "Some-Model/quant", "id 里的斜杠与大小写都不得改动");
	assert.equal(r.target.thinking, "xhigh");
});

test("继承解析：缺 model ⇒ config-unavailable（绝不退化）", () => {
	const r = resolveInheritedTarget({ thinkingLevel: "high" });
	assert.equal(r.ok, false);
	assert.equal(r.reason, "config-unavailable");
	assert.equal(r.target, undefined);
});

test("继承解析：缺 thinking ⇒ config-unavailable", () => {
	const r = resolveInheritedTarget({ model: MODEL });
	assert.equal(r.ok, false);
	assert.equal(r.reason, "config-unavailable");
	assert.equal(r.target, undefined);
});

test("继承解析：两者都缺 ⇒ config-unavailable", () => {
	const r = resolveInheritedTarget({});
	assert.equal(r.ok, false);
	assert.equal(r.reason, "config-unavailable");
});

test("判定：回读逐项等于目标 ⇒ applied", () => {
	const target = resolveInheritedTarget({ model: MODEL, thinkingLevel: "high" }).target;
	const v = classifyTargetApply(target, { model: MODEL, thinking: "high" });
	assert.equal(v, "applied");
});

test("判定：model provider 漂移 ⇒ mismatch", () => {
	const target = resolveInheritedTarget({ model: MODEL, thinkingLevel: "high" }).target;
	const v = classifyTargetApply(target, { model: { provider: "other", id: "gemini-4-argon" }, thinking: "high" });
	assert.equal(v, "mismatch");
});

test("判定：model id 漂移 ⇒ mismatch（纯继承没有 clamp 容忍，漂移就是没生效）", () => {
	const target = resolveInheritedTarget({ model: MODEL, thinkingLevel: "high" }).target;
	const v = classifyTargetApply(target, { model: { provider: "opencode-go", id: "other-model" }, thinking: "high" });
	assert.equal(v, "mismatch");
});

test("判定：thinking 漂移（含被 clamp）⇒ mismatch（纯继承行：withhold）", () => {
	const target = resolveInheritedTarget({ model: MODEL, thinkingLevel: "xhigh" }).target;
	const v = classifyTargetApply(target, { model: MODEL, thinking: "high" });
	assert.equal(v, "mismatch", "纯继承下 read-back 低于捕获级别 = apply 没生效，必须拒收 kickoff");
});

test("判定：回读缺 model 或缺 thinking ⇒ mismatch", () => {
	const target = resolveInheritedTarget({ model: MODEL, thinkingLevel: "high" }).target;
	assert.equal(classifyTargetApply(target, { thinking: "high" }), "mismatch");
	assert.equal(classifyTargetApply(target, { model: MODEL }), "mismatch");
	assert.equal(classifyTargetApply(target, {}), "mismatch");
});

test("盘上记录收窄：形状合法 ⇒ 类型化目标（字节精确）", () => {
	const target = resolveInheritedTarget({ model: SLASHY, thinkingLevel: "medium" }).target;
	const back = asTargetConfig(JSON.parse(JSON.stringify(target)));
	assert.ok(back);
	assert.equal(back.model.provider, "unsloth");
	assert.equal(back.model.id, "Qwen4-35B-A3B-GGUF");
	assert.equal(back.thinking, "medium");
	assert.equal(back.modelSource, "inherit");
	assert.equal(back.thinkingSource, "inherit");
});

test("盘上记录收窄：坏记录（缺字段 / 非法枚举 / 非对象）⇒ undefined，绝不抛", () => {
	assert.equal(asTargetConfig(undefined), undefined);
	assert.equal(asTargetConfig(null), undefined);
	assert.equal(asTargetConfig("high"), undefined);
	assert.equal(asTargetConfig({ model: { provider: "a", id: "b" } }), undefined, "缺 thinking / provenance");
	assert.equal(asTargetConfig({ model: { provider: "a" }, thinking: "high", modelSource: "inherit", thinkingSource: "inherit" }), undefined, "缺 id");
	assert.equal(asTargetConfig({ model: { provider: "a", id: "b" }, thinking: "ultra", modelSource: "inherit", thinkingSource: "inherit" }), undefined, "非法 thinking 枚举");
	assert.equal(asTargetConfig({ model: { provider: "a", id: "b" }, thinking: "high", modelSource: "whatever", thinkingSource: "inherit" }), undefined, "非法 provenance");
});

// ---------------------------------------------------------------------------
// 04：显式 model/thinking 覆盖（spec §6.1/§6.3/§9）。纯层四件事：
//   1. 引用串解析（§5.1 文法：首个 `/` 分割、id 原样、裸 id 交给注册表判唯一）；
//   2. 目标门：config-unavailable → thinking-invalid → model-unknown → model-no-auth，
//      显式覆盖只替换该维，未设维度仍继承（explicit > inherit）；
//   3. 命令道复验（§6.1：提交与落定之间吊销不得漏过）；
//   4. 判定放宽：仅「显式 model + 继承 thinking」的下钳（clamp）算 clamped，其余漂移仍 mismatch。
// ---------------------------------------------------------------------------

const ENTRIES = [
	{ provider: "anthropic", id: "claude-opus-4-1", auth: true },
	{ provider: "openai", id: "gpt-5-codex", auth: true },
	{ provider: "unsloth", id: "Qwen4-35B-A3B-GGUF", auth: true },
	{ provider: "local", id: "dup", auth: true },
	{ provider: "remote", id: "dup", auth: false },
];

/** 注册表事实夹具：find 字节精确、catalog 全量、hasAuth 看条目（M 对本层不透明）。 */
const REGISTRY = {
	find(provider, id) {
		return ENTRIES.find((e) => e.provider === provider && e.id === id) ?? undefined;
	},
	catalog() {
		return ENTRIES.map(({ provider, id }) => ({ provider, id }));
	},
	hasAuth(entry) {
		return entry.auth === true;
	},
};

const CAPTURE_FULL = {
	model: { provider: "anthropic", id: "claude-sonnet-4-5" },
	thinkingLevel: "high",
};

test("解析：首个 `/` 分割；带斜杠的 id 原样（unsloth/Qwen4-35B-A3B-GGUF 往返字节一致）", () => {
	const ref = parseModelRef("unsloth/Qwen4-35B-A3B-GGUF");
	assert.deepEqual(ref, { provider: "unsloth", id: "Qwen4-35B-A3B-GGUF" }, "首段是 provider，其余原样是 id");
	// 往返：拼回去再解析，逐字节一致（不小写化、不规范化）。
	const again = parseModelRef(`${ref.provider}/${ref.id}`);
	assert.deepEqual(again, ref, "解析结果拼回引用串后再次解析必须逐字节一致");

	const deep = parseModelRef("provider/a/b/c");
	assert.deepEqual(deep, { provider: "provider", id: "a/b/c" }, "id 自身的斜杠保留");

	const mixed = parseModelRef("meta-llama/Some-Model/quant");
	assert.deepEqual(mixed, { provider: "meta-llama", id: "Some-Model/quant" }, "大小写原样保留");
});

test("解析：无斜杠 ⇒ 裸 id（provider undefined，唯一性由调用方的事实判定）", () => {
	assert.deepEqual(parseModelRef("gemini-4-argon"), { provider: undefined, id: "gemini-4-argon" });
});

test("解析：坏引用 ⇒ undefined（空串、空 provider、空 id）", () => {
	assert.equal(parseModelRef(""), undefined);
	assert.equal(parseModelRef("/"), undefined);
	assert.equal(parseModelRef("a/"), undefined);
	assert.equal(parseModelRef("/b"), undefined);
});

test("门：无覆盖 + 捕获完整 ⇒ 两维 inherit（与 resolveInheritedTarget 同保证）", () => {
	const v = evaluateTargetGate({ capture: CAPTURE_FULL });
	assert.equal(v.ok, true);
	assert.deepEqual(v.target.model, { provider: "anthropic", id: "claude-sonnet-4-5" });
	assert.equal(v.target.thinking, "high");
	assert.equal(v.target.modelSource, "inherit");
	assert.equal(v.target.thinkingSource, "inherit");
});

test("门：只覆盖 thinking ⇒ thinking explicit、model 仍 inherit", () => {
	const v = evaluateTargetGate({ capture: CAPTURE_FULL, thinking: "xhigh" });
	assert.equal(v.ok, true);
	assert.equal(v.target.thinking, "xhigh");
	assert.equal(v.target.thinkingSource, "explicit");
	assert.deepEqual(v.target.model, { provider: "anthropic", id: "claude-sonnet-4-5" });
	assert.equal(v.target.modelSource, "inherit", "未设维度仍继承（explicit > inherit 只作用于该维）");
});

test("门：只覆盖 model ⇒ model explicit（斜杠引用字节精确）、thinking 仍 inherit", () => {
	const v = evaluateTargetGate({
		capture: CAPTURE_FULL,
		model: "unsloth/Qwen4-35B-A3B-GGUF",
		registry: REGISTRY,
	});
	assert.equal(v.ok, true);
	assert.deepEqual(v.target.model, { provider: "unsloth", id: "Qwen4-35B-A3B-GGUF" });
	assert.equal(v.target.modelSource, "explicit");
	assert.equal(v.target.thinking, "high");
	assert.equal(v.target.thinkingSource, "inherit");
});

test("门：两维都覆盖 ⇒ 两维 explicit", () => {
	const v = evaluateTargetGate({
		capture: CAPTURE_FULL,
		model: "openai/gpt-5-codex",
		thinking: "low",
		registry: REGISTRY,
	});
	assert.equal(v.ok, true);
	assert.equal(v.target.modelSource, "explicit");
	assert.equal(v.target.thinkingSource, "explicit");
	assert.equal(v.target.model.id, "gpt-5-codex");
	assert.equal(v.target.thinking, "low");
});

test("门：显式覆盖替换缺失的捕获维（explicit 不需要继承值兜底）", () => {
	const v = evaluateTargetGate({
		capture: { thinkingLevel: "high" }, // 无 model
		model: "openai/gpt-5-codex",
		registry: REGISTRY,
	});
	assert.equal(v.ok, true, "显式 model 在；缺捕获 model 不得报 config-unavailable");
	assert.equal(v.target.modelSource, "explicit");

	const w = evaluateTargetGate({
		capture: { model: { provider: "anthropic", id: "claude-sonnet-4-5" } }, // 无 thinking
		thinking: "xhigh",
	});
	assert.equal(w.ok, true, "显式 thinking 在；缺捕获 thinking 不得报 config-unavailable");
	assert.equal(w.target.thinkingSource, "explicit");
});

test("门：未覆盖 + 捕获缺失 ⇒ config-unavailable（绝不退化）", () => {
	const v = evaluateTargetGate({ capture: {} });
	assert.equal(v.ok, false);
	assert.equal(v.reason, "config-unavailable");
	const w = evaluateTargetGate({ capture: { model: { provider: "p", id: "i" } } });
	assert.equal(w.ok, false);
	assert.equal(w.reason, "config-unavailable");
});

test("门：thinking 不在枚举 ⇒ thinking-invalid（别名/default/数字都不认）", () => {
	for (const bad of ["ultra", "Default", "default", "5", "", "MAX"]) {
		const v = evaluateTargetGate({ capture: CAPTURE_FULL, thinking: bad });
		assert.equal(v.ok, false, `${JSON.stringify(bad)} 必须拒`);
		assert.equal(v.reason, "thinking-invalid");
	}
	// 捕获侧的非法值同样拒（host 回读不可信时不许带病提交）。
	const w = evaluateTargetGate({ capture: { model: { provider: "p", id: "i" }, thinkingLevel: "ultra" } });
	assert.equal(w.ok, false);
	assert.equal(w.reason, "thinking-invalid");
});

test("门：固定次序 config-unavailable → thinking-invalid → model-unknown → model-no-auth", () => {
	// config-unavailable 在最前：捕获缺维 + thinking 非法 ⇒ 报 config-unavailable。
	const a = evaluateTargetGate({ capture: {}, thinking: "ultra" });
	assert.equal(a.reason, "config-unavailable", "unavailable 门在 invalid 门之前");
	// thinking-invalid 在 model 门之前。
	const b = evaluateTargetGate({ capture: CAPTURE_FULL, thinking: "ultra", model: "nope/x", registry: REGISTRY });
	assert.equal(b.reason, "thinking-invalid", "invalid 门在 model 门之前");
	// model-unknown 在 model-no-auth 之前：find 失败时不论 auth。
	const c = evaluateTargetGate({ capture: CAPTURE_FULL, model: "openai/missing", registry: REGISTRY });
	assert.equal(c.reason, "model-unknown", "unknown 门在 no-auth 门之前");
});

test("门：model-unknown（找不到/坏引用/无注册表/裸 id 歧义或未知）", () => {
	const v = evaluateTargetGate({ capture: CAPTURE_FULL, model: "openai/missing", registry: REGISTRY });
	assert.equal(v.reason, "model-unknown");
	const bad = evaluateTargetGate({ capture: CAPTURE_FULL, model: "a/", registry: REGISTRY });
	assert.equal(bad.reason, "model-unknown", "坏引用串 ⇒ model-unknown");
	const noReg = evaluateTargetGate({ capture: CAPTURE_FULL, model: "openai/gpt-5-codex" });
	assert.equal(noReg.reason, "model-unknown", "无注册表事实 ⇒ 无法校验 ⇒ model-unknown");
	const ambiguous = evaluateTargetGate({ capture: CAPTURE_FULL, model: "dup", registry: REGISTRY });
	assert.equal(ambiguous.reason, "model-unknown", "裸 id 多 provider 同名 ⇒ 歧义 ⇒ model-unknown（须给 provider/id 全形）");
	const unknownBare = evaluateTargetGate({ capture: CAPTURE_FULL, model: "nowhere", registry: REGISTRY });
	assert.equal(unknownBare.reason, "model-unknown");
});

test("门：裸 id 在注册表唯一 ⇒ 解析出该 provider（字节精确）", () => {
	const v = evaluateTargetGate({ capture: CAPTURE_FULL, model: "gpt-5-codex", registry: REGISTRY });
	assert.equal(v.ok, true);
	assert.deepEqual(v.target.model, { provider: "openai", id: "gpt-5-codex" });
	assert.equal(v.target.modelSource, "explicit");
});

test("门：model-no-auth（find 成功但 hasAuth false）", () => {
	const v = evaluateTargetGate({ capture: CAPTURE_FULL, model: "remote/dup", registry: REGISTRY });
	assert.equal(v.ok, false);
	assert.equal(v.reason, "model-no-auth");
});

test("门：scoped 非空 ⇒ 解析出的 model 也必须在 scoped 内，否则 model-unknown", () => {
	const scoped = [{ provider: "openai", id: "gpt-5-codex" }];
	const inScoped = evaluateTargetGate({ capture: CAPTURE_FULL, model: "openai/gpt-5-codex", registry: REGISTRY, scoped });
	assert.equal(inScoped.ok, true, "在 scoped 内 ⇒ 通过");
	const out = evaluateTargetGate({ capture: CAPTURE_FULL, model: "unsloth/Qwen4-35B-A3B-GGUF", registry: REGISTRY, scoped });
	assert.equal(out.reason, "model-unknown", "不在 scoped 内 ⇒ model-unknown");
	// scoped 空/未设 ⇒ 不做 scoped 限制。
	const open = evaluateTargetGate({ capture: CAPTURE_FULL, model: "unsloth/Qwen4-35B-A3B-GGUF", registry: REGISTRY, scoped: [] });
	assert.equal(open.ok, true);
});

test("门：显式引用的往返 —— target 经 asTargetConfig 落盘再读回，provider/id 字节一致", () => {
	const v = evaluateTargetGate({
		capture: CAPTURE_FULL,
		model: "unsloth/Qwen4-35B-A3B-GGUF",
		registry: REGISTRY,
	});
	assert.equal(v.ok, true);
	const roundTripped = asTargetConfig(JSON.parse(JSON.stringify(v.target)));
	assert.deepEqual(roundTripped.model, { provider: "unsloth", id: "Qwen4-35B-A3B-GGUF" }, "带斜杠 id 落盘往返字节一致");
	assert.equal(roundTripped.modelSource, "explicit");
	assert.equal(roundTripped.thinkingSource, "inherit");
});

test("判定：显式 model + 继承 thinking 的下钳 ⇒ clamped（放宽，非 mismatch）", () => {
	const target = {
		model: { provider: "anthropic", id: "claude-opus-4-1" },
		thinking: "xhigh",
		modelSource: "explicit",
		thinkingSource: "inherit",
	};
	const v = classifyTargetApply(target, {
		model: { provider: "anthropic", id: "claude-opus-4-1" },
		thinking: "high", // 向下钳（xhigh → high）
	});
	assert.equal(v, "clamped");
	// 上漂不是钳 ⇒ 仍 mismatch。
	const up = classifyTargetApply(target, {
		model: { provider: "anthropic", id: "claude-opus-4-1" },
		thinking: "max",
	});
	assert.equal(up, "mismatch");
});

test("判定：显式 thinking 被钳 ⇒ mismatch（钳掉显式意图必须收手）", () => {
	const target = {
		model: { provider: "anthropic", id: "claude-opus-4-1" },
		thinking: "xhigh",
		modelSource: "inherit",
		thinkingSource: "explicit",
	};
	const v = classifyTargetApply(target, {
		model: { provider: "anthropic", id: "claude-opus-4-1" },
		thinking: "high",
	});
	assert.equal(v, "mismatch");
});

test("判定：继承 model + 继承 thinking 的漂移 ⇒ 仍 mismatch（不放宽）", () => {
	const target = {
		model: { provider: "anthropic", id: "claude-opus-4-1" },
		thinking: "xhigh",
		modelSource: "inherit",
		thinkingSource: "inherit",
	};
	const v = classifyTargetApply(target, {
		model: { provider: "anthropic", id: "claude-opus-4-1" },
		thinking: "high",
	});
	assert.equal(v, "mismatch", "继承维漂移不属 §6.3 第 3 行放宽范围");
});

test("判定：model 漂移在任何 provenance 下都 mismatch（钳放宽只管 thinking）", () => {
	const target = {
		model: { provider: "anthropic", id: "claude-opus-4-1" },
		thinking: "xhigh",
		modelSource: "explicit",
		thinkingSource: "inherit",
	};
	const v = classifyTargetApply(target, {
		model: { provider: "anthropic", id: "claude-opus-4-1-bogus" },
		thinking: "high",
	});
	assert.equal(v, "mismatch");
});

test("判定：显式 thinking 精确回读 ⇒ applied（放宽不改 applied 语义）", () => {
	const target = {
		model: { provider: "anthropic", id: "claude-opus-4-1" },
		thinking: "xhigh",
		modelSource: "explicit",
		thinkingSource: "explicit",
	};
	assert.equal(classifyTargetApply(target, { model: target.model, thinking: "xhigh" }), "applied");
});

test("复验：存储目标 + 注册表事实完好 ⇒ ok（target 原样，provenance 保留）", () => {
	const target = {
		model: { provider: "openai", id: "gpt-5-codex" },
		thinking: "low",
		modelSource: "inherit",
		thinkingSource: "inherit",
	};
	const v = revalidateStoredTarget(target, { registry: REGISTRY });
	assert.equal(v.ok, true);
	assert.deepEqual(v.target, target);
});

test("复验：find 失败 / 无注册表 / scoped 外 ⇒ model-unknown；hasAuth false ⇒ model-no-auth", () => {
	const gone = { model: { provider: "openai", id: "revoked" }, thinking: "low", modelSource: "inherit", thinkingSource: "inherit" };
	const v = revalidateStoredTarget(gone, { registry: REGISTRY });
	assert.equal(v.reason, "model-unknown");
	const noReg = revalidateStoredTarget(gone, {});
	assert.equal(noReg.reason, "model-unknown", "无注册表事实 ⇒ 无法复验 ⇒ model-unknown");
	const scoped = revalidateStoredTarget(gone, { registry: REGISTRY, scoped: [{ provider: "openai", id: "gpt-5-codex" }] });
	assert.equal(scoped.reason, "model-unknown", "存储目标在 scoped 之外 ⇒ model-unknown");
	const noAuth = revalidateStoredTarget(
		{ model: { provider: "remote", id: "dup" }, thinking: "low", modelSource: "inherit", thinkingSource: "inherit" },
		{ registry: REGISTRY },
	);
	assert.equal(noAuth.reason, "model-no-auth");
});

test("复验：存储 thinking 不在枚举 ⇒ thinking-invalid（防御：host 回读不可信时收手）", () => {
	const bad = { model: { provider: "openai", id: "gpt-5-codex" }, thinking: "ultra", modelSource: "inherit", thinkingSource: "explicit" };
	const v = revalidateStoredTarget(bad, { registry: REGISTRY });
	assert.equal(v.ok, false);
	assert.equal(v.reason, "thinking-invalid");
});

// ---------------------------------------------------------------------------
// 05：`/handoff-new` typed 命令道的**严格 flag 文法**（spec §5.2 / R2-Q3）。纯层只做语法：
//   1. 未知 flag / 缺值 / 非法 thinking 枚举 ⇒ `bad-args`（绝不「当作 brief 文本」静默吞下）；
//   2. `--` 终止符：其后一切原样是 brief（brief 可以合法地以 `--` 开头）；
//   3. 解析出的 model 引用串**原样**交回（语法校验/注册表事实在目标门，这里不越权）。
// ---------------------------------------------------------------------------

test("命令文法：裸 brief（无 flag）⇒ 原样 brief、无覆盖维", () => {
	const v = parseHandoffCommandArgs("fix it now");
	assert.equal(v.ok, true);
	assert.equal(v.flags.brief, "fix it now");
	assert.equal(v.flags.model, undefined);
	assert.equal(v.flags.thinking, undefined);
	// 空参数（裸 `/handoff-new`）⇒ 空 brief、无 flag —— 与今日行为一致（replay/no-brief 由调用方判）。
	const empty = parseHandoffCommandArgs("");
	assert.equal(empty.ok, true);
	assert.equal(empty.flags.brief, "");
	assert.equal(empty.flags.model, undefined);
	assert.equal(empty.flags.thinking, undefined);
});

test("命令文法：--model/--thinking 各自独立；引用串原样（带斜杠 id 字节一致）", () => {
	const m = parseHandoffCommandArgs("--model unsloth/Qwen4-35B-A3B-GGUF -- ship it");
	assert.equal(m.ok, true);
	assert.equal(m.flags.model, "unsloth/Qwen4-35B-A3B-GGUF", "引用串原样交回 —— 首个 / 分割在目标门的 parseModelRef");
	assert.equal(m.flags.thinking, undefined);
	assert.equal(m.flags.brief, "ship it");

	const t = parseHandoffCommandArgs("--thinking low some brief");
	assert.equal(t.ok, true);
	assert.equal(t.flags.thinking, "low");
	assert.equal(t.flags.model, undefined);
	assert.equal(t.flags.brief, "some brief");

	const both = parseHandoffCommandArgs("--model openai/gpt-5-codex --thinking xhigh a/b/c brief");
	assert.equal(both.ok, true);
	assert.equal(both.flags.model, "openai/gpt-5-codex");
	assert.equal(both.flags.thinking, "xhigh");
	assert.equal(both.flags.brief, "a/b/c brief", "brief 里的斜杠原样（flag 区结束后不再解读）");
});

test("命令文法：-- 终止符 —— 其后一切原样是 brief（可以以 -- 开头）", () => {
	const v = parseHandoffCommandArgs("-- --model x");
	assert.equal(v.ok, true);
	assert.equal(v.flags.brief, "--model x", "终止符后的 flag 样式文本是 brief，不是 flag");
	assert.equal(v.flags.model, undefined);

	const mixed = parseHandoffCommandArgs("--model anthropic/claude-opus-4-1 -- --thinking low");
	assert.equal(mixed.ok, true);
	assert.equal(mixed.flags.model, "anthropic/claude-opus-4-1");
	assert.equal(mixed.flags.thinking, undefined, "终止符后的 --thinking 不是 flag");
	assert.equal(mixed.flags.brief, "--thinking low");
});

test("命令文法：未知 flag ⇒ bad-args（绝不静默当作 brief 文本）", () => {
	const v = parseHandoffCommandArgs("--nope do the thing");
	assert.equal(v.ok, false);
	assert.equal(v.reason, "bad-args");
	assert.match(v.message, /--nope/, "文案点名坏 flag");
	// `--model=x` 不在文法里 ⇒ 未知 flag（文法只收空格分隔的 `--model <value>`）。
	const eq = parseHandoffCommandArgs("--model=anthropic/x");
	assert.equal(eq.ok, false);
	assert.equal(eq.reason, "bad-args");
});

test("命令文法：flag 缺值 ⇒ bad-args（末尾、或紧跟另一个 flag/终止符）", () => {
	const end = parseHandoffCommandArgs("--model");
	assert.equal(end.ok, false);
	assert.equal(end.reason, "bad-args");
	assert.match(end.message, /--model/, "文案点名缺值的 flag");
	const followed = parseHandoffCommandArgs("--model --thinking low");
	assert.equal(followed.ok, false);
	assert.equal(followed.reason, "bad-args", "下一个 -- 样式 token 是 flag，不是值");
	const term = parseHandoffCommandArgs("--thinking --");
	assert.equal(term.ok, false);
	assert.equal(term.reason, "bad-args", "终止符不是值");
});

test("命令文法：非法 thinking 枚举 ⇒ bad-args（别名/数字/大小写都不认）", () => {
	for (const bad of ["ultra", "5", "MAX", "Default", "none"]) {
		const v = parseHandoffCommandArgs(`--thinking ${bad} fix it`);
		assert.equal(v.ok, false, `${JSON.stringify(bad)} 必须拒`);
		assert.equal(v.reason, "bad-args");
		assert.match(v.message, new RegExp(bad), "文案点名坏值");
	}
	// 合法枚举逐字通过（七个级别全收）。
	const ok = parseHandoffCommandArgs("--thinking max");
	assert.equal(ok.ok, true);
	assert.equal(ok.flags.thinking, "max");
});

test("命令文法：flag 区在首个非 flag token 处结束 —— 其后一律原样 brief", () => {
	const v = parseHandoffCommandArgs("fix it --model x");
	assert.equal(v.ok, true);
	assert.equal(v.flags.brief, "fix it --model x", "brief 文本里的 flag 样式 token 不解读（文法只收前置 flag）");
	assert.equal(v.flags.model, undefined);
});
