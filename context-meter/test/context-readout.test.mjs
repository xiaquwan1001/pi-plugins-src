import assert from "node:assert/strict";
import test from "node:test";

import contextReadout, * as entry from "../extensions/pi-context-readout.ts";
import { THRESHOLDS, crossed, report, verdict } from "../src/readout.ts";
import { createHost } from "./harness.mjs";

// ---------------------------------------------------------------- 判定单元

test("crossed: 阈值边界", () => {
  // 阴性控制：发布入口只保留插件 default；纯判据必须从内部模块 import。
  assert.deepEqual(Object.keys(entry).sort(), ["default"], "入口不得再暴露 THRESHOLDS/crossed/verdict/report");
  assert.deepEqual([...THRESHOLDS], [40, 60, 80]);
  assert.equal(crossed(0), null);
  assert.equal(crossed(39.9), null);
  assert.equal(crossed(40), 40);
  assert.equal(crossed(59.9), 40);
  assert.equal(crossed(60), 60);
  assert.equal(crossed(100), 80);
  assert.equal(crossed(null), null);
});

test("verdict: 四档文案，40% 明确写「不是硬限」语义", () => {
  assert.match(verdict({ known: true, percent: 10 }), /余量充足/);
  assert.match(verdict({ known: true, percent: 41 }), /开始准备交接/);
  assert.match(verdict({ known: true, percent: 65 }), /优先收口/);
  assert.match(verdict({ known: true, percent: 85 }), /立即收口或交接/);
});

// 2026-12-07 审计 §2.7：发布的包面向所有用户，正文不得引用本机规范文件里的条款号。
test("文案中性：verdict / report 都不含本机规则号", () => {
  for (const percent of [10, 41, 65, 85, null]) {
    const text = verdict({ known: percent !== null, percent });
    assert.doesNotMatch(text, /规则\s*\d+/);
  }
  const text = report({ at: "t", tokens: 41_000, contextWindow: 100_000, percent: 41, remainingTokens: 59_000, remainingPercent: 59, model: "x/y", known: true });
  assert.doesNotMatch(text, /规则\s*\d+/);
});

// ---------------------------------------------------------------- 只测不催（D2）

test("只测不催：不注册注入钩子、不调用 sendMessage", async () => {
  // harness 的 sendMessage 会抛错 ⇒ 任何注入尝试都会让本用例红。
  const host = createHost(contextReadout, { tokens: 85_000, contextWindow: 100_000 });
  await host.call("session_start", {});
  await host.turn();
  await host.command();
  assert.deepEqual(Object.keys(host.registrations.events).sort(), ["agent_end", "session_start"]);
  assert.equal(host.registrations.events.turn_end, undefined, "催办归 pi-auto，不许再有注入钩子");
  assert.equal(host.registrations.events.agent_before_settle, undefined);
  host.cleanup();
});

// ---------------------------------------------------------------- 工具 / 命令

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

test("/context 给出同一组数字", async () => {
  const host = createHost(contextReadout, { tokens: 41_000, contextWindow: 100_000 });
  await host.command();
  const note = host.notes.at(-1).message;
  assert.match(note, /\*\*41%\*\* 已用/);
  assert.match(note, /阈值：.*40% 已到/);
  assert.doesNotMatch(note, /已注入/);
  host.cleanup();
});

// ---------------------------------------------------------------- 底栏状态段

test("状态条不重复当前百分比：只在跨过阈值时标 ctx ≥N% ⚠", async () => {
  // 原生 footer 已有 `18.7%/1.0M`，状态条再写 `ctx 18.7%` 是重复（用户 2026-12-05）
  const host = createHost(contextReadout, { tokens: 18_700, contextWindow: 100_000 });
  await host.call("session_start", {});
  assert.equal(host.status["pi-context-readout"], undefined, "未到阈值 ⇒ 不占状态条");

  host.setUsage(41_000);
  await host.turn();
  assert.equal(host.status["pi-context-readout"], "ctx ≥40% ⚠");

  host.setUsage(70_000);
  await host.turn();
  assert.equal(host.status["pi-context-readout"], "ctx ≥60% ⚠", "显示已过的最高阈值，不写当前百分比");

  host.setUsage(null);
  await host.turn();
  assert.equal(host.status["pi-context-readout"], undefined, "未知读数也清空");
  host.cleanup();
});

