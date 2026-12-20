#!/usr/bin/env node
// D1 隔离演练用假 pi：不联网、不调模型、不写真实会话库。
// 职责：
//   1) 被 hub spawn 时写 JSONL spawn 日志（pid/sid/cwd/argv）——「有没有 spawn / spawn 几次」的硬判据；
//   2) 启动时用**真实插件** pi-mailbox 的 session_start 处理器做一次 drain（原子认领 pending → 注入），
//      并把 sent 计数写进 drain 日志——验证「resume 同 id → 新进程 session_start drain 一次」；
//   3) 按 pi 的 RPC 线格式回 get_state 等最小响应，让 hub LiveSession 认为已 ready。
// 文件必须可执行（hub 在 POSIX 上直连执行）。
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

if (process.argv.includes("--version")) {
  process.stdout.write("9.9.9\n");
  process.exit(0);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.DRILL_PLUGIN_ROOT || path.resolve(HERE, "../../../..");
const MAILBOX_ENTRY = process.env.DRILL_MAILBOX_ENTRY || path.join(REPO, "pi-mailbox", "index.ts");

const argv = process.argv.slice(2);
const sidFlag = argv.includes("--session-id") ? argv[argv.indexOf("--session-id") + 1] : null;

const spawnLog = process.env.DRILL_SPAWN_LOG;
if (spawnLog) {
  fs.appendFileSync(
    spawnLog,
    `${JSON.stringify({ pid: process.pid, sid: sidFlag, cwd: process.cwd(), argv, ts: new Date().toISOString() })}\n`,
  );
}

/** 用真实 pi-mailbox 扩展的 session_start 逻辑做一次 drain（等价新进程启动时插件自动 drain）。 */
async function doDrain() {
  const drainLog = process.env.DRILL_DRAIN_LOG;
  if (!drainLog || !sidFlag) return;
  const mod = await import(MAILBOX_ENTRY);
  const handlers = {};
  const sent = [];
  const pi = {
    on: (event, cb) => {
      handlers[event] = cb;
      return undefined;
    },
    registerCommand: () => undefined,
    sendUserMessage: (text, opts) => {
      sent.push({ text: String(text), opts: opts ?? null });
    },
  };
  mod.default(pi);
  const ctx = {
    mode: "rpc",
    hasUI: true,
    cwd: process.cwd(),
    sessionManager: {
      getSessionId: () => sidFlag,
      getSessionFile: () => null,
      getCwd: () => process.cwd(),
    },
    ui: { notify: () => undefined },
  };
  if (typeof handlers.session_start === "function") {
    await handlers.session_start({ reason: "startup" }, ctx);
  }
  fs.appendFileSync(
    drainLog,
    `${JSON.stringify({
      source: "fake-pi",
      pid: process.pid,
      sid: sidFlag,
      sent: sent.length,
      texts: sent.map((s) => s.text),
      at: new Date().toISOString(),
    })}\n`,
  );
  try {
    if (typeof handlers.session_shutdown === "function") handlers.session_shutdown({ reason: "drill-end" });
  } catch {
    /* ignore */
  }
}

await doDrain().catch((error) => {
  const drainLog = process.env.DRILL_DRAIN_LOG;
  if (drainLog) {
    fs.appendFileSync(
      drainLog,
      `${JSON.stringify({ source: "fake-pi", pid: process.pid, sid: sidFlag, error: String(error?.stack ?? error) })}\n`,
    );
  }
});

function respond(type) {
  if (type === "get_state") {
    return {
      sessionFile: process.env.FAKE_PI_SESSION_FILE || null,
      sessionName: null,
      model: null,
      messageCount: 0,
      isStreaming: false,
    };
  }
  if (type === "prompt" || type === "follow_up") return { disposition: "steer" };
  return {};
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    return;
  }
  process.stdout.write(`${JSON.stringify({ type: "response", id: rec.id, success: true, data: respond(rec.type) })}\n`);
});
rl.on("close", () => process.exit(0));
