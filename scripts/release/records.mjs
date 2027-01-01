// scripts/release/records.mjs — A0：发布解耦五份数据契约（baseline / snapshot / pending / batch / receipt）
//
// 契约要点（对应设计报告 §1、§3.1）：
//   1. 所有记录顶层固定 `format: "pi-release-record"`、`formatVersion: 1`、`kind`。
//      未知 format / formatVersion / kind / 未知字段 / 缺字段一律拒绝（抛 RecordError，带稳定 code）。
//   2. 包以 npm 名识别并作为 packages 对象的键（不按工作区目录名猜测）。键必须是合法 npm 包名；
//      同包重复或键值与条目 name 不一致视为同包冲突，拒绝。
//   3. 摘要（SRI）规则：每个产物摘要必须是完整 sha512/sha256 SRI（严谨 base64 与长度校验），
//      缺失或格式错误一律拒绝。批次封存另有 sealDigest（对批次关键字段做规范化 JSON 后 sha512）。
//   4. 产物路径规则：snapshot 的 `artifact` 相对快照目录，必须是 POSIX 相对路径、不得绝对、
//      不得含 `..` 逃出快照目录，必须是 `.tgz`。工作区 `path` 同样不得逃出仓根。
//   5. 引用规则：snapshot/pending 的 `baselineId`、batch 的 `snapshotId`、receipt 的 `batchId`
//      必须在同一记录集合内可解析；batch 只能引用非 dirty 且提交一致的快照，包版本/SRI 必须与快照一致；
//      receipt（非 conflict 结果）必须与所属 batch 的版本/SRI/registry/tag 完全一致。
//   6. 存储边界：baseline / receipt / batch 是持久记录（清缓存不得丢）；snapshot / pending 可重建，
//      属于可清缓存。见 RECORD_STORAGE。
//   7. 依赖注入约定：本模块只依赖 node:crypto 与 node:path，纯逻辑、零网络、零子进程、
//      不读 npm/Verdaccio/凭据、不要求 node_modules。调用方通过参数传入时钟、ID、目录与夹具；
//      测试夹具由调用方注入目录（见 tests/release/records.test.mjs 的 loadFixture），
//      无需预装 Verdaccio 即可跑纯逻辑单测。后续 A1/B1/B2 复用同一批样本：
//      tests/release/fixtures/records/*.valid.json。

import { createHash } from "node:crypto";
import path from "node:path";

export const RECORD_FORMAT = "pi-release-record";
export const FORMAT_VERSION = 1;
export const RECORD_KINDS = Object.freeze(["baseline", "snapshot", "pending", "batch", "receipt"]);

export const PENDING_STATUSES = Object.freeze(["unchanged", "pending", "deferred", "blocked"]);
export const RECEIPT_RESULTS = Object.freeze([
  "awaiting-approval",
  "confirmed",
  "pending-verification",
  "conflict",
]);

// 持久记录 vs 可重建缓存（报告 §3.1 / §4.1）。
// durable=true 的记录保存在项目专属持久目录，清缓存不得丢失；durable=false 的记录可由固定输入重建。
export const RECORD_STORAGE = Object.freeze({
  baseline: Object.freeze({
    durable: true,
    rebuildable: false,
    clearing: "forbidden",
    purpose: "已核实的公开版本基线；只能经显式导入与已确认回执推进",
  }),
  receipt: Object.freeze({
    durable: true,
    rebuildable: false,
    clearing: "forbidden",
    purpose: "逐包发布回执；中断续跑与恢复的依据",
  }),
  batch: Object.freeze({
    durable: true,
    rebuildable: false,
    clearing: "forbidden",
    purpose: "冻结批次与验收证据；关键输入变化须生成新批次并重验",
  }),
  snapshot: Object.freeze({
    durable: false,
    rebuildable: true,
    clearing: "safe",
    purpose: "从固定提交构建的开发快照；可按提交与工具链重建",
  }),
  pending: Object.freeze({
    durable: false,
    rebuildable: true,
    clearing: "safe",
    purpose: "随输入重算的待发报告；不作为已发凭证",
  }),
});

function storageFor(kind) {
  if (!RECORD_KINDS.includes(kind)) throw new RecordError("UNKNOWN_RECORD_KIND", `未知记录类型 ${JSON.stringify(kind)}`);
  return RECORD_STORAGE[kind];
}

export function isDurableRecord(kind) {
  return storageFor(kind).durable;
}

export function isRebuildableRecord(kind) {
  return storageFor(kind).rebuildable;
}

