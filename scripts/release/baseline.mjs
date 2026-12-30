// scripts/release/baseline.mjs — A1：公开基线的本地导入、读取、导出与显式刷新（仅候选差异）
//
// 设计报告 §3.1 / §5 口径：
//   1. 公开基线（baseline）是持久记录，归 A0 的 records.mjs 格式约束（kind="baseline"）。
//      只允许显式导入，或按「已确认的逐包回执」推进；观察到的远端/本地差异只报候选，
//      本模块的 refresh 永不写盘、永不自动改写已核实基线。
//   2. 持久 vs 缓存：基线文件放项目专属持久目录（baselinePaths().baselineFile），
//      候选摘要/元数据观察等可重建材料放缓存目录（candidateCacheFile）。
//      删掉缓存不丢基线；基线丢失时状态为 blocked/baseline-missing，
//      绝不把任何包推断成「首次发布（first-release）」。
//   3. 四个面分开看，互不推断：
//        source（源码提交/版本）、disk（磁盘实装，由 check-installed-versions 负责）、
//        candidate（候选摘要，例如本地重打产物或注入观察）、receipt（公开回执）。
//      任何一面都不能推断运行时已加载版本：RUNTIME_UNKNOWN 恒为 unknown/loaded=null。
//   4. 纯本地：本模块只依赖 node:fs / node:path / node:crypto 与 ./records.mjs；
//      零网络、零子进程、不读 npm/Verdaccio/凭据、不需要 node_modules。
//      元数据观察由调用方以参数注入（observations），默认不发起任何外部请求。
//   5. 可辨状态（对应验收）：
//        - 无标签但有已核实摘要 → status="consistent"（reasons 含 verified-digest-match / source-commit-unknown）
//        - 元数据超时           → status="pending-verification"（reasons 含 metadata-timeout，action=retry-later）
//        - 未知提交             → commitStatus="unknown"（不阻塞摘要一致判定，但单独可见）
//        - 同号异摘要           → status="conflict"（reasons 含 same-version-different-digest，action=stop-conflict）
//        - 基线丢失             → status="blocked"（reasons 含 baseline-missing，firstReleaseInferred=false）
//        - 缓存缺失             → status="candidate-missing"（基线仍在，不丢）

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  FORMAT_VERSION,
  RECORD_FORMAT,
  RECORD_STORAGE,
  RecordError,
  packagesFromEntries,
  parseRecord,
  serializeRecord,
  validateRecord,
} from "./records.mjs";

export const BASELINE_KIND = "baseline";
export const BASELINE_REFRESH_KIND = "baseline-refresh-candidate";
export const BASELINE_REFRESH_SCHEMA_VERSION = 1;

// 基线的持久性直接引用 A0 契约（durable=true, clearing=forbidden）。
export const BASELINE_STORAGE = RECORD_STORAGE.baseline;

// 不得据磁盘/摘要/回执推断运行时；三个面都只能给出 unknown。
export const RUNTIME_UNKNOWN = Object.freeze({
  status: "unknown",
  loaded: null,
  note: "未探测运行时加载版本；源码、磁盘实装、候选摘要与回执都不能推断已加载",
});

export const REFRESH_STATUSES = Object.freeze([
  "consistent",
  "pending-verification",
  "conflict",
  "candidate-advance",
  "candidate-missing",
  "blocked",
]);

export class BaselineError extends Error {
  constructor(code, message, details = {}) {
    super(`${code}: ${message}`);
    this.name = "BaselineError";
    this.code = code;
    this.details = details;
  }
}

// ───────────────────────────── 项目专属目录布局 ─────────────────────────────

// 按项目根定位（不写死用户路径）：持久基线放 baseline/，可重建候选摘要放 cache/。
export function baselinePaths(projectRoot) {
  if (typeof projectRoot !== "string" || projectRoot.trim() === "") {
    throw new BaselineError("INVALID_PROJECT_ROOT", "projectRoot 必须是非空路径");
  }
  const root = path.resolve(projectRoot);
  const durableDir = path.join(root, ".pi-release", "baseline");
  const cacheDir = path.join(root, ".pi-release", "cache");
  return {
    root,
    durableDir,
    cacheDir,
    baselineFile: path.join(durableDir, "baseline.json"),
    candidateCacheFile: path.join(cacheDir, "candidates.json"),
  };
}

// ───────────────────────────── 本地导入 / 读取 / 导出 ─────────────────────────────

