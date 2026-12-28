import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import extension from "../extensions/pi-astra-guard.ts";
import { CONTINUE_TYPE, HANDOFF_TYPE, HANDOFF_MARKER } from "../src/guard.mjs";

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

function createHost(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-astra-guard-"));
  const regs = { events: {}, commands: {} };
  const calls = { sent: [], setModel: [], notify: [], status: {} };
  const state = {
    entries: opts.entries ?? [],
    model: opts.model ?? { provider: "custom.ustc-pool", id: "gpt-6.3-astra" },
    tokens: opts.tokens ?? 10_000,
    contextWindow: opts.contextWindow ?? 100_000,
    mode: opts.mode ?? "tui",
    tools: opts.tools ?? ["session_handoff", "context_usage"],
  };
  const api = {
    events: { emit(name, data) { if (name === "subagent:acknowledge-extension") calls.ack = data.id; } },
    on: (event, handler) => {
      (regs.events[event] ??= []).push(handler);
    },
    registerCommand: (name, def) => {
      regs.commands[name] = def;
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
      getBranch: () => state.entries,
      getEntries: () => state.entries,
    },
    ui: {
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
  extension(api, { config: { redactSecrets: false, ...opts.config } });
  const emit = async (event, payload = {}) => {
    const out = [];
    for (const handler of regs.events[event] ?? []) {
      const result = await handler({ type: event, entries: [], outcome: "completed", ...payload }, ctx);
      if (result?.entries) state.entries.push(...result.entries);
      out.push(result);
    }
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

test("短会话：扩展草稿，尊重中断、已有续轮、无进展和预算；只缺 user 时不续", async (t) => {
  const host = createHost({ entries: manyTurns(2, { userCount: 1, toolsEach: 1 }), config: { maxAutoContinue: 2 } });
  t.after(host.cleanup);
  const settle = async (data) => (await host.emit("agent_before_settle", data))[0];
  assert.equal(await settle({ outcome: "aborted" }), undefined);
  assert.equal(await settle({ outcome: "error" }), undefined);
  assert.equal(await settle({ continue: true }), undefined);
  const draft = await settle();
  assert.equal(draft.continue, true);
  assert.equal(draft.entries[0].customType, CONTINUE_TYPE);
  assert.equal(await settle(), undefined);
  const tool = { type: "message", message: { role: "toolResult" } };
  host.state.entries.push(tool);
  assert.ok(await settle());
  host.state.entries.push(tool);
  assert.equal(await settle(), undefined);
  host.setEntries(manyTurns(15, { userCount: 1, toolsEach: 1 }));
  assert.equal(await settle(), undefined);
  await host.emit("agent_settled");
  assert.equal(host.calls.sent.length, 0);
});

test("非受控模型：短会话不注入、压缩不拦、脱敏不触发", async () => {
  const host = createHost({
    entries: [userMsg("q"), assistantMsg({ model: "deepseek-flash", tools: 0 })],
    model: { provider: "custom.ustc-pool", id: "deepseek-flash" },
  });
  try {
    await host.emit("agent_settled", { aborted: false });
    assert.equal(host.calls.sent.length, 0);
    const compact = await host.emit("session_before_compact", {});
    assert.deepEqual(compact, [undefined]);
    const res = await host.emit("tool_result", { content: [{ type: "text", text: "sk-AAAAAAAAAAAAAAAAAAAA" }] });
    assert.deepEqual(res, [undefined]);
    const req = await host.emit("before_provider_request", { payload: { model: "deepseek-flash", input: "sk-AAAAAAAAAAAAAAAAAAAA" } });
    assert.deepEqual(req, [undefined]);
    const section = await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.deepEqual(section, [undefined]);
    await host.emit("session_start");
    assert.equal(host.calls.status["pi-astra-guard"], undefined);
  } finally {
    host.cleanup();
  }
});

test("底栏状态由本包管理：受控模型在 turn_end 刷 astra 轮/工/用", async () => {
  const host = createHost({ entries: manyTurns(20, { userCount: 2, toolsEach: 1 }) });
  try {
    await host.emit("turn_end");
    assert.equal(host.calls.status["pi-astra-guard"], "astra 轮 20/100 工 20/100 用 2");
    host.setEntries(manyTurns(78, { userCount: 2, toolsEach: 1 }));
    await host.emit("turn_end");
    assert.match(host.calls.status["pi-astra-guard"], /^astra 轮 78\/100 工 78\/100 用 2 ⚠$/);
  } finally {
    host.cleanup();
  }
});

test("gpt-6.2-sol 同样纳入守卫（压缩取消 + system 小节 + 状态命令）", async () => {
  const host = createHost({
    entries: [userMsg("q"), assistantMsg({ model: "gpt-6.2-sol" })],
    model: { provider: "custom.ustc-pool", id: "gpt-6.2-sol" },
  });
  try {
    const compact = await host.emit("session_before_compact", {});
    assert.deepEqual(compact, [{ cancel: true }]);
    const event = { systemPromptOptions: { sections: {} } };
    await host.emit("before_agent_start", event);
    assert.match(event.systemPromptOptions.sections.astra_guard, /训练端点/);
    await host.regs.commands["astra-guard"].handler("", host.ctx);
    assert.ok(host.calls.notify.some((n) => /pi-astra-guard 状态/.test(n.message)));
  } finally {
    host.cleanup();
  }
});

test("183068 tokens：引用旧提示不抑制交接，TUI / RPC 请求一次工具，不写共享文件或双派发", async (t) => {
  for (const mode of ["tui", "rpc"]) {
    const host = createHost({ mode, tokens: 183068, entries: [
      userMsg("抓到一个真实bug：" + HANDOFF_MARKER), ...manyTurns(44, { userCount: 1, toolsEach: 1 }), assistantMsg(),
    ] });
    t.after(host.cleanup);
    const prior = { type: "custom", customType: "previous" };
    const [draft] = await host.emit("turn_end", { entries: [prior] });
    assert.equal(draft.entries[0], prior);
    const msg = draft.entries[1];
    assert.equal(msg.customType, HANDOFF_TYPE);
    assert.equal(draft.continue, true);
    assert.match(msg.content, /助手 45 轮 .*工具调用 44 次 .*user 消息 2 条 .*183068/);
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
    const host = createHost({ ...opts, entries: manyTurns(78) });
    t.after(host.cleanup);
    const section = { sections: {} };
    await host.emit("session_start");
    assert.equal(host.calls.ack, "pi-astra-guard");
    await host.emit("before_agent_start", { systemPromptOptions: section });
    const [draft] = await host.emit("turn_end");
    const text = draft.entries[0].content + section.sections.astra_guard;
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
    entries: [...manyTurns(80).map(e => ({ ...e, timestamp: new Date(100).toISOString() })), ...manyTurns(1)] });
  t.after(host.cleanup);
  assert.deepEqual(await host.emit("turn_end"), [undefined]);
  assert.deepEqual(await host.emit("agent_before_settle"), [undefined]);
});

test("model_select：受控模型历史后切走会被切回；无历史不拦", async () => {
  const host = createHost({ entries: [userMsg("q"), assistantMsg({ model: "gpt-6.3-astra" })] });
  try {
    const prev = { provider: "custom.ustc-pool", id: "gpt-6.3-astra" };
    await host.emit("model_select", { model: { provider: "custom.ustc-pool", id: "deepseek-flash" }, previousModel: prev });
    assert.equal(host.calls.setModel.length, 1);
    assert.equal(host.calls.setModel[0].id, "gpt-6.3-astra");
    assert.ok(host.calls.notify.some((n) => /禁止中途切换模型/.test(n.message)));
  } finally {
    host.cleanup();
  }
});

test("tool_result / before_provider_request 脱敏真实密钥与模式串", async () => {
  const host = createHost({
    entries: [userMsg("q"), assistantMsg({ model: "gpt-6.3-astra" })],
    config: { redactSecrets: true },
  });
  const prevConfig = process.env.POOL_SIGNAL_CONFIG;
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  const keysFile = join(host.dir, "keys.json");
  writeFileSync(keysFile, JSON.stringify({ keys: [{ value: "sk-EXACT-fixture-1234567890" }] }));
  process.env.POOL_SIGNAL_CONFIG = keysFile;
  process.env.PI_CODING_AGENT_DIR = host.dir;
  try {
    const [patch] = await host.emit("tool_result", {
      content: [{ type: "text", text: "leak sk-EXACT-fixture-1234567890 and sk-OTHER-1234567890123456" }],
      details: { note: "Bearer abcdefghijklmnop1234" },
    });
    assert.ok(patch.content);
    assert.ok(!JSON.stringify(patch.content).includes("EXACT-fixture"));
    assert.ok(!JSON.stringify(patch.content).includes("OTHER-1234"));
    assert.ok(JSON.stringify(patch.content).includes("[REDACTED]"));
    assert.ok(!JSON.stringify(patch.details).includes("abcdefghijklmnop1234"));

    const [payload] = await host.emit("before_provider_request", {
      payload: { model: "gpt-6.3-astra", input: [{ role: "user", content: "key=sk-EXACT-fixture-1234567890" }] },
    });
    assert.ok(payload);
    assert.ok(!JSON.stringify(payload).includes("EXACT-fixture"));
    assert.ok(JSON.stringify(payload).includes("[REDACTED]"));
    assert.ok(host.calls.notify.some((n) => /脱敏/.test(n.message)));
  } finally {
    if (prevConfig === undefined) delete process.env.POOL_SIGNAL_CONFIG;
    else process.env.POOL_SIGNAL_CONFIG = prevConfig;
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    host.cleanup();
  }
});

test("重复子任务派发被拦；超过 100 次工具调用保护线被拦", async () => {
  const host = createHost({ entries: [userMsg("q"), assistantMsg({ model: "gpt-6.3-astra" })] });
  try {
    const [first] = await host.emit("tool_call", { toolName: "subagent", input: { task: "Fix Bug X" } });
    assert.equal(first, undefined);
    const [dup] = await host.emit("tool_call", { toolName: "subagent", input: { task: "  fix   bug x " } });
    assert.equal(dup.block, true);
    assert.match(dup.reason, /重复派发/);
    const [other] = await host.emit("tool_call", { toolName: "subagent", input: { task: "Fix Bug Y" } });
    assert.equal(other, undefined);

    host.setEntries([userMsg("q"), assistantMsg({ model: "gpt-6.3-astra", tools: 101 })]);
    const [capped] = await host.emit("tool_call", { toolName: "read", input: { path: "a" } });
    assert.equal(capped.block, true);
    assert.match(capped.reason, /100 次调用上限/);
    assert.deepEqual(await host.emit("tool_call", { toolName: "session_handoff" }), [undefined]);
  } finally {
    host.cleanup();
  }
});
