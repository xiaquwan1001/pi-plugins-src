// Offline, bounded evidence only. Never print untrusted JSONL fields, parser errors or paths.
import { readTailText } from "pi-session-jsonl";
import { credentialFailure } from "../../../src/policy/credential-signal.mjs";

const id = value => typeof value === "string" && /^[a-f0-9]{8}$/.test(value) ? value : null;

function inspect(file) {
  const { text, truncatedHead } = readTailText(file, 256 * 1024);
  const lines = text.trimEnd().split("\n");
  if (truncatedHead) lines.shift(); // the first entry may be partial
  const parents = new Map();
  const events = [];
  let previous, invalid = 0;
  for (const line of lines.slice(-64)) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { invalid++; continue; }
    if (entry?.type === "session") continue;
    const current = id(entry?.id), parent = id(entry?.parentId);
    if (!current || (entry.parentId !== null && !parent) || parents.has(current)) { invalid++; continue; }
    const pending = parent ? parents.get(parent) : new Set();
    const m = entry.type === "message" ? entry.message : undefined;
    if (previous && previous !== parent) {
      events.push({ fork: current, parent, missingResults: pending?.size ?? null });
    }
    if (m?.role === "assistant" && m.stopReason === "error") {
      events.push({ failed: current, parent, signal: credentialFailure(m) ?? "unknown" });
    }
    if (m?.role === "assistant") {
      const calls = Array.isArray(m.content) ? m.content.filter(c => c?.type === "toolCall" || c?.type === "tool_use") : [];
      parents.set(current, new Set(calls.map(c => c.id)));
    } else if (m?.role === "toolResult" && pending) {
      const left = new Set(pending);
      left.delete(m.toolCallId);
      parents.set(current, left);
    } else parents.set(current, pending);
    previous = current;
  }
  return { partial: truncatedHead || lines.length > 64 || invalid > 0, invalid, events };
}

try {
  if (process.argv.length !== 3 || !process.argv[2].endsWith(".jsonl")) throw new Error();
  console.log(JSON.stringify(inspect(process.argv[2])));
} catch {
  console.error("无法核查本地 JSONL 尾窗；请核对路径和文件格式，不回传原文。");
  process.exitCode = 1;
}
