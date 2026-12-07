import assert from "node:assert/strict";
import test from "node:test";

import contextReadout, { MEANING, crossed, parseAdvice, report, verdict } from "../extensions/pi-context-readout.ts";
import { createHost } from "./harness.mjs";

// ---------------------------------------------------------------- 判定单元

test("crossed: 阈值边界", () => {
  assert.equal(crossed(0), null);
  assert.equal(crossed(39.9), null);
  assert.equal(crossed(40), 40);
  assert.equal(crossed(59.9), 40);
  assert.equal(crossed(60), 60);
  assert.equal(crossed(100), 80);
  assert.equal(crossed(null), null);
});

test("verdict: 四档文案，40% 明确写「不是硬限」", () => {
  assert.match(verdict({ known: true, percent: 10 }), /余量充足/);
  assert.match(verdict({ known: true, percent: 41 }), /开始准备交接/);
  assert.match(verdict({ known: true, percent: 65 }), /优先收口/);
  assert.match(verdict({ known: true, percent: 85 }), /立即收口或交接/);
});

// 2026-12-07 审计 §2.7：发布的包面向所有用户，正文不得引用本机规范文件里的条款号。
test("文案中性：MEANING / verdict / report 都不含本机规则号", () => {
  for (const text of Object.values(MEANING)) assert.doesNotMatch(text, /规则\s*\d+/);
  for (const percent of [10, 41, 65, 85, null]) {
    const text = verdict({ known: percent !== null, percent });
    assert.doesNotMatch(text, /规则\s*\d+/);
  }
  const text = report({ at: "t", tokens: 41_000, contextWindow: 100_000, percent: 41, remainingTokens: 59_000, remainingPercent: 59, model: "x/y", known: true });
  assert.doesNotMatch(text, /规则\s*\d+/);
});

test("parseAdvice：未设用默认、off 关、JSON 逐档覆盖、坏 JSON 退回默认", () => {
  assert.deepEqual(parseAdvice(undefined), { enabled: true, meaning: MEANING });
  assert.deepEqual(parseAdvice("  "), { enabled: true, meaning: MEANING });
  assert.deepEqual(parseAdvice("off"), { enabled: false });
  assert.deepEqual(parseAdvice("NO"), { enabled: false });
  const custom = parseAdvice('{"40":"自定义 40","80":"自定义 80","x":"忽略"}');
  assert.equal(custom.enabled, true);
  assert.equal(custom.meaning[40], "自定义 40");
  assert.equal(custom.meaning[80], "自定义 80");
  assert.equal(custom.meaning[60], MEANING[60], "没覆盖的档继续用默认文案");
  assert.deepEqual(parseAdvice("{not json"), { enabled: true, meaning: MEANING });
});

// ---------------------------------------------------------------- 工具

test("context_usage: 报真实数字（含剩余与阈值状态）", async () => {
  const host = createHost(contextReadout, { tokens: 185_000, contextWindow: 448_000 });
  const res = await host.tool();
  const text = res.content[0].text;
  assert.match(text, /41\.3%/, `percent 应来自 getContextUsage: ${text}`);
  assert.match(text, /185,000 \/ 448,000/);
  assert.match(text, /剩余 263,000 tokens/);
  assert.match(text, /40% 已到/);
  assert.match(text, /60% 未到/);
  assert.equal(res.details.known, true);
  host.cleanup();
});

test("context_usage: tokens 未知时不编数字", async () => {
  const host = createHost(contextReadout, { tokens: null, contextWindow: 200_000 });
  const text = (await host.tool()).content[0].text;
  assert.match(text, /未知/);
  assert.doesNotMatch(text, /\d+% 已用/);
  host.cleanup();
});

// ---------------------------------------------------------------- 自动注入

test("40% 自动注入一次，且不触发新回合（deliverAs followUp / 无 triggerTurn）", async () => {
  const host = createHost(contextReadout, { tokens: 41_000, contextWindow: 100_000 });
  await host.call("session_start", {});
  await host.turn();
  assert.equal(host.sent.length, 1);
  const { message, options } = host.sent[0];
  assert.equal(message.customType, "context-meter");
  assert.equal(message.display, true);
  assert.equal(options.deliverAs, "followUp");
  assert.equal(options.triggerTurn, undefined);
  assert.equal(message.details.threshold, 40);
  // 事实通报：有数字、有「不是要求你停手」、没有催办词
  assert.match(message.content, /【上下文实测 41%（自动提示，阈值 40%）】/);
  assert.match(message.content, /不是要求你停手/);
  assert.doesNotMatch(message.content, /必须立刻停止|你已超支|危险/);
  host.cleanup();
});