export class RecordError extends Error {
  constructor(code, message, details = {}) {
    super(`${code}: ${message}`);
    this.name = "RecordError";
    this.code = code;
    this.details = details;
  }
}

const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const RECORD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const TAG_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;
const SRI_BYTES = { sha256: 32, sha512: 64 };

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new RecordError("INVALID_FIELD", `${label} 必须是对象`);
  }
}

function assertKnownKeys(obj, allowed, label) {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new RecordError("UNKNOWN_FIELD", `${label} 含未知字段 ${JSON.stringify(key)}`);
    }
  }
}

function requireKeys(obj, keys, label) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
      throw new RecordError("MISSING_FIELD", `${label} 缺少字段 ${JSON.stringify(key)}`);
    }
  }
}

function assertString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RecordError("INVALID_FIELD", `${label} 必须是非空字符串`);
  }
  return value;
}

function assertNotes(value, label) {
  if (value !== undefined && typeof value !== "string") {
    throw new RecordError("INVALID_FIELD", `${label} 必须是字符串`);
  }
}

export function assertNpmPackageName(name, label = "包名") {
  if (typeof name !== "string" || name.length === 0 || name.length > 214 || !NPM_NAME_RE.test(name)) {
    throw new RecordError(
      "INVALID_PACKAGE_NAME",
      `${label} ${JSON.stringify(name)} 不是合法 npm 包名（不得用工作区目录名代替）`,
    );
  }
  return name;
}

