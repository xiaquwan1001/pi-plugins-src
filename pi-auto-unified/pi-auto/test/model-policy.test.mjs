import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import extension from "pi-auto-unattended/model-policy";
import defaults from "../resources/model-policy.json" with { type: "json" };
import { registerChildren } from "../src/units/session/children.ts";
import { CONTINUE_TYPE, HANDOFF_TYPE, HANDOFF_MARKER, TURN_WARNING_TYPE } from "../src/policy/model-text.ts";

const userMsg = (text) => ({
  type: "message",
  message: { role: "user", content: [{ type: "text", text }] },
});
const assistantMsg = ({ model = "gpt-6.3-astra", stopReason = "stop", tools = 0 } = {}) => ({
  type: "message",
  message: {
    role: "assistant",
    model,
    provider: "custom.ustc-pool",
    stopReason,
    content: [
      ...(tools > 0 ? Array.from({ length: tools }, (_, i) => ({ type: "toolCall", id: "tc" + i, name: "bash", arguments: {} })) : [{ type: "text", text: "x" }]),
    ],
  },
});
const manyTurns = (assistantCount, { userCount = 2, toolsEach = 0 } = {}) => [
  ...Array.from({ length: userCount }, (_, i) => userMsg("u" + i)),
  ...Array.from({ length: assistantCount }, () => assistantMsg({ tools: toolsEach })),
];