function toIso(value, label) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new BaselineError("INVALID_TIMESTAMP", `${label} 不是合法时间：${JSON.stringify(value)}`);
  }
  return date.toISOString();
}

function normalizeImportedEntry(entry, nowIso) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new BaselineError("INVALID_PACKAGE_ENTRY", "基线包条目必须是对象");
  }
  const copy = { ...entry };
  if (copy.name === undefined) {
    throw new BaselineError("INVALID_PACKAGE_ENTRY", "基线包条目必须给出 npm 包名 name");
  }
  if (copy.sourceCommit === undefined) copy.sourceCommit = "unknown";
  if (copy.tag === undefined) copy.tag = "latest";
  if (copy.verifiedAt === undefined) copy.verifiedAt = nowIso;
  return copy;
}

/**
 * 本地导入基线。
 * 输入三种形态：
 *   - 已有 baseline 记录（对象或 JSON 字符串）→ 走 A0 契约校验；
 *   - 条目数组 / { packages: [...] } → 显式导入（缺省 sourceCommit=unknown、tag=latest、verifiedAt=now）；
 *   - 其他一律拒绝。
 * 返回校验后的基线记录（不写盘）。
 */
export function importBaseline(input, options = {}) {
  const nowIso = toIso(options.now ?? new Date(), "now");
  let raw = input;
  if (typeof input === "string") {
    raw = parseRecord(input, { expectedKind: BASELINE_KIND });
  }
  let record;
  if (Array.isArray(raw)) {
    record = {
      format: RECORD_FORMAT,
      formatVersion: FORMAT_VERSION,
      kind: BASELINE_KIND,
      baselineId: options.baselineId ?? `baseline-${nowIso.replace(/[-:.TZ]/g, "").slice(0, 14)}`,
      createdAt: options.createdAt ?? nowIso,
      packages: packagesFromEntries(raw.map((entry) => normalizeImportedEntry(entry, nowIso))),
      ...(options.notes !== undefined ? { notes: options.notes } : {}),
    };
  } else if (raw && typeof raw === "object" && !Array.isArray(raw.packages) && Array.isArray(raw.entries)) {
    record = {
      format: RECORD_FORMAT,
      formatVersion: FORMAT_VERSION,
      kind: BASELINE_KIND,
      baselineId: options.baselineId ?? `baseline-${nowIso.replace(/[-:.TZ]/g, "").slice(0, 14)}`,
      createdAt: options.createdAt ?? nowIso,
      packages: packagesFromEntries(raw.entries.map((entry) => normalizeImportedEntry(entry, nowIso))),
      ...(options.notes !== undefined ? { notes: options.notes } : {}),
    };
  } else if (raw && typeof raw === "object" && Array.isArray(raw.packages)) {
    record = {
      format: RECORD_FORMAT,
      formatVersion: FORMAT_VERSION,
      kind: BASELINE_KIND,
      baselineId: options.baselineId ?? `baseline-${nowIso.replace(/[-:.TZ]/g, "").slice(0, 14)}`,
      createdAt: options.createdAt ?? nowIso,
      packages: packagesFromEntries(raw.packages.map((entry) => normalizeImportedEntry(entry, nowIso))),
      ...(options.notes !== undefined ? { notes: options.notes } : {}),
    };
  } else if (raw && typeof raw === "object" && raw.kind === BASELINE_KIND) {
    record = raw;
  } else {
    throw new BaselineError(
      "INVALID_BASELINE_INPUT",
      "导入输入必须是 baseline 记录、包条目数组或 { packages: [...] }",
    );
  }
  return validateRecord(record, { expectedKind: BASELINE_KIND });
}

/**
 * 读取持久基线文件。文件不存在时：required=true（默认）抛 BASELINE_MISSING，
 * required=false 返回 null（供只读体检标注「基线缺失」，绝不推断首次发布）。
 */
export function readBaseline(file, { required = true } = {}) {
  if (typeof file !== "string" || file.trim() === "") {
    throw new BaselineError("INVALID_BASELINE_PATH", "基线文件路径不能为空");
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      if (!required) return null;
      throw new BaselineError("BASELINE_MISSING", `基线文件不存在：${file}`, { file });
    }
    throw new BaselineError("BASELINE_READ_FAILED", `无法读取基线文件 ${file}：${error.message}`, { file });
  }
  return parseRecord(text, { expectedKind: BASELINE_KIND });
}

