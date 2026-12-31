/**
 * pi-last-report core —— 只读解析 pi 会话 JSONL，取「活跃分支上最后一条正式汇报」。
 *
 * 判据（见 README）：活跃分支上的 assistant message，`stopReason === "stop"` 且至少一个
 * 非空 `type: "text"` 块；`thinking`/`toolCall`/`toolResult`/compaction/branch_summary/custom
 * 一律不入正文。`stopReason === "length"` 默认收下并告警，`--strict` 下不合格。
 *
 * 通用 JSONL 只读原语（解析/分支/compaction/尾信号/截断/.gz/列表/布局）由零依赖
 * `pi-session-jsonl` 唯一实现；本模块只保留「最后一条正式汇报」的业务选择策略与
 * 自我排除/歧义/回退策略，并原样转出既有核心导出。
 *
 * 本模块只做纯读：不启动 pi、不写/锁/改会话文件、不碰 state、不发网络。
 */
import fs from "node:fs";
import path from "node:path";
import { agentDir, expandHome } from "pi-plugin-kit";
import {
  SESSION_FILE_RE,
  activeBranchEntries,
  compactionAfter,
  extractMessageText,
  listSessionFiles,
  parseEntries,
  readSessionEntries,
  sessionBucketName,
  sessionIdFromFile,
  sessionTailSignals,
  sessionsRoot as sessionsRootForAgentDir,
  truncateUtf8,
} from "pi-session-jsonl";

export { activeBranchEntries, parseEntries, readSessionEntries, truncateUtf8 };
export { sessionBucketName as slugOf };

export const LAST_REPORT_API_VERSION = 2;

const KNOWN_STOP_REASONS = new Set(["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"]);

function isExcludedSegment(segment) {
  return segment === "subagent-artifacts" || segment.startsWith("run-");
}

function isExcludedFile(file, root) {
  const rel = path.relative(root, file);
  const segments = rel.split(path.sep).filter(Boolean);
  // 文件名本身不按 run-* 剪；只剪目录段（子代理转录目录）。
  return segments.slice(0, -1).some(isExcludedSegment);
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
  let lastCompactionIndex = -1;
  branch.forEach((entry, branchIndex) => {
    if (entry?.type === "compaction") lastCompactionIndex = branchIndex;
    if (entry?.type !== "message" || entry.message?.role !== "assistant") return;
    const message = entry.message;
    const stopReason = typeof message.stopReason === "string" ? message.stopReason : null;
    if (stopReason && !KNOWN_STOP_REASONS.has(stopReason)) unknownStops.add(stopReason);
    const text = extractMessageText(message);
    const hasText = text.trim().length > 0;
    const isStop = stopReason === "stop";
    const isLength = stopReason === "length";
    const qualified = hasText && (isStop || (isLength && !strict));
    assistants.push({
      entry,
      branchIndex,
      ordinal: assistants.length + 1,
      message,
      stopReason,
      text,
      hasText,
      qualified,
    });
  });

  const qualifiedList = assistants.filter((a) => a.qualified);

  const finish = (selected, degradedMode) => {
    const skipped = assistants.filter((a) => a.branchIndex > selected.branchIndex);
    const skippedTail = skipped.length;
    const skippedStopReasons = skipped.map((a) => a.stopReason);
    // v1 线性记录可能连时间戳也没有；缺少标识不等于没有压缩。
    const staleAfterCompaction = lastCompactionIndex > selected.branchIndex;
    const compactionAt = staleAfterCompaction ? compactionAfter(branch, selected.branchIndex) : null;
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

  // 有正式候选时 pick 只在其中计数，越界不是「只有降级正文」。
  if (qualifiedList.length) {
    if (pick > qualifiedList.length) {
      return { ok: false, reason: "no_report", candidates: qualifiedList.length, tailSignals, warnings: [] };
    }
    return finish(qualifiedList[qualifiedList.length - pick], false);
  }

  // strict 拒绝的 length 仍计入 only_degraded 诊断，但不能参与降级选取。
  const degradedList = assistants.filter((a) => a.hasText);
  if (allowDegraded) {
    const eligible = degradedList.filter((a) => a.stopReason !== "length");
    if (eligible.length >= pick) return finish(eligible[eligible.length - pick], true);
  }

  return {
    ok: false,
    reason: degradedList.length > 0 ? "only_degraded" : "no_report",
    candidates: degradedList.length,
    tailSignals,
    warnings: [],
  };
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
  const slugDir = path.join(root, sessionBucketName(dir));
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

function searchBySessionId(root, query) {
  const hits = [];
  const files = listSessionFiles(root, {
    includeGz: true,
    excludedDirPrefixes: ["run-"],
    maxDepth: 5,
  });
  for (const file of files) {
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
  const root = sessionsRootForAgentDir(agentDir(env));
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
