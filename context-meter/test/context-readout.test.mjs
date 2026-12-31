import assert from "node:assert/strict";
import test from "node:test";

import contextReadout, * as entry from "../extensions/pi-context-readout.ts";
import { THRESHOLDS, crossed, report } from "../src/readout.ts";
import { createHost } from "./harness.mjs";

// ---------------------------------------------------------------- 判定单元

test("crossed: 阈值边界", () => {
  // 阴性控制：发布入口只保留插件 default；纯判据必须从内部模块 import。
  assert.deepEqual(Object.keys(entry).sort(), ["default"], "入口不得再暴露 THRESHOLDS/crossed/report");
  assert.deepEqual([...THRESHOLDS], [40, 60, 80]);
  assert.equal(crossed(0), null);
  assert.equal(crossed(39.9), null);
  assert.equal(crossed(40), 40);
  assert.equal(crossed(59.9), 40);
  assert.equal(crossed(60), 60);
  assert.equal(crossed(100), 80);
  assert.equal(crossed(null), null);
});

test("正文只显示最高阈值，不含动作建议；时间和模型保留在 details", async (t) => {
  const host = createHost(contextReadout, { contextWindow: 100_000 });
  t.after(host.cleanup);
  for (const [percent, marker] of [[10, ""], [40, " · ≥40%"], [65, " · ≥60%"], [85, " · ≥80%"]]) {
    host.setUsage(percent * 1_000);
    const { content, details } = await host.tool();
    assert.equal(content[0].text.split("\n")[0], `上下文 ${percent}% · ${percent},000 / 100,000 tokens · 剩余 ${100 - percent},000${marker}`);
    assert.match(details.at, /^\d{4}-/);
    assert.equal(details.model, "custom.local-gateway/example-model");
    assert.equal(details.remainingPercent, 100 - percent);
  }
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
  assert.equal(text, "上下文 41.3% · 185,000 / 448,000 tokens · 剩余 263,000 · ≥40%\nuser 0 · 助手 0（有效 0）· 工具拟调用 0");
  assert.equal(res.details.known, true);
  host.cleanup();
});

test("context_usage: tokens 未知时不编数字", async () => {
  const host = createHost(contextReadout, { tokens: null, contextWindow: 200_000 });
  const text = (await host.tool()).content[0].text;
  assert.equal(text, "上下文未知 · 窗口 200,000\nuser 0 · 助手 0（有效 0）· 工具拟调用 0");
  host.cleanup();
});

test("/context 给出同一组数字", async () => {
  const host = createHost(contextReadout, { tokens: 41_000, contextWindow: 100_000 });
  await host.command();
  const note = host.notes.at(-1).message;
  assert.equal(note, (await host.tool()).content[0].text);
  assert.match(note, /41%.*≥40%/);
  host.cleanup();
});

// ---------------------------------------------------------------- 底栏状态段

test("底栏刷新不读分支，只有工具和命令各读一次当前分支", async (t) => {
  const host = createHost(contextReadout, { tokens: 4000 });
  t.after(host.cleanup);
  const reads = [];
  const sm = host.ctx.sessionManager;
  for (const key of ["getBranch", "getEntries", "getHeader"]) {
    const read = sm[key];
    sm[key] = () => { reads.push(key); return read?.(); };
  }
  await host.call("session_start");
  await host.turn();
  assert.deepEqual(reads, []);
  assert.equal(host.status["pi-context-readout"], "ctx ≥40% ⚠");
  assert.equal((await host.tool()).details.turns.userTurns, 0);
  host.setEntries(branchFixture());
  await host.command();
  assert.match(host.notes.at(-1).message, /user 2/);
  assert.deepEqual(reads, ["getBranch", "getHeader", "getBranch", "getHeader"]);
});

test("阈值以未取整占比判读：正文、命令和底栏在临界点一致", async (t) => {
  const host = createHost(contextReadout);
  t.after(host.cleanup);
  for (const [tokens, hit] of [[3996, null], [4000, 40], [5996, 40], [6000, 60], [7996, 60], [8000, 80]]) {
    host.setUsage(tokens);
    await host.turn();
    const status = hit === null ? undefined : "ctx ≥" + hit + "% ⚠";
    assert.equal(host.status["pi-context-readout"], status);
    const { content } = await host.tool();
    assert.deepEqual(content[0].text.match(/≥\d+%/g), hit === null ? null : ["≥" + hit + "%"]);
    assert.equal(host.status["pi-context-readout"], status);
    await host.command();
    assert.equal(host.notes.at(-1).message, content[0].text);
    assert.equal(host.status["pi-context-readout"], status);
  }
});

