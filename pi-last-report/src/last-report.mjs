/**
 * pi-last-report core —— 只读解析 pi 会话 JSONL，取「活跃分支上最后一条正式汇报」。
 *
 * 判据（见 README）：活跃分支上的 assistant message，`stopReason === "stop"` 且至少一个
 * 非空 `type: "text"` 块；`thinking`/`toolCall`/`toolResult`/compaction/branch_summary/custom
 * 一律不入正文。`stopReason === "length"` 默认收下并告警，`--strict` 下不合格。
 *
 * 本模块只做纯读：不启动 pi、不写/锁/改会话文件、不碰 state、不发网络。
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { agentDir, expandHome } from "pi-plugin-kit";

export const LAST_REPORT_API_VERSION = 2;

const KNOWN_STOP_REASONS = new Set(["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"]);
const SESSION_FILE_RE = /\.jsonl(?:\.gz)?$/i;

/**
 * 解析会话 JSONL 文本（也用于 gunzip 后的文本）。
 * 坏行/尾半行跳过并计数 `badLines`，不抛；最后一条非空行坏掉时标 `incompleteTail`。
 *
 * @param {string} text
 * @returns {{entries: any[], badLines: number, incompleteTail: boolean}}
 */
export function parseEntries(text) {
  const entries = [];
  let badLines = 0;
  let incompleteTail = false;
  const lines = String(text ?? "").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      badLines += 1;
      incompleteTail = true;
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      badLines += 1;
      incompleteTail = true;
      continue;
    }
    incompleteTail = false;
    entries.push(parsed);
  }
  return { entries, badLines, incompleteTail };
}

function isExcludedSegment(segment) {
  return segment === "subagent-artifacts" || segment.startsWith("run-");
}

function isExcludedFile(file, root) {
  const rel = path.relative(root, file);
  const segments = rel.split(path.sep).filter(Boolean);
  // 文件名本身不按 run-* 剪；只剪目录段（子代理转录目录）。
  return segments.slice(0, -1).some(isExcludedSegment);
}

/**
 * 活跃分支：按 id/parentId 从最后一条带 id 的 entry 回溯到 root；v1 旧格式（无 id）退化为文件线性顺序。
 *
 * @param {any[]} entries
 * @returns {any[]} 从 root 到 leaf 的 entry 列表
 */
export function activeBranchEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const byId = new Map();
  let leaf = null;
  let hasAnyId = false;
  for (const entry of list) {
    // 会话头（type=session）的 id 是 sessionId，不是 entry 树节点，别混进 parentId 回溯。
    if (entry && entry.type !== "session" && typeof entry.id === "string" && entry.id) {
      hasAnyId = true;
      byId.set(entry.id, entry);
      leaf = entry;
    }
  }
  if (!hasAnyId || !leaf) return list.slice();
  const chain = [];
  const seen = new Set();
  let cur = leaf;
  while (cur) {
    if (seen.has(cur.id)) break;
    seen.add(cur.id);
    chain.push(cur);
    if (!cur.parentId) break;
    cur = byId.get(cur.parentId) ?? null;
  }
  chain.reverse();
  return chain;
}

function extractText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

function compactionAfter(branch, branchIndex) {
  let found = null;
  for (let i = branchIndex + 1; i < branch.length; i += 1) {
    const entry = branch[i];
    if (entry?.type === "compaction") found = entry;
  }
  if (!found) return null;
  return found.id ?? found.timestamp ?? null;
}

/**
 * 目标会话末尾是否有「明显不完整」信号（与选中哪条 pick 无关，只看活跃分支/文件尾部）。
 * 返回简单信号名列表，供扩展拼接提示；空数组表示尾部看起来正常。
 */
