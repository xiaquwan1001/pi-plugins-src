// `src/target-config.ts` 是交接目标配置（model + thinking）的**纯判定**模块（spec §10）：
// 无磁盘 / 无环境 / 无 pi 依赖 —— 与 `handoff-api.ts` 同构，调用方组装事实，这里只做结构与判定。
//
// ticket 02（继承 tracer bullet）只走「全继承」一支：捕获值完整 ⇒ 目标（两个维度都标 `inherit`）；
// 不完整 ⇒ `config-unavailable`（绝不退化成 Pi 配置的默认值）。显式覆盖（引用解析 / 枚举校验 /
// clamp 容忍）在 ticket 04/05 才接进来。
//
// 钉三件事：
//   1. 捕获完整 ⇒ 解析成目标，provenance 两维都是 `inherit`，且 provider/id **字节精确**（不归一化、不小写化）；
//   2. 捕获不完整（缺 model 或缺 thinking）⇒ `config-unavailable`，绝不给目标；
//   3. 判定（§6.3 的纯继承行）：回读与目标逐项相等 ⇒ `applied`；任何一项漂移 ⇒ `mismatch`。
import assert from "node:assert/strict";
import test from "node:test";

import { asTargetConfig, classifyTargetApply, resolveInheritedTarget } from "../src/target-config.ts";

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