/**
 * 导出基线到文件（原子写：同目录临时文件 + rename）。
 * 只有显式调用本函数才会落盘；refreshBaseline 不调用它。
 */
export function exportBaseline(baseline, file) {
  const validated = validateRecord(baseline, { expectedKind: BASELINE_KIND });
  const text = serializeRecord(validated, { expectedKind: BASELINE_KIND });
  const dir = path.dirname(path.resolve(file));
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  const bytes = Buffer.byteLength(text, "utf8");
  const sha256 = createHash("sha256").update(text).digest("hex");
  return { file, bytes, sha256 };
}

// ───────────────────────────── 候选摘要缓存（可重建、可清） ─────────────────────────────

/**
 * 读取候选摘要缓存（非持久、可重建）。不接受凭据/配置字段，只保留包名→version/sri/sourceCommit。
 * 返回 { file, missing, packages, error }；缓存缺失或损坏都不影响持久基线。
 */
export function readCandidateCache(file) {
  if (typeof file !== "string" || file.trim() === "") {
    throw new BaselineError("INVALID_CACHE_PATH", "候选缓存路径不能为空");
  }
  if (!fs.existsSync(file)) return { file, missing: true, packages: {}, error: null };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { file, missing: false, packages: {}, error: `候选缓存不是合法 JSON：${error.message}` };
  }
  const raw = data && typeof data === "object" && data.packages && typeof data.packages === "object" ? data.packages : data;
  const packages = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      if (!value || typeof value !== "object") continue;
      const entry = {};
      if (typeof value.version === "string") entry.version = value.version;
      if (typeof value.sri === "string") entry.sri = value.sri;
      if (typeof value.sourceCommit === "string") entry.sourceCommit = value.sourceCommit;
      packages[name] = entry;
    }
  }
  return { file, missing: false, packages, error: null };
}

export function writeCandidateCache(candidates, file, { now = new Date() } = {}) {
  const packages = {};
  for (const [name, value] of Object.entries(candidates || {})) {
    if (!value || typeof value !== "object") continue;
    const entry = {};
    if (typeof value.version === "string") entry.version = value.version;
    if (typeof value.sri === "string") entry.sri = value.sri;
    if (typeof value.sourceCommit === "string") entry.sourceCommit = value.sourceCommit;
    packages[name] = entry;
  }
  const dir = path.dirname(path.resolve(file));
  fs.mkdirSync(dir, { recursive: true });
  const payload = { cacheFormat: "pi-release-candidate-cache", cacheVersion: 1, rebuildable: true, generatedAt: toIso(now, "now"), packages };
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
  return { file, packages: Object.keys(packages).length };
}

// ───────────────────────────── 显式刷新：只给候选差异，不写基线 ─────────────────────────────

function normalizeCandidates(input) {
  if (!input) return {};
  const raw = input.packages && typeof input.packages === "object" ? input.packages : input;
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [name, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object") continue;
    const entry = {};
    for (const key of ["version", "sri", "sourceCommit", "tag", "registry"]) {
      if (typeof value[key] === "string" && value[key] !== "") entry[key] = value[key];
    }
    out[name] = entry;
  }
  return out;
}

function normalizeObservations(input) {
  if (!input) return {};
  const out = {};
  if (!input || typeof input !== "object") return out;
  for (const [name, value] of Object.entries(input)) {
    if (!value || typeof value !== "object") continue;
    const status = value.status ?? "ok";
    out[name] = {
      status,
      version: typeof value.version === "string" ? value.version : null,
      sri: typeof value.sri === "string" ? value.sri : null,
      sourceCommit: typeof value.sourceCommit === "string" ? value.sourceCommit : null,
      error: typeof value.error === "string" ? value.error : null,
    };
  }
  return out;
}

function emptyStatusCounts() {
  return Object.fromEntries(REFRESH_STATUSES.map((status) => [status, 0]));
}

