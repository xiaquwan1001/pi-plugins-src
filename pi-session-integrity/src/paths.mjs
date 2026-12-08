/**
 * src/paths.mjs —— 路径口径、环境变量开关、小文件工具。
 *
 * 这一层没有状态：所有取值都在调用时读（模块 import 时不固化 env / 不 mkdir）。
 * 对外面仍是 `pi-session-integrity/core`（core.mjs 只做 re-export，`CORE_API_VERSION` 在那边声明）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { agentDir as agentDirFromEnv } from "pi-plugin-kit";

export const STATE_DIRNAME = "session-integrity";
export const LEGACY_HISTORY_DIRNAME = "session-history";

/** 心跳间隔（毫秒）。claim 超过 TTL 没刷新即视为「对方可能已经走了」。 */
export const DEFAULT_BEAT_MS = 15_000;
/** 心跳有效期：至少 45 s（= 3 个心跳周期）。 */
export const DEFAULT_TTL_MS = 45_000;
/** 尾行判定读的窗口（inspect / repairTail / lastNewlineOffset 共用）。 */
export const TAIL_WINDOW = 1024 * 1024;
/** inspect 默认扫描上限（超过只扫前段 + 报告未全扫）。 */
export const DEFAULT_SCAN_CAP = 32 * 1024 * 1024;
/** 尾行「新鲜度」阈值：mtime 比这更近 ⇒ 可能有活进程正在写，绝不动它。 */
export const FRESH_TAIL_MS = Number(
  process.env.PI_SESSION_INTEGRITY_FRESH_MS ?? process.env.PI_SESSION_GUARD_FRESH_MS ?? 5000,
);

// ---------------------------------------------------------------- 开关与路径

/** 环境变量取值：`PI_SESSION_INTEGRITY_*` 为准，`PI_SESSION_GUARD_*` 作兼容别名（改名前的旧名）。 */
export function envValue(suffix, fallback, env = process.env) {
  const next = env[`PI_SESSION_INTEGRITY_${suffix}`];
  if (next !== undefined && String(next).trim() !== "") return String(next).trim();
  const legacy = env[`PI_SESSION_GUARD_${suffix}`];
  if (legacy !== undefined && String(legacy).trim() !== "") return String(legacy).trim();
  return fallback;
}

export function enabled(env = process.env) {
  return envValue("OFF", "on", env).toLowerCase() !== "off";
}

/** fork 逃生：`newcomer`（默认，只有「后开同一会话」的进程让位）| `always` | `off`。 */
export function escapeMode(env = process.env) {
  const value = envValue("ESCAPE", "newcomer", env).toLowerCase();
  return ["newcomer", "always", "off"].includes(value) ? value : "newcomer";
}

/** 阻止「切进一个正被别人写的会话」：默认开。 */
export function cancelSwitchEnabled(env = process.env) {
  return envValue("CANCEL_SWITCH", "on", env).toLowerCase() !== "off";
}

export function resolveAgentDir(agentDir) {
  const explicit = typeof agentDir === "string" && agentDir.trim() ? agentDir.trim() : "";
  return explicit || agentDirFromEnv();
}

export function stateRoot(opts = {}) {
  return path.join(resolveAgentDir(opts.agentDir), STATE_DIRNAME);
}

export function claimsDir(opts = {}) {
  return path.join(stateRoot(opts), "claims");
}

export function conflictRoot(opts = {}) {
  return path.join(stateRoot(opts), "conflicts");
}

export function repairRoot(opts = {}) {
  return path.join(stateRoot(opts), "repairs");
}

/** 0.3.0 及以前的全库影子镜像目录（本版本不再写；`legacyHistory()` 只读盘点）。 */
export function legacyHistoryRoot(opts = {}) {
  return path.join(resolveAgentDir(opts.agentDir), LEGACY_HISTORY_DIRNAME);
}

export function canonicalSessionPath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export function sessionKey(file) {
  return crypto.createHash("sha256").update(canonicalSessionPath(file)).digest("hex").slice(0, 32);
}

export function claimPath(file, opts = {}) {
  const pid = opts.pid ?? process.pid;
  // 一进程一个文件：**不能按会话归一个文件** —— 后来的进程会把前一个的登记覆盖掉，冲突就看不见了。
  return path.join(claimsDir(opts), `${sessionKey(file)}-${pid}.json`);
}

export function conflictDir(file, opts = {}) {
  return path.join(conflictRoot(opts), sessionKey(file));
}

// ---------------------------------------------------------------- 小工具（不进 `./core` 的对外面）

export const nowIso = () => new Date().toISOString();
export const stamp = () => nowIso().replace(/[:.]/g, "-");

export function readRange(file, start, end) {
  if (end <= start) return Buffer.alloc(0);
  const length = end - start;
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(file, "r");
  try {
    let off = 0;
    while (off < length) {
      const got = fs.readSync(fd, buf, off, length - off, start + off);
      if (got === 0) break;
      off += got;
    }
    return off === length ? buf : buf.subarray(0, off);
  } finally {
    fs.closeSync(fd);
  }
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** 原子写 JSON（tmp + rename）：并发写不会留半个文件。 */
export function writeJson(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`,
  );
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
}

/** 文件里最后一个 `\n` 的绝对偏移（从尾部倒着扫窗口）。没有返回 -1。 */
export function lastNewlineOffset(file) {
  const size = fs.statSync(file).size;
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - TAIL_WINDOW);
    const buf = readRange(file, start, end);
    const nl = buf.lastIndexOf(10);
    if (nl >= 0) return start + nl;
    end = start;
  }
  return -1;
}
