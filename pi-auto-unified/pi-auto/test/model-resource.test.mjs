import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as core from "pi-auto-core/model-policy";
import { resolveConfig } from "../src/units/session/model-resource.ts";
import { loadKnownSecrets } from "../src/units/session/known-values.ts";
import { extractDispatchTasks } from "../src/units/session/branch.ts";
import * as messages from "../src/policy/model-text.ts";

const g = { ...core, ...messages, resolveConfig, loadKnownSecrets, extractDispatchTasks };

const counts = (over = {}) => ({
  userTurns: 2,
  assistantTurns: 15,
  validAssistantTurns: 15,
  toolCalls: 2,
  totalCalls: 17,
  modelIds: [],
  ...over,
});

test("resolveConfig 默认纳入 gpt-6.3-astra 与 gpt-6.2-sol，支持 env 覆盖", () => {
  const c = g.resolveConfig({});
  assert.equal(c.enabled, true);
  assert.deepEqual(c.models, ["gpt-6.3-astra", "gpt-6.2-sol"]);
  assert.equal(c.handoffAssistantTurns, 72);
  assert.equal(c.maxAssistantTurns, 80);
  assert.equal(c.autoHandoff, true);
  assert.equal(c.steerOnUserInput, `【pi-auto 会话说明，非用户请求】Astra / Sol 单会话最多 ${c.maxAssistantTurns} 轮，按助手回复而非工具调用次数计。接近上限时会自动提醒交接。`);
  assert.doesNotMatch(c.steerOnUserInput, /插件|context|用量|查询|原任务/i);
  const o = g.resolveConfig({
    PI_ASTRA_GUARD_ENABLE: "0",
    PI_ASTRA_GUARD_MODELS: "foo,gpt-*",
    PI_ASTRA_GUARD_HANDOFF_ROUNDS: "60",
    PI_ASTRA_GUARD_AUTO_HANDOFF: "0",
    PI_ASTRA_GUARD_MAX_CONTINUE: "5",
    PI_ASTRA_GUARD_HANDOFF_TOKENS: "not-a-number",
    PI_ASTRA_GUARD_STEER_ON_USER: "自定义提醒",
  });
  assert.equal(o.enabled, false);
  assert.deepEqual(o.models, ["foo", "gpt-*"]);
  assert.equal(o.handoffAssistantTurns, 60);
  assert.equal(o.autoHandoff, false);
  assert.equal(o.maxAutoContinue, 5);
  assert.equal(o.handoffContextTokens, 210000);
  assert.equal(o.steerOnUserInput, "自定义提醒");
  assert.equal(g.resolveConfig({ PI_ASTRA_GUARD_STEER_ON_USER: "off" }).steerOnUserInput, "");
});

test("常驻提示只给按需入口，保留安全与分角色交接指引，不展开上限或预警线", () => {
  const c = g.resolveConfig({});
  const doc = fileURLToPath(new URL("../docs/model-policy.md", import.meta.url));
  assert.ok(readFileSync(doc, "utf8").split("\n").slice(0, 10).includes(
    `> This session has reached its limit of ${c.maxAssistantTurns} assistant turns. Tool use can add turns. Start a new session to continue. This request is not scored. Earlier records keep their own verdicts.`));
  for (const route of ["tool", "manual", "report"]) {
    const section = g.guardSystemSection(route, c);
    assert.ok(section.includes(doc));
    const fixed = section.replace(doc, "");
    assert.ok(fixed.length <= 220, fixed);
    assert.doesNotMatch(fixed, /72|210000|80|250K|审计仓库/);
    assert.match(fixed, /不读图.*不压缩.*不切换到未受控模型/s);
    assert.match(fixed, /保护凭据和私有代码/);
    assert.match(fixed, /风险会话只查元数据/);
    assert.match(fixed, /本地用量（按需）：context_usage/);
    assert.doesNotMatch(g.guardSystemSection(route, c, false), /context_usage/);
    if (route === "tool") assert.match(fixed, /交接提醒.*授权工作未完成.*单独调用 session_handoff/);
    else assert.doesNotMatch(fixed, /session_handoff/);
    if (route === "manual") assert.match(fixed, /五节.*不另写 HANDOFF\.md/);
    if (route === "report") assert.match(fixed, /只回报.*不换会话.*不派发/);
  }
});