function evaluatePackageAgainstBaseline({ name, base, candidate, observation, baselineMissing }) {
  const reasons = [];
  const baseFaces = base
    ? {
        version: base.version,
        sri: base.sri,
        tag: base.tag,
        registry: base.registry,
        sourceCommit: base.sourceCommit,
        verifiedAt: base.verifiedAt,
      }
    : null;
  const result = {
    name,
    baseline: baseFaces,
    candidate: null,
    metadata: { status: observation ? observation.status : "not-requested", error: observation?.error ?? null },
    digestRelation: "unknown",
    commitStatus: "not-compared",
    status: "blocked",
    reasons,
    action: "blocked",
    confirmable: false,
    firstReleaseInferred: false,
    runtime: RUNTIME_UNKNOWN,
  };

  if (baselineMissing) {
    reasons.push("baseline-missing");
    result.digestRelation = "unknown";
    return result;
  }
  if (!base) {
    reasons.push("baseline-package-missing");
    result.digestRelation = "not-in-baseline";
    return result;
  }

  // 元数据观察（由调用方显式注入；本模块不发起外部请求）。
  const obsStatus = observation ? observation.status : "not-requested";
  if (obsStatus === "timeout") {
    result.status = "pending-verification";
    result.action = "retry-later";
    reasons.push("metadata-timeout");
    result.digestRelation = "not-verified";
    return result;
  }
  if (obsStatus === "error") {
    result.status = "pending-verification";
    result.action = "retry-later";
    reasons.push("metadata-error");
    result.digestRelation = "not-verified";
    return result;
  }
  if (obsStatus === "not-found") {
    reasons.push("metadata-not-found");
    reasons.push("explicit-registration-required");
    result.digestRelation = "not-verified";
    return result;
  }

  // 候选摘要：优先本地候选；否则可用显式注入的 ok 元数据观察（含 version/sri）。
  let cand = null;
  let candidateOrigin = null;
  if (candidate && (candidate.version || candidate.sri)) {
    cand = candidate;
    candidateOrigin = "local-candidate-digest";
  } else if (observation && obsStatus === "ok" && (observation.version || observation.sri)) {
    cand = { version: observation.version || undefined, sri: observation.sri || undefined, sourceCommit: observation.sourceCommit || undefined };
    candidateOrigin = "metadata-observation";
  }
  if (!cand) {
    result.status = "candidate-missing";
    result.digestRelation = "candidate-missing";
    result.action = "blocked";
    reasons.push("candidate-not-prepared");
    return result;
  }
  result.candidate = {
    version: cand.version ?? null,
    sri: cand.sri ?? null,
    sourceCommit: cand.sourceCommit ?? "unknown",
    origin: candidateOrigin,
  };

  // 提交可知性（与摘要判定正交：无标签/未知提交不阻塞「已核实摘要一致」判定，但必须单独可见）。
  const candCommit = cand.sourceCommit ?? "unknown";
  if (base.sourceCommit === "unknown" || candCommit === "unknown") {
    result.commitStatus = "unknown";
  } else if (base.sourceCommit === candCommit) {
    result.commitStatus = "known";
  } else {
    result.commitStatus = "different";
  }

  if (!cand.version) {
    result.status = "pending-verification";
    result.action = "retry-later";
    result.digestRelation = "not-verified";
    reasons.push("candidate-version-missing");
    return result;
  }

  if (cand.version === base.version) {
    if (cand.sri && cand.sri === base.sri) {
      result.status = "consistent";
      result.action = "no-change";
      result.digestRelation = "match";
      result.confirmable = false;
      reasons.push("verified-digest-match");
      if (result.commitStatus === "unknown") reasons.push("source-commit-unknown");
      else if (result.commitStatus === "different") reasons.push("source-commit-differs");
    } else if (cand.sri) {
      result.status = "conflict";
      result.action = "stop-conflict";
      result.digestRelation = "same-version-different-digest";
      reasons.push("same-version-different-digest");
    } else {
      result.status = "pending-verification";
      result.action = "retry-later";
      result.digestRelation = "not-verified";
      reasons.push("candidate-digest-missing");
      if (result.commitStatus === "unknown") reasons.push("source-commit-unknown");
    }
    return result;
  }

  // 版本不同：只给候选差异（不自动改写，也不自动判发布）。
  result.status = "candidate-advance";
  result.action = "needs-confirmation";
  result.confirmable = true;
  result.digestRelation = "version-advance";
  reasons.push("version-differs");
  if (cand.sri && cand.sri !== base.sri) reasons.push("digest-differs");
  if (result.commitStatus === "unknown") reasons.push("source-commit-unknown");
  else if (result.commitStatus === "different") reasons.push("source-commit-differs");
  return result;
}

/**
 * 显式刷新：对照已核实基线与候选/观察，只返回候选差异报告。
 * 永不写盘、永不修改传入的 baseline（返回 writes=false，firstReleaseInferred=false）。
 * 基线为 null/undefined 或 baselineMissing=true 时，所有包为 blocked/baseline-missing，
 * 绝不把缺失基线推断成「全量首发」。
 */