test("只在 settle 边界跨过阈值时也要真注入：不得只标记已提示（2026-12-05 审计）", async () => {
  const host = createHost(contextReadout, { tokens: 10_000, contextWindow: 100_000 });
  await host.call("session_start", {});
  host.setUsage(45_000);
  await host.call("agent_before_settle", {}); // 首个看到阈值的钩子是 settle
  assert.equal(host.sent.length, 1, "settle 也走同一条注入路径");
  assert.equal(host.sent[0].message.details.threshold, 40);
  host.setUsage(46_000);
  await host.turn();
  assert.equal(host.sent.length, 1, "同一阈值仍只提示一次");
  host.cleanup();
});

test("同一阈值不重复注入", async () => {
  const host = createHost(contextReadout, { tokens: 41_000, contextWindow: 100_000 });
  await host.call("session_start", {});
  host.setUsage(42_000);
  await host.turn();
  host.setUsage(45_000);
  await host.turn();
  host.setUsage(39_000); // 抖动一下，但没掉到 40-10 以下
  await host.turn();
  host.setUsage(51_000);
  await host.turn();
  assert.equal(host.sent.length, 1);
  host.cleanup();
});

test("一次跨两个阈值只注入最高那条", async () => {
  const host = createHost(contextReadout, { tokens: 85_000, contextWindow: 100_000 });
  await host.call("session_start", {});
  await host.turn();
  assert.equal(host.sent.length, 1);
  assert.equal(host.sent[0].message.details.threshold, 80);
  host.cleanup();
});

test("压缩/掉回后重新武装：20% 再爬回 41% 会再次注入 40", async () => {
  const host = createHost(contextReadout, { tokens: 85_000, contextWindow: 100_000 });
  await host.call("session_start", {});
  await host.turn();
  host.setUsage(20_000);
  await host.turn();
  host.setUsage(41_000);
  await host.turn();
  const thresholds = host.sent.map((s) => s.message.details.threshold);
  assert.deepEqual(thresholds, [80, 40]);
  host.cleanup();
});

test("未知读数时既不注入也不崩", async () => {
  const host = createHost(contextReadout, { tokens: null, contextWindow: 100_000 });
  await host.call("session_start", {});
  await host.turn();
  assert.equal(host.sent.length, 0);
  assert.equal(host.status["pi-context-readout"], undefined, "未知读数不写状态条（footer 自己会显示）");
  host.cleanup();
});

test("session_start 重置：新会话从 0 开始计阈值", async () => {
  const host = createHost(contextReadout, { tokens: 41_000, contextWindow: 100_000 });
  await host.call("session_start", {});
  await host.turn();
  await host.call("session_start", {});
  await host.turn();
  assert.equal(host.sent.length, 2);
  host.cleanup();
});

// ---------------------------------------------------------------- 命令 / 状态条

test("/context 给出同一组数字 + 已注入阈值", async () => {
  const host = createHost(contextReadout, { tokens: 41_000, contextWindow: 100_000 });
  await host.call("session_start", {});
  await host.turn();
  await host.command();
  const note = host.notes.at(-1).message;
  assert.match(note, /\*\*41%\*\* 已用/);
  assert.match(note, /已注入过的阈值：40%/);
  host.cleanup();
});

test("状态条不重复当前上下文长度：只在跨阈值后标 ctx ≥40% ⚠，其余清空", async () => {
  // 原生 footer 已有 `18.7%/1.0M`，状态条再写 `ctx 18.7%` 是重复（用户 2026-12-05）
  const host = createHost(contextReadout, { tokens: 18_700, contextWindow: 100_000 });
  await host.call("session_start", {});
  assert.equal(host.status["pi-context-readout"], undefined, "未到阈值 ⇒ 不占状态条");

  host.setUsage(41_000);
  await host.turn();
  assert.equal(host.status["pi-context-readout"], "ctx ≥40% ⚠");

  host.setUsage(70_000);
  await host.turn();
  assert.equal(host.status["pi-context-readout"], "ctx ≥60% ⚠", "显示已触发过的最高阈值，不写当前百分比");

  host.setUsage(null);
  await host.call("turn_end", { outcome: "completed", message: { role: "assistant", content: [] }, entries: [] });
  assert.equal(host.status["pi-context-readout"], undefined, "未知读数也清空");
  host.cleanup();
});