// Exercise the opt-in compatibility path here. Main entry & SDK tests cover the defaults.
function createHost(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-astra-guard-"));
  const regs = { events: {}, commands: {} };
  const calls = { sent: [], steers: [], setModel: [], notify: [], status: {} };
  const state = {
    entries: opts.entries ?? [],
    model: opts.model ?? { provider: "custom.ustc-pool", id: "gpt-6.3-astra" },
    tokens: opts.tokens ?? 10_000,
    contextWindow: opts.contextWindow ?? 250_000,
    mode: opts.mode ?? "tui",
    tools: opts.tools ?? ["session_handoff", "context_usage"],
  };
  const api = {
    events: {
      emit(name, data) { if (name === "subagent:acknowledge-extension") (calls.acks ??= []).push(calls.ack = data.id); },
      on(name, fn) { (regs.bus ??= {})[name] = fn; },
    },
    on: (event, handler) => {
      (regs.events[event] ??= []).push(handler);
    },
    registerCommand: (name, def) => {
      regs.commands[name] = def;
    },
    sendMessage: (message, options) => {
      assert.deepEqual(options, { deliverAs: "steer" });
      assert.equal(message.display, true);
      calls.steers.push(message);
      state.entries.push({ type: "custom_message", ...message });
    },
    sendUserMessage: (content, options) => {
      calls.sent.push({ content, options });
      const text = typeof content === "string" ? content : JSON.stringify(content);
      state.entries.push(userMsg(text));
    },
    getActiveTools: () => state.tools,
    setModel: async (m) => {
      calls.setModel.push(m);
      state.model = m;
      ctx.model = m;
    },
  };
  const ctx = {
    cwd: opts.cwd ?? dir,
    mode: state.mode,
    model: state.model,
    sessionManager: {
      getHeader: () => opts.header,
      getSessionId: () => "local-session",
      getBranch: (id) => id ? state.entries.slice(0, state.entries.findIndex(e => e.id === id) + 1) : state.entries,
      getEntry: (id) => state.entries.find(e => e.id === id),
      getEntries: () => state.entries,
    },
    hasUI: ["tui", "rpc"].includes(state.mode),
    abort: () => { calls.aborts = (calls.aborts ?? 0) + 1; },
    ui: {
      confirm: async () => opts.confirm ?? false,
      setEditorText: (s) => { calls.editor = s; },
      notify: (message, kind) => calls.notify.push({ message: String(message), kind }),
      setStatus: (key, value) => {
        calls.status[key] = value;
      },
    },
    getContextUsage: () => {
      const percent = state.contextWindow > 0 ? (state.tokens / state.contextWindow) * 100 : null;
      return { tokens: state.tokens, contextWindow: state.contextWindow, percent };
    },
  };
  const previous = process.env.PI_AUTO_MODEL_GUARDS;
  const previousUrls = process.env.PI_AUTO_REDACT_TOOL_URLS;
  try {
    if (opts.urls) process.env.PI_AUTO_REDACT_TOOL_URLS = "1";
    else delete process.env.PI_AUTO_REDACT_TOOL_URLS;
    if (opts.guards === false) delete process.env.PI_AUTO_MODEL_GUARDS;
    else process.env.PI_AUTO_MODEL_GUARDS = "1";
    extension(api, { config: { redactSecrets: false, ...opts.config }, loadSecrets: opts.loadSecrets ?? (() => opts.markers ?? []), register: opts.register, childPackage: "" });
  } finally {
    if (previous === undefined) delete process.env.PI_AUTO_MODEL_GUARDS;
    else process.env.PI_AUTO_MODEL_GUARDS = previous;
    if (previousUrls === undefined) delete process.env.PI_AUTO_REDACT_TOOL_URLS;
    else process.env.PI_AUTO_REDACT_TOOL_URLS = previousUrls;
  }
  const emit = async (event, payload = {}) => {
    const out = [];
    const before = calls.steers.length;
    for (const handler of regs.events[event] ?? []) {
      const result = await handler({ type: event, entries: [], outcome: "completed", ...payload }, ctx);
      if (result?.entries) state.entries.push(...result.entries);
      out.push(result);
    }
    for (const msg of calls.steers.slice(before)) await emit("message_end", { message: { role: "custom", ...msg } });
    return out;
  };
  return {
    dir,
    ctx,
    regs,
    calls,
    state,
    emit,
    setEntries: (entries) => {
      state.entries = entries;
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const evidence = (fields = {}) => ({ type: "custom", customType: "pi-astra-guard:task", data: { state: "active", remaining: true, progress: 1, ...fields } });
const fullTurns = () => manyTurns(15, { userCount: 2, toolsEach: 1 });

test("短会话每次输入最多一条待办指针，查阅后不再催，保留分支上限和计数门", async (t) => {
  const host = createHost({ entries: manyTurns(13, { userCount: 2, toolsEach: 1 }), config: { maxAutoContinue: 2 } });
  t.after(host.cleanup);
  const settle = async (data) => (await host.emit("agent_before_settle", data))[0];
  host.ctx.isProjectTrusted = () => true;
  mkdirSync(join(host.dir, "docs"));
  writeFileSync(join(host.dir, "docs/TODO.md"), "private fixture text");
  writeFileSync(join(host.dir, "PLAN.md"), "another file");
  const draft = await settle();
  assert.ok(draft);
  assert.equal(draft.continue, true);
  assert.equal(draft.entries.at(-1).customType, CONTINUE_TYPE);
  const hint = draft.entries.at(-1).content;
  assert.match(hint, /可选.*docs\/TODO\.md.*可忽略/);
  assert.doesNotMatch(hint, /private fixture text|PLAN|another file/);
  assert.ok(!hint.includes(host.dir));
  assert.equal(await settle(), undefined);
  host.state.entries.push({ type: "message", message: { role: "toolResult", toolName: "read" } });
  assert.equal(await settle(), undefined);
  host.state.entries.push(userMsg("next"));
  host.ctx.isProjectTrusted = () => false;
  assert.match((await settle()).entries.at(-1).content, /TODO 或任务板/);
  host.state.entries.push(userMsg("another"));
  assert.equal(await settle(), undefined);
  // 只缺 user 发言：扩展提醒不能冒充真人反馈。
  host.setEntries(manyTurns(15, { userCount: 1, toolsEach: 1 }));
  assert.equal(await settle(), undefined);
  // 轮次达标后也不再提醒。
  host.setEntries(fullTurns());
  assert.equal(await settle(), undefined);
});

test("短会话有明确任务时不找项目待办，等待回调或没有新进展时不续轮", async t => {
  const host = createHost({ entries: [userMsg("work"), assistantMsg(), evidence({ waiting: true })] });
  t.after(host.cleanup);
  const settle = async () => (await host.emit("agent_before_settle"))[0];
  host.ctx.isProjectTrusted = () => assert.fail("no project lookup with an active task");
  assert.equal(await settle(), undefined);
  host.state.entries.push(evidence());
  assert.match((await settle()).entries.at(-1).content, /任务续做/);
  host.state.entries.push({ type: "message", message: { role: "toolResult" } });
  assert.equal(await settle(), undefined);
  host.state.entries.push(evidence({ progress: 2 }));
  assert.match((await settle()).entries.at(-1).content, /任务续做/);
});

test("真实未完证据、进展和预算缺一不可；单次工具结果不续", async (t) => {
  const host = createHost({ entries: fullTurns(), config: { maxAutoContinue: 2 } });
  t.after(host.cleanup);
  const settle = async (data) => (await host.emit("agent_before_settle", data))[0];
  assert.equal(await settle(), undefined);
  host.state.entries.push(evidence());
  for (const data of [{ outcome: "aborted" }, { outcome: "error" }, { continue: true }]) assert.equal(await settle(data), undefined);
  const draft = await settle();
  assert.equal(draft.continue, true);
  assert.equal(draft.entries[0].customType, CONTINUE_TYPE);
  assert.match(draft.entries[0].content, /任务续做.*已授权/);
  assert.equal(await settle(), undefined);
  host.state.entries.push({ type: "message", message: { role: "toolResult" } });
  assert.equal(await settle(), undefined);
  host.state.entries.push(evidence({ progress: 2 }));
  assert.ok(await settle());
  host.state.entries.push(evidence({ progress: 3 }));
  assert.equal(await settle(), undefined);
  host.setEntries(manyTurns(15, { userCount: 1, toolsEach: 1 }));
  assert.equal(await settle(), undefined);
  assert.equal(host.calls.sent.length, 0);
});

test("非受控模型：短会话不注入、压缩不拦、脱敏不触发", async () => {
  const host = createHost({
    entries: [userMsg("q"), assistantMsg({ model: "deepseek-chat", tools: 0 })],
    model: { provider: "custom.ustc-pool", id: "deepseek-chat" },
  });
  try {
    await host.emit("agent_settled", { aborted: false });
    assert.equal(host.calls.sent.length, 0);
    const compact = await host.emit("session_before_compact", {});
    assert.deepEqual(compact, [undefined]);
    const res = await host.emit("tool_result", { toolName: "read", content: [{ type: "image", data: "" }] });
    assert.deepEqual(res, [undefined]);
    const req = await host.emit("before_provider_request", { payload: { input: [{ type: "input_image" }] } });
    assert.deepEqual(req, [undefined]);
    const section = await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.deepEqual(section, [undefined]);
    await host.emit("session_start");
    assert.equal(host.calls.status["pi-auto:model-policy"], undefined);
  } finally {
    host.cleanup();
  }
});

test("底栏状态由本包管理：受控模型在 turn_end 刷 astra 轮/工/用", async () => {
  const host = createHost({ entries: manyTurns(20, { userCount: 2, toolsEach: 1 }) });
  try {
    await host.emit("turn_end");
    assert.equal(host.calls.status["pi-auto:model-policy"], "astra 轮 20/80 工 20 用 2");
    host.setEntries(manyTurns(72, { userCount: 2, toolsEach: 1 }));
    await host.emit("turn_end");
    assert.match(host.calls.status["pi-auto:model-policy"], /^astra 轮 72\/80 工 72 用 2 ⚠$/);
  } finally {
    host.cleanup();
  }
});

test("gpt-6.2-sol 同样纳入守卫（压缩提示 + system 小节 + 状态命令）", async () => {
  const host = createHost({
    entries: [userMsg("q"), assistantMsg({ model: "gpt-6.2-sol" })],
    model: { provider: "custom.ustc-pool", id: "gpt-6.2-sol" },
  });
  try {
    const compact = await host.emit("session_before_compact", {});
    assert.deepEqual(compact, [undefined]);
    assert.match(host.calls.notify.at(-1).message, /不建议压缩/);
    const event = { systemPromptOptions: { sections: {} } };
    await host.emit("before_agent_start", event);
    assert.match(event.systemPromptOptions.sections.pi_auto_model_policy, /训练端点会话规则（pi-auto）/);
    await host.regs.commands["astra-guard"].handler("", host.ctx);
    assert.ok(host.calls.notify.some((n) => /^pi-auto 状态/.test(n.message)));
  } finally {
    host.cleanup();
  }
});

test("213068 tokens：引用旧提示不抑制交接，TUI / RPC 请求一次工具，不写共享文件或双派发", async (t) => {
  for (const mode of ["tui", "rpc"]) {
    const host = createHost({ mode, tokens: 213068, entries: [
      userMsg("抓到一个真实bug：【pi-astra-guard 自动交接】"), ...manyTurns(44, { userCount: 1, toolsEach: 1 }), assistantMsg(), evidence(),
    ] });
    t.after(host.cleanup);
    const prior = { type: "custom", customType: "previous" };
    const entries = [prior];
    assert.deepEqual(await host.emit("turn_end", { entries }), [undefined]);
    assert.deepEqual(entries, [prior]);
    const [msg] = host.calls.steers;
    assert.equal(msg.customType, HANDOFF_TYPE);
    assert.ok(msg.content.startsWith(HANDOFF_MARKER));
    assert.equal(host.calls.steers.length, 1);
    assert.match(msg.content, /上下文到线/);
    assert.doesNotMatch(msg.content, /\d|user 消息|tokens|轮次|工具调用/);
    assert.match(msg.content, /单独调用.*session_handoff/);
    assert.doesNotMatch(msg.content, /HANDOFF\.md|handoff-new/);
    await host.emit("tool_result", { toolName: "session_handoff", isError: false });
    assert.deepEqual(await host.emit("turn_end"), [undefined]);
    assert.deepEqual(await host.emit("agent_before_settle"), [undefined]);
    await host.emit("agent_settled");
    assert.deepEqual(host.calls.sent, []);
    assert.equal(existsSync(join(host.dir, "HANDOFF.md")), false);
    assert.deepEqual(host.calls.notify, []);
    await host.emit("session_start");
    assert.deepEqual(await host.emit("turn_end"), [undefined]);
  }
});

test("手动路径、子会话和短会话提前交接互不干扰", async (t) => {
  for (const opts of [{ tools: [] }, { config: { autoHandoff: false } }, { mode: "print" }, { mode: "json" }]) {
    const host = createHost({ ...opts, entries: manyTurns(defaults.handoffAssistantTurns, { toolsEach: 1 }) });
    t.after(host.cleanup);
    const section = { sections: {} };
    await host.emit("session_start");
    assert.equal(host.calls.ack, "pi-astra-guard");
    await host.emit("before_agent_start", { systemPromptOptions: section });
    assert.deepEqual(await host.emit("turn_end"), [undefined]);
    const text = host.calls.steers[0].content + section.sections.pi_auto_model_policy;
    assert.doesNotMatch(text, /session_handoff/);
    if (opts.mode) {
      assert.doesNotMatch(text, /HANDOFF\.md/);
      assert.match(text, /只向派发方报告/);
    } else assert.match(text, /HANDOFF\.md/);
    assert.deepEqual(await host.emit("agent_before_settle"), [undefined]);
  }
  for (const isError of [true, false]) {
    const host = createHost({ entries: manyTurns(2) });
    t.after(host.cleanup);
    await host.emit("tool_result", { toolName: "session_handoff", isError });
    assert.deepEqual(await host.emit("agent_before_settle"), [undefined]);
    await host.emit("agent_settled");
    assert.equal(host.calls.notify.length, isError ? 1 : 0);
    assert.deepEqual(host.calls.sent, []);
  }
});

test("fork 忽略父轮次与父 guard 草稿，子代理不自动追轮", async (t) => {
  const host = createHost({ mode: "print", header: { timestamp: new Date(200).toISOString(), parentSession: "p" },
    entries: [...manyTurns(defaults.handoffAssistantTurns + 1, { toolsEach: 1 }).map(e => ({ ...e, timestamp: new Date(100).toISOString() })), ...manyTurns(1)] });
  t.after(host.cleanup);
  assert.deepEqual(await host.emit("turn_end"), [undefined]);
  assert.deepEqual(await host.emit("agent_before_settle"), [undefined]);
  assert.deepEqual(host.calls.steers, []);
});

test("切出受控模型和普通压缩只提示，兼容开关能关闭提示，风险摘要仍取消", async t => {
  for (const enabled of [true, false]) {
    const { h, marker } = fake(t, { config: { blockModelSwitch: enabled, blockCompaction: enabled }, entries: [userMsg("work"), assistantMsg()] });
    const previousModel = h.ctx.model;
    h.ctx.model = { id: "other" };
    await h.emit("model_select", { model: h.ctx.model, previousModel });
    assert.deepEqual(h.calls.setModel, []);
    assert.equal(await one(h, "session_before_compact"), undefined);
    assert.equal(h.calls.notify.length, enabled ? 2 : 0);
    if (enabled) assert.match(h.calls.notify[0].message, /不会自动切回/);
    for (const event of [{ customInstructions: marker }, { branchEntries: [userMsg(marker)] }]) {
      assert.deepEqual(await one(h, "session_before_compact", event), { cancel: true });
    }
    assert.ok(!JSON.stringify(h.calls).includes(marker));
  }
});

test("疑似重复派发、混批或嵌套交接只提示；同轮同因去重，不回显任务", async () => {
  const host = createHost({ entries: [userMsg("q"), assistantMsg({ model: "gpt-6.3-astra" })] });
  try {
    const [first] = await host.emit("tool_call", { toolName: "subagent", input: { task: "Fix Bug X" } });
    assert.equal(first, undefined);
    const [dup] = await host.emit("tool_call", { toolName: "subagent", input: { task: "  fix   bug x " } });
    assert.equal(dup, undefined);
    assert.equal(await one(host, "tool_call", { toolName: "spawn_peer_session", input: { kickoff: "Fix Bug X" } }), undefined);
    assert.equal(host.calls.notify.length, 1);
    assert.match(host.calls.notify[0].message, /疑似重复派发/);
    assert.doesNotMatch(host.calls.notify[0].message, /bug/i);
    assert.equal(await one(host, "tool_call", { toolName: "session_handoff", parentToolCallId: "p" }), undefined);
    assert.match(host.calls.notify.at(-1).message, /嵌套/);
    const [other] = await host.emit("tool_call", { toolName: "subagent", input: { task: "Fix Bug Y" } });
    assert.equal(other, undefined);

    host.state.entries.push(assistantMsg({ model: "gpt-6.3-astra", tools: 101 }));
    const [capped] = await host.emit("tool_call", { toolName: "read", input: { path: "a" } });
    assert.equal(capped, undefined);
    await host.emit("before_agent_start", beforeStart());
    const [batch] = await host.emit("tool_call", { toolName: "session_handoff" });
    assert.equal(batch, undefined);
    assert.equal(host.calls.notify.length, 3);
    assert.match(host.calls.notify.at(-1).message, /主会话单独提交/);
  } finally {
    host.cleanup();
  }
});

const one = async (h, name, data) => (await h.emit(name, data))[0];
const status = async (h, arg = "") => {
  await h.regs.commands["astra-guard"].handler(arg, h.ctx);
  return h.calls.notify.at(-1)?.message;
};
const fake = (t, opts = {}) => {
  const marker = "invalid fixture " + crypto.randomUUID();
  const h = createHost({ entries: [userMsg("work")], markers: [marker], ...opts, config: { redactSecrets: true, ...opts.config } });
  t.after(h.cleanup);
  return { h, marker };
};
const picture = () => ({ type: "image", data: "", mimeType: "image/png" });
const text = (text) => ({ type: "text", text });

test("输入只拦当前受控目标，风险草稿仅回填可编辑的安全文字，附件不自动恢复", async (t) => {
  const { h, marker } = fake(t);
  for (const source of ["rpc", "extension", "interactive"]) {
    const r = await one(h, "input", { source, text: "safe " + marker });
    assert.ok(r?.action === "handled");
    if (source !== "interactive") assert.ok(!h.calls.editor);
  }
  assert.ok(h.calls.editor?.includes("safe") && !JSON.stringify(h.calls).includes(marker));
  assert.equal((await one(h, "input", { source: "interactive", text: "caption", images: [picture()] })).action, "handled");
  assert.ok(h.calls.editor === "caption" && !h.calls.sent.length);
  assert.ok(!await one(h, "input", { text: "普通讨论凭据、文件和 input_image 的说明" }));
  h.ctx.model.input = ["text", "image"];
  assert.ok(!await one(h, "input", { text: "caption", images: [picture()] }));
  await one(h, "provider_stream_event", { model: h.ctx.model.id, provider: h.ctx.model.provider, data: {} });
  assert.ok(!await one(h, "tool_result", { toolName: "read", content: [picture()] }));
  await one(h, "turn_start");
  h.ctx.model = { id: "other", input: ["text", "image"] };
  h.state.entries.push(assistantMsg());
  assert.ok(!await one(h, "input", { text: "caption", images: [picture()] }));
  assert.ok(!await one(h, "tool_result", { toolName: "read", content: [picture()] }));
  assert.ok(!await one(h, "context", { messages: [{ role: "user", content: [picture()] }] }));
  assert.ok(!await one(h, "before_provider_request", { payload: { model: "other", messages: [picture()] } }));
});

test("支持按 provider 限定同名模型；不继承旧分支能力", async (t) => {
  const { h, marker } = fake(t, { config: { models: ["selected/gpt-6.3-astra"] } });
  assert.ok(!await one(h, "input", { text: marker }));
  h.ctx.model.provider = "selected";
  assert.ok((await one(h, "input", { text: marker }))?.action === "handled");
});

test("工具结果统一隔离，read/codemode/其它均封住 details 和 structuredContent 旁路且幂等", async (t) => {
  for (const toolName of ["read", "codemode", "other"]) {
    const { h, marker } = fake(t);
    const event = {
      toolName, toolCallId: "call-1", content: [text("safe " + marker), picture(), text("caption")],
      details: { nested: [picture(), { [marker]: marker }] }, structuredContent: { nested: [{ type: "input_audio", data: "" }, marker] },
    };
    const patch = await one(h, "tool_result", event);
    assert.ok(patch && !JSON.stringify([patch, h.calls]).includes(marker));
    assert.ok(patch.content.some(b => b.text?.includes("未做视觉")) && patch.content.at(-1).text === "caption");
    assert.ok(patch.content[0].text.includes("safe") && !JSON.stringify(patch).includes("image/png"));
    assert.ok(!await one(h, "tool_result", { ...event, ...patch }));
    assert.ok(event.toolCallId === "call-1" && event.content[1].type === "image");
    assert.ok(!await one(h, "tool_result", { toolName, content: [text("image_url input_file")], details: { type: "file" } }));
  }
});

const syntheticUrl = () => ["https:", "", [["reader", crypto.randomUUID()].join(":"), "example.invalid/item?q=fixture"].join("@")].join("/");
const urlMask = "[REDACTED:URL_USERINFO]";

test("URL_USERINFO: four switch combinations, one notice per result, never read credentials in isolated mode", async t => {
  for (const guards of [false, true]) for (const urls of [false, true]) {
    const link = syntheticUrl(), marker = crypto.randomUUID();
    const loadSecrets = t.mock.fn(() => [marker]);
    const { h } = fake(t, { guards, urls, loadSecrets });
    await h.emit("session_start");
    const enabled = guards || urls;
    assert.ok((await status(h)).includes("工具 URL 脱敏" + (enabled ? "开" : "关")));
    for (const toolName of ["read", "bash", "codemode", "mcp__fixture__lookup"]) {
      const event = { toolName, toolCallId: "keep", isError: toolName === "bash", input: { query: link },
        content: [text("keep " + link), picture()], details: { nested: [link, marker] }, structuredContent: { result: link } };
      const original = structuredClone(event);
      const before = h.calls.notify.length;
      const patch = await one(h, "tool_result", event);
      assert.ok(isDeepStrictEqual(event, original));
      assert.equal(!!patch, enabled);
      if (!enabled) continue;
      const merged = { ...event, ...patch };
      assert.equal(merged.isError, event.isError);
      assert.equal(merged.toolCallId, "keep");
      assert.ok(merged.input.query === link);
      assert.ok(patch.content[0].text === "keep " + urlMask);
      assert.ok(patch.details.nested[0] === urlMask);
      assert.ok(isDeepStrictEqual(patch.structuredContent, { result: urlMask }));
      assert.equal(patch.content[1].type, guards ? "text" : "image");
      assert.equal(JSON.stringify(patch).includes(marker), !guards);
      assert.equal(patch.content.filter(b => b.text?.includes("展示已脱敏")).length, 1);
      assert.ok(/URL_USERINFO ×3.*磁盘原文未变.*不可用于精确替换/.test(patch.content.at(-1).text));
      assert.ok(await one(h, "tool_result", merged) === undefined);
      assert.equal(h.calls.notify.length, before + 1);
      assert.ok(!JSON.stringify([patch, h.calls]).includes(link));
    }
    const nested = { parentToolCallId: "outer", toolName: "read", content: [text(link)], details: { marker } };
    const patch = await one(h, "tool_result", nested);
    assert.equal(!!patch, guards); // original known-value guard is still active on inner calls
    assert.ok((patch ?? nested).content[0].text === link);
    assert.equal(loadSecrets.mock.callCount(), Number(guards));
    if (!guards) {
      assert.ok(!h.regs.events.tool_call && !h.regs.events.session_before_fork && !h.regs.events.context);
      assert.ok(await one(h, "input", { source: "rpc", text: link }) === undefined);
      assert.ok(await one(h, "before_provider_request", { payload: { messages: [{ role: "user", content: link }] } }) === undefined);
      assert.ok(h.calls.aborts === undefined);
      assert.equal(loadSecrets.mock.callCount(), 0);
    }
  }
});

test("independent switch works with credential inspection disabled; history projection only touches tool results", async t => {
  const link = syntheticUrl();
  for (const guards of [true, false]) {
    const { h } = fake(t, { guards, urls: true, config: { redactSecrets: false } });
    const messages = [{ role: "system", content: link }, { role: "user", content: [text(link)] },
      { role: "assistant", content: [{ type: "toolCall", arguments: { link } }] },
      { role: "toolResult", toolCallId: "id", content: [text(link)], details: { link }, structuredContent: { link },
        nestedCalls: { complete: true, calls: [{ name: "read", arguments: { link } }] }, isError: true }];
    const original = structuredClone(messages);
    const result = (await one(h, "context_with_system", { messages })).messages;
    assert.ok(isDeepStrictEqual(result.slice(0, 3), original.slice(0, 3)));
    assert.ok(!JSON.stringify(result.at(-1)).includes(link));
    assert.equal(result.at(-1).toolCallId, "id");
    assert.equal(result.at(-1).isError, true);
    assert.ok(result.at(-1).nestedCalls === undefined);
    assert.ok(await one(h, "context_with_system", { messages: result }) === undefined);
    assert.ok(isDeepStrictEqual(messages, original));
    assert.equal(h.calls.notify.length, 0);
    assert.ok(h.calls.aborts === undefined);
    const fallback = await one(h, "message_end", { message: messages.at(-1) });
    assert.ok(isDeepStrictEqual(fallback.message.nestedCalls, original.at(-1).nestedCalls));
    assert.ok(fallback.message.content[0].text === urlMask);
    assert.ok(await one(h, "message_end", fallback) === undefined);
    assert.equal(h.calls.notify.length, 1);
    h.ctx.model = { id: "other" };
    assert.ok(await one(h, "tool_result", { content: [text(link)] }) === undefined);
    assert.ok(await one(h, "context_with_system", { messages }) === undefined);
  }
});

test("URL inspection failure isolates all outputs with explicit error, never leaks an exception or retries", async t => {
  const link = syntheticUrl(), self = {}; self.loop = self;
  for (const guards of [false, true]) {
    const { h } = fake(t, { guards, urls: true });
    for (const details of [self, { get runId() { throw new Error(link); } }, { toJSON() { return link; } }]) {
      const event = { toolName: "subagent", toolCallId: "same", content: [text(link)], details, structuredContent: { link } };
      const patch = await one(h, "tool_result", event);
      assert.equal(patch.isError, true);
      assert.ok(isDeepStrictEqual(patch.details, {}));
      assert.ok(patch.structuredContent === null);
      assert.ok(/检查失败.*已隔离.*副作用/.test(patch.content[0].text));
      assert.ok(!JSON.stringify([patch, h.calls]).includes(link));
      assert.ok(isDeepStrictEqual(h.calls.sent, []));
    }
  }
});

test("自定义消息 details 等非请求元数据里的内部 token 不算凭据风险：不中止、不阻断压缩或回滚", async (t) => {
  const uuid = crypto.randomUUID();
  const first = { ...userMsg("work"), id: "first", parentId: null };
  const custom = {
    type: "custom_message", id: "wait", parentId: "first", timestamp: "2026-12-29T05:27:36.161Z",
    customType: "subagent-wait-subscription",
    content: "Wait subscription " + uuid + " fired for run " + uuid + ": timed out.",
    display: true, details: { token: uuid, runId: uuid, outcome: "timed out" },
  };
  const abortedMessage = { role: "assistant", model: "gpt-6.3-astra", provider: "custom.ustc-pool", stopReason: "aborted", content: [] };
  const aborted = { type: "message", id: "aborted", parentId: "wait", message: abortedMessage };
  const resume = { ...userMsg("继续"), id: "resume", parentId: "aborted" };
  const second = { type: "message", id: "second", parentId: "resume", message: abortedMessage };
  const entries = [first, custom, aborted, resume, second];
  const { h, marker } = fake(t, { mode: "rpc", entries });
  await h.emit("session_start");
  const messages = [
    first.message,
    { role: "custom", customType: custom.customType, content: custom.content, display: true, details: custom.details, timestamp: 1 },
    abortedMessage, resume.message, second.message,
  ];
  for (const hook of ["context", "context_with_system"]) {
    assert.equal(await one(h, hook, { messages }), undefined);
  }
  assert.equal(h.calls.aborts, undefined);
  assert.doesNotMatch(await status(h), /状态 · blocked/);
  assert.equal(await one(h, "session_before_tree", { preparation: { targetId: "resume" } }), undefined);
  assert.ok(!(await one(h, "session_before_fork", { entryId: "resume", position: "before" }))?.cancel);
  assert.ok(!(await one(h, "session_before_compact", { branchEntries: entries }))?.cancel);
  // content 仍是模型可见内容：真实凭据照样命中并隔离，details 里的同值不重复触发
  const leaked = await one(h, "context", { messages: [first.message, { role: "custom", customType: custom.customType, content: "token " + marker, display: true, details: { token: uuid } }] });
  assert.ok(h.calls.aborts > 0 && leaked?.messages);
  assert.ok(!JSON.stringify(leaked).includes(marker));
});

test("嵌套参数按次拦截；本地审计保留计数，不发给提供方，不中止父会话或安全同级", async t => {
  const parent = assistantMsg({ tools: 1 });
  parent.message.content[0].name = "codemode";
  const { h, marker } = fake(t, { entries: [userMsg("work"), parent] });
  const calls = [];
  for (let i = 0; i < 6; i++) {
    const input = { task: "fixture " + marker };
    const call = { toolName: "subagent", toolCallId: "tc0/" + i, parentToolCallId: "tc0", input };
    const gate = await one(h, "tool_call", call);
    assert.ok(gate.block && !gate.terminate);
    assert.match(gate.reason, /工具参数.*credential_risk/);
    assert.ok(!gate.reason.includes(marker));
    calls.push({ name: call.toolName, arguments: input, status: "error", error: gate.reason });
  }
  assert.equal(await one(h, "tool_call", { toolName: "subagent", toolCallId: "tc0/6", parentToolCallId: "tc0", input: { task: "safe" } }), undefined);
  const result = { role: "toolResult", toolCallId: "tc0", toolName: "codemode", content: [text("six calls rejected")],
    details: { safe: true }, nestedCalls: { complete: true, calls } };
  h.state.entries.push({ type: "message", message: result });
  const messages = h.state.entries.map(e => e.message);
  const original = structuredClone(messages);
  for (const reload of [false, true]) {
    if (reload) await h.emit("session_start");
    assert.equal(await one(h, "context", { messages }), undefined); // keep mid-conversation system patches
    const system = { role: "system", sections: { fixture: "safe" } };
    const projected = await one(h, "context_with_system", { messages: [system, ...messages] });
    const { nestedCalls, ...visible } = result;
    assert.deepEqual(projected.messages, [system, ...messages.slice(0, -1), visible]);
    assert.equal(await one(h, "before_provider_request", { payload: projected }), undefined);
    assert.equal(await one(h, "input", { source: "rpc", text: "verify" }), undefined);
    assert.equal(await one(h, "tool_call", probe), undefined);
    assert.match(await status(h), /状态 · active[^]*嵌套 6/);
    assert.equal(h.calls.aborts, undefined);
    // Summaries may use nested file paths. They still get the conservative raw-history check.
    assert.equal((await one(h, "session_before_compact", { branchEntries: h.state.entries }))?.cancel, true);
    assert.ok(!JSON.stringify([projected, h.calls]).includes(marker));
    assert.deepEqual(messages, original);
  }
});

test("顶层调用区分已落历史的危险参数和仅在预检时加入的参数", async t => {
  for (const persisted of [false, true]) {
    const parent = assistantMsg({ tools: 1 });
    const { h, marker } = fake(t, { entries: [userMsg("work"), parent] });
    const input = { command: marker };
    if (persisted) parent.message.content[0].arguments = input;
    const denied = await one(h, "tool_call", { toolName: "bash", toolCallId: "tc0", input });
    assert.equal(denied.block, true);
    assert.equal(denied.terminate, persisted);
    assert.equal((await status(h)).includes("状态 · blocked"), persisted);
    assert.equal(!!(await one(h, "tool_call", probe))?.block, persisted);
    assert.ok(!JSON.stringify([denied, h.calls]).includes(marker));
  }
});

test("历史工具参数、正文、实际 payload 中同名 nestedCalls 仍会阻断；本地调用不能解除终因", async t => {
  for (const surface of ["history", "content", "details", "payload"]) {
    const { h, marker } = fake(t);
    const result = { role: "toolResult", toolCallId: "tc0", toolName: "codemode", content: [text("safe")],
      nestedCalls: { complete: false, calls: [{ name: "subagent", arguments: { task: marker } }] } };
    const parent = assistantMsg({ tools: 1 });
    if (surface === "history") parent.message.content[0].arguments = { nestedCalls: marker };
    if (surface === "content") result.content = [text(marker)];
    if (surface === "details") result.details = { nestedCalls: marker };
    const messages = [parent.message, result];
    const safe = surface === "payload" ? await one(h, "before_provider_request", { payload: { messages } })
      : await one(h, "context_with_system", { messages });
    assert.ok(h.calls.aborts > 0 && safe && !JSON.stringify(safe).includes(marker), surface);
    assert.match(await status(h), /状态 · blocked/);
    assert.equal((await one(h, "input", { source: "rpc", text: "verify" })).action, "handled");
    const gate = await one(h, "tool_call", probe);
    assert.ok(gate.block && gate.terminate);
    assert.ok(!JSON.stringify([gate, h.calls]).includes(marker));
  }
});

test("上下文、系统、摘要和末次请求只变副本；媒体不删除代发，命中请求中止", async (t) => {
  for (const hook of ["context", "context_with_system", "before_provider_request"]) {
    const { h, marker } = fake(t);
    const messages = [{ role: "system", sections: { custom: marker } }, { role: "compactionSummary", summary: marker },
      { role: "user", content: [text(marker), { type: "input_file", file_id: "" }] },
      { role: "assistant", content: [{ type: "toolCall", id: "keep", arguments: { deep: [marker] } }] }];
    const data = hook === "before_provider_request" ? { payload: { messages } } : { messages };
    const copy = await one(h, hook, data);
    assert.ok(copy && !JSON.stringify([copy, h.calls]).includes(marker));
    assert.ok(copy.messages[3].content[0].id === "keep" && copy.messages[2].content[1].type === "input_file");
    assert.ok(JSON.stringify(data).includes(marker) && h.calls.aborts > 0);
    assert.ok(!await one(h, hook, hook === "before_provider_request" ? { payload: copy } : copy));
    assert.ok((await status(h)).includes("blocked"));
    assert.ok((await one(h, "session_before_compact"))?.cancel);
  }
});

test("按需 required-child 注册双 start/释放与失败闭锁；注册回执和请求命中分离", async (t) => {
  let attempts = 0, disposed = 0;
  const { h } = fake(t, { register: input => {
    attempts++;
    assert.ok(input.extensions.length === 1 && input.requireForAllRunners && existsSync(input.extensions[0].path));
    return { dispose() { disposed++; } };
  } });
  await h.emit("session_start");
  await h.emit("session_start");
  assert.ok(attempts === 2 && disposed === 1 && h.calls.acks.every(id => id === "pi-astra-guard"));
  await h.emit("before_provider_request", { payload: { model: "other" } });
  assert.ok(h.calls.acks.length === 2);
  await h.emit("before_provider_request", { payload: { model: h.ctx.model.id } });
  assert.ok(h.calls.acks.at(-1) === "pi-astra-guard:request");
  await h.emit("session_shutdown");
  assert.ok(disposed === 2);
  const failed = fake(t, { register() { throw new Error("not for notification"); } }).h;
  await failed.emit("session_start");
  for (const toolName of ["subagent", "subagent_resume", "subagent_workflow"]) assert.ok((await one(failed, "tool_call", { toolName }))?.block);
  assert.ok(!JSON.stringify(failed.calls).includes("not for notification"));
});

test("子任务三类证据独立，在途等待，失败不重派，已完成只验收", async (t) => {
  const { h } = fake(t, { entries: [userMsg("task"), evidence()] });
  const launch = { version: 1, source: "launch-resolved", required: ["pi-astra-guard"] };
  const result = async (state, ids, source = "child-runtime") => one(h, "tool_result", {
    toolName: "subagent", toolCallId: "call", content: [], details: { runId: "r", state, launchResolvedExtensions: launch,
      runtimeAcknowledgedExtensions: { version: 1, source, ids } },
  });
  await result("running", ["pi-astra-guard"], "invalid");
  assert.ok((await status(h)).includes("守卫列表 1 · 注册回执 0 · 受控请求命中 0 · 保护未确认 1"));
  await result("running", ["pi-astra-guard"]);
  assert.ok((await status(h)).includes("注册回执 1 · 受控请求命中 0"));
  assert.ok(!await one(h, "agent_before_settle"));
  await result("failed", ["pi-astra-guard", "pi-astra-guard:request"]);
  assert.ok((await status(h)).includes("受控请求命中 1"));
  assert.ok(!await one(h, "agent_before_settle"));
  await result("completed", []);
  assert.ok((await status(h)).includes("完成 1"));
  assert.ok(!h.calls.sent.length);
});

test("嵌套只计结果记录数组，失败照计并保留派发查重", async (t) => {
  const calls = [{ name: "read", status: "ok" }, { name: "read", status: "error" },
    { name: "subagent", arguments: { task: "review patch" }, status: "error" }];
  const result = nestedCalls => ({ type: "message", message: { role: "toolResult", toolName: "codemode", nestedCalls, details: { calls } } });
  const parent = { ...result({ calls }), timestamp: new Date(100).toISOString() };
  const batch = { type: "message", message: { role: "assistant", content: [
    { type: "toolCall", name: "codemode" }, { type: "tool_use", name: "read" },
  ] } };
  const { h } = fake(t, {
    header: { parentSession: "parent", timestamp: new Date(200).toISOString() },
    entries: [parent, batch, result({ complete: false, calls }), result(), result({ calls: "bad" }),
      { type: "message", message: { role: "user", nestedCalls: { calls } } },
    ],
  });
  assert.match(await status(h), /工具拟调用 5 · .*嵌套 3/);
  h.setEntries([parent, batch]);
  assert.match(await status(h), /工具拟调用 2 · .*嵌套 0/);
  h.setEntries([parent, batch, result({ calls })]);
  const dup = await one(h, "tool_call", { toolName: "subagent", input: { task: "review patch" } });
  assert.equal(dup, undefined);
  assert.match(h.calls.notify.at(-1).message, /重复派发/);
});

test("RPC: 嵌套调用到线，在途或失败只随工具结果提示一次，完成后仍可正常交接", async (t) => {
  for (const state of ["running", "failed"]) {
    const batch = assistantMsg({ tools: 38, stopReason: "toolUse" });
    batch.message.content[0].name = "codemode";
    const result = { role: "toolResult", toolName: "codemode", toolCallId: "tc0", content: [],
      nestedCalls: { complete: true, calls: Array.from({ length: 40 }, () => ({ name: "read", status: "ok" })) } };
    const child = state => ({ type: "message", message: { role: "toolResult", toolName: "subagent_status",
      details: { runId: "child", state } } });
    const { h } = fake(t, { mode: "rpc", config: { handoffToolCalls: 78 }, entries: [userMsg("verify"), child(state), batch, { type: "message", message: result }] });
    const turn = { message: batch.message, toolResults: [result] };
    assert.equal(await one(h, "turn_end", { message: batch.message }), undefined);
    assert.equal(await one(h, "agent_before_settle"), undefined);
    const prior = { type: "custom", customType: "prior" };
    const draft = await one(h, "turn_end", { ...turn, entries: [prior] });
    assert.equal(draft, undefined);
    const [warning] = h.calls.steers;
    assert.equal(warning.customType, "pi-astra-guard:wait-warning");
    assert.match(warning.content, /工具调用到线/);
    assert.doesNotMatch(warning.content, /78|40|嵌套/);
    assert.match(await status(h), /工具拟调用 78 · .*嵌套 40/);
    assert.doesNotMatch(warning.content, /session_handoff|自动交接|项目待办/);
    await h.emit("session_start");
    assert.equal(await one(h, "turn_end", turn), undefined);
    assert.equal(await one(h, "agent_before_settle"), undefined);
    assert.match(await status(h), /状态 · active[\s\S]*续做 0/);
    h.state.entries.push(child("completed"));
    assert.equal(await one(h, "turn_end", turn), undefined);
    assert.deepEqual(h.calls.steers.map(m => m.customType), [warning.customType, HANDOFF_TYPE]);
    assert.equal(await one(h, "turn_end", turn), undefined);
    assert.deepEqual(h.calls.sent, []);
    assert.equal(h.calls.aborts, undefined);
  }
});

test("等待预警遵守预算、取消、待处理消息、同边界冲突及活跃分支去重", async (t) => {
  const { h } = fake(t, { entries: [userMsg("work"), evidence({ waiting: true }), assistantMsg({ tools: 1 })] });
  const turn = data => one(h, "turn_end", { toolResults: [{}], ...data });
  assert.equal(await turn(), undefined);
  h.state.tokens = 210000;
  for (const data of [{ outcome: "aborted" }, { outcome: "error" }, { continue: true },
    { context: { pendingMessages: [{}] } }, { entries: [evidence()] }, { entries: [{ type: "context_edit" }] },
    { entries: [{ type: "custom_message", customType: "pi-astra-guard:wait-warning" }] }]) {
    assert.equal(await turn(data), undefined);
  }
  h.ctx.signal = AbortSignal.abort();
  assert.equal(await turn(), undefined);
  h.ctx.signal = undefined;
  const before = h.state.entries.slice();
  assert.equal(await turn(), undefined);
  assert.equal(h.calls.steers.length, 1);
  assert.equal(await turn(), undefined);
  h.setEntries([...before, assistantMsg({ tools: 1 })]);
  assert.equal(await turn(), undefined);
  assert.equal(h.calls.steers.length, 2);
  h.setEntries([...before, ...manyTurns(defaults.maxAssistantTurns, { userCount: 0 })]);
  assert.equal(await turn(), undefined);
  assert.equal(h.calls.steers.length, 2);
  assert.equal(await one(h, "agent_before_settle"), undefined);
});

test("大量并行与嵌套工具不占轮次：72 轮或上下文到线交接，79 轮留报告，80 轮停自动化", async t => {
  for (const [rounds, tokens, expected] of [[16, 10000, null], [71, 209999, null], [72, 10000, "tool"],
    [30, 210000, "tool"], [78, 10000, "tool"], [79, 10000, "manual"], [80, 10000, null]]) {
    const entries = manyTurns(rounds, { toolsEach: 2 });
    const result = { role: "toolResult", toolName: "codemode", toolCallId: "tc1", content: [],
      nestedCalls: { complete: true, calls: Array.from({ length: 120 }, () => ({ name: "read" })) } };
    entries.push({ type: "message", message: result });
    const { h } = fake(t, { entries, tokens });
    assert.equal(await one(h, "turn_end", { toolResults: [result] }), undefined);
    const info = await status(h);
    assert.ok(info.includes("工具拟调用 " + (rounds * 2 + 120) + " · 已返回 1 · 嵌套 120"));
    assert.match(info, /预警 助手 72 · 上下文 210000/);
    assert.equal(info.includes("暂停自动续轮"), rounds === 80);
    if (!expected) {
      assert.equal(await one(h, "agent_before_settle"), undefined);
      assert.deepEqual(h.calls.steers, []);
      continue;
    }
    const [msg] = h.calls.steers;
    assert.equal(msg.customType, HANDOFF_TYPE);
    assert.doesNotMatch(msg.content, /工具调用到线/);
    assert.equal(msg.content.includes("session_handoff"), expected === "tool");
    assert.equal(await one(h, "turn_end", { toolResults: [result] }), undefined);
    assert.equal(h.calls.steers.length, 1);
  }
});

test("用量未知、任务等待或子任务待核查时只附一次轮次预警，不主动续轮或占用交接", async t => {
  for (const reason of ["unknown", "task", "running", "failed"]) {
    const { h } = fake(t, { entries: manyTurns(defaults.handoffAssistantTurns, { toolsEach: 2 }) });
    if (reason === "unknown") h.state.tokens = null;
    else if (reason === "task") h.state.entries.push(evidence({ waiting: true }));
    else await one(h, "tool_result", { toolName: "subagent", toolCallId: "call", content: [], details: { runId: "r", state: reason } });
    const follow = { toolResults: [{}] };
    assert.equal(await one(h, "turn_end"), undefined);
    assert.equal(await one(h, "turn_end", { ...follow, outcome: "error" }), undefined);
    assert.equal(await one(h, "turn_end", { ...follow, entries: [{ type: "custom_message", customType: HANDOFF_TYPE }] }), undefined);
    assert.deepEqual(h.calls.steers, []);
    assert.equal(await one(h, "turn_end", follow), undefined);
    const [warning] = h.calls.steers;
    assert.equal(warning.customType, TURN_WARNING_TYPE);
    assert.equal(warning.content, "【pi-auto 轮次预警】请快速收尾，做不完交接");
    assert.equal(await one(h, "turn_end", follow), undefined);
    assert.equal(await one(h, "agent_before_settle"), undefined);
    assert.equal(h.calls.steers.length, 1);
    if (reason === "unknown") {
      h.state.tokens = 12000;
      h.state.entries.push(assistantMsg({ tools: 1 }));
      assert.equal(await one(h, "turn_end", follow), undefined);
      assert.equal(h.calls.steers[1].customType, HANDOFF_TYPE);
    }
  }
});

test("等待中只剩最后一轮或只能向派发方回报时，轮次预警不要求换手", async t => {
  for (const [mode, rounds] of [["tui", defaults.maxAssistantTurns - 1], ["print", defaults.handoffAssistantTurns]]) {
    const { h } = fake(t, { mode, entries: [...manyTurns(rounds, { toolsEach: 1 }), evidence({ waiting: true })] });
    assert.equal(await one(h, "turn_end", { toolResults: [{}] }), undefined);
    const [warning] = h.calls.steers;
    assert.equal(warning.customType, TURN_WARNING_TYPE);
    assert.match(warning.content, /直接回报/);
    assert.doesNotMatch(warning.content, /交接|session_handoff/);
  }
});

test("显式自定义工具预算：并行、嵌套调用均放行，按 ID 去重后仅在结算时检查自动续轮上限", async (t) => {
  for (const n of [98, 99, 100, 101]) {
    const { h } = fake(t, { entries: [userMsg("work"), assistantMsg({ tools: n })], config: { handoffToolCalls: 78, maxToolCalls: 100 } });
    for (const toolCallId of ["tc0", "tc1"]) {
      assert.equal(await one(h, "tool_call", { toolName: "read", toolCallId, input: {} }), undefined);
    }
    const nested = { toolName: "read", toolCallId: "tc0/1", parentToolCallId: "tc0", input: {} };
    assert.equal(await one(h, "tool_call", nested), undefined);
    assert.equal(await one(h, "tool_call", nested), undefined);
    assert.equal(await one(h, "turn_end"), undefined);
    assert.equal(h.calls.steers.length, Number(n + 1 < 100));
  }
});

test("RPC: 46 个顶层调用 + 55 个嵌套记录跨过 100，整批可读、下一请求不被本地取消", async (t) => {
  const batch = assistantMsg({ tools: 1, stopReason: "toolUse" });
  batch.message.content[0] = { type: "toolCall", id: "batch", name: "codemode", arguments: {} };
  const result = (toolCallId, count) => ({
    type: "message",
    message: { role: "toolResult", toolName: "codemode", toolCallId, content: [], nestedCalls: {
      complete: true, calls: Array.from({ length: count }, (_, i) => ({ id: `${toolCallId}/${i + 1}`, name: "read", status: "ok" })),
    } },
  });
  const { h } = fake(t, { mode: "rpc", tokens: 78511, entries: [
    userMsg("verify"), assistantMsg({ tools: 45 }), result("tc0", 51), batch,
  ] });
  assert.match(await status(h), /工具拟调用 97 · .*嵌套 51/);
  const final = result("batch", 4);
  for (const call of final.message.nestedCalls.calls) {
    assert.equal(await one(h, "tool_call", { toolName: call.name, toolCallId: call.id, parentToolCallId: "batch", input: {} }), undefined);
  }
  h.state.entries.push(final);
  assert.equal(await one(h, "turn_end", { message: batch.message, toolResults: [final.message] }), undefined);
  assert.match(await status(h), /工具拟调用 101 · .*嵌套 55/);
  const messages = [batch.message, final.message];
  for (const hook of ["context", "context_with_system"]) await one(h, hook, { messages });
  await one(h, "before_provider_request", { payload: { messages } });
  assert.equal(h.calls.aborts, undefined);
  assert.equal(await one(h, "input", { source: "rpc", text: "verify" }), undefined);
});

test("本地助手、工具、上下文到线只停自动续轮，不拒绝 Hub RPC、TUI、流式输入、工具或请求", async (t) => {
  for (const [mode, source] of [["rpc", "rpc"], ["tui", "interactive"], ["rpc", "extension"]]) {
    for (const opts of [
      { entries: [...manyTurns(defaults.maxAssistantTurns), evidence()] },
      { entries: [userMsg("work"), assistantMsg({ tools: 100 }), evidence()], config: { maxToolCalls: 100 } },
      { entries: [userMsg("work"), assistantMsg(), evidence()], tokens: 250000 },
      { entries: [userMsg("work"), assistantMsg(), evidence()], tokens: 250001 },
    ]) {
      const { h, marker } = fake(t, { mode, ...opts, config: { minUserTurns: 5, ...opts.config } });
      for (const streamingBehavior of [undefined, "steer", "followUp"]) {
        assert.equal(await one(h, "input", { source, streamingBehavior, text: "verify" }), undefined);
      }
      await one(h, "before_agent_start", beforeStart());
      const messages = [userMsg("verify").message];
      for (const hook of ["context", "context_with_system"]) assert.equal(await one(h, hook, { messages }), undefined);
      assert.equal(await one(h, "before_provider_request", { payload: { messages } }), undefined);
      assert.equal(await one(h, "tool_call", { toolName: "read", input: {} }), undefined);
      assert.equal(await one(h, "turn_end"), undefined);
      assert.equal(await one(h, "agent_before_settle"), undefined);
      assert.deepEqual(h.calls.sent, []);
      assert.deepEqual(h.calls.steers, []);
      assert.deepEqual(h.calls.notify, []);
      assert.equal(h.calls.aborts, undefined);
      assert.equal(h.calls.editor, undefined);
      assert.match(await status(h), /暂停自动续轮.*网关/);
      assert.equal((await one(h, "input", { source, text: marker })).action, "handled");
      assert.ok((await one(h, "tool_call", { toolName: "read", input: { path: marker } })).block);
    }
  }
});

test("直连上游 400 轮次耗尽：只指导新会话核查，不回显错误、重放或建议压缩回滚", async t => {
  const { h } = fake(t, { entries: [...fullTurns(), evidence()] });
  const message = { ...assistantMsg({ stopReason: "error" }).message, errorMessage: '400: {"code":"invalid_request_error","message":"This session has reached its limit of 80 assistant turns. Tool use can add turns. Start a new session to continue. This request is not scored. Earlier records keep their own verdicts.","type":"invalid_request_error"}' };
  await one(h, "message_end", { message });
  h.state.entries.push({ type: "message", message });
  assert.equal(await one(h, "turn_end", { message, outcome: "error" }), undefined);
  assert.equal(await one(h, "agent_before_settle"), undefined);
  assert.deepEqual(h.calls.sent, []);
  assert.match(await status(h), /conversation_limit.*新会话.*核对已完成.*不重放/);
  assert.doesNotMatch(JSON.stringify(h.calls.notify), /\d+ (?:assistant )?turns|压缩|回退|整理上下文/);
});

test("风险回退：去掉结果仍保留参数；只有明确会话停用才跨叶停止自动续轮", async t => {
  const prompt = { ...userMsg("work"), id: "user" };
  const call = { ...assistantMsg({ tools: 1 }), id: "call" };
  const result = { type: "message", id: "result", message: { role: "toolResult", toolName: "edit", toolCallId: "tc0", content: [] } };
  const marker = crypto.randomUUID();
  for (const guards of [false, true]) {
    const { h } = fake(t, { entries: [prompt, call, result], guards });
    await h.emit("session_start");
    async function fail(reason) {
      const message = { ...assistantMsg({ stopReason: "error" }).message,
        errorMessage: "400: " + JSON.stringify({ code: "invalid_request_error", message: reason + " " + marker }) };
      await h.emit("before_provider_request", { payload: {} });
      const patch = await one(h, "message_end", { message });
      if (guards) assert.ok(patch && !JSON.stringify(patch).includes(marker));
      else assert.equal(patch, undefined);
      const saved = patch?.message ?? message;
      h.state.entries.push({ type: "message", message: saved });
      await h.emit("turn_end", { message: saved, outcome: "error" });
      assert.equal(await one(h, "agent_before_settle"), undefined);
    }
    await fail("Request blocked before forwarding. Check the conversation and tool output for the following possible issues: database URL with password.");
    assert.match(await status(h), /credential_risk.*不等于泄露/);
    h.setEntries([prompt, call]);
    await h.emit("session_tree");
    assert.ok(h.calls.notify.some(n => n.message.includes("仍保留调用参数")));
    assert.match(await status(h), /状态 · active/);
    h.setEntries([prompt, call, result, userMsg("check")]);
    await fail("This session was stopped due to a possible key, token or sign-in credential.");
    const stopped = h.state.entries;
    h.ctx.sessionManager.getEntries = () => stopped;
    h.setEntries([prompt]);
    await h.emit("session_tree");
    for (const reload of [false, true]) {
      if (reload) await h.emit("session_start", { reason: "reload" });
      const state = await status(h);
      assert.match(state, /credential_risk.*会话已停止.*不.*回退试发.*新会话/);
      assert.equal(state.includes("状态 · blocked"), guards);
      assert.equal(!!await one(h, "input", { source: "rpc", text: "check" }), guards);
      assert.equal(await one(h, "agent_before_settle"), undefined);
    }
    assert.ok(!JSON.stringify(h.calls).includes(marker));
    assert.deepEqual(h.calls.sent, []);
    assert.deepEqual(h.calls.steers, []);
    h.ctx.sessionManager.getHeader = () => ({ timestamp: new Date(1000).toISOString(), parentSession: "prev" });
    for (const e of stopped) e.timestamp = new Date(10).toISOString();
    await h.emit("session_start", { reason: "fork" });
    assert.match(await status(h), /状态 · active/);
  }
});

test("URL_USERINFO: 完整守卫识别已入历史的编辑参数；只开结果脱敏不拦调用", async t => {
  for (const guards of [false, true]) {
    const link = syntheticUrl();
    const input = { edits: [{ oldText: "x", newText: link }] };
    const batch = assistantMsg({ tools: 1 });
    Object.assign(batch.message.content[0], { name: "edit", arguments: input });
    const { h } = fake(t, { guards, urls: true, entries: [userMsg("work"), batch] });
    const gate = await one(h, "tool_call", { toolName: "edit", toolCallId: "tc0", input });
    assert.equal(!!gate?.block, guards);
    assert.equal((await status(h)).includes("状态 · blocked"), guards);
    assert.ok(input.edits[0].newText === link);
    const { h: fresh } = fake(t, { guards, urls: true });
    const payload = { messages: [{ role: "assistant", tool_calls: [{ function: { arguments: JSON.stringify(input) } }] }] };
    const replacement = await one(fresh, "before_provider_request", { payload });
    assert.equal(!!fresh.calls.aborts, guards);
    assert.equal(!!replacement, guards);
    assert.ok(!JSON.stringify([h.calls, gate, replacement, fresh.calls]).includes(link));
  }
});

test("网关限额结束本轮，不重放、不锁下一条 RPC；安全拒绝仍锁定分支", async (t) => {
  for (const cause of ["context_limit", "conversation_limit", "credential_risk", "unsupported_modality", "content_refusal"]) {
    const { h } = fake(t, { mode: "rpc", entries: [userMsg("task"), evidence()] });
    const message = { ...assistantMsg({ stopReason: "error" }).message, errorMessage: cause };
    await h.emit("before_provider_request", { payload: {} });
    await h.emit("after_provider_response", { status: 400, headers: { "x-pool-error": cause } });
    await h.emit("message_end", { message });
    h.state.entries.push({ type: "message", message });
    assert.equal(await one(h, "turn_end", { outcome: "error", message }), undefined);
    assert.equal(await one(h, "agent_before_settle"), undefined);
    await h.emit("agent_settled");
    assert.deepEqual(h.calls.sent, []);
    const next = await one(h, "input", { source: "rpc", text: "verify" });
    if (!cause.endsWith("_limit")) {
      assert.equal(next?.action, "handled");
      assert.match(await status(h), /状态 · blocked/);
      continue;
    }
    assert.equal(next, undefined);
    assert.match(h.calls.notify.at(-1).message, /^pi-auto 提供方.*限额/);
    assert.match(await status(h), /状态 · interrupted/);
    assert.doesNotMatch(JSON.stringify(h.calls.notify), /撤销|凭据|pi-astra-guard/);
    await one(h, "before_agent_start", beforeStart());
    await h.emit("turn_start");
    h.state.entries.push(userMsg("verify"));
    await h.emit("before_provider_request", { payload: {} });
    assert.equal(h.calls.aborts, undefined);
    assert.match(await status(h), /状态 · active/);
    assert.equal(await one(h, "tool_call", { toolName: "read", input: {} }), undefined);
  }
});

const handoffResult = (isError) => ({ role: "toolResult", toolName: "session_handoff", toolCallId: "handoff", isError, content: [] });
const probe = { toolName: "context_usage", input: {} };

function stoppedHandoff(field = "model") {
  const call = assistantMsg({ tools: 1, stopReason: "toolUse" });
  call.message.content[0] = { type: "toolCall", id: "handoff", name: "session_handoff", arguments: {} };
  const result = { ...handoffResult(true), details: { retryAfterCorrection: field } };
  return [call, { type: "message", message: result }, assistantMsg()];
}

test("仅明确可纠错的交接被拒后直接停下：补一次模型可见提醒，不伪造用户或重放工具", async t => {
  for (const [mode, field] of [["rpc", "model"], ["tui", "brief"]]) {
    const [call, result, stop] = stoppedHandoff(field);
    const { h } = fake(t, { mode, entries: [userMsg("work"), call, result] });
    assert.equal(await one(h, "turn_end", { toolResults: [result.message] }), undefined);
    h.state.entries.push(stop);
    const draft = await one(h, "agent_before_settle");
    assert.equal(draft?.continue, true);
    assert.equal(draft.entries.at(-1).customType, CONTINUE_TYPE);
    assert.match(draft.entries.at(-1).content, /未派发.*单独再次调用 session_handoff/);
    assert.equal(await one(h, "agent_before_settle"), undefined);
    h.state.entries.push(...stoppedHandoff(field));
    assert.equal(await one(h, "agent_before_settle"), undefined, "不形成催促循环");
    assert.deepEqual(h.calls.sent, []);
  }
});

test("不根据错误正文猜重试；不打断取消、其他工作、并行批次、已提交、禁用与预算上限", async t => {
  for (const [opts, mutate, boundary] of [
    [{}, ([, r]) => { r.message.details = {}; r.message.content = [{ type: "text", text: "invalid-model 未派发" }]; }],
    [{}, ([, r]) => { r.message.details.retryAfterCorrection = "unknown"; }],
    [{}, ([c]) => c.message.content.push({ type: "toolCall", name: "bash", id: "sibling" })],
    [{}, ([c]) => { c.message.content[0].id = "other"; }],
    [{}, rows => rows.splice(2, 0, userMsg("stop"))],
    [{}, rows => rows.unshift({ type: "message", message: handoffResult(false) })],
    [{}, rows => rows.push(assistantMsg())],
    [{}, undefined, { outcome: "aborted" }], [{}, undefined, { continue: true }],
    [{}, undefined, { context: { pendingMessages: [{ role: "user" }] } }],
    [{ mode: "print" }], [{ tools: [] }], [{ config: { autoHandoff: false } }],
    [{ config: { maxAutoContinue: 0 } }], [{ config: { maxAssistantTurns: 2 } }], [{ tokens: 250000 }],
    [{ config: { maxAssistantTurns: 3 } }], [{ config: { maxToolCalls: 2 } }],
    [{}, rows => rows.unshift(evidence({ waiting: true }))],
  ]) {
    const rows = stoppedHandoff();
    mutate?.(rows);
    const { h } = fake(t, { ...opts, config: { minAssistantTurns: 1, minUserTurns: 1, ...opts.config }, entries: [userMsg("work"), ...rows] });
    assert.equal(await one(h, "agent_before_settle", boundary), undefined);
    assert.deepEqual(h.calls.sent, []);
  }
});

test("交接拒收暂停自动续做，手动工具只提示；新 RPC / TUI 消息、重载和切分支不继承旧交接点", async (t) => {
  for (const mode of ["rpc", "tui"]) {
    const draft = { type: "custom_message", customType: "pi-astra-guard:handoff" };
    const call = assistantMsg({ tools: 1 });
    call.message.content[0] = { type: "toolCall", id: "handoff", name: "session_handoff", arguments: {} };
    const dispatched = assistantMsg({ tools: 1 });
    dispatched.message.content[0] = { type: "toolCall", id: "job", name: "subagent", arguments: { task: "old work" } };
    const { h } = fake(t, { mode, tokens: 213068, entries: [userMsg("work"), dispatched, draft, call] });
    await h.emit("session_start");
    const result = handoffResult(true);
    await h.emit("tool_result", result);
    assert.equal(await one(h, "tool_call", probe), undefined); // 工具结果入历史前
    h.state.entries.push({ type: "message", message: result }, assistantMsg({ tools: 1 }));
    const refused = [...h.state.entries];
    assert.equal(await one(h, "tool_call", probe), undefined);
    for (const toolName of ["session_handoff", "subagent", "spawn_peer_session"]) {
      assert.equal(await one(h, "tool_call", { toolName, input: {} }), undefined);
    }
    assert.match(h.calls.notify.at(-1).message, /交接被拒/);
    assert.equal(await one(h, "turn_end", { toolResults: [result] }), undefined);
    assert.equal(await one(h, "agent_before_settle"), undefined);
    await h.emit("agent_settled");
    await h.emit("agent_settled");
    for (const reload of [false, true]) {
      if (reload) await h.emit("session_start");
      const next = userMsg("verify");
      assert.equal(await one(h, "input", { source: mode === "rpc" ? "rpc" : "interactive", text: "verify" }), undefined);
      await h.emit("before_agent_start", beforeStart());
      await h.emit("message_end", { message: next.message });
      h.state.entries.push(next, assistantMsg({ tools: 1 }));
      for (const tool of [probe, { toolName: "read", input: { path: "file" } }, { toolName: "subagent", input: { task: "new work " + reload } }]) {
        assert.equal(await one(h, "tool_call", tool), undefined);
      }
      const duplicate = await one(h, "tool_call", { toolName: "subagent", input: { task: "old work" } });
      assert.equal(duplicate, undefined);
      assert.match(h.calls.notify.at(-1).message, /重复派发/);
      assert.equal(await one(h, "turn_end", { toolResults: [{}] }), undefined);
      await h.emit("agent_settled");
      assert.match(await status(h), /状态 · active/);
    }
    assert.equal(h.calls.notify.filter(n => /交接被拒/.test(n.message)).length, 1);
    assert.deepEqual(h.calls.sent, []);
    h.setEntries(refused);
    await h.emit("session_tree");
    assert.match(await status(h), /交接 refused/);
    assert.equal(await one(h, "tool_call", probe), undefined);
    assert.equal(await one(h, "tool_call", { toolName: "session_handoff" }), undefined);
  }
});

test("无草稿拒收也不自动重交；提交优先于旧拒收和后续错误，跨 user 与重载只停自动化", async (t) => {
  const { h } = fake(t, { entries: [userMsg("work"), assistantMsg()], tokens: 213068 });
  await h.emit("tool_result", handoffResult(true));
  assert.equal(await one(h, "tool_call", probe), undefined);
  assert.equal(await one(h, "tool_call", { toolName: "subagent" }), undefined);
  assert.match(h.calls.notify.at(-1).message, /交接被拒/);
  h.state.entries.push({ type: "message", message: handoffResult(true) }, userMsg("verify"), assistantMsg({ tools: 1 }));
  assert.equal(await one(h, "turn_end", { toolResults: [{}] }), undefined);
  assert.equal(await one(h, "tool_call", { toolName: "session_handoff" }), undefined);
  h.state.entries.push({ type: "message", message: handoffResult(false) }, { type: "message", message: handoffResult(true) }, userMsg("verify"));
  for (const reload of [false, true]) {
    if (reload) await h.emit("session_start");
    assert.equal(await one(h, "tool_call", probe), undefined);
    assert.match(h.calls.notify.at(-1).message, /交接已提交.*未确认换手.*swapped/);
    assert.match(await status(h), /状态 · settling/);
    assert.match(await status(h, "confirmed"), /状态 · handed-off.*已标记换手/s);
    assert.equal(await one(h, "tool_call", probe), undefined);
    assert.equal(await one(h, "agent_before_settle"), undefined);
    assert.deepEqual(h.calls.sent, []);
  }
});

test("旧父提交后有核查提示，无白名单、重派、steer 或续轮；工具参数仍检查", async t => {
  for (const source of ["rpc", "interactive", "extension"]) {
    const { h, marker } = fake(t, { config: { minUserTurns: 5 } });
    const result = handoffResult(false);
    await h.emit("tool_result", result);
    assert.equal(await one(h, "tool_call", probe), undefined); // pre-persistence
    h.state.entries.push({ type: "message", message: result });
    await h.emit("session_start");
    assert.equal(await one(h, "input", { text: "verify", source }), undefined);
    const event = beforeStart();
    await h.emit("before_agent_start", event);
    const section = event.systemPromptOptions.sections.pi_auto_model_policy;
    assert.match(section, /swapped.*接管会话/);
    assert.doesNotMatch(section, /单独调用 session_handoff/);
    h.state.entries.push(userMsg("verify"), assistantMsg(), evidence());
    for (const toolName of ["tool_search", "context_usage", "codemode", "subagent_status", "read", "write", "subagent_resume", "session_handoff"]) {
      assert.equal(await one(h, "tool_call", { toolName, input: {} }), undefined);
    }
    assert.equal(h.calls.notify.filter(n => /swapped/.test(n.message)).length, 2); // before reload + one new run
    assert.equal(await one(h, "turn_end"), undefined);
    assert.equal(await one(h, "agent_before_settle"), undefined);
    assert.deepEqual(h.calls.sent, []);
    const risk = await one(h, "tool_call", { toolName: "session_handoff", input: { brief: marker } });
    assert.ok(risk.block && !risk.terminate);
    assert.match(risk.reason, /credential_risk/);
    assert.equal(await one(h, "tool_call", probe), undefined);
    assert.ok(!JSON.stringify([risk, h.calls]).includes(marker));
  }
});

test("接管提示不把 parentSession 当作授权，不改写第三方拒绝结果或唤起旧父", async t => {
  const { h } = fake(t, { header: { parentSession: "/private/old.jsonl" } });
  const event = beforeStart();
  await h.emit("before_agent_start", event);
  const section = event.systemPromptOptions.sections.pi_auto_model_policy;
  assert.match(section, /subagent_status.*parentSession 不授予 resume/);
  assert.doesNotMatch(section, /old.jsonl|已提交/);
  const result = { toolName: "subagent_resume", isError: true, content: [text("not found in the active session")] };
  assert.equal(await one(h, "tool_result", result), undefined);
  assert.ok(h.calls.notify.some(n => /未获 pi-subagents 接管授权/.test(n.message)));
  assert.deepEqual(h.calls.sent, []);
});

test("拒收和本地任务状态只提示；取消或风险检查仍可拦截，原因只含类别", async (t) => {
  const entries = () => [userMsg("work"), { type: "message", message: handoffResult(true) }];
  for (const state of ["completed", "blocked", "interrupted", "handed-off"]) {
    const { h } = fake(t, { entries: [...entries(), evidence({ state })] });
    assert.equal(await one(h, "tool_call", probe), undefined);
    assert.match(h.calls.notify.at(-1).message, new RegExp(state));
    assert.equal(await one(h, "agent_before_settle"), undefined);
  }
  const cancelled = fake(t, { entries: [...entries(), assistantMsg({ stopReason: "aborted" })] }).h;
  assert.match((await one(cancelled, "tool_call", probe)).reason, /request_cancelled/);
  const { h, marker } = fake(t, { entries: entries() });
  const gate = await one(h, "tool_call", { toolName: "read", input: { path: marker } });
  assert.ok(gate.block && !gate.terminate);
  assert.match(gate.reason, /credential_risk/);
  assert.equal(await one(h, "input", { text: "verify", source: "rpc" }), undefined);
  h.state.entries.push(userMsg("verify"));
  assert.equal(await one(h, "tool_call", probe), undefined);
  assert.ok(!JSON.stringify([gate, h.calls]).includes(marker));
});

test("历史交接、续做草稿仍按原协议防重，不依赖展示名", async (t) => {
  for (const customType of ["pi-astra-guard:continue", "pi-astra-guard:handoff"]) {
    const { h } = fake(t, { entries: [userMsg("task"), { type: "custom_message", customType }, assistantMsg()] });
    assert.equal(await one(h, "agent_before_settle"), undefined);
  }
});

test("子进程 / print / json 只阶段汇报一次；无工具或已完成不为阈值再追轮", async (t) => {
  for (const mode of ["print", "json", "tui"]) {
    const prev = process.env.PI_SUBAGENT_CHILD;
    if (mode === "tui") process.env.PI_SUBAGENT_CHILD = "1";
    try {
      const { h } = fake(t, { mode, entries: manyTurns(defaults.handoffAssistantTurns, { toolsEach: 1 }) });
      assert.equal(await one(h, "turn_end"), undefined);
      assert.match(h.calls.steers[0].content, /副作用/);
      assert.ok(!await one(h, "agent_before_settle"));
      assert.equal(await one(h, "tool_call", { toolName: "session_handoff" }), undefined);
      assert.equal(await one(h, "tool_call", { toolName: "subagent" }), undefined);
      assert.equal(h.calls.notify.length, 1);
      assert.match(h.calls.notify[0].message, /仅有交接草稿.*主会话单独提交.*阶段回报/);
      assert.ok(!h.calls.sent.length);
    } finally {
      if (prev === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prev;
    }
  }
  for (const entries of [manyTurns(defaults.handoffAssistantTurns), [...manyTurns(defaults.handoffAssistantTurns, { toolsEach: 1 }), evidence({ state: "completed" })]]) {
    const { h } = fake(t, { entries });
    assert.ok(!await one(h, "turn_end") && !await one(h, "agent_before_settle"));
    assert.deepEqual(h.calls.steers, []);
  }
});

test("仅策略入口与旧 Auto 共存：先后顺序都让出已启用的 loop，未启用时保留阶段汇报", async (t) => {
  const before = process.env.PI_AUTO_LOOP;
  try {
    for (const active of [false, true]) {
      process.env.PI_AUTO_LOOP = active ? "on" : "off";
      for (const loopFirst of [false, true]) {
        const { h } = fake(t, { tools: ["auto_switch"], entries: [userMsg("work"), evidence()] });
        const event = { continue: active && loopFirst, entries: active && loopFirst ? [{ type: "custom_message", customType: "pi-auto-continuation" }] : [] };
        const draft = await one(h, "agent_before_settle", event);
        assert.ok(Boolean(draft) === !active);
        const stage = fake(t, { tools: ["auto_switch"], entries: manyTurns(defaults.handoffAssistantTurns, { toolsEach: 1 }) }).h;
        assert.equal(await one(stage, "turn_end"), undefined);
        assert.equal(stage.calls.steers.length, Number(!active));
      }
    }
  } finally {
    if (before === undefined) delete process.env.PI_AUTO_LOOP;
    else process.env.PI_AUTO_LOOP = before;
  }
});

test("普通分支只预览不确认或取消，切回旧分支显示完成和派发提示", async (t) => {
  const u = { ...userMsg("work"), id: "first", parentId: null };
  const a = { ...assistantMsg({ tools: 1 }), id: "call", parentId: "first" };
  a.message.content[0] = { type: "toolCall", id: "c", name: "subagent", arguments: { task: "work" } };
  const old = [u, a, { ...evidence({ state: "completed" }), id: "done", parentId: "call" }];
  const { h } = fake(t, { entries: old });
  assert.ok((await status(h)).includes("completed"));
  let confirmations = 0;
  h.ctx.ui.confirm = async () => { confirmations++; return false; };
  for (const targetId of ["first", "call", "missing"]) {
    assert.equal(await one(h, "session_before_tree", { preparation: { targetId } }), undefined);
  }
  assert.equal(await one(h, "session_before_fork", { entryId: "first", position: "before" }), undefined);
  assert.equal(confirmations, 0);
  const { h: guarded, marker } = fake(t, { entries: [u] });
  assert.deepEqual(await one(guarded, "session_before_tree", { preparation: {
    targetId: "first", userWantsSummary: true, customInstructions: marker,
  } }), { cancel: true });
  assert.ok(!JSON.stringify(guarded.calls).includes(marker));
  assert.ok(h.calls.notify.some(n => /边界不完整/.test(n.message)));
  h.setEntries([]);
  await h.emit("session_tree");
  const empty = await status(h);
  assert.ok(empty.includes("本地 user 0") && empty.includes("已离开路径：completed"));
  h.setEntries([u, { ...assistantMsg(), id: "edit", parentId: "first" }]);
  assert.ok(!await one(h, "tool_call", { toolName: "subagent", input: { task: "work" } }));
  assert.ok((await status(h)).includes("本地 user 1"));
  h.setEntries(old);
  assert.ok((await status(h)).includes("状态 · completed"));
  assert.equal(await one(h, "tool_call", { toolName: "subagent", input: { task: "work" } }), undefined);
  assert.match(h.calls.notify.at(-1).message, /completed.*重复派发/);
});

test("显式开启守卫后也不拦纯导航：拒绝风险摘要、保留旧分支，不重放、不跨请求继承错误", async (t) => {
  const u = { ...userMsg("work"), id: "first" };
  const a = { ...assistantMsg({ tools: 2 }), id: "batch" };
  const result = id => ({ type: "message", id, message: { role: "toolResult", toolCallId: id, content: [text("safe")] } });
  const clean = [u, a, result("tc0"), result("tc1")];
  const { h, marker } = fake(t, { entries: [...clean], confirm: true });
  const message = { ...assistantMsg({ stopReason: "error" }).message, errorMessage: marker };
  await h.emit("before_provider_request", { payload: { model: h.ctx.model.id } });
  await h.emit("after_provider_response", { status: 400, headers: { "x-pool-error": "credential_risk", other: marker } });
  const patch = await one(h, "message_end", { message });
  assert.ok(patch && !JSON.stringify(patch).includes(marker));
  h.state.entries.push({ type: "message", id: "failed", message: patch.message });
  const old = h.state.entries;
  await h.emit("turn_end", { outcome: "error", message: patch.message });
  assert.ok((await status(h)).includes("blocked"));
  assert.ok(!JSON.stringify(h.calls).includes(marker));
  const nav = (targetId, userWantsSummary = false) => one(h, "session_before_tree", { preparation: { targetId, userWantsSummary } });
  assert.deepEqual(await nav("tc1", true), { cancel: true });
  const confirm = t.mock.fn(async () => false);
  h.ctx.ui.confirm = confirm;
  for (const hasUI of [true, false]) {
    h.ctx.hasUI = hasUI;
    for (const id of ["tc0", "tc1", "missing"]) assert.equal(await nav(id), undefined);
    assert.equal(await one(h, "session_before_fork", { entryId: "first", position: "before" }), undefined);
  }
  assert.equal(confirm.mock.callCount(), 0);
  h.setEntries(clean);
  await h.emit("session_tree");
  assert.ok(!await one(h, "input", { text: "continue" }));
  await h.emit("turn_start");
  await h.emit("before_provider_request", { payload: { model: h.ctx.model.id } });
  await h.emit("after_provider_response", { status: 400, headers: {} });
  const generic = { ...message, errorMessage: "400 invalid_request" };
  assert.ok(!await one(h, "message_end", { message: generic }));
  await h.emit("turn_end", { message: generic, outcome: "error" });
  assert.ok((await status(h)).includes("状态 · active"));
  h.setEntries(old);
  assert.ok((await status(h)).includes("状态 · blocked"));
  assert.ok(!h.calls.sent.length && old.length === 5);
});

test("切换活跃路径只丢未落盘请求和来源；迟到的子任务完成只更新发起分支，重载清掉私有状态", async t => {
  const base = { ...userMsg("start"), id: "base" };
  const original = [base, { ...assistantMsg(), id: "old" }];
  const { h } = fake(t, { entries: original });
  await h.emit("session_start");
  await status(h, "done");
  const child = { sessionId: "local-session", runId: "original-run" };
  h.regs.bus["subagent:async-started"](child);
  await h.emit("input", { source: "extension", text: "not yet delivered" });
  await h.emit("before_provider_request", { payload: {} });
  await h.emit("after_provider_response", { status: 400, headers: { "x-pool-error": "credential_risk" } });
  const next = userMsg("new path");
  h.setEntries([base, { ...assistantMsg(), id: "new" }]);
  await h.emit("session_tree");
  h.regs.bus["subagent:async-complete"]({ ...child, state: "completed" });
  await h.emit("message_end", { message: next.message });
  h.state.entries.push(next);
  const error = { ...assistantMsg({ stopReason: "error" }).message, errorMessage: "400 invalid_request" };
  assert.equal(await one(h, "message_end", { message: error }), undefined);
  await h.emit("turn_end", { outcome: "error", message: error });
  assert.match(await status(h), /状态 · active.*已知扩展来源 0.*在途 0.*完成 0/s);
  h.setEntries(original);
  await h.emit("session_tree");
  assert.match(await status(h), /状态 · completed.*完成 1/s);
  await h.emit("before_provider_request", { payload: {} });
  await h.emit("provider_stream_event", { data: { type: "response.refusal.done" } });
  await h.emit("message_end", { message: assistantMsg().message });
  await h.emit("session_start", { reason: "reload" });
  await h.emit("agent_settled");
  assert.match(await status(h), /状态 · active.*受控请求钩子未确认.*完成 0/s);
});

test("父路径回到原叶只重建已落盘调用，不重用未落盘预检和其它叶的子任务", async t => {
  const base = { ...userMsg("work"), id: "base" };
  const original = [base, { ...assistantMsg({ tools: 1 }), id: "old" }];
  const { h } = fake(t, { entries: original, config: { maxToolCalls: 2 } });
  await h.emit("session_start");
  await h.emit("tool_result", { toolName: "subagent", toolCallId: "call", details: { asyncId: "r" }, content: [] });
  const nested = { toolName: "subagent", toolCallId: "tc0/1", parentToolCallId: "tc0", input: { task: "fixture" } };
  await h.emit("tool_call", nested);
  assert.match(await status(h), /暂停自动续轮/);
  h.setEntries([base]);
  await h.emit("session_tree");
  h.regs.bus["subagent:async-complete"]({ asyncId: "r", state: "completed" });
  assert.match(await status(h), /在途 0.*完成 0/);
  h.setEntries(original);
  await h.emit("session_tree");
  const restored = await status(h);
  assert.match(restored, /在途 0.*完成 1/);
  assert.doesNotMatch(restored, /暂停自动续轮/);
  await h.emit("tool_call", nested);
  assert.doesNotMatch(JSON.stringify(h.calls.notify), /疑似重复派发/);
});

test("显式导航至后代也丢弃旧请求；已知注入按消息保留到重载，不继承未落盘的来源", async t => {
  const original = { ...userMsg("injected"), id: "src" };
  const { h } = fake(t, { entries: [] });
  await h.emit("session_start");
  await h.emit("input", { source: "extension", text: "injected", streamingBehavior: "steer" });
  await h.emit("message_end", { message: original.message });
  h.state.entries.push(original);
  assert.match(await status(h), /已知扩展来源 1/);
  await h.emit("input", { source: "extension", text: "not delivered" });
  await h.emit("before_provider_request", { payload: {} });
  await h.emit("provider_stream_event", { data: { type: "response.refusal.done" } });
  h.state.entries.push({ ...assistantMsg(), id: "descendant", parentId: "src" });
  await h.emit("session_tree");
  const next = userMsg("new");
  await h.emit("message_end", { message: next.message });
  h.state.entries.push(next);
  await h.emit("turn_end", { message: assistantMsg().message });
  assert.match(await status(h), /状态 · active.*已知扩展来源 1、来源不明 1/s);
  await h.emit("session_start", { reason: "reload" });
  assert.match(await status(h), /已知扩展来源 0、来源不明 2/);
});

test("默认关闭守卫时显式工具预算仍预检去重；终因观察保留，不注册子扩展或检查内容", async t => {
  for (const limit of [2, 3]) {
    const loadSecrets = t.mock.fn(() => []), register = t.mock.fn();
    const h = createHost({ guards: false, loadSecrets, register, entries: [userMsg("work"), assistantMsg({ tools: 1 })],
      config: { redactSecrets: true, maxToolCalls: limit } });
    t.after(h.cleanup);
    await h.emit("session_start");
    assert.ok(!h.regs.events.context && !h.regs.events.session_before_tree);
    for (const toolCallId of ["tc0", "tc0/1", "tc0/1"]) {
      assert.equal(await one(h, "tool_call", { toolName: "read", toolCallId, input: {} }), undefined);
    }
    assert.equal((await status(h)).includes("暂停自动续轮"), limit === 2);
    await h.emit("before_provider_request", { payload: { model: h.ctx.model.id } });
    await h.emit("after_provider_response", { status: 400, headers: { "x-pool-error": "credential_risk" } });
    const message = assistantMsg({ stopReason: "error" }).message;
    assert.equal(await one(h, "message_end", { message }), undefined);
    await h.emit("turn_end", { message, outcome: "error" });
    assert.match(await status(h), /状态 · interrupted.*本地守卫已关闭.*credential_risk/s);
    assert.equal(await one(h, "input", { source: "rpc", text: "verify" }), undefined);
    assert.equal(loadSecrets.mock.callCount(), 0);
    assert.equal(register.mock.callCount(), 0);
    assert.equal(h.calls.acks, undefined);
  }
});

test("空闲时切换模型不沿用已结算的物理目标；在途切换仍按本轮目标保护工具结果", async t => {
  for (const idle of [true, false]) {
    const { h } = fake(t);
    h.ctx.isIdle = () => idle;
    await h.emit("before_provider_request", { payload: {} });
    const message = assistantMsg({ tools: 1 }).message;
    await h.emit("message_end", { message });
    if (idle) {
      await h.emit("turn_end", { message });
      await h.emit("agent_settled");
    }
    if (idle) await h.emit("input", { source: "extension", text: "not delivered" });
    const previousModel = h.ctx.model;
    h.ctx.model = { id: "other", provider: "fixture", input: ["text", "image"] };
    await h.emit("model_select", { model: h.ctx.model, previousModel });
    const patch = await one(h, "tool_result", { toolName: "read", content: [picture()] });
    assert.equal(!!patch, !idle);
    if (idle) {
      const next = userMsg("work");
      await h.emit("message_end", { message: next.message });
      h.state.entries.push(next);
      assert.match(await status(h), /已知扩展来源 0/);
    }
  }
});

test("实际请求目标只在本轮生效，换模型后新一轮不继承旧终因或媒体判断", async t => {
  const { h } = fake(t, { entries: [userMsg("work"), assistantMsg()] });
  await h.emit("before_provider_request", { payload: {} });
  await h.emit("after_provider_response", { status: 400, headers: { "x-pool-error": "credential_risk" } });
  const previousModel = h.ctx.model;
  h.ctx.model = { id: "other", provider: "fixture", input: ["text", "image"] };
  await h.emit("model_select", { model: h.ctx.model, previousModel });
  await h.emit("turn_start");
  assert.equal(await one(h, "tool_result", { toolName: "read", content: [picture()] }), undefined);
  const message = assistantMsg({ model: "other", stopReason: "error" }).message;
  assert.equal(await one(h, "message_end", { message }), undefined);
  await h.emit("turn_end", { message, outcome: "error" });
  assert.match(await status(h), /状态 · active · 当前模型不受控/);
  assert.deepEqual(h.calls.setModel, []);
});

test("交接提交与实际换手分开验收，注入消息不当真人反馈", async (t) => {
  const { h } = fake(t);
  const entry = userMsg("follow-up");
  await h.emit("input", { source: "extension", text: "follow-up" });
  await h.emit("message_end", { message: entry.message });
  h.state.entries.push(entry);
  assert.ok((await status(h)).includes("已知扩展来源 1、来源不明 1"));
  await h.emit("tool_result", { toolName: "session_handoff", content: [], isError: false });
  assert.ok((await status(h)).includes("状态 · settling"));
  assert.ok((await status(h, "confirmed")).includes("状态 · handed-off"));
  assert.ok(!await one(h, "agent_before_settle"));
});

const STEER_TEXT = defaults.steerOnUserInput;
const beforeStart = (extra = {}) => ({ messageType: "user", prompt: "work", systemPromptOptions: { sections: {} }, ...extra });

test("受控模型：用户输入启动新一轮时，在首条模型请求前注入一条 steer 提醒，一次输入只注一次", async (t) => {
  const { h } = fake(t, { entries: [] });
  // input 钩子时宿主还没起 run（isStreaming=false），不在这里注入
  assert.ok(!await one(h, "input", { source: "interactive", text: "修一个 bug" }));
  assert.equal(h.calls.sent.length, 0);
  await one(h, "before_agent_start", beforeStart());
  assert.deepEqual(h.calls.sent, [{ content: STEER_TEXT, options: { deliverAs: "steer" } }]);
  // 同一轮里再来一次 before_agent_start 不重复注入
  await one(h, "before_agent_start", beforeStart());
  assert.equal(h.calls.sent.length, 1);
  // 首轮写入历史（真实 user + 注入的 steer）后，用户侧输入达到 2 条，第二条用户消息不再追加
  const orig = userMsg("修一个 bug"), steer = userMsg(STEER_TEXT);
  await one(h, "input", { source: "extension", text: STEER_TEXT, streamingBehavior: "steer" });
  await one(h, "message_end", { message: orig.message });
  await one(h, "message_end", { message: steer.message });
  h.setEntries([orig, steer, assistantMsg()]);
  assert.ok(!await one(h, "input", { source: "rpc", text: "继续" }));
  await one(h, "before_agent_start", beforeStart());
  assert.equal(h.calls.sent.length, 1);
});

test("steer 提醒只数用户侧输入：扩展注入不计入，达到 minUserTurns 后不再追加", async (t) => {
  // 历史已有 2 条真实用户输入（另有 1 条已知扩展注入）：不再追加
  const known = fake(t, { entries: [] });
  assert.ok(!await one(known.h, "input", { source: "interactive", text: "u1" }));
  assert.ok(!await one(known.h, "input", { source: "extension", text: STEER_TEXT, streamingBehavior: "steer" }));
  await one(known.h, "before_agent_start", beforeStart());
  assert.equal(known.h.calls.sent.length, 1);
  const u1 = userMsg("u1"), steer = userMsg(STEER_TEXT), u2 = userMsg("u2");
  await one(known.h, "message_end", { message: u1.message });
  await one(known.h, "message_end", { message: steer.message });
  known.h.setEntries([u1, steer, assistantMsg()]);
  await one(known.h, "message_end", { message: u2.message });
  known.h.setEntries([u1, steer, assistantMsg(), u2, assistantMsg()]);
  assert.ok(!await one(known.h, "input", { source: "interactive", text: "u3" }));
  await one(known.h, "before_agent_start", beforeStart());
  assert.equal(known.h.calls.sent.length, 1);

  // minUserTurns=3 时，1 条真实输入 + 1 条已知注入只算 1 条用户侧，第二轮仍追加
  const three = fake(t, { entries: [], config: { minUserTurns: 3 } });
  assert.ok(!await one(three.h, "input", { source: "interactive", text: "u1" }));
  await one(three.h, "before_agent_start", beforeStart());
  assert.equal(three.h.calls.sent.length, 1);
  assert.ok(!await one(three.h, "input", { source: "extension", text: STEER_TEXT, streamingBehavior: "steer" }));
  const t1 = userMsg("u1"), tSteer = userMsg(STEER_TEXT);
  await one(three.h, "message_end", { message: t1.message });
  await one(three.h, "message_end", { message: tSteer.message });
  three.h.setEntries([t1, tSteer, assistantMsg()]);
  assert.ok(!await one(three.h, "input", { source: "interactive", text: "u2" }));
  await one(three.h, "before_agent_start", beforeStart());
  assert.equal(three.h.calls.sent.length, 2);
});

test("steer 提醒：流式插话/自定义 run/非受控模型/空模板都不注入；扩展转发的整轮输入仍注入", async (t) => {
  const { h } = fake(t, { entries: [] });
  // 流式插话（streamingBehavior 已给）不会开新 run，不置位
  assert.ok(!await one(h, "input", { source: "interactive", text: "插话", streamingBehavior: "steer" }));
  await one(h, "before_agent_start", beforeStart());
  assert.equal(h.calls.sent.length, 0);
  // messageType: custom 的轮次（sendMessage 触发）不注入，且不遗留置位
  await one(h, "before_agent_start", { messageType: "custom", message: { customType: "x", content: "" }, systemPromptOptions: { sections: {} } });
  assert.equal(h.calls.sent.length, 0);
  // 扩展转发的真人消息（如 pi-mailbox）启动新一轮 → 注入
  assert.ok(!await one(h, "input", { source: "extension", text: "转发的提问" }));
  await one(h, "before_agent_start", beforeStart());
  assert.equal(h.calls.sent.length, 1);

  const off = fake(t, { config: { steerOnUserInput: "" } });
  await one(off.h, "input", { source: "interactive", text: "q" });
  await one(off.h, "before_agent_start", beforeStart());
  assert.equal(off.h.calls.sent.length, 0);

  const other = fake(t, { config: { models: ["only/other"] } });
  await one(other.h, "input", { source: "interactive", text: "q" });
  await one(other.h, "before_agent_start", beforeStart());
  assert.equal(other.h.calls.sent.length, 0);
});

test("steer 注入来源记账：原始用户消息不算注入，注入那条记为已知扩展来源", async (t) => {
  const { h } = fake(t, { entries: [] });
  // 宿主顺序：input(interactive) → before_agent_start → 嵌套 input(extension, steer) → message_end
  assert.ok(!await one(h, "input", { source: "interactive", text: "真实提问" }));
  assert.ok(!await one(h, "input", { source: "extension", text: STEER_TEXT, streamingBehavior: "steer" }));
  await one(h, "before_agent_start", beforeStart());
  assert.equal(h.calls.sent.length, 1);
  const orig = userMsg("真实提问"), steer = userMsg(STEER_TEXT);
  h.setEntries([orig, steer]);
  await one(h, "message_end", { message: orig.message });
  await one(h, "message_end", { message: steer.message });
  assert.match(await status(h), /本地 user 2（已知扩展来源 1、来源不明 1/);
});

test("可选必载入口从指定包目录解析，不依赖全局安装", async (t) => {
  const { h } = fake(t);
  writeFileSync(join(h.dir, "package.json"), JSON.stringify({ name: "pi-subagents", type: "module", exports: { "./required-child-extensions": "./api.mjs" } }));
  writeFileSync(join(h.dir, "api.mjs"), "export function registerRequiredChildExtensions(options) { return { options, dispose() {} }; }");
  const reg = await registerChildren("test-session", h.dir);
  assert.ok(reg.options.requireForAllRunners && reg.options.extensions[0].id === "pi-astra-guard" && existsSync(reg.options.extensions[0].path));
  reg.dispose();
});

test("等待、完成、取消、未知预算、已有待处理消息和禁续轮均不申请请求", async (t) => {
  for (const fields of [{ waiting: true }, { state: "completed" }, { state: "interrupted" }, { state: "blocked" }, { state: "handed-off" }, { remaining: false }]) {
    const { h } = fake(t, { entries: [...fullTurns(), evidence(fields)] });
    assert.ok(!await one(h, "agent_before_settle"));
  }
  const task = [...fullTurns(), evidence({ verification: "pending", remaining: false })];
  const { h } = fake(t, { entries: task });
  h.state.tokens = null;
  assert.ok(!await one(h, "agent_before_settle"));
  h.state.tokens = 100;
  assert.ok(!await one(h, "agent_before_settle", { context: { pendingMessages: [{}] } }));
  h.ctx.signal = AbortSignal.abort();
  assert.ok(!await one(h, "agent_before_settle"));
  h.ctx.signal = undefined;
  assert.ok(!await one(fake(t, { config: { maxAutoContinue: 0 }, entries: task }).h, "agent_before_settle"));
  assert.ok((await one(h, "agent_before_settle"))?.continue);
});

test("普通拒绝和物理模型范围之外的请求不污染后续；SDK 失败兜底不回显", async (t) => {
  const { h, marker } = fake(t);
  const fail = assistantMsg({ stopReason: "error" }).message;
  fail.errorMessage = "400 转发前疑似凭据拦截 " + marker;
  await h.emit("before_provider_request", { payload: { model: "other" } });
  await h.emit("after_provider_response", { status: 400, headers: { "x-pool-error": "credential_risk" } });
  assert.ok(!await one(h, "message_end", { message: fail }));
  await h.emit("turn_end", { outcome: "error", message: fail });
  await h.emit("turn_start");
  assert.ok(!await one(h, "input", { text: "safe" }));
  const replacement = await one(h, "message_end", { message: fail });
  await h.emit("turn_end", { message: replacement.message, outcome: "error" });
  assert.ok((await status(h)).includes("blocked") && !JSON.stringify([h.calls, replacement]).includes(marker));
  assert.ok(!await one(h, "agent_before_settle"));
});