function sessionTailSignals(entries, branch) {
  const signals = [];
  const list = Array.isArray(entries) ? entries : [];
  const idEntries = list.filter(
    (entry) => entry && entry.type !== "session" && typeof entry.id === "string" && entry.id,
  );
  if (idEntries.length > 0 && branch.length > 0) {
    const indexById = new Map();
    idEntries.forEach((entry, index) => indexById.set(entry.id, index));
    const branchIds = new Set(branch.map((entry) => entry.id).filter((id) => typeof id === "string"));
    const offBranch = idEntries.some((entry) => !branchIds.has(entry.id));
    const positions = branch
      .map((entry) => indexById.get(entry.id))
      .filter((index) => typeof index === "number");
    let gap = false;
    for (let i = 1; i < positions.length; i += 1) {
      if (positions[i] !== positions[i - 1] + 1) {
        gap = true;
        break;
      }
    }
    const knownIds = new Set(idEntries.map((entry) => entry.id));
    const headerId = list[0]?.type === "session" && typeof list[0]?.id === "string" ? list[0].id : null;
    if (headerId) knownIds.add(headerId);
    const danglingParent = branch.some(
      (entry) =>
        typeof entry?.parentId === "string" && entry.parentId.length > 0 && !knownIds.has(entry.parentId),
    );
    if (gap || offBranch) signals.push("branchForkOrRollback");
    if (danglingParent) signals.push("branchBroken");
  }

  const tail = branch[branch.length - 1];
  if (tail?.type === "message" && tail.message?.role === "user") signals.push("unfinishedTail");
  let lastAssistantStop = null;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type === "message" && entry.message?.role === "assistant") {
      lastAssistantStop = typeof entry.message.stopReason === "string" ? entry.message.stopReason : null;
      break;
    }
  }
  if (lastAssistantStop && lastAssistantStop !== "stop" && lastAssistantStop !== "length") {
    signals.push(`tailStopReason=${lastAssistantStop}`);
  }
  return signals;
}

function makeWarnings({ truncatedStop, staleAfterCompaction, skippedTail, unknownStops, degradedStop }) {
  const warnings = [];
  if (degradedStop) warnings.push(`degraded:${degradedStop}`);
  if (truncatedStop) warnings.push("stopReason=length");
  if (staleAfterCompaction) warnings.push("staleAfterCompaction");
  if (skippedTail > 0) warnings.push(`skippedTail=${skippedTail}`);
  for (const reason of unknownStops) warnings.push(`unknownStopReason=${reason}`);
  return warnings;
}

/**
 * 在活跃分支上选最后一条（或 `--pick N` 倒数第 N 条）正式汇报。
 * 传入整份文件的 entries 即可（内部先算活跃分支）。
 *
 * @param {any[]} entries
 * @param {{pick?: number, strict?: boolean, allowDegraded?: boolean}} [opts]
 * @returns {Record<string, any>} ok=true 时带 text 等字段；ok=false 时带 reason
 */
export function selectLastReport(entries, opts = {}) {
  const pick = Number.isInteger(opts.pick) && opts.pick > 0 ? opts.pick : 1;
  const strict = opts.strict === true;
  const allowDegraded = opts.allowDegraded === true;
  const branch = activeBranchEntries(entries);
  const tailSignals = sessionTailSignals(entries, branch);

  const assistants = [];
  const unknownStops = new Set();
  branch.forEach((entry, branchIndex) => {
    if (entry?.type !== "message" || entry.message?.role !== "assistant") return;
    const message = entry.message;
    const stopReason = typeof message.stopReason === "string" ? message.stopReason : null;
    if (stopReason && !KNOWN_STOP_REASONS.has(stopReason)) unknownStops.add(stopReason);
    const text = extractText(message);
    const hasText = text.trim().length > 0;
    const isStop = stopReason === "stop";
    const isLength = stopReason === "length";
    const qualified = hasText && (isStop || (isLength && !strict));
    const degraded = hasText && !isStop && !(isLength && !strict);
    assistants.push({
      entry,
      branchIndex,
      ordinal: assistants.length + 1,
      message,
      stopReason,
      text,
      hasText,
      qualified,
      degraded,
    });
  });

  const qualifiedList = assistants.filter((a) => a.qualified);
  const degradedList = assistants.filter((a) => a.degraded);

  const finish = (selected, degradedMode) => {
    const skipped = assistants.filter((a) => a.branchIndex > selected.branchIndex);
    const skippedTail = skipped.length;
    const skippedStopReasons = skipped.map((a) => a.stopReason);
    const compactionAt = compactionAfter(branch, selected.branchIndex);
    const staleAfterCompaction = compactionAt !== null;
    const truncatedStop = selected.stopReason === "length";
    if (strict && staleAfterCompaction) {
      return {
        ok: false,
        reason: "stale_after_compaction",
        stopReason: selected.stopReason,
        compactionAt,
        staleAfterCompaction: true,
        skippedTail,
        skippedStopReasons,
        tailSignals,
        warnings: makeWarnings({
          truncatedStop,
          staleAfterCompaction: true,
          skippedTail,
          unknownStops,
          degradedStop: degradedMode ? selected.stopReason : null,
        }),
      };
    }
    const text = selected.text;
    return {
      ok: true,
      text,
      entryId: selected.entry.id ?? null,
      timestamp: selected.entry.timestamp ?? selected.message.timestamp ?? null,
      model: selected.message.model ?? null,
      provider: selected.message.provider ?? null,
      stopReason: selected.stopReason,
      turnIndex: selected.ordinal,
      textBytes: Buffer.byteLength(text, "utf8"),
      truncated: false,
      truncatedStop,
      staleAfterCompaction,
      compactionAt,
      skippedTail,
      skippedStopReasons,
      degraded: degradedMode,
      tailSignals,
      warnings: makeWarnings({
        truncatedStop,
        staleAfterCompaction,
        skippedTail,
        unknownStops,
        degradedStop: degradedMode ? selected.stopReason : null,
      }),
    };
  };

  if (qualifiedList.length >= pick) {
    return finish(qualifiedList[qualifiedList.length - pick], false);
  }

  if (allowDegraded && degradedList.length >= pick) {
    return finish(degradedList[degradedList.length - pick], true);
  }

  return {
    ok: false,
    reason: degradedList.length > 0 ? "only_degraded" : "no_report",
    candidates: degradedList.length,
    tailSignals,
    warnings: [],
  };
}