test("report(): 窗口为 0 时不做除法、不产生 NaN", async () => {
  const text = report({
    at: "t",
    tokens: 100,
    contextWindow: 0,
    percent: null,
    remainingTokens: null,
    remainingPercent: null,
    model: "x/y",
    known: false,
  });
  assert.doesNotMatch(text, /NaN/);
  assert.match(text, /未知/);
});

// ---------------------------------------------------------------- 自定义阈值（回归）

test("crossed 接受自定义阈值（env 覆盖时不能退回 40/60/80）", () => {
  assert.equal(crossed(1.3, [1]), 1);
  assert.equal(crossed(1.3), null); // 默认阈值下 1.3% 不跨线
  assert.equal(crossed(45, [10, 20]), 20);
});

test("PI_CONTEXT_METER_THRESHOLDS 覆盖生效（真实宿主上就是这么验的）", async () => {
  process.env.PI_CONTEXT_METER_THRESHOLDS = "1,2";
  const host = createHost(contextReadout, { tokens: 15_000, contextWindow: 1_000_000 });
  try {
    await host.call("session_start", {});
    await host.turn();
    assert.equal(host.sent.length, 1);
    assert.equal(host.sent[0].message.details.threshold, 1);
  } finally {
    delete process.env.PI_CONTEXT_METER_THRESHOLDS;
    host.cleanup();
  }
});

test("窗口跟随 provider 配置：getContextUsage 报 0 时退回 ctx.model.contextWindow", async () => {
  const host = createHost(contextReadout, { tokens: 30_000, contextWindow: 100_000 });
  // 模拟宿主没给窗口（0）的情形
  host.ctx.getContextUsage = () => ({ tokens: 30_000, contextWindow: 0, percent: null });
  const res = await host.tool();
  assert.match(res.content[0].text, /30,000 \/ 100,000/);
  assert.equal(res.details.contextWindow, 100_000);
  host.cleanup();
});

// ---------------------------------------------------------------- PI_CONTEXT_READOUT_ADVICE（§2.7）

test("PI_CONTEXT_READOUT_ADVICE=off：不自动注入，工具与 /context 照旧", async () => {
  process.env.PI_CONTEXT_READOUT_ADVICE = "off";
  const host = createHost(contextReadout, { tokens: 85_000, contextWindow: 100_000 });
  try {
    await host.call("session_start", {});
    await host.turn();
    assert.equal(host.sent.length, 0, "off 时一条都不注入");

    // 读数照旧可查：关掉的只是自动提示。
    const text = (await host.tool()).content[0].text;
    assert.match(text, /\*\*85%\*\* 已用/);
  } finally {
    delete process.env.PI_CONTEXT_READOUT_ADVICE;
    host.cleanup();
  }
});

test("PI_CONTEXT_READOUT_ADVICE=JSON：只覆盖写的那一档", async () => {
  process.env.PI_CONTEXT_READOUT_ADVICE = '{"40":"自定义四十档"}';
  const host = createHost(contextReadout, { tokens: 41_000, contextWindow: 100_000 });
  try {
    await host.call("session_start", {});
    await host.turn();
    assert.equal(host.sent.length, 1);
    assert.match(host.sent[0].message.content, /自定义四十档/);
    assert.match(host.sent[0].message.content, /不是要求你停手/);
  } finally {
    delete process.env.PI_CONTEXT_READOUT_ADVICE;
    host.cleanup();
  }
});

test("options.advice 优先于 env（宿主/测试可直接关掉）", async () => {
  process.env.PI_CONTEXT_READOUT_ADVICE = "off";
  const host = createHost(contextReadout, {
    tokens: 41_000,
    contextWindow: 100_000,
    options: { advice: { enabled: true, meaning: { 40: "显式给的文案" } } },
  });
  try {
    await host.call("session_start", {});
    await host.turn();
    assert.equal(host.sent.length, 1);
    assert.match(host.sent[0].message.content, /显式给的文案/);
  } finally {
    delete process.env.PI_CONTEXT_READOUT_ADVICE;
    host.cleanup();
  }
});