function assertVersion(value, label) {
  const match = typeof value === "string" && SEMVER_RE.exec(value);
  if (!match || match[1]?.split(".").some(part => /^0\d+$/.test(part))) {
    throw new RecordError("INVALID_FIELD", `${label} 必须是合法 semver 版本，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

function assertCommit(value, label) {
  if (typeof value !== "string" || !COMMIT_RE.test(value)) {
    throw new RecordError("INVALID_FIELD", `${label} 必须是 7-40 位小写十六进制提交，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

function assertRecordId(value, label) {
  if (typeof value !== "string" || !RECORD_ID_RE.test(value)) {
    throw new RecordError("INVALID_FIELD", `${label} 必须是合法记录 ID，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

function assertTimestamp(value, label) {
  if (typeof value !== "string" || !TIMESTAMP_RE.test(value) || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new RecordError("INVALID_FIELD", `${label} 必须是 ISO-8601 UTC 时间戳，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

function assertTag(value, label) {
  if (typeof value !== "string" || !TAG_RE.test(value)) {
    throw new RecordError("INVALID_FIELD", `${label} 必须是合法 dist-tag，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

function assertRegistry(value, label) {
  if (typeof value !== "string" || value.trim() !== value || value.trim() === "") {
    throw new RecordError("INVALID_FIELD", `${label} 必须是非空 registry URL`);
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new RecordError("INVALID_FIELD", `${label} 不是合法 URL：${JSON.stringify(value)}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new RecordError("INVALID_FIELD", `${label} 只允许 http/https registry`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new RecordError("INVALID_FIELD", `${label} 不得内嵌凭据`);
  }
  if (url.search !== "" || url.hash !== "") {
    throw new RecordError("INVALID_FIELD", `${label} 不得带查询串或片段`);
  }
  return value;
}

// 摘要规则：缺失 → MISSING_DIGEST；格式或长度不对 → INVALID_SRI。
export function assertSri(value, label = "sri") {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    throw new RecordError("MISSING_DIGEST", `${label} 缺失摘要`);
  }
  if (typeof value !== "string") {
    throw new RecordError("INVALID_SRI", `${label} 必须是 SRI 字符串`);
  }
  const match = /^(sha256|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) {
    throw new RecordError("INVALID_SRI", `${label} 不是受支持的 SRI 摘要`);
  }
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length !== SRI_BYTES[match[1]] || bytes.toString("base64") !== match[2]) {
    throw new RecordError("INVALID_SRI", `${label} 摘要长度或 base64 编码不合法`);
  }
  return value;
}

function assertDependencyRange(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RecordError("INVALID_FIELD", `${label} 必须是非空依赖范围`);
  }
  if (/^(file|link|portal):/i.test(value.trim())) {
    throw new RecordError("INVALID_FIELD", `${label} 不得指向本地路径依赖 ${JSON.stringify(value)}`);
  }
  return value;
}

function assertDependencyMap(value, label) {
  assertPlainObject(value, label);
  for (const [dep, range] of Object.entries(value)) {
    assertNpmPackageName(dep, `${label} 键`);
    assertDependencyRange(range, `${label}["${dep}"]`);
  }
}

// 产物路径规则：相对快照目录；绝对路径、反斜杠、`..` 逃出目录一律 ARTIFACT_PATH_ESCAPE。
export function assertArtifactPath(artifactPath, label = "artifact") {
  if (typeof artifactPath !== "string" || artifactPath.trim() === "") {
    throw new RecordError("INVALID_ARTIFACT_PATH", `${label} 不能为空`);
  }
  if (artifactPath.includes("\0")) {
    throw new RecordError("INVALID_ARTIFACT_PATH", `${label} 不得含空字节`);
  }
  if (artifactPath.includes("\\")) {
    throw new RecordError("ARTIFACT_PATH_ESCAPE", `${label} 必须是 POSIX 相对路径，不得含反斜杠`);
  }
  if (path.posix.isAbsolute(artifactPath) || /^[A-Za-z]:/.test(artifactPath)) {
    throw new RecordError("ARTIFACT_PATH_ESCAPE", `${label} 不得是绝对路径`);
  }
  const normalized = path.posix.normalize(artifactPath);
  if (artifactPath.split("/").some(part => !part || part === "." || part === "..")) {
    throw new RecordError("ARTIFACT_PATH_ESCAPE", `${label} 必须是快照内的规范相对路径：${JSON.stringify(artifactPath)}`);
  }
  if (!normalized.endsWith(".tgz") || path.posix.basename(normalized) === ".tgz") {
    throw new RecordError("INVALID_ARTIFACT_PATH", `${label} 必须是快照目录内的 .tgz 文件，收到 ${JSON.stringify(artifactPath)}`);
  }
  return normalized;
}

export function assertRelativeRepoPath(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RecordError("INVALID_FIELD", `${label} 必须是非空相对路径`);
  }
  if (value.includes("\0")) {
    throw new RecordError("INVALID_FIELD", `${label} 不得含空字节`);
  }
  if (value.includes("\\")) {
    throw new RecordError("PATH_ESCAPE", `${label} 必须是 POSIX 相对路径，不得含反斜杠`);
  }
  if (path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw new RecordError("PATH_ESCAPE", `${label} 不得是绝对路径`);
  }
  if (value.split("/").some(part => !part || part === "." || part === "..")) {
    throw new RecordError("PATH_ESCAPE", `${label} 必须是仓内的规范相对路径：${JSON.stringify(value)}`);
  }
  return value;
}

function validatePackageNameKeyAndEntry(name, entry, label) {
  assertNpmPackageName(name, `${label} 包名键`);
  assertPlainObject(entry, `${label}["${name}"]`);
  if (entry.name !== undefined && entry.name !== name) {
    throw new RecordError(
      "PACKAGE_KEY_MISMATCH",
      `${label} 包名键 ${JSON.stringify(name)} 与条目 name ${JSON.stringify(entry.name)} 冲突`,
    );
  }
}

function validateBaseline(record) {
  assertKnownKeys(record, ["format", "formatVersion", "kind", "baselineId", "createdAt", "packages", "notes"], "baseline");
  requireKeys(record, ["baselineId", "createdAt", "packages"], "baseline");
  assertRecordId(record.baselineId, "baseline.baselineId");
  assertTimestamp(record.createdAt, "baseline.createdAt");
  assertNotes(record.notes, "baseline.notes");
  assertPlainObject(record.packages, "baseline.packages");
  for (const [name, entry] of Object.entries(record.packages)) {
    const label = `baseline.packages["${name}"]`;
    validatePackageNameKeyAndEntry(name, entry, "baseline.packages");
    assertKnownKeys(entry, ["name", "version", "sri", "registry", "tag", "sourceCommit", "verifiedAt", "notes"], label);
    requireKeys(entry, ["version", "registry", "tag", "sourceCommit", "verifiedAt"], label);
    assertVersion(entry.version, `${label}.version`);
    assertSri(entry.sri, `${label}.sri`);
    assertRegistry(entry.registry, `${label}.registry`);
    assertTag(entry.tag, `${label}.tag`);
    if (entry.sourceCommit !== "unknown") {
      assertCommit(entry.sourceCommit, `${label}.sourceCommit`);
    }
    assertTimestamp(entry.verifiedAt, `${label}.verifiedAt`);
    assertNotes(entry.notes, `${label}.notes`);
  }
}

function validateSnapshot(record) {
  assertKnownKeys(
    record,
    ["format", "formatVersion", "kind", "snapshotId", "createdAt", "source", "toolchain", "baselineId", "packages", "notes"],
    "snapshot",
  );
  requireKeys(record, ["snapshotId", "createdAt", "source", "toolchain", "baselineId", "packages"], "snapshot");
  assertRecordId(record.snapshotId, "snapshot.snapshotId");
  assertTimestamp(record.createdAt, "snapshot.createdAt");
  assertNotes(record.notes, "snapshot.notes");
  assertPlainObject(record.source, "snapshot.source");
  assertKnownKeys(record.source, ["commit", "dirty"], "snapshot.source");
  requireKeys(record.source, ["commit", "dirty"], "snapshot.source");
  assertCommit(record.source.commit, "snapshot.source.commit");
  if (typeof record.source.dirty !== "boolean") {
    throw new RecordError("INVALID_FIELD", "snapshot.source.dirty 必须是布尔值");
  }
  assertPlainObject(record.toolchain, "snapshot.toolchain");
  assertKnownKeys(record.toolchain, ["node", "npm"], "snapshot.toolchain");
  requireKeys(record.toolchain, ["node", "npm"], "snapshot.toolchain");
  assertString(record.toolchain.node, "snapshot.toolchain.node");
  assertString(record.toolchain.npm, "snapshot.toolchain.npm");
  assertRecordId(record.baselineId, "snapshot.baselineId");
  assertPlainObject(record.packages, "snapshot.packages");
  const paths = new Set();
  const artifacts = new Set();
  for (const [name, entry] of Object.entries(record.packages)) {
    const label = `snapshot.packages["${name}"]`;
    validatePackageNameKeyAndEntry(name, entry, "snapshot.packages");
    assertKnownKeys(entry, ["name", "path", "version", "sri", "artifact", "dependencies", "notes"], label);
    requireKeys(entry, ["path", "version", "artifact", "dependencies"], label);
    assertRelativeRepoPath(entry.path, `${label}.path`);
    assertVersion(entry.version, `${label}.version`);
    assertSri(entry.sri, `${label}.sri`);
    assertArtifactPath(entry.artifact, `${label}.artifact`);
    if (paths.has(entry.path) || artifacts.has(entry.artifact)) {
      throw new RecordError("DUPLICATE_PATH", `${label} 与其他包共用目录或产物`);
    }
    paths.add(entry.path);
    artifacts.add(entry.artifact);
    assertDependencyMap(entry.dependencies, `${label}.dependencies`);
    assertNotes(entry.notes, `${label}.notes`);
  }
}

function validatePending(record) {
  assertKnownKeys(
    record,
    ["format", "formatVersion", "kind", "pendingId", "createdAt", "sourceCommit", "baselineId", "packages", "notes"],
    "pending",
  );
  requireKeys(record, ["pendingId", "createdAt", "sourceCommit", "baselineId", "packages"], "pending");
  assertRecordId(record.pendingId, "pending.pendingId");
  assertTimestamp(record.createdAt, "pending.createdAt");
  assertCommit(record.sourceCommit, "pending.sourceCommit");
  assertRecordId(record.baselineId, "pending.baselineId");
  assertNotes(record.notes, "pending.notes");
  assertPlainObject(record.packages, "pending.packages");
  for (const [name, entry] of Object.entries(record.packages)) {
    const label = `pending.packages["${name}"]`;
    validatePackageNameKeyAndEntry(name, entry, "pending.packages");
    assertKnownKeys(
      entry,
      ["name", "status", "diffBasis", "suggestedVersion", "minDependencies", "blockers", "reason", "notes"],
      label,
    );
    requireKeys(entry, ["status", "diffBasis"], label);
    if (!PENDING_STATUSES.includes(entry.status)) {
      throw new RecordError("INVALID_FIELD", `${label}.status 必须是 ${PENDING_STATUSES.join("/")} 之一`);
    }
    assertString(entry.diffBasis, `${label}.diffBasis`);
    if (entry.suggestedVersion !== undefined && entry.suggestedVersion !== null) {
      assertVersion(entry.suggestedVersion, `${label}.suggestedVersion`);
    }
    if (entry.minDependencies !== undefined) {
      assertDependencyMap(entry.minDependencies, `${label}.minDependencies`);
    }
    if (entry.blockers !== undefined) {
      if (!Array.isArray(entry.blockers) || entry.blockers.some((item) => typeof item !== "string" || item.trim() === "")) {
        throw new RecordError("INVALID_FIELD", `${label}.blockers 必须是非空字符串数组`);
      }
    }
    if (entry.reason !== undefined) {
      assertString(entry.reason, `${label}.reason`);
    }
    assertNotes(entry.notes, `${label}.notes`);
    if (entry.status === "pending" && (typeof entry.suggestedVersion !== "string" || entry.suggestedVersion === "")) {
      throw new RecordError("INVALID_FIELD", `${label} 状态为 pending 时必须给出 suggestedVersion`);
    }
    if (entry.status === "unchanged" && entry.suggestedVersion !== null && entry.suggestedVersion !== undefined) {
      throw new RecordError("INVALID_FIELD", `${label} 状态为 unchanged 时 suggestedVersion 必须为 null`);
    }
    if (entry.status === "deferred" && (typeof entry.reason !== "string" || entry.reason.trim() === "")) {
      throw new RecordError("INVALID_FIELD", `${label} 状态为 deferred 时必须给出 reason`);
    }
    if (entry.status === "blocked") {
      if (!Array.isArray(entry.blockers) || entry.blockers.length === 0) {
        throw new RecordError("INVALID_FIELD", `${label} 状态为 blocked 时必须给出非空 blockers`);
      }
    }
  }
}

function validateBatch(record) {
  assertKnownKeys(
    record,
    [
      "format",
      "formatVersion",
      "kind",
      "batchId",
      "createdAt",
      "commit",
      "snapshotId",
      "packages",
      "acceptance",
      "sealed",
      "sealDigest",
      "notes",
    ],
    "batch",
  );
  requireKeys(
    record,
    ["batchId", "createdAt", "commit", "snapshotId", "packages", "acceptance", "sealed"],
    "batch",
  );
  assertRecordId(record.batchId, "batch.batchId");
  assertTimestamp(record.createdAt, "batch.createdAt");
  assertCommit(record.commit, "batch.commit");
  assertRecordId(record.snapshotId, "batch.snapshotId");
  assertNotes(record.notes, "batch.notes");
  assertPlainObject(record.acceptance, "batch.acceptance");
  assertKnownKeys(record.acceptance, ["evidence", "verifiedAt"], "batch.acceptance");
  requireKeys(record.acceptance, ["evidence", "verifiedAt"], "batch.acceptance");
  if (
    !Array.isArray(record.acceptance.evidence) ||
    record.acceptance.evidence.length === 0 ||
    record.acceptance.evidence.some((item) => typeof item !== "string" || item.trim() === "")
  ) {
    throw new RecordError("INVALID_FIELD", "batch.acceptance.evidence 必须是非空字符串数组");
  }
  assertTimestamp(record.acceptance.verifiedAt, "batch.acceptance.verifiedAt");
  assertPlainObject(record.packages, "batch.packages");
  if (Object.keys(record.packages).length === 0) {
    throw new RecordError("INVALID_FIELD", "batch.packages 不得为空");
  }
  const orderSeen = new Map();
  for (const [name, entry] of Object.entries(record.packages)) {
    const label = `batch.packages["${name}"]`;
    validatePackageNameKeyAndEntry(name, entry, "batch.packages");
    assertKnownKeys(
      entry,
      ["name", "version", "sri", "tag", "registry", "order", "dependsOn", "minDependencies", "notes"],
      label,
    );
    requireKeys(entry, ["version", "tag", "registry", "order"], label);
    assertVersion(entry.version, `${label}.version`);
    assertSri(entry.sri, `${label}.sri`);
    assertTag(entry.tag, `${label}.tag`);
    assertRegistry(entry.registry, `${label}.registry`);
    if (!Number.isInteger(entry.order) || entry.order < 0) {
      throw new RecordError("INVALID_FIELD", `${label}.order 必须是非负整数`);
    }
    if (orderSeen.has(entry.order)) {
      throw new RecordError(
        "INVALID_FIELD",
        `${label}.order=${entry.order} 与 ${orderSeen.get(entry.order)} 冲突`,
      );
    }
    orderSeen.set(entry.order, name);
    if (entry.dependsOn !== undefined) {
      if (!Array.isArray(entry.dependsOn)) {
        throw new RecordError("INVALID_FIELD", `${label}.dependsOn 必须是包名数组`);
      }
      for (const dep of entry.dependsOn) {
        assertNpmPackageName(dep, `${label}.dependsOn`);
      }
    }
    if (entry.minDependencies !== undefined) {
      assertDependencyMap(entry.minDependencies, `${label}.minDependencies`);
    }
    assertNotes(entry.notes, `${label}.notes`);
  }
  // 依赖顺序：dependsOn 必须是本批内的包，且排在本包之前。
  for (const [name, entry] of Object.entries(record.packages)) {
    for (const dep of entry.dependsOn ?? []) {
      if (dep === name) {
        throw new RecordError("DEPENDENCY_ORDER", `batch.packages["${name}"] 不得依赖自身`);
      }
      const depEntry = record.packages[dep];
      if (!Object.hasOwn(record.packages, dep)) {
        throw new RecordError("UNKNOWN_DEPENDENCY", `batch.packages["${name}"] 依赖批外或未知包 ${dep}`);
      }
      if (depEntry.order >= entry.order) {
        throw new RecordError(
          "DEPENDENCY_ORDER",
          `batch.packages["${name}"] 的依赖 ${dep} 必须排在本包之前（order ${depEntry.order} < ${entry.order}）`,
        );
      }
    }
  }
  if (typeof record.sealed !== "boolean") {
    throw new RecordError("INVALID_FIELD", "batch.sealed 必须是布尔值");
  }
  if (record.sealed) {
    if (record.sealDigest === undefined || record.sealDigest === null) {
      throw new RecordError("MISSING_DIGEST", "batch.sealDigest 缺失：已封存批次必须带封存摘要");
    }
    assertSri(record.sealDigest, "batch.sealDigest");
    const expected = computeSealDigest(record);
    if (record.sealDigest !== expected) {
      throw new RecordError("BATCH_TAMPERED", "batch.sealDigest 与内容不符：封存批次必须只读");
    }
  } else if (record.sealDigest !== undefined && record.sealDigest !== null) {
    throw new RecordError("INVALID_FIELD", "未封存批次不得带 sealDigest");
  }
}

function validateReceipt(record) {
  assertKnownKeys(
    record,
    ["format", "formatVersion", "kind", "receiptId", "createdAt", "batchId", "packages", "notes"],
    "receipt",
  );
  requireKeys(record, ["receiptId", "createdAt", "batchId", "packages"], "receipt");
  assertRecordId(record.receiptId, "receipt.receiptId");
  assertTimestamp(record.createdAt, "receipt.createdAt");
  assertRecordId(record.batchId, "receipt.batchId");
  assertNotes(record.notes, "receipt.notes");
  assertPlainObject(record.packages, "receipt.packages");
  if (Object.keys(record.packages).length === 0) {
    throw new RecordError("INVALID_FIELD", "receipt.packages 不得为空");
  }
  for (const [name, entry] of Object.entries(record.packages)) {
    const label = `receipt.packages["${name}"]`;
    validatePackageNameKeyAndEntry(name, entry, "receipt.packages");
    assertKnownKeys(
      entry,
      ["name", "version", "registry", "sri", "tag", "result", "verifiedAt", "reason", "notes"],
      label,
    );
    requireKeys(entry, ["version", "registry", "tag", "result", "verifiedAt"], label);
    assertVersion(entry.version, `${label}.version`);
    assertRegistry(entry.registry, `${label}.registry`);
    assertTag(entry.tag, `${label}.tag`);
    assertSri(entry.sri, `${label}.sri`);
    if (!RECEIPT_RESULTS.includes(entry.result)) {
      throw new RecordError("INVALID_FIELD", `${label}.result 必须是 ${RECEIPT_RESULTS.join("/")} 之一`);
    }
    assertTimestamp(entry.verifiedAt, `${label}.verifiedAt`);
    if (entry.reason !== undefined) {
      assertString(entry.reason, `${label}.reason`);
    }
    if (entry.result === "conflict" && (typeof entry.reason !== "string" || entry.reason.trim() === "")) {
      throw new RecordError("INVALID_FIELD", `${label} 状态为 conflict 时必须给出 reason`);
    }
    assertNotes(entry.notes, `${label}.notes`);
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

export function computeSealDigest(batch) {
  const material = {
    format: batch.format,
    formatVersion: batch.formatVersion,
    kind: batch.kind,
    batchId: batch.batchId,
    createdAt: batch.createdAt,
    commit: batch.commit,
    snapshotId: batch.snapshotId,
    packages: batch.packages,
    acceptance: batch.acceptance,
  };
  return `sha512-${createHash("sha512").update(stableStringify(material)).digest("base64")}`;
}

// 封存批次：返回带 sealDigest 的只读内容副本；此后任何关键字段变化都会被 validateRecord 判为 BATCH_TAMPERED。
export function sealBatch(batch) {
  assertPlainObject(batch, "batch");
  const draft = { ...structuredClone(batch), sealed: true, sealDigest: null };
  const digest = computeSealDigest(draft);
  return validateRecord({ ...draft, sealDigest: digest }, { expectedKind: "batch" });
}

// 从条目数组构造包名键映射；同包重复即同包冲突（DUPLICATE_PACKAGE）。
export function packagesFromEntries(entries, { label = "packages" } = {}) {
  if (!Array.isArray(entries)) {
    throw new RecordError("INVALID_FIELD", `${label} 必须是数组`);
  }
  const packages = {};
  for (const entry of entries) {
    assertPlainObject(entry, `${label} 条目`);
    requireKeys(entry, ["name"], `${label} 条目`);
    assertNpmPackageName(entry.name, `${label} 条目 name`);
    if (Object.prototype.hasOwnProperty.call(packages, entry.name)) {
      throw new RecordError("DUPLICATE_PACKAGE", `${label} 出现同包冲突：${entry.name}`);
    }
    packages[entry.name] = structuredClone(entry);
  }
  return packages;
}

export function validateRecord(record, { expectedKind } = {}) {
  assertPlainObject(record, "record");
  if (record.format !== RECORD_FORMAT) {
    throw new RecordError("UNKNOWN_FORMAT", `未知记录格式 ${JSON.stringify(record.format)}`);
  }
  if (record.formatVersion !== FORMAT_VERSION) {
    throw new RecordError(
      "UNSUPPORTED_FORMAT_VERSION",
      `不支持的格式版本 ${JSON.stringify(record.formatVersion)}（当前只支持 ${FORMAT_VERSION}）`,
    );
  }
  if (!RECORD_KINDS.includes(record.kind)) {
    throw new RecordError("UNKNOWN_RECORD_KIND", `未知记录类型 ${JSON.stringify(record.kind)}`);
  }
  if (expectedKind !== undefined && record.kind !== expectedKind) {
    throw new RecordError("UNEXPECTED_KIND", `期望 ${expectedKind} 记录，收到 ${record.kind}`);
  }
  const clone = structuredClone(record);
  switch (clone.kind) {
    case "baseline":
      validateBaseline(clone);
      break;
    case "snapshot":
      validateSnapshot(clone);
      break;
    case "pending":
      validatePending(clone);
      break;
    case "batch":
      validateBatch(clone);
      break;
    case "receipt":
      validateReceipt(clone);
      break;
    /* c8 ignore next 2 */
    default:
      throw new RecordError("UNKNOWN_RECORD_KIND", `未知记录类型 ${JSON.stringify(clone.kind)}`);
  }
  return clone;
}

// 仅在 JSON.parse 校验语法后调用。发布记录与 npm pack 的按名输出都不能静默覆盖同名键。
export function assertNoDuplicateKeys(text) {
  let i = 0;
  const n = text.length;
  const skipWs = () => {
    while (i < n && /\s/.test(text[i])) i += 1;
  };
  const readString = () => {
    const start = i;
    i += 1;
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return JSON.parse(text.slice(start, i));
      }
      i += 1;
    }
    throw new RecordError("INVALID_JSON", "未闭合字符串");
  };
  const walk = (pathParts) => {
    skipWs();
    const ch = text[i];
    if (ch === "{") {
      i += 1;
      const seen = new Set();
      skipWs();
      if (text[i] === "}") {
        i += 1;
        return;
      }
      while (i < n) {
        skipWs();
        const key = readString();
        if (seen.has(key)) {
          const code = pathParts.length === 1 && pathParts[0] === "packages" ? "DUPLICATE_PACKAGE" : "DUPLICATE_KEY";
          throw new RecordError(code, `JSON 中重复键 ${[...pathParts, key].join(".")}`);
        }
        seen.add(key);
        skipWs();
        if (text[i] !== ":") throw new RecordError("INVALID_JSON", "缺少冒号");
        i += 1;
        walk([...pathParts, key]);
        skipWs();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "}") {
          i += 1;
          return;
        }
        throw new RecordError("INVALID_JSON", "对象语法错误");
      }
      throw new RecordError("INVALID_JSON", "未闭合对象");
    }
    if (ch === "[") {
      i += 1;
      skipWs();
      if (text[i] === "]") {
        i += 1;
        return;
      }
      while (i < n) {
        walk([...pathParts, "*"]);
        skipWs();
        if (text[i] === ",") {
          i += 1;
          skipWs();
          continue;
        }
        if (text[i] === "]") {
          i += 1;
          return;
        }
        throw new RecordError("INVALID_JSON", "数组语法错误");
      }
      throw new RecordError("INVALID_JSON", "未闭合数组");
    }
    if (ch === '"') {
      readString();
      return;
    }
    while (i < n && !/[\s,}\]]/.test(text[i])) i += 1;
  };
  walk([]);
}

export function parseRecord(input, options = {}) {
  let raw;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch (error) {
      throw new RecordError("INVALID_JSON", `记录不是合法 JSON：${error.message}`);
    }
    assertNoDuplicateKeys(input);
  } else {
    raw = input;
  }
  return validateRecord(raw, options);
}