test("状态条按当前读数现算：百分比掉回阈值以下，标记自动消失（无 fired 集合）", async () => {
  const host = createHost(contextReadout, { tokens: 85_000, contextWindow: 100_000 });
  await host.call("session_start", {});
  assert.equal(host.status["pi-context-readout"], "ctx ≥80% ⚠");

  // 压缩/换模型后掉回 20%：旧实现靠 rearm 才能清「已提示过」，现在纯读数即刻消失。
  host.setUsage(20_000);
  await host.turn();
  assert.equal(host.status["pi-context-readout"], undefined);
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

test("verdict 接受自定义阈值：档位按传进来的 thresholds 选，不写死 40/60/80", () => {
  // 单档阈值：过了就是最后一档（立即收口）
  assert.match(verdict({ known: true, percent: 1.5 }, [1]), /已过 1%：立即收口或交接/);
  assert.match(verdict({ known: true, percent: 0.5 }, [1]), /未到 1%：余量充足/);
  // 三档：[10] 是「准备交接」，中间档 [20] 是「优先收口」，最后一档 [30] 是「立即收口」
  assert.match(verdict({ known: true, percent: 12 }, [10, 20, 30]), /已过 10%：可以继续做/);
  assert.match(verdict({ known: true, percent: 22 }, [10, 20, 30]), /已过 20%：优先收口/);
  assert.match(verdict({ known: true, percent: 35 }, [10, 20, 30]), /已过 30%：立即收口或交接/);
  // 两档：[10] 是倒数第二档（优先收口），[20] 是最后一档（立即收口）
  assert.match(verdict({ known: true, percent: 12 }, [10, 20]), /已过 10%：优先收口/);
  assert.match(verdict({ known: true, percent: 25 }, [10, 20]), /已过 20%：立即收口或交接/);
});

test("PI_CONTEXT_METER_THRESHOLDS 覆盖底栏标记（真实宿主上就是这么验的）", async () => {
  process.env.PI_CONTEXT_METER_THRESHOLDS = "1,2";
  const host = createHost(contextReadout, { tokens: 15_000, contextWindow: 1_000_000 });
  try {
    await host.call("session_start", {});
    assert.equal(host.status["pi-context-readout"], "ctx ≥1% ⚠");
    host.setUsage(25_000);
    await host.turn();
    assert.equal(host.status["pi-context-readout"], "ctx ≥2% ⚠");
  } finally {
    delete process.env.PI_CONTEXT_METER_THRESHOLDS;
    host.cleanup();
  }
});

test("env 阈值压到 1% 时 report() 的正文也说已过（不止底栏标记）", async () => {
  // 审计 A2-F2：旧实现只有底栏读 thresholds，report()/verdict() 写死 40/60/80 ⇒
  // 照 README「排障」把阈值压到 1% 后，正文仍说「未到 40%」，自证通路自相矛盾。
  process.env.PI_CONTEXT_METER_THRESHOLDS = "1";
  const host = createHost(contextReadout, { tokens: 15_000, contextWindow: 1_000_000 });
  try {
    const text = (await host.tool()).content[0].text;
    assert.match(text, /阈值：1% 已到/);
    assert.match(text, /判读：已过 1%：/);
    assert.doesNotMatch(text, /40%/, "自定义阈值下不该再出现默认阈值");

    await host.command();
    const note = host.notes.at(-1).message;
    assert.match(note, /判读：已过 1%：/);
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

// ---------------------------------------------------------------- 轮次 / 工具调用统计

const branchFixture = ({ user = 2, assistant = 15, valid = 15, tools = 1 } = {}) => {
  const entries = [];
  let sharedParent = null;
  let id = 0;
  for (let i = 0; i < user; i += 1) {
    const e = { type: "message", id: `u${id++}`, parentId: null, message: { role: "user", content: [{ type: "text", text: "q" }] } };
    entries.push(e);
  }
  for (let i = 0; i < assistant; i += 1) {
    const blocks = [];
    if (i < tools) blocks.push({ type: "toolCall", id: `tc${i}`, name: "bash", arguments: {} });
    entries.push({
      type: "message",
      id: `a${id++}`,
      parentId: null,
      message: {
        role: "assistant",
        stopReason: i < valid ? "stop" : "error",
        model: "gpt-6.3-astra",
        content: blocks.length ? blocks : [{ type: "text", text: "x" }],
      },
    });
  }
  return entries;
};

test("turnReport/context_usage 只报轮次与工具调用原始计数，不含 astra 训练线/判读", async () => {
  const host = createHost(contextReadout, { tokens: 10_000, contextWindow: 1_000_000, entries: branchFixture({ user: 2, assistant: 15, valid: 15, tools: 1 }) });
  try {
    const text = (await host.tool()).content[0].text;
    assert.match(text, /会话轮次（本会话活跃分支原始计数）：user 消息 2 条/);
    assert.match(text, /助手 15 轮（有效 15）/);
    assert.match(text, /工具调用 1 次/);
    assert.doesNotMatch(text, /上限 100|最低 15|参考线|交接点|保护线/);
    const res = await host.tool();
    assert.equal(res.details.turns.userTurns, 2);
    assert.equal(res.details.turns.assistantTurns, 15);
    assert.equal(res.details.turns.toolCalls, 1);
    assert.equal(res.details.turns.nestedToolCalls, 0);
    assert.equal(res.details.turns.allToolCalls, 1);
  } finally {
    host.cleanup();
  }
});

test("工具与命令合计顶层和已记录的嵌套拟调用：失败照计，不重复计 details 或 fork 父历史", async (t) => {
  const calls = [{ name: "read", status: "ok" }, { name: "read", status: "error" }];
  const result = { type: "message", message: { role: "toolResult", toolName: "codemode",
    nestedCalls: { complete: false, calls }, details: { calls } } };
  const entries = [
    { ...result, timestamp: new Date(100).toISOString() },
    { type: "message", message: { role: "assistant", content: [
      { type: "toolCall", name: "codemode" }, { type: "tool_use", name: "read" },
    ] } },
    result,
    { type: "message", message: { role: "toolResult", details: { calls } } },
    { type: "message", message: { role: "toolResult", nestedCalls: { calls: "bad" } } },
    { type: "message", message: { role: "user", nestedCalls: { calls } } },
  ];
  const host = createHost(contextReadout, { entries, tokens: null });
  t.after(host.cleanup);
  host.ctx.sessionManager.getHeader = () => ({ parentSession: "parent", timestamp: new Date(200).toISOString() });
  const { content, details: { turns } } = await host.tool();
  assert.deepEqual([turns.toolCalls, turns.totalCalls], [2, 3]);
  assert.deepEqual([turns.nestedToolCalls, turns.allToolCalls], [2, 4]);
  const totals = /工具调用 4 次（顶层 2 \+ 嵌套 2/;
  assert.match(content[0].text, totals);
  assert.match(content[0].text, /非成功次数/);
  await host.command();
  assert.match(host.notes.at(-1).message, totals);
});

test("只有 getEntries 时沿当前叶回溯，不计已离开的嵌套调用", async (t) => {
  const result = (id, count) => ({ type: "message", id, parentId: "root", message: {
    role: "toolResult", nestedCalls: { calls: Array.from({ length: count }, () => ({ name: "read" })) },
  } });
  const host = createHost(contextReadout, { entries: [
    { type: "message", id: "root", parentId: null, message: { role: "assistant", content: [{ type: "toolCall" }] } },
    result("abandoned", 7), result("active", 2),
  ] });
  t.after(host.cleanup);
  delete host.ctx.sessionManager.getBranch;
  assert.equal((await host.tool()).details.turns.allToolCalls, 3);
});

test("子会话回执与 fork 口径：不把继承历史或插件提醒当作新的用户输入", async () => {
  const host = createHost(contextReadout, { entries: [
    ...branchFixture().map((e) => ({ ...e, timestamp: new Date(100).toISOString() })),
    { type: "custom_message", customType: "guard" },
    ...branchFixture({ user: 1, assistant: 1 }),
  ] });
  try {
    host.ctx.sessionManager.getHeader = () => ({ parentSession: "parent", timestamp: new Date(200).toISOString() });
    await host.call("session_start");
    assert.deepEqual(host.acks, ["pi-context-readout"]);
    const { details: { turns } } = await host.tool();
    assert.deepEqual([turns.userTurns, turns.assistantTurns, turns.toolCalls], [1, 1, 1]);
  } finally { host.cleanup(); }
});

test("本包不再持有 astra 训练规则：无 TURN_LIMITS/turnVerdict/turnStatus，轮次上限/交接线由 Auto 的模型策略管理", async () => {
  const mod = await import("../src/readout.ts");
  assert.equal(mod.TURN_LIMITS, undefined);
  assert.equal(mod.turnVerdict, undefined);
  assert.equal(mod.turnStatus, undefined);
});

test("底栏只显示上下文阈值标记，不再显示轮次/上限/⚠ 训练线", async () => {
  const entries = branchFixture({ user: 2, assistant: 150, tools: 140 });
  const host = createHost(contextReadout, { tokens: 18_700, contextWindow: 100_000, entries });
  try {
    await host.call("session_start", {});
    assert.equal(host.status["pi-context-readout"], undefined);
    host.setUsage(41_000);
    await host.turn();
    assert.equal(host.status["pi-context-readout"], "ctx ≥40% ⚠");
    assert.doesNotMatch(host.status["pi-context-readout"], /轮|工|用/);
  } finally {
    host.cleanup();
  }
});
