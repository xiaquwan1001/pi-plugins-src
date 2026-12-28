// Fake Pi host: enough of ExtensionAPI/ExtensionContext to exercise every path
// in pi-context-readout (tool, command, status refresh, session reset).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createHost(extension, opts = {}) {
  const { tokens = 1000, contextWindow = 10_000, cwd, idle = true, options } = opts;
  const dir = mkdtempSync(join(tmpdir(), "pi-context-readout-"));
  process.env.PI_CODING_AGENT_DIR = dir;

  const registrations = { tools: {}, commands: {}, events: {} };
  const status = {};
  const notes = [];

  const state = { tokens, contextWindow, entries: opts.entries ?? [] };

  const acks = [];
  const api = {
    events: { emit: (name, data) => { if (name === "subagent:acknowledge-extension") acks.push(data.id); } },
    registerTool: (def) => {
      registrations.tools[def.name] = def;
    },
    registerCommand: (name, def) => {
      registrations.commands[name] = def;
    },
    on: (event, handler) => {
      (registrations.events[event] ??= []).push(handler);
    },
    sendMessage: () => {
      throw new Error("pi-context-readout 只测不催：不应调用 pi.sendMessage");
    },
  };

  const ctx = {
    cwd: cwd ?? join(dir, "work"),
    model: { provider: "custom.local-gateway", id: "example-model", contextWindow: state.contextWindow },
    ui: {
      setStatus: (key, value) => {
        status[key] = value;
      },
      notify: (message, kind) => {
        notes.push({ message: String(message), kind });
      },
    },
    isIdle: () => idle,
    sessionManager: {
      getBranch: () => state.entries,
      getEntries: () => state.entries,
    },
    getContextUsage: () => {
      if (state.tokens === null) return { tokens: null, contextWindow: state.contextWindow, percent: null };
      return {
        tokens: state.tokens,
        contextWindow: state.contextWindow,
        percent: (state.tokens / state.contextWindow) * 100,
      };
    },
  };

  extension(api, options);

  const call = async (event, payload = {}) => {
    const handlers = registrations.events[event] ?? [];
    const results = await Promise.all(handlers.map((h) => h(payload, ctx)));
    return results[0];
  };

  return {
    dir,
    ctx,
    status,
    notes,
    registrations,
    acks,
    call,
    setEntries: (entries) => {
      state.entries = entries;
    },
    setUsage: (usedTokens, window) => {
      state.tokens = usedTokens;
      if (window !== undefined) state.contextWindow = window;
    },
    /** 模拟一次 assistant 回合结束（扩展在 agent_end 刷底栏读数） */
    async turn() {
      await call("agent_end", { type: "agent_end" });
    },
    tool: (args = {}) => registrations.tools.context_usage.execute("call-1", args, undefined, undefined, ctx),
    command: (args = "") => registrations.commands.context.handler(args, ctx),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