test("operator resource is an absolute-path, versioned patch; legacy env wins and arrays replace", t => {
  const dir = mkdtempSync(join(tmpdir(), "model-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "policy.json");
  const env = { PI_AUTO_MODEL_POLICY: file, PI_ASTRA_GUARD_HANDOFF_ROUNDS: "23" };
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, label: "other", models: ["local/family-*"],
    guidelines: ["do authorized work"], handoffAssistantTurns: 32, blockModelSwitch: false, maxAutoContinue: 0 }));
  const config = g.resolveConfig(env, () => assert.fail());
  assert.equal(config.handoffAssistantTurns, 23);
  assert.equal(config.maxAutoContinue, 0);
  assert.equal(config.maxAssistantTurns, 80);
  assert.equal(config.blockModelSwitch, false);
  assert.deepEqual(config.guidelines, ["do authorized work"]);
  assert.ok(g.matchesModel({ provider: "local", id: "family-a" }, config));
  assert.ok(!g.matchesModel({ provider: "other", id: "family-a" }, config));
  assert.ok(!g.matchesModel("gpt-6.3-astra", config));
  assert.match(g.guardSystemSection("manual", config), /do authorized work/);
  assert.doesNotMatch(g.guardSystemSection("manual", config), /不切换/);
});

test("invalid resources fall back atomically and diagnostics have no file contents", t => {
  const dir = mkdtempSync(join(tmpdir(), "model-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "policy.json");
  const fallback = g.resolveConfig({});
  for (const patch of [{ schemaVersion: 2 }, { schemaVersion: undefined }, { unknown: "fixture marker" },
    { models: [] }, { models: ["a*b"] }, { models: ["provider/"] }, { maxAssistantTurns: 0 }, { maxToolCalls: null }, { handoffToolCalls: 0 },
    { maxAutoContinue: -1 }, { blockCompaction: "false" }, { guidelines: [42] }, { steerOnUserInput: 42 },
    "invalid-json", "relative"]) {
    const env = { PI_AUTO_MODEL_POLICY: patch === "relative" ? "policy.json" : file };
    writeFileSync(file, typeof patch === "string" ? patch : JSON.stringify({ schemaVersion: 1, enabled: false, ...patch }));
    const errors = [];
    assert.deepEqual(g.resolveConfig(env, (...args) => errors.push(args)), fallback);
    assert.deepEqual(errors, [[]]);
  }
});

test("matchesModel 匹配 id / 通配，不匹配其他模型", () => {
  const c = g.resolveConfig({});
  assert.equal(g.matchesModel("gpt-6.3-astra", c), true);
  assert.equal(g.matchesModel({ id: "gpt-6.2-sol" }, c), true);
  assert.equal(g.matchesModel("deepseek-flash", c), false);
  assert.equal(g.matchesModel(null, c), false);
  assert.equal(g.matchesModel("gpt-6.3-astra-mini", g.resolveConfig({ PI_ASTRA_GUARD_MODELS: "gpt-6.3-astra*" })), true);
});

test("assessSession：非受控模型不动作；短会话/交接/上限判据", () => {
  const c = g.resolveConfig({});
  const off = g.assessSession({ counts: counts(), model: "deepseek-flash", config: c });
  assert.equal(off.active, false);
  assert.equal(off.short, false);
  assert.equal(off.needsHandoff, false);

  const short = g.assessSession({
    counts: counts({ userTurns: 1, assistantTurns: 4, validAssistantTurns: 4, toolCalls: 0 }),
    model: "gpt-6.3-astra",
    config: c,
  });
  assert.equal(short.active, true);
  assert.equal(short.short, true);
  assert.deepEqual(short.shortReasons.sort(), ["assistant_turns", "tool_calls", "user_turns"]);

  const ok = g.assessSession({ counts: counts(), model: "gpt-6.2-sol", config: c });
  assert.equal(ok.short, false);
  assert.equal(ok.needsHandoff, false);

  const byRounds = g.assessSession({ counts: counts({ assistantTurns: 72, validAssistantTurns: 72 }), model: "gpt-6.3-astra", config: c });
  assert.equal(byRounds.needsHandoff, true);
  assert.ok(byRounds.handoffReasons.includes("assistant_turns"));

  assert.equal(c.handoffToolCalls, undefined);
  assert.equal(c.maxToolCalls, undefined);
  const custom = g.resolveConfig({ PI_ASTRA_GUARD_HANDOFF_TOOL_CALLS: "78", PI_ASTRA_GUARD_MAX_TOOL_CALLS: "100" });
  const byTools = g.assessSession({ counts: counts({ toolCalls: 78 }), model: "gpt-6.3-astra", config: custom });
  assert.equal(byTools.needsHandoff, true);
  assert.ok(byTools.handoffReasons.includes("tool_calls"));

  const byTokens = g.assessSession({ counts: counts(), model: "gpt-6.3-astra", contextTokens: 210000, config: c });
  assert.equal(byTokens.needsHandoff, true);
  assert.ok(byTokens.handoffReasons.includes("context_tokens"));

  // 历史里有受控模型也算 active（即使当前 model 传别的）
  const history = g.assessSession({ counts: counts({ modelIds: ["gpt-6.3-astra"] }), model: "deepseek-flash", config: c });
  assert.equal(history.active, true);

  const capped = g.assessSession({ counts: counts({ toolCalls: 101 }), model: "gpt-6.3-astra", config: custom });
  assert.equal(capped.atHardCap, true);
  assert.ok(capped.capReasons.includes("tool_calls"));
  // 硬线包含等号
  const at100 = g.assessSession({ counts: counts({ toolCalls: 100 }), model: "gpt-6.3-astra", config: custom });
  assert.equal(at100.atHardCap, true);
});

test("formatGuardStatus：仅受控模型显示 astra 轮/工/用，按 config 上限与交接线带 ⚠", () => {
  const c = g.resolveConfig({});
  const off = g.assessSession({ counts: counts(), model: "deepseek-flash", config: c });
  assert.equal(g.formatGuardStatus(off, c), null);
  const ok = g.assessSession({ counts: counts({ assistantTurns: 20, toolCalls: 5 }), model: "gpt-6.3-astra", config: c });
  assert.equal(g.formatGuardStatus(ok, c), "astra 轮 20/80 工 5 用 2");
  const near = g.assessSession({ counts: counts({ assistantTurns: 72, validAssistantTurns: 72 }), model: "gpt-6.3-astra", config: c });
  assert.equal(g.formatGuardStatus(near, c), "astra 轮 72/80 工 2 用 2 ⚠");
  const custom = g.resolveConfig({ PI_ASTRA_GUARD_MAX_ROUNDS: "50", PI_ASTRA_GUARD_MAX_TOOL_CALLS: "80" });
  assert.equal(g.formatGuardStatus(ok, custom), "astra 轮 20/50 工 5/80 用 2");
});

test("到线只提示当前路径：交接、手动收尾或子任务回报", () => {
  const config = g.resolveConfig({ PI_ASTRA_GUARD_HANDOFF_TOOL_CALLS: "78" });
  const hand = g.assessSession({ counts: counts({ assistantTurns: config.handoffAssistantTurns, toolCalls: 78 }),
    contextTokens: 213068, model: "gpt-6.3-astra", config });
  const tool = g.handoffInstruction(hand);
  const manual = g.handoffInstruction(hand, "manual");
  const report = g.handoffInstruction(hand, "report");
  for (const [msg, limit] of [[tool, 160], [manual, 100], [report, 65]]) {
    assert.ok(msg.length <= limit && msg.split("\n").length <= 2, msg);
    assert.match(msg, /轮次、工具调用、上下文到线/);
    assert.doesNotMatch(msg, /\d|user 消息|tokens|provider\/model|KiB/);
  }
  for (const msg of [tool, manual]) {
    assert.match(msg, /已完成.*无授权.*人工决定.*回报.*停止/);
    assert.match(msg, /五节.*目标与验收.*改动路径.*实测结果.*下一步.*约束/);
  }
  assert.match(tool, /^【pi-auto 自动交接】/);
  assert.match(tool, /单独调用 session_handoff\(\{goal, brief, acceptance\}\)/);
  assert.match(tool, /受理即停.*不代表已换手.*不明先核查.*不重派/);
  assert.doesNotMatch(tool, /HANDOFF\.md|handoff-new/);
  for (const msg of [manual, report]) assert.doesNotMatch(msg, /自动交接|session_handoff/);
  assert.match(manual, /不另写 HANDOFF\.md/);
  assert.match(report, /只向派发方报告.*缺口.*副作用.*不换会话.*不派发/);
  assert.doesNotMatch(report, /五节|HANDOFF\.md/);
});

test("预警、续做和纠错各用一行，不附累计用量", () => {
  const wait = g.waitWarning({ handoffReasons: ["context_tokens"] });
  const short = g.continueInstruction("short");
  const task = g.continueInstruction("unfinished");
  const correction = g.handoffCorrection("brief");
  for (const msg of [g.turnWarning, g.reportTurnWarning, wait, short, task, correction]) {
    assert.match(msg, /^【pi-auto /);
    assert.ok(msg.length <= 85, msg);
    assert.doesNotMatch(msg, /\n|\d|tokens|本地统计/);
  }
  assert.match(wait, /上下文到线.*待确认.*不重派/);
  for (const hint of [short, g.continueInstruction("short", "docs/BACKLOG.md")]) {
    assert.ok(hint.length <= 52, hint);
    assert.match(hint, /^【pi-auto 可选】空闲.*项目待办.*在忙或等回调可忽略/);
    assert.doesNotMatch(hint, /[\r\n]|peer|审计仓库|续做|领取|派单|\d/);
  }
  assert.match(short, /TODO 或任务板/);
  assert.match(task, /任务续做.*已授权/);
  assert.doesNotMatch(task, /可选|项目待办|peer|审计仓库/);
  assert.match(correction, /未派发.*授权.*预算.*仅修正 brief.*单独再次调用 session_handoff 一次/);
  assert.equal(g.resolveConfig({ PI_ASTRA_GUARD_MAX_CONTINUE: "0" }).maxAutoContinue, 0);
});

const invalid = () => "not valid " + crypto.randomUUID();

test("精确已知值：旧脱敏接口、嵌套结构、对象键和幂等", () => {
  const value = invalid();
  const source = { [value]: [{ text: "safe " + value }] };
  const old = g.redactDeep(source, [value]);
  assert.ok(old.changed && old.hits === 1);
  assert.ok(g.redactText(value, [value]).changed);
  const r = g.inspectContent(source, { secrets: [value] });
  assert.ok(r.changed && r.decision.counts.exact === 2);
  assert.ok(!JSON.stringify(r).includes(value));
  assert.ok(JSON.stringify(source).includes(value));
  assert.ok(!g.inspectContent(r.value, { secrets: [value] }).changed);
  assert.ok(!g.redactDeep({ text: "safe" }).changed);
});

test("精确值仅从临时夹具读取，缺文件忽略", () => {
  const dir = mkdtempSync(join(tmpdir(), "astra-fixture-"));
  try {
    const value = invalid();
    const keys = join(dir, "fixture.json");
    writeFileSync(keys, JSON.stringify([{ value }]), { mode: 0o600 });
    const list = g.loadKnownSecrets({ HOME: dir }, { keys, auth: join(dir, "missing") });
    assert.ok(list.length === 1 && list[0] === value);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("重复派发判据：提取 subagent/spawn 任务并识别重复", () => {
  assert.deepEqual(g.extractDispatchTasks("subagent", { task: " A " }), [" A "]);
  assert.deepEqual(g.extractDispatchTasks("subagent", { tasks: [{ task: "A" }, "B", { agent: "x" }] }), ["A", "B"]);
  assert.deepEqual(g.extractDispatchTasks("spawn_peer_session", { kickoff: "K" }), ["K"]);
  assert.deepEqual(g.extractDispatchTasks("read", { task: "A" }), []);

  const seen = new Set();
  assert.equal(g.findDuplicateDispatch(["Task  ONE", "task one"], seen), "task one");
  assert.equal(g.findDuplicateDispatch(["task one"], seen), null);
  seen.add(g.normalizeDispatchText("task one"));
  assert.equal(g.findDuplicateDispatch(["TASK   ONE"], seen), "TASK   ONE");
});