export function slugOf(dir) {
  const raw = String(dir ?? "");
  const trimmed = raw.replace(/^[/\\]+|[/\\]+$/g, "");
  const slugged = trimmed.replace(/[/\\:]/g, "-");
  return `--${slugged}--`;
}

function sessionsRoot(env = process.env) {
  return path.join(agentDir(env), "sessions");
}

function listSessionFilesRecursive(root) {
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 5) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!isExcludedSegment(entry.name)) walk(full, depth + 1);
      } else if (entry.isFile() && SESSION_FILE_RE.test(entry.name)) {
        files.push(full);
      }
    }
  };
  walk(root, 0);
  return files;
}

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return -Infinity;
  }
}

function samePath(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(String(a)) === path.resolve(String(b));
  }
}

function excludedSession({ file, sessionId, excludedIds, excludedFiles }) {
  if (excludedIds.has(sessionId)) return true;
  for (const f of excludedFiles) if (samePath(f, file)) return true;
  return false;
}

function latestInSlugDir(root, dir, excluded) {
  const slugDir = path.join(root, slugOf(dir));
  let entries;
  try {
    entries = fs.readdirSync(slugDir, { withFileTypes: true });
  } catch {
    return { file: null, sawExcluded: false };
  }
  let best = null;
  let bestMtime = -Infinity;
  let sawExcluded = false;
  for (const entry of entries) {
    if (!entry.isFile() || !SESSION_FILE_RE.test(entry.name)) continue;
    const full = path.join(slugDir, entry.name);
    if (isExcludedFile(full, root)) continue;
    if (excludedSession({ file: full, sessionId: sessionIdFromFile(full), ...excluded })) {
      sawExcluded = true;
      continue;
    }
    const mt = mtimeOf(full);
    if (mt > bestMtime || (mt === bestMtime && best && entry.name > path.basename(best))) {
      best = full;
      bestMtime = mt;
    }
  }
  return { file: best, sawExcluded };
}

