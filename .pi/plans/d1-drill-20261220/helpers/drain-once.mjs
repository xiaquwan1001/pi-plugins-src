#!/usr/bin/env node
// D1 隔离演练：对指定 sessionId 单独模拟一次 session_start drain（用于阴控「重复 id 不二次投递」）。
// 用真实 pi-mailbox 扩展处理器；环境由调用方隔离到 /tmp。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.DRILL_PLUGIN_ROOT || path.resolve(HERE, "../../../..");
const MAILBOX_ENTRY = process.env.DRILL_MAILBOX_ENTRY || path.join(REPO, "pi-mailbox", "index.ts");
const sid = process.argv[2];
const drainLog = process.env.DRILL_DRAIN_LOG;

if (!sid) {
  console.error("usage: drain-once.mjs <sessionId>");
  process.exit(2);
}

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
  sessionManager: { getSessionId: () => sid, getSessionFile: () => null, getCwd: () => process.cwd() },
  ui: { notify: () => undefined },
};
if (typeof handlers.session_start === "function") await handlers.session_start({ reason: "startup" }, ctx);
if (drainLog) {
  fs.appendFileSync(
    drainLog,
    `${JSON.stringify({
      source: "drain-once",
      pid: process.pid,
      sid,
      sent: sent.length,
      texts: sent.map((s) => s.text),
      at: new Date().toISOString(),
    })}\n`,
  );
}
try {
  if (typeof handlers.session_shutdown === "function") handlers.session_shutdown({ reason: "drill-end" });
} catch {
  /* ignore */
}
console.log(JSON.stringify({ sid, sent: sent.length }));