export function refreshBaseline({
  baseline = null,
  baselineMissing = false,
  candidates = {},
  observations = {},
  now = new Date(),
} = {}) {
  const generatedAt = toIso(now, "now");
  const validatedBaseline = baseline ? validateRecord(baseline, { expectedKind: BASELINE_KIND }) : null;
  const missing = baselineMissing || !validatedBaseline;
  const candidateMap = normalizeCandidates(candidates);
  const observationMap = normalizeObservations(observations);
  const names = new Set([
    ...(validatedBaseline ? Object.keys(validatedBaseline.packages) : []),
    ...Object.keys(candidateMap),
    ...Object.keys(observationMap),
  ]);
  const packages = {};
  const summary = { total: 0, ...emptyStatusCounts() };
  for (const name of [...names].sort()) {
    const base = validatedBaseline?.packages?.[name] ?? null;
    const result = evaluatePackageAgainstBaseline({
      name,
      base,
      candidate: candidateMap[name] ?? null,
      observation: observationMap[name] ?? null,
      baselineMissing: missing,
    });
    packages[name] = result;
    summary.total += 1;
    summary[result.status] = (summary[result.status] || 0) + 1;
  }
  return {
    format: "pi-release-refresh",
    schemaVersion: BASELINE_REFRESH_SCHEMA_VERSION,
    kind: BASELINE_REFRESH_KIND,
    generatedAt,
    baselineId: validatedBaseline?.baselineId ?? null,
    baselineMissing: missing,
    writes: false,
    firstReleaseInferred: false,
    packages,
    summary,
  };
}

// ───────────────────────────── 仅按已确认回执推进基线 ─────────────────────────────

/**
 * 用公开回执推进基线：只采纳 result="confirmed" 且与基线不冲突的逐包条目，
 * 同号异摘要记为 conflict 并跳过（不覆盖已核实摘要）；未确认/待核实/冲突回执一律跳过。
 * 返回新基线对象（不写盘，由调用方显式 exportBaseline）。
 */
export function advanceBaselineFromReceipt(baseline, receipt, { now = new Date(), baselineId } = {}) {
  const validatedBaseline = validateRecord(baseline, { expectedKind: BASELINE_KIND });
  const validatedReceipt = validateRecord(receipt, { expectedKind: "receipt" });
  const nowIso = toIso(now, "now");
  const packages = structuredClone(validatedBaseline.packages);
  const advanced = [];
  const skipped = [];
  const conflicts = [];

  for (const [name, entry] of Object.entries(validatedReceipt.packages)) {
    if (entry.result !== "confirmed") {
      skipped.push({ name, reason: `receipt-${entry.result}` });
      continue;
    }
    const existing = packages[name];
    if (
      existing &&
      existing.version === entry.version &&
      existing.sri === entry.sri &&
      existing.registry === entry.registry &&
      existing.tag === entry.tag
    ) {
      skipped.push({ name, reason: "already-current" });
      continue;
    }
    if (existing && existing.version === entry.version && existing.sri !== entry.sri) {
      const conflict = { name, reason: "same-version-different-digest", baselineSri: existing.sri, receiptSri: entry.sri };
      conflicts.push(conflict);
      skipped.push({ name, reason: "same-version-different-digest" });
      continue;
    }
    packages[name] = {
      name,
      version: entry.version,
      sri: entry.sri,
      registry: entry.registry,
      tag: entry.tag,
      sourceCommit: existing?.sourceCommit ?? "unknown",
      verifiedAt: entry.verifiedAt,
      notes: `advanced from confirmed receipt ${validatedReceipt.receiptId} (batch ${validatedReceipt.batchId})`,
    };
    advanced.push({ name, from: existing ? `${existing.version}` : null, to: entry.version });
  }

  const nextId =
    baselineId ??
    `${validatedBaseline.baselineId}:${validatedReceipt.receiptId}`.slice(0, 128);
  const nextBaseline = validateRecord(
    {
      format: RECORD_FORMAT,
      formatVersion: FORMAT_VERSION,
      kind: BASELINE_KIND,
      baselineId: nextId,
      createdAt: nowIso,
      packages,
    },
    { expectedKind: BASELINE_KIND },
  );
  return { baseline: nextBaseline, advanced, skipped, conflicts, writes: false };
}

export { RecordError };