function findGitTop(dir) {
  let cur = path.resolve(String(dir ?? ""));
  for (;;) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) return cur;
    } catch {
      // ignore
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function sessionIdFromFile(file) {
  const base = path.basename(file).replace(/\.gz$/i, "").replace(/\.jsonl$/i, "");
  const idx = base.lastIndexOf("_");
  return idx >= 0 ? base.slice(idx + 1) : base;
}

function searchBySessionId(root, query) {
  const hits = [];
  for (const file of listSessionFilesRecursive(root)) {
    const base = path.basename(file).replace(/\.gz$/i, "").replace(/\.jsonl$/i, "");
    const idPart = sessionIdFromFile(file);
    if (idPart === query || idPart.startsWith(query) || base === query || base.startsWith(query)) {
      hits.push(file);
    }
  }
  hits.sort();
  return hits;
}

function latestAcrossDirs(root, dirs, excluded) {
  let best = null;
  let bestMtime = -Infinity;
  let sawExcluded = false;
  const seenDirs = new Set();
  for (const dir of dirs) {
    if (!dir) continue;
    const key = path.resolve(dir);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    const candidate = latestInSlugDir(root, dir, excluded);
    if (candidate.sawExcluded) sawExcluded = true;
    if (!candidate.file) continue;
    const mt = mtimeOf(candidate.file);
    if (mt > bestMtime) {
      best = candidate.file;
      bestMtime = mt;
    }
  }
  return { file: best, sawExcluded };
}

function okFile(file) {
  return { ok: true, file, sessionId: sessionIdFromFile(file) };
}

/**
 * 解析要读的会话文件（只读磁盘，不启动 pi，不读 PI_SESSION_* 身份 env）。
 * 优先级：session 显式路径 > session id 前缀 > cwd（缺省 process.cwd() 与 git 顶层）最新。
 * 排除自身：`excludeSessionIds` / `excludeFiles` 命中的会话永不返回；只命中被排除会话时 reason="self_session"。
 *
 * @param {{session?: string, cwd?: string, env?: NodeJS.ProcessEnv, excludeSessionIds?: string[], excludeFiles?: string[]}} [opts]
 * @returns {{ok: true, file: string, sessionId: string} | {ok: false, reason: string, candidates?: string[]}}
 */
export function resolveSession(opts = {}) {
  const env = opts.env ?? process.env;
  const root = sessionsRoot(env);
  const excluded = {
    excludedIds: new Set(
      (Array.isArray(opts.excludeSessionIds) ? opts.excludeSessionIds : [])
        .map((x) => String(x ?? "").trim())
        .filter(Boolean),
    ),
    excludedFiles: (Array.isArray(opts.excludeFiles) ? opts.excludeFiles : [])
      .map((x) => String(x ?? "").trim())
      .filter(Boolean),
  };
  const session = typeof opts.session === "string" && opts.session.trim() ? opts.session.trim() : "";
  const baseCwd = opts.cwd ? path.resolve(expandHome(opts.cwd, env)) : process.cwd();

  if (session) {
    const expanded = /** @type {string} */ (expandHome(session, env));
    const explicitPath =
      /[\\/]/.test(session) || expanded.startsWith("~") || /\.jsonl(?:\.gz)?$/i.test(session);
    if (explicitPath) {
      const file = path.resolve(baseCwd, expanded);
      try {
        if (fs.statSync(file).isFile()) {
          if (excludedSession({ file, sessionId: sessionIdFromFile(file), ...excluded })) {
            return { ok: false, reason: "self_session" };
          }
          return okFile(file);
        }
      } catch {
        // fallthrough to not_found
      }
      return { ok: false, reason: "session_not_found" };
    }
    const allHits = searchBySessionId(root, session);
    const hits = allHits.filter(
      (file) => !excludedSession({ file, sessionId: sessionIdFromFile(file), ...excluded }),
    );
    if (hits.length === 1) return okFile(hits[0]);
    if (hits.length === 0) {
      return { ok: false, reason: allHits.length > 0 ? "self_session" : "session_not_found" };
    }
    return { ok: false, reason: "session_ambiguous", candidates: hits };
  }

  const cwd = opts.cwd ? baseCwd : process.cwd();
  const dirs = opts.cwd ? [baseCwd] : [cwd, findGitTop(cwd)];
  const latest = latestAcrossDirs(root, dirs, excluded);
  if (latest.file) return okFile(latest.file);
  return { ok: false, reason: latest.sawExcluded ? "self_session" : "session_not_found" };
}

/**
 * 按 UTF-8 字节边界截断正文（不切断多字节字符）。
 *
 * @param {string} text
 * @param {number} maxBytes 0 = 不限
 * @param {"head"|"tail"} [mode]
 * @returns {{text: string, truncated: boolean, dropped: number}}
 */
export function truncateUtf8(text, maxBytes, mode = "head") {
  const source = String(text ?? "");
  if (!maxBytes || maxBytes <= 0) return { text: source, truncated: false, dropped: 0 };
  const buf = Buffer.from(source, "utf8");
  if (buf.length <= maxBytes) return { text: source, truncated: false, dropped: 0 };
  if (mode === "tail") {
    let start = buf.length - maxBytes;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
    const kept = buf.subarray(start).toString("utf8");
    const dropped = start;
    return { text: `…[truncated ${dropped} bytes]\n${kept}`, truncated: true, dropped };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  const kept = buf.subarray(0, end).toString("utf8");
  const dropped = buf.length - end;
  return { text: `${kept}\n…[truncated ${dropped} bytes]`, truncated: true, dropped };
}

/**
 * 只读读一份会话文件（透明支持 `.jsonl.gz`）；首行必须是 `type: "session"` 头。
 * 读失败/解压失败/头非法都会 throw（扩展映射成 io_error）。
 *
 * @param {string} file
 * @returns {{entries: any[], badLines: number, incompleteTail: boolean}}
 */
export function readSessionEntries(file) {
  const raw = fs.readFileSync(file);
  const text = /\.gz$/i.test(file) ? zlib.gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  const parsed = parseEntries(text);
  if (parsed.entries.length === 0 || parsed.entries[0]?.type !== "session") {
    throw new Error(`invalid session header: ${file}`);
  }
  return parsed;
}