export function serializeRecord(record, options = {}) {
  const validated = validateRecord(record, options);
  return `${JSON.stringify(validated, null, 2)}\n`;
}

// 引用完整性：snapshot/pending → baseline；batch → 非 dirty 且提交一致、包版本/SRI 一致的 snapshot；
// receipt → batch 且非 conflict 结果必须与批次目标一致。
export function validateRecordSet(records) {
  if (!Array.isArray(records)) {
    throw new RecordError("INVALID_FIELD", "records 必须是记录数组");
  }
  const validated = records.map((record) => validateRecord(record));
  const byKind = {
    baseline: new Map(),
    snapshot: new Map(),
    pending: new Map(),
    batch: new Map(),
    receipt: new Map(),
  };
  const idField = {
    baseline: "baselineId",
    snapshot: "snapshotId",
    pending: "pendingId",
    batch: "batchId",
    receipt: "receiptId",
  };
  for (const record of validated) {
    const id = record[idField[record.kind]];
    if (byKind[record.kind].has(id)) {
      throw new RecordError("DUPLICATE_ID", `${record.kind} 出现重复 ID ${JSON.stringify(id)}`);
    }
    byKind[record.kind].set(id, record);
  }
  for (const snapshot of byKind.snapshot.values()) {
    if (!byKind.baseline.has(snapshot.baselineId)) {
      throw new RecordError(
        "UNRESOLVED_REFERENCE",
        `snapshot ${snapshot.snapshotId} 引用了未知基线 ${snapshot.baselineId}`,
      );
    }
  }
  for (const pending of byKind.pending.values()) {
    if (!byKind.baseline.has(pending.baselineId)) {
      throw new RecordError("UNRESOLVED_REFERENCE", `pending ${pending.pendingId} 引用了未知基线 ${pending.baselineId}`);
    }
  }
  for (const batch of byKind.batch.values()) {
    const snapshot = byKind.snapshot.get(batch.snapshotId);
    if (!snapshot) {
      throw new RecordError("UNRESOLVED_REFERENCE", `batch ${batch.batchId} 引用了未知快照 ${batch.snapshotId}`);
    }
    if (snapshot.source.dirty) {
      throw new RecordError("DIRTY_SNAPSHOT", `batch ${batch.batchId} 不得引用含未提交改动的快照 ${snapshot.snapshotId}`);
    }
    if (snapshot.source.commit !== batch.commit) {
      throw new RecordError(
        "SNAPSHOT_COMMIT_MISMATCH",
        `batch ${batch.batchId} 的提交 ${batch.commit} 与快照 ${snapshot.snapshotId} 的 ${snapshot.source.commit} 不一致`,
      );
    }
    for (const [name, entry] of Object.entries(batch.packages)) {
      const snapPkg = snapshot.packages[name];
      if (!Object.hasOwn(snapshot.packages, name)) {
        throw new RecordError("SNAPSHOT_PACKAGE_MISSING", `batch 包 ${name} 不在快照 ${snapshot.snapshotId} 中`);
      }
      if (snapPkg.version !== entry.version || snapPkg.sri !== entry.sri) {
        throw new RecordError("SNAPSHOT_MISMATCH", `batch 包 ${name} 的版本或摘要与快照 ${snapshot.snapshotId} 不一致`);
      }
    }
  }
  for (const receipt of byKind.receipt.values()) {
    const batch = byKind.batch.get(receipt.batchId);
    if (!batch) {
      throw new RecordError("UNRESOLVED_REFERENCE", `receipt ${receipt.receiptId} 引用了未知批次 ${receipt.batchId}`);
    }
    if (!batch.sealed) {
      throw new RecordError("UNSEALED_BATCH", `receipt ${receipt.receiptId} 不得引用未封存批次 ${batch.batchId}`);
    }
    for (const [name, entry] of Object.entries(receipt.packages)) {
      const batchPkg = batch.packages[name];
      if (!Object.hasOwn(batch.packages, name)) {
        throw new RecordError("RECEIPT_UNKNOWN_PACKAGE", `receipt ${receipt.receiptId} 的包 ${name} 不在批次 ${batch.batchId} 中`);
      }
      if (entry.result === "conflict") continue;
      if (
        entry.version !== batchPkg.version ||
        entry.sri !== batchPkg.sri ||
        entry.registry !== batchPkg.registry ||
        entry.tag !== batchPkg.tag
      ) {
        throw new RecordError(
          "RECEIPT_CONFLICT",
          `receipt ${receipt.receiptId} 的 ${name} 与批次 ${batch.batchId} 的版本/摘要/目标/标签不一致`,
        );
      }
    }
  }
  return validated;
}
