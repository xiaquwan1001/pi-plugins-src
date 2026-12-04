// 子会话发现与元数据（只读）。
// 会话落盘布局（pi 自己写的，pi-subagents 依赖）：
//   <agentDir>/sessions/<项目slug>/<父会话文件>.jsonl
//   <agentDir>/sessions/<项目slug>/<父会话文件>/<childRunId>/run-<N>/session.jsonl
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
// 允许测试/特殊布局改写会话根（gate.sh 用它造合成 roster，避免依赖本机历史）。
export const SESSIONS_ROOT = process.env.PI_SUB_VIEW_SESSIONS_ROOT || path.join(AGENT_DIR, "sessions");

export function isChildSessionPath(p) {
  return /\/run-\d+\/session\.jsonl$/.test(p) || /\/child-session\/session\.jsonl$/.test(p);
}

export function runIdOf(file) {
  const parts = file.split(path.sep);
  const idx = parts.lastIndexOf("session.jsonl");
  const parent = parts[idx - 2] || "";
  const runDir = parts[idx - 1] || "";
  if (/^run-\d+$/.test(runDir) && parent) return parent;
  return parent || path.basename(path.dirname(file));
}

/** 同一父会话下的所有子会话（键控切换的 roster）。 */
export function parentDirOf(file) {
  // .../<parent>.jsonl 与 .../<parent>.jsonl/<child>/run-N/session.jsonl 同目录
  const parts = file.split(path.sep);
  const idx = parts.lastIndexOf("session.jsonl");
  // idx-2 = childRunId, idx-3 = parentSessionId
  return path.join(...parts.slice(0, Math.max(0, idx - 2)));
}

export function listChildSessions(root = SESSIONS_ROOT) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full, depth + 1); continue; }
      if (e.isFile() && e.name === "session.jsonl" && isChildSessionPath(full)) {
        try {
          const st = fs.statSync(full);
          out.push({ file: full, mtime: st.mtimeMs, size: st.size, runId: runIdOf(full), parentDir: parentDirOf(full) });
        } catch { /* ignore */ }
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 只读前 8 KB 取 agent 名 / 首次模型（够用且便宜）。 */
export function childMeta(file) {
  const meta = { agent: undefined, model: undefined, sessionName: undefined };
  let text = "";
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.allocUnsafe(8192);
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      text = buf.subarray(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return meta;
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === "model_change" && !meta.model) meta.model = `${entry.provider ?? ""}/${entry.modelId ?? ""}`.replace(/^\//, "");
    if (entry.type === "session_info" && entry.name) meta.sessionName = entry.name;
    if (entry.type === "message" && !meta.agent) {
      const sys = entry.message?.role === "system" ? entry.message?.content : undefined;
      if (typeof sys === "string") {
        const m = /<active_agent\s+name="([^"]+)"/.exec(sys);
        if (m) meta.agent = m[1];
      }
    }
  }
  if (!meta.agent && meta.sessionName) {
    const m = /^subagent-([a-z0-9_]+)-/i.exec(meta.sessionName);
    if (m) meta.agent = m[1];
  }
  return meta;
}

export function siblingsOf(file) {
  const parentDir = parentDirOf(file);
  const all = listChildSessions();
  return all.filter((s) => s.parentDir === parentDir);
}
