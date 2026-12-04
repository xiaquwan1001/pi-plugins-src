// 向 async 子代理投递 steer —— 复用 pi-subagents 现有的文件控制通道，不自己发明协议。
//
// 契约（与 pi-subagents src/runs/background/control-channel.js 对齐，0.90.0 实测）：
//   <asyncDir>/control/steer-requests/<ts 左补零 13 位>-<base64url(id)>.json
//   <asyncDir>/control/steer-inbox-closed.json 存在 ⇒ 拒绝（run 已不接受 steer）
//   请求体：{type:"steer", id, ts, message, mode?, targetIndex?, targetIndexes?, source?}
//   写完要复查 closed 文件：中途关闭则删除请求并报错（上游同样处理）。
//
// source 是给 operator 区分「谁发的」用的：本工具固定 source="pi-sub-view"，
// 父进程的工具 steer 不带该值；status.json 的 steering.recent[].source 会带上它。
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const MAX_STEER_MESSAGE_BYTES = 128 * 1024;
export const DEFAULT_SOURCE = "pi-sub-view";
const MODES = new Set(["steer", "follow_up", "auto"]);

function controlDir(asyncDir) { return path.join(asyncDir, "control"); }
function steerDir(asyncDir) { return path.join(controlDir(asyncDir), "steer-requests"); }
function closedPath(asyncDir) { return path.join(controlDir(asyncDir), "steer-inbox-closed.json"); }

function writeAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify(payload, null, 2), { encoding: "utf8", flag: "wx" });
    fs.renameSync(temp, filePath);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function validate({ message, mode, targetIndex, source }) {
  if (!message.trim()) throw new Error("steer message must not be empty.");
  if (Buffer.byteLength(message, "utf8") > MAX_STEER_MESSAGE_BYTES) {
    throw new Error(`steer message exceeds ${MAX_STEER_MESSAGE_BYTES} UTF-8 bytes.`);
  }
  if (mode !== undefined && !MODES.has(mode)) throw new Error(`mode must be one of ${[...MODES].join("|")}.`);
  if (targetIndex !== undefined && (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex > 1_000_000)) {
    throw new Error("targetIndex must be a non-negative integer.");
  }
  if (source !== undefined && (typeof source !== "string" || !source.trim() || source.length > 256)) {
    throw new Error("source must be a non-empty string of at most 256 characters.");
  }
}

export function sendSteer(asyncDir, { message, mode, targetIndex, source = DEFAULT_SOURCE, id, ts } = {}) {
  const text = String(message ?? "");
  validate({ message: text, mode, targetIndex, source });
  const request = {
    type: "steer",
    id: id ?? randomUUID(),
    ts: ts ?? Date.now(),
    message: text.trim(),
    ...(mode && mode !== "steer" ? { mode } : {}),
    ...(targetIndex !== undefined ? { targetIndex } : {}),
    ...(source ? { source } : {}),
  };
  if (fs.existsSync(closedPath(asyncDir))) throw new Error("Async run no longer accepts steering requests.");
  const file = path.join(steerDir(asyncDir), `${String(request.ts).padStart(13, "0")}-${Buffer.from(request.id).toString("base64url")}.json`);
  writeAtomic(file, request);
  if (fs.existsSync(closedPath(asyncDir))) {
    fs.rmSync(file, { force: true });
    throw new Error("Async run stopped accepting steering before the request was committed.");
  }
  return { id: request.id, path: file, request };
}

/** 从 status.json 的 steering 账本读回执（source 与每个 target 的状态都在里面）。 */
export function readReceipt(asyncDir, id) {
  let status;
  try { status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8")); } catch { return undefined; }
  const entry = status?.steering?.recent?.find((r) => r.id === id);
  if (!entry) return undefined;
  return {
    id: entry.id,
    source: entry.source,
    preview: entry.messagePreview,
    targets: entry.targets ?? [],
    states: (entry.targets ?? []).map((t) => t.state),
  };
}

const TERMINAL = new Set(["delivered", "late", "recovered", "failed"]);

export async function waitReceipts(asyncDir, id, { timeoutMs = 60_000, intervalMs = 500, onUpdate } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastKey;
  for (;;) {
    const receipt = readReceipt(asyncDir, id);
    if (receipt) {
      const key = receipt.states.join(",");
      if (key !== lastKey) {
        lastKey = key;
        onUpdate?.(receipt);
      }
      if (receipt.states.length > 0 && receipt.states.every((s) => TERMINAL.has(s))) return receipt;
    }
    if (Date.now() >= deadline) return readReceipt(asyncDir, id);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