test("读分支失败与空分支不同：累计未知，仍显示上下文和阈值", async (t) => {
  const host = createHost(contextReadout, { tokens: 4000 });
  t.after(host.cleanup);
  const fail = () => { throw new Error("read failed"); };
  for (const sm of [{ getBranch: fail, getEntries: () => [] }, { getEntries: fail }, {},
    { getBranch: () => [], getHeader: fail }, { getBranch: () => null, getEntries: () => [] }]) {
    host.ctx.sessionManager = sm;
    const { content, details } = await host.tool();
    assert.equal(details.turns, null);
    assert.match(content[0].text, /上下文 40%.*≥40%\n.*未知/);
    assert.doesNotMatch(content[0].text, /user 0|助手 0|工具拟调用 0/);
    await host.command();
    assert.equal(host.notes.at(-1).message, content[0].text);
    assert.equal(host.status["pi-context-readout"], "ctx ≥40% ⚠");
  }
});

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

test("正文与底栏使用同一套自定义阈值", async (t) => {
  const host = createHost(contextReadout, { options: { thresholds: [10, 20, 30] } });
  t.after(host.cleanup);
  for (const [percent, hit] of [[12, 10], [22, 20], [35, 30]]) {
    host.setUsage(percent * 100);
    const text = (await host.tool()).content[0].text;
    assert.equal(text.split("\n")[0].split(" · ").at(-1), "≥" + hit + "%");
    assert.equal(host.status["pi-context-readout"], "ctx ≥" + hit + "% ⚠");
  }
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
  // 审计 A2-F2：旧实现只有底栏读 thresholds，report() 写死 40/60/80 ⇒
  // 照 README「排障」把阈值压到 1% 后，正文仍说「未到 40%」，自证通路自相矛盾。
  process.env.PI_CONTEXT_METER_THRESHOLDS = "1";
  const host = createHost(contextReadout, { tokens: 15_000, contextWindow: 1_000_000 });
  try {
    const text = (await host.tool()).content[0].text;
    assert.match(text, /≥1%/);
    assert.doesNotMatch(text, /40%/, "自定义阈值下不该再出现默认阈值");

    await host.command();
    const note = host.notes.at(-1).message;
    assert.equal(note, text);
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

test("context_usage 只报轮次与工具调用原始计数，不含 astra 训练线/判读", async () => {
  const host = createHost(contextReadout, { tokens: 10_000, contextWindow: 1_000_000, entries: branchFixture({ user: 2, assistant: 15, valid: 15, tools: 1 }) });
  try {
    const text = (await host.tool()).content[0].text;
    assert.equal(text.split("\n")[1], "user 2 · 助手 15（有效 15）· 工具拟调用 1");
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
  const calls = [{ name: "read", status: "ok" }, { name: "read", status: "error" },
    { name: "subagent", arguments: { task: "review patch" }, status: "error" }];
  const result = nestedCalls => ({ type: "message", message: { role: "toolResult", toolName: "codemode", nestedCalls, details: { calls } } });
  const parent = { ...result({ calls }), timestamp: new Date(100).toISOString() };
  const batch = { type: "message", message: { role: "assistant", content: [
    { type: "toolCall", name: "codemode" }, { type: "tool_use", name: "read" },
  ] } };
  const entries = [parent, batch, result({ complete: false, calls }), result(), result({ calls: "bad" }),
    { type: "message", message: { role: "user", nestedCalls: { calls } } },
  ];
  const host = createHost(contextReadout, { entries, tokens: null });
  t.after(host.cleanup);
  host.ctx.sessionManager.getHeader = () => ({ parentSession: "parent", timestamp: new Date(200).toISOString() });
  const { content, details: { turns } } = await host.tool();
  assert.deepEqual([turns.toolCalls, turns.totalCalls], [2, 3]);
  assert.deepEqual([turns.nestedToolCalls, turns.allToolCalls], [3, 5]);
  const totals = /工具拟调用 5（顶层 2 \+ 嵌套 3/;
  assert.match(content[0].text, totals);
  assert.equal(content[0].text.split("\n").length, 2);
  await host.command();
  assert.match(host.notes.at(-1).message, totals);

  host.setEntries([parent, batch]);
  const switched = await host.tool();
  assert.equal(switched.details.turns.allToolCalls, 2);
  assert.match(switched.content[0].text, /工具拟调用 2$/);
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
