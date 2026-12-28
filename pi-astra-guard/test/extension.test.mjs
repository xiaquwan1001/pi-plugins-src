import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import extension from "../extensions/pi-astra-guard.ts";
import { CONTINUE_MARKER, HANDOFF_MARKER } from "../src/guard.mjs";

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
    commands: opts.commands ?? [{ name: "handoff-new" }],
    exec: opts.exec,
  };
  const api = {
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
    getCommands: () => state.commands,
    getActiveTools: () => [],
    getAllTools: () => [],
    exec: async (cmd, args, eopts) => {
      if (state.exec) return state.exec(cmd, args, eopts);
      return { stdout: "", stderr: "", code: 0 };
    },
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
  extension(api, { config: opts.config });
  const emit = async (event, payload = {}) => {
    const out = [];
    for (const handler of regs.events[event] ?? []) out.push(await handler(payload, ctx));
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

test("短会话：agent_settled 用注入真实用户消息续做，最多 maxAutoContinue 次，aborted 不续", async () => {
  const host = createHost({
    entries: [userMsg("q"), assistantMsg({ tools: 1 }), assistantMsg({ tools: 0 })],
    config: { maxAutoContinue: 2 },
  });
  try {
    await host.emit("agent_settled", { aborted: true });
    assert.equal(host.calls.sent.length, 0, "aborted 不自动续做");

    await host.emit("agent_settled", { aborted: false });
    assert.equal(host.calls.sent.length, 1);
    assert.match(host.calls.sent[0].content, new RegExp(CONTINUE_MARKER));
    assert.match(host.calls.sent[0].content, /不要机械重复提问/);
    assert.equal(host.calls.sent[0].options, undefined, "空闲时直接 sendUserMessage(content)");

    await host.emit("agent_settled", { aborted: false });
    assert.equal(host.calls.sent.length, 2);

    await host.emit("agent_settled", { aborted: false });
    assert.equal(host.calls.sent.length, 2, "达到 maxAutoContinue 后不再注入");
    assert.ok(host.calls.notify.some((n) => /仍达最低计入线|仍未达最低计入线/.test(n.message)));
  } finally {
    host.cleanup();
  }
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

test("78 轮交接：turn_end 注入写 HANDOFF.md 指令（steer）；settle 后自动 /handoff-new 并兜底写文件", async () => {
  const writes = [];
  const host = createHost({
    entries: manyTurns(78, { toolsEach: 1 }),
    exec: async (cmd, args) => {
      writes.push([cmd, ...args].join(" "));
      return { stdout: " M src/app.ts\n", stderr: "", code: 0 };
    },
  });
  try {
    const handoffFile = join(host.dir, "HANDOFF.md");
    await host.emit("turn_end", {});
    assert.equal(host.calls.sent.length, 1);
    assert.match(host.calls.sent[0].content, new RegExp(HANDOFF_MARKER));
    assert.deepEqual(host.calls.sent[0].options, { deliverAs: "steer" });
    assert.match(host.calls.sent[0].content, /HANDOFF\.md/);
    assert.match(host.calls.status["pi-astra-guard"], /⚠/);

    await host.emit("agent_settled", { aborted: false });
    assert.equal(host.calls.sent.length, 2);
    const cmd = host.calls.sent[1];
    assert.match(cmd.content, /^\/handoff-new 阅读 .*HANDOFF\.md 继续执行/);
    assert.equal(cmd.options.expandPromptTemplates, true);
    assert.equal(existsSync(handoffFile), true, "模型没写时兜底生成 HANDOFF.md");
    const body = readFileSync(handoffFile, "utf8");
    for (const part of ["当前总目标与验收标准", "已完成改动清单", "已运行验证与真实结果", "未完成事项与下一步第一条指令", "关键约束与已排雷结论"]) {
      assert.ok(body.includes(part), part);
    }
    assert.ok(writes.some((w) => w.startsWith("git status --short")));
    assert.ok(host.calls.notify.some((n) => /已自动调用 \/handoff-new/.test(n.message)));
  } finally {
    host.cleanup();
  }
});

test("已有新鲜完整 HANDOFF.md 不覆盖；非 TUI 时只提醒手动开新会话", async () => {
  const host = createHost({ entries: manyTurns(78, { toolsEach: 1 }), mode: "rpc" });
  try {
    const handoffFile = join(host.dir, "HANDOFF.md");
    writeFileSync(handoffFile, "# HANDOFF\n" + "x".repeat(200) + "\n已完成改动\n未完成事项\n下一步\n验收");
    await host.emit("turn_end", {});
    await host.emit("agent_settled", { aborted: false });
    assert.equal(readFileSync(handoffFile, "utf8").startsWith("# HANDOFF"), true);
    assert.ok(host.calls.sent.length >= 1);
    assert.ok(!host.calls.sent.some((c) => String(c.content).startsWith("/handoff-new")));
    assert.ok(host.calls.notify.some((n) => /阅读 HANDOFF\.md 继续执行/.test(n.message)));
  } finally {
    host.cleanup();
  }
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
  } finally {
    host.cleanup();
  }
});
