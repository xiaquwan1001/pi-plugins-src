/**
 * src/paths.mjs —— 路径口径、环境变量开关、小文件工具。
 *
 * 这一层没有状态：所有取值都在调用时读（模块 import 时不固化 env / 不 mkdir）。
 * 对外面仍是 `pi-session-integrity/core`（core.mjs 只做 re-export，`CORE_API_VERSION` 在那边声明）。
 */
import fs from "node:fs";
import path from "node:path";
import { agentDir as agentDirFromEnv, readJson as readJsonLeaf, sha256Hex, writeJsonAtomic } from "pi-plugin-kit";

export const STATE_DIRNAME = "session-integrity";
export const LEGACY_HISTORY_DIRNAME = "session-history";

/** 心跳间隔（毫秒）。claim 超过 TTL 没刷新即视为「对方可能已经走了」。 */
export const DEFAULT_BEAT_MS = 15_000;
/** 心跳有效期：至少 45 s（= 3 个心跳周期）。 */
export const DEFAULT_TTL_MS = 45_000;
/** 尾行判定读的窗口（inspect / repairTail / lastNewlineOffset 共用）。 */
export const TAIL_WINDOW = 1024 * 1024;
/** inspect 默认扫描上限：0 = 不限制（默认，全扫）；`PI_SESSION_INTEGRITY_SCAN_MB` / opts.maxScanBytes 设正数才截断。 */
export const DEFAULT_SCAN_CAP = 0;
/** 尾行「新鲜度」默认阈值（ms）。 */
const DEFAULT_FRESH_MS = 5000;

/**
 * 尾行「新鲜度」阈值：mtime 比这更近 ⇒ 可能有活进程正在写，绝不动它。
 * 函数表达式：调用时读 env（模块 import 不固化 env）；空串/非数字/<=0 回落默认。
 */
export const FRESH_TAIL_MS = (env = process.env) => {
  const raw = envValue("FRESH_MS", "", env);
  if (raw === "") return DEFAULT_FRESH_MS;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_FRESH_MS;
};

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
  return sha256Hex(canonicalSessionPath(file)).slice(0, 32);
}

export function claimPath(file, opts = {}) {
  const pid = opts.pid ?? process.pid;
  // 一进程一个文件：**不能按会话归一个文件** —— 后来的进程会把前一个的登记覆盖掉，冲突就看不见了。
  // 同 pid 多实例（同一 node 进程托管多个会话）再加一段后缀：两个实例各写各的文件，谁也覆盖不了谁。
  const instance = claimInstance(opts);
  return path.join(claimsDir(opts), `${sessionKey(file)}-${pid}${instance ? `-${instance}` : ""}.json`);
}

/** 一次性告警：实例值被规范化折叠时只提示一次（不改变判定结果，避免心跳每拍刷屏）。 */
let instanceFoldWarned = false;

export function warnInstanceFold(raw, normalized) {
  if (instanceFoldWarned) return;
  instanceFoldWarned = true;
  console.warn(
    `🛟 实例值 ${JSON.stringify(String(raw))} 被规范化折叠成 ${JSON.stringify(String(normalized))}（只留 [A-Za-z0-9_.-]、最长 32 字符）；` +
      "不同原始值可能落到同一身份，宿主要给每个会话唯一且合规的实例值。",
  );
}

/**
 * 实例标识的规范化：只留 `[A-Za-z0-9_.-]`（它会进文件名）、最长 32 字符；空串 = 老口径（只有 pid）。
 * `opts.instance` 优先，其次 `opts.selfInstance`（同一批 API 里两个名字混用时的兜底）。
 * 规范化折叠（原始值 ≠ 规范化结果）时走 `warnInstanceFold()` 一次性告警，判定口径不变。
 */
export function claimInstance(opts = {}) {
  const raw = opts.instance ?? opts.selfInstance;
  if (raw === undefined || raw === null) return "";
  const text = String(raw);
  const normalized = text.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32);
  if (text !== "" && text !== normalized) warnInstanceFold(text, normalized);
  return normalized;
}

/**
 * 「这条登记/指针是不是我自己写的」：`(pid, instance)` 两维都要对。
 *
 * 兼容两个旧口径（fail-open 方向，与 README 的边界写法一致）：
 * - 调用方没给实例（`mine` 为空，如 CLI/状态命令）⇒ 退回「只看 pid」的旧语义；
 * - 落盘记录没有 `instance`（0.7.x 及更早写的指针/claim）⇒ 也退回只看 pid。
 * ⇒ 升级瞬间不会把自己的旧指针误判成「别的实例」，新语义只在双方都带实例时生效。
 */
export function sameInstance(record, opts = {}) {
  const mine = claimInstance(opts);
  if (!mine) return true;
  const theirs = record?.instance;
  if (theirs === undefined || theirs === null || theirs === "") return true;
  return String(theirs) === mine;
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
  // 失败口径沿用本包历史契约（解析/读失败 = null），kit 的叶子函数给的是 undefined。
  return readJsonLeaf(file) ?? null;
}

/**
 * 原子写 JSON（tmp + rename）：并发写不会留半个文件。
 * 实现只在 `pi-plugin-kit` 一处（本函数是保留 mode=0600 语义的薄包装；失败时抛，供调用方感知）。
 */
export function writeJson(file, value, mode = 0o600) {
  if (!writeJsonAtomic(file, value, { mode })) throw new Error(`writeJson failed: ${file}`);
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
