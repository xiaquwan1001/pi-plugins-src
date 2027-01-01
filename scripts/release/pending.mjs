// scripts/release/pending.mjs — A2：只读待发报告与选包（设计报告 §3、§4.5）
//
// 口径：
//   1. 从每包已核实公开基线算到指定提交（开发快照），分别给出「测试集 / 试装集 / 发布集」及原因。
//   2. 只读、离线：不联网、不调用 npm view / npm pack / 安装，不写任何文件，不改版本文件。
//      缺少可核实的基线/快照时降级为 blocked（绝不推断首次发布，也不自动选发）。
//   3. 测试集复用 scripts/ci-changed.mjs 的 select/loadDependencyGraph（不改 CI 选择语义）；
//      测试集 fail-open 到全仓也不扩大发布集。
//   4. 发布集判定不能只看 SRI：
//        - SRI 与基线一致            → unchanged；
//        - 有旧实包（SRI 与基线一致）→ 逐文件比较真实打包内容；
//            解包内容一致但字节不同 → blocked（仅打包元数据/工具链差异）；
//            仅权限不同             → blocked（权限差异需复核）；
//            仅 README/CHANGELOG    → deferred（默认随下次发布带上）；
//            未分类文件、仅改版本号 → blocked，普通代码、清单及资源变更才建议待发；
//        - 只有摘要不同且无旧实包可比 → blocked（差异来源未明，不自动选发）。
//   5. 提交者可用 intents 补充意图与例外：deferred/blocked、suggestedVersion、minDependencies、
//      requiresNewApi（依赖新接口 → 最低依赖下限）。依赖下限未满足则 blocked。
//   6. 输出 A0 严格 pending 记录（validateRecord kind="pending"），集合与原因放外层。

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { loadDependencyGraph, select } from "../ci-changed.mjs";
import { baselinePaths, compareVersions, importBaseline, parseVersion, readBaseline } from "./baseline.mjs";
import { FORMAT_VERSION, PENDING_STATUSES, RECORD_FORMAT, validateRecord } from "./records.mjs";
import { discoverWorkspaces, snapshotPaths, sriOfBuffer, verifySnapshot } from "./snapshot.mjs";

export const PENDING_KIND = "pending";
export const PENDING_SETS = Object.freeze(["test", "tryInstall", "release"]);
export const DOC_ONLY_RE = /^package\/(readme|changelog)(\.(?:md|markdown|txt|rst))?$/i;

export class PendingError extends Error {
  constructor(code, message, details = {}) {
    super(`${code}: ${message}`);
    this.name = "PendingError";
    this.code = code;
    this.details = details;
  }
}

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
const isoNow = (value) => (value instanceof Date ? value : new Date(value)).toISOString();
const wsBasename = (ws) => path.posix.basename(ws);

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function derivePendingId(material) {
  return "pending-" + sha256Hex(stableStringify(material));
}

function bumpPatch(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version));
  if (!match) throw new PendingError("INVALID_VERSION", `无法从版本 ${JSON.stringify(version)} 推出下一补丁版本`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

export const stable = (v) => typeof v === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v) &&
  v.split(".").every(n => Number.isSafeInteger(Number(n)));

// Only complete, stable, positive-major carets. ^0.x has different upper bounds.
export function caretFloor(range) {
  if (typeof range !== "string" || !range.startsWith("^")) return null;
  const floor = range.slice(1);
  return stable(floor) && !floor.startsWith("0.") ? floor : null;
}

// At least one operand must be a supported caret. Never widen its upper bound.
export function intersectCaret(a, b, dep) {
  if (!caretFloor(a)) [a, b] = [b, a];
  const floor = caretFloor(a), other = caretFloor(b);
  const value = other ?? b.replace(/^>=\s*/, "");
  if (floor && stable(value)) {
    const sameMajor = parseVersion(floor).major === parseVersion(value).major;
    const cmp = compareVersions(floor, value);
    if (b.startsWith(">=") && cmp >= 0) return a;
    if (sameMajor && (other || b.startsWith(">="))) return cmp >= 0 ? a : "^" + value;
    if (sameMajor && cmp <= 0) return b; // exact pin
  }
  throw new PendingError("INVALID_INTENT", "依赖范围冲突：" + dep);
}

function satisfiesMinRange(range, version) {
  const text = String(range).trim();
  if (!version) return false;
  if (text === "*") return true;
  const floor = caretFloor(text);
  if (floor) return stable(version) && parseVersion(version).major === parseVersion(floor).major &&
    compareVersions(version, floor) >= 0;
  if (/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(text)) return compareVersions(version, text) === 0;
  const ge = /^>=\s*(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(text);
  if (ge) return [0, 1].includes(compareVersions(version, ge[1]));
  return false;
}

// ───────────────────────────── 工作区与提交解析 ─────────────────────────────

// 发布与试装只看已校验的候选。工作树仅用于复用 CI 选择器，漂移时扩大测试。
function packageIndex(root, snapshot) {
  if (!snapshot) {
    return new Map(discoverWorkspaces(root).packages.map(({ name, path: workspace, pkg }) =>
      [name, { workspace, manifest: pkg }]));
  }
  const index = new Map();
  for (const [name, pkg] of Object.entries(snapshot.manifest.packages)) {
    try {
      const { manifest, entries } = readPackedPackage(snapshot, pkg);
      index.set(name, { workspace: pkg.path, manifest, entries });
    } catch (error) {
      index.set(name, { workspace: pkg.path, error: error.message });
    }
  }
  return index;
}

function testGraph(root, byName, workspaces) {
  const drift = { ok: false, why: "工作树清单与快照不一致，无法安全缩小测试集" };
  try {
    const current = discoverWorkspaces(root);
    if (current.packages.length !== byName.size) return drift;
    for (const [name, { workspace, manifest }] of byName) {
      const live = current.byName.get(name);
      if (!manifest || live?.path !== workspace) return drift;
      for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"]) {
        if (stableStringify(live.pkg[field]) !== stableStringify(manifest[field])) return drift;
      }
    }
    return loadDependencyGraph(root, workspaces);
  } catch {
    return drift;
  }
}

function gitOut(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveCommit(root, ref) {
  if (!ref) return null;
  try {
    const out = gitOut(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
    if (/^[0-9a-f]{40}$/.test(out)) return out;
  } catch {
    // 无仓库的夹具使用显式 sourceCommit；命令行 ref 不允许猜测。
  }
  return null;
}

function sameCommit(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return longer.startsWith(shorter);
}

function gitChangedFiles(root, base, head) {
  const from = resolveCommit(root, base);
  const to = resolveCommit(root, head);
  if (!from || !to) throw new PendingError("UNKNOWN_COMMIT", "无法解析测试范围");
  const out = gitOut(root, ["diff", "--name-only", "-z", "--no-renames", from, to, "--"]);
  return out.split("\0").filter(Boolean);
}

// ───────────────────────────── tgz 内容比较（真实打包文件） ─────────────────────────────

function readTarEntries(tgzBytes) {
  let tar;
  try {
    tar = zlib.gunzipSync(tgzBytes, { maxOutputLength: 128 * 1024 * 1024 });
  } catch (error) {
    throw new PendingError("TARBALL_CORRUPT", `无法解压 .tgz：${error.message}`);
  }
  const readStr = (buf, start, len) => {
    const slice = buf.subarray(start, start + len);
    const zero = slice.indexOf(0);
    return slice.subarray(0, zero === -1 ? slice.length : zero).toString("utf8");
  };
  const invalid = () => { throw new PendingError("TARBALL_CORRUPT", "包内路径、类型或 tar 结构不合法"); };
  const entries = new Map();
  let manifest;
  let offset = 0;
  let paxPath = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      if (!manifest || paxPath || tar.subarray(offset).some((byte) => byte !== 0)) invalid();
      return { manifest, entries };
    }
    const checksum = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
    if (checksum !== parseInt(readStr(header, 148, 8), 8)) invalid();
    const rawName = readStr(header, 0, 100);
    const prefix = readStr(header, 345, 155);
    const modeText = readStr(header, 100, 8).trim();
    if (!/^[0-7]+$/.test(modeText)) invalid();
    const mode = parseInt(modeText, 8) & 0o7777;
    const sizeText = readStr(header, 124, 12).trim();
    if (!/^[0-7]+$/.test(sizeText)) invalid();
    const size = parseInt(sizeText, 8);
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    if (dataStart + size > tar.length) invalid();
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === "g") invalid();
    if (type === "x") {
      const text = data.toString("utf8");
      const match = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(text);
      if (match) paxPath = match[1];
      continue;
    }
    let name = rawName;
    if (paxPath) {
      name = paxPath;
      paxPath = null;
    } else if (prefix) {
      name = `${prefix}/${rawName}`;
    }
    name = name.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!name.startsWith("package/") || name.includes("\\") || entries.has(name) ||
        name.split("/").some((part) => !part || part === "." || part === "..")) invalid();
    if (type !== "0") invalid();
    if (name === "package/package.json") manifest = JSON.parse(data.toString("utf8"));
    const content = name === "package/package.json" ? stableStringify(manifest) : data;
    entries.set(name, { mode, sha256: sha256Hex(content) });
  }
  invalid();
}

function readPackedPackage(snapshot, pkg) {
  const bytes = fs.readFileSync(path.join(snapshot.snapshotDir, pkg.artifact));
  if (sriOfBuffer(bytes) !== pkg.sri) throw new PendingError("ARTIFACT_CHANGED", "复核后包体发生变化");
  const packed = readTarEntries(bytes);
  const m = packed.manifest;
  const deps = { ...m.peerDependencies, ...m.dependencies, ...m.optionalDependencies };
  if (m.name !== pkg.name || m.version !== pkg.version || stableStringify(deps) !== stableStringify(pkg.dependencies)) {
    throw new PendingError("MANIFEST_MISMATCH", "包内名称、版本或依赖与快照不符");
  }
  return packed;
}

function diffTarEntries(baseEntries, candEntries) {
  const added = [];
  const removed = [];
  const changed = [];
  const modeChanged = [];
  for (const [name, cand] of candEntries) {
    if (!baseEntries.has(name)) {
      added.push(name);
      continue;
    }
    const base = baseEntries.get(name);
    if (base.sha256 !== cand.sha256) changed.push(name);
    if (base.mode !== cand.mode) modeChanged.push(name);
  }
  for (const name of baseEntries.keys()) {
    if (!candEntries.has(name)) removed.push(name);
  }
  added.sort();
  removed.sort();
  changed.sort();
  modeChanged.sort();
  const contentPaths = [...added, ...removed, ...changed];
  if (modeChanged.length || contentPaths.length === 0) {
    return {
      kind: modeChanged.length ? "permission" : "metadata-only",
      added,
      removed,
      changed,
      modeChanged,
    };
  }
  const docsOnly = contentPaths.every((p) => DOC_ONLY_RE.test(p));
  return { kind: docsOnly ? "docs-only" : "content", added, removed, changed, modeChanged };
}

// 本仓常见发布面；新类型先交给维护者分类，不因 SRI 变化自动发布。
function needsReview(diff, before, after) {
  const paths = [...diff.added, ...diff.removed, ...diff.changed];
  const known = (p) => DOC_ONLY_RE.test(p) || /^package\/bin\/[^/]+$/.test(p) ||
    /\.(?:[cm]?[jt]sx?|json|md|png|svg|css|html|sh)$/i.test(p);
  if (paths.some((p) => !known(p))) return "unclassified-file：包含未分类的文件变更";
  if (paths.every((p) => p === "package/package.json" || DOC_ONLY_RE.test(p)) &&
      stableStringify({ ...before, version: after.version }) === stableStringify(after)) {
    return "version-only：除随包文档外只有版本号变化";
  }
  return null;
}

function describeDiff(diff, limit = 5) {
  const parts = [];
  if (diff.added.length) parts.push(`新增 ${diff.added.length}（${diff.added.slice(0, limit).join(", ")}）`);
  if (diff.changed.length) parts.push(`修改 ${diff.changed.length}（${diff.changed.slice(0, limit).join(", ")}）`);
  if (diff.removed.length) parts.push(`删除 ${diff.removed.length}（${diff.removed.slice(0, limit).join(", ")}）`);
  if (diff.modeChanged.length) parts.push(`权限变化 ${diff.modeChanged.length}（${diff.modeChanged.slice(0, limit).join(", ")}）`);
  return parts.join("；") || "仅打包元数据不同（解包内容一致）";
}

// ───────────────────────────── 快照 / 基线输入 ─────────────────────────────

function resolveSnapshotDir(root, snapshotArg, requestedCommit) {
  if (snapshotArg) {
    const direct = path.resolve(snapshotArg);
    if (fs.existsSync(direct)) return { dir: direct, origin: "explicit-path" };
    if (/^snapshot-[A-Za-z0-9._:-]+$/.test(snapshotArg)) {
      const byId = path.join(snapshotPaths(root).snapshotsDir, snapshotArg);
      if (fs.existsSync(byId)) return { dir: byId, origin: "explicit-id" };
      return { dir: null, origin: "explicit-id", note: `未找到快照 ID ${snapshotArg}` };
    }
    return { dir: null, origin: "explicit-path", note: `快照路径不存在：${snapshotArg}` };
  }
  // 未显式指定：只在项目专属仓外快照缓存中寻找与目标提交唯一对应的干净快照（只读）。
  const matches = [];
  for (const { dir, manifest } of cachedSnapshots(root)) {
    if (requestedCommit && sameCommit(manifest.source.commit, requestedCommit)) matches.push(dir);
  }
  if (matches.length === 1) return { dir: matches[0], origin: "default" };
  if (matches.length > 1) {
    return { dir: null, origin: "default", note: `默认缓存中有 ${matches.length} 个同提交快照，需显式指定` };
  }
  return { dir: null, origin: "default", note: "未提供快照且默认缓存中没有该提交的干净快照" };
}

// 清单只用于定位。候选与历史实包都必须另过 verifySnapshot，不能信目录名或清单自报的 SRI。
function* cachedSnapshots(root) {
  const { snapshotsDir } = snapshotPaths(root);
  if (!fs.existsSync(snapshotsDir)) return;
  const entries = fs.readdirSync(snapshotsDir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !entry.name.startsWith("snapshot-")) continue;
    const dir = path.join(snapshotsDir, entry.name);
    const file = path.join(dir, "manifest.json");
    let manifest;
    try {
      if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) continue;
      manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (manifest?.source?.dirty === false && typeof manifest.source.commit === "string") yield { dir, manifest };
  }
}

function emptyEntry(name, status, diffBasis, extra = {}) {
  const entry = { name, status, diffBasis, suggestedVersion: null, minDependencies: {}, blockers: [] };
  if (extra.reason) entry.reason = extra.reason;
  if (extra.blockers) entry.blockers = extra.blockers;
  if (extra.suggestedVersion !== undefined) entry.suggestedVersion = extra.suggestedVersion;
  if (extra.minDependencies) entry.minDependencies = extra.minDependencies;
  if (extra.notes) entry.notes = extra.notes;
  return entry;
}

// 仅合并已支持的范围；不明组合必须复核。
function addMinimum(entry, dep, range) {
  if (typeof range !== "string" || !range.trim()) throw new PendingError("INVALID_INTENT", "依赖下限为空：" + dep);
  const previous = entry.minDependencies[dep];
  if (previous && previous !== range && previous !== "*") {
    if (range === "*") return;
    if (caretFloor(previous) || caretFloor(range)) {
      entry.minDependencies[dep] = intersectCaret(previous, range, dep);
      return;
    }
    const min = (value) => value.replace(/^>=\s*/, "");
    if (previous.startsWith(">=") && range.startsWith(">=") && parseVersion(min(previous)) && parseVersion(min(range))) {
      if (compareVersions(min(previous), min(range)) >= 0) return;
    } else if (parseVersion(previous) && satisfiesMinRange(range, previous)) {
      return;
    } else if (!parseVersion(range) || !satisfiesMinRange(previous, range)) {
      throw new PendingError("INVALID_INTENT", "依赖要求冲突或范围无法合并：" + dep);
    }
  }
  entry.minDependencies = { ...entry.minDependencies, [dep]: range };
}

function requiredRanges(manifest) {
  const ranges = { ...manifest.peerDependencies };
  for (const [name, meta] of Object.entries(manifest.peerDependenciesMeta ?? {})) {
    if (meta?.optional) delete ranges[name];
  }
  return { ...ranges, ...manifest.dependencies };
}

function applyIntents(recordPackages, intents, meta) {
  if (intents === undefined) return;
  if (!intents || typeof intents !== "object" || Array.isArray(intents)) {
    throw new PendingError("INVALID_INTENT", "intents 必须按 npm 包名索引");
  }
  for (const [name, intent] of Object.entries(intents)) {
    if (!Object.hasOwn(recordPackages, name)) {
      throw new PendingError("INVALID_INTENT", `intents 指向未知包：${name}`);
    }
    if (!intent || typeof intent !== "object" || Array.isArray(intent)) {
      throw new PendingError("INVALID_INTENT", `包 ${name} 的 intent 必须是对象`);
    }
    const allowed = ["status", "blockers", "reason", "suggestedVersion", "minDependencies", "requiresNewApi"];
    if (Object.keys(intent).some((k) => !allowed.includes(k)) ||
        (intent.minDependencies !== undefined && (!intent.minDependencies || typeof intent.minDependencies !== "object" || Array.isArray(intent.minDependencies))) ||
        (intent.requiresNewApi !== undefined && (!intent.requiresNewApi || typeof intent.requiresNewApi !== "object")) ||
        (intent.suggestedVersion !== undefined && typeof intent.suggestedVersion !== "string")) {
      throw new PendingError("INVALID_INTENT", "意图字段或类型不合法：" + name);
    }
    const entry = recordPackages[name];
    const blocked = entry.status === "blocked";
    if (intent.status !== undefined && !PENDING_STATUSES.includes(intent.status)) {
      throw new PendingError("INVALID_INTENT", `包 ${name} 的 intent.status 非法：${JSON.stringify(intent.status)}`);
    }
    if (intent.status === "blocked") {
      const blockers = Array.isArray(intent.blockers) && intent.blockers.length
        ? intent.blockers
        : [intent.reason || "提交者标记阻断"];
      entry.status = "blocked";
      entry.blockers = [...new Set([...(entry.blockers || []), ...blockers])];
      entry.suggestedVersion = null;
    } else if (intent.status === "deferred") {
      if (!blocked) {
        entry.status = "deferred";
        entry.reason = intent.reason || "提交者暂缓，随下次发布带上";
        entry.suggestedVersion = null;
      }
    } else if (intent.status === "pending") {
      if (entry.status === "unchanged") {
        meta.intentNotes.push(`${name}: 内容与基线一致，忽略 intent.pending（撤销不进入待发）`);
      } else if (!blocked) {
        entry.status = "pending";
        if (!entry.suggestedVersion && !intent.suggestedVersion) {
          throw new PendingError("INVALID_INTENT", "从暂缓转为待发须指定建议版本：" + name);
        }
        if (intent.reason) entry.reason = intent.reason;
      }
    }
    if (!blocked && intent.reason && entry.status !== "blocked" && entry.status !== "unchanged") {
      entry.reason = intent.reason;
    }
    if (typeof intent.suggestedVersion === "string" && entry.status === "pending") {
      entry.suggestedVersion = intent.suggestedVersion;
    }
    if (entry.status === "unchanged" && (intent.minDependencies || intent.requiresNewApi)) {
      meta.intentNotes.push(`${name}: 内容与基线一致，忽略 intent 的依赖下限（撤销不进入待发）`);
    }
    if (intent.minDependencies && entry.status !== "unchanged") {
      for (const [dep, range] of Object.entries(intent.minDependencies)) addMinimum(entry, dep, range);
    }
    if (intent.requiresNewApi && entry.status !== "unchanged") {
      const pairs = Array.isArray(intent.requiresNewApi)
        ? intent.requiresNewApi.map((item) => [item.package, item.minimum])
        : Object.entries(intent.requiresNewApi);
      for (const [dep, minimum] of pairs) {
        if (typeof dep !== "string" || typeof minimum !== "string") {
          throw new PendingError("INVALID_INTENT", `包 ${name} 的 requiresNewApi 条目不合法`);
        }
        const floor = minimum.replace(/^>=\s*/, "");
        if (!parseVersion(floor)) throw new PendingError("INVALID_INTENT", "新接口需要明确的最低版本：" + dep);
        addMinimum(entry, dep, ">=" + floor);
      }
    }
  }
}

// 按依赖先行检查，避免按字母排序时先放行消费者、再发现依赖阻断。
function planRelease(packages, baseline, index, meta) {
  const done = new Set();
  const stack = [];
  const order = [];
  function visit(name) {
    const entry = packages[name];
    if (done.has(name) || entry.status !== "pending") return;
    const cycle = stack.indexOf(name);
    if (cycle >= 0) {
      const warning = "最低依赖出现循环：" + [...stack.slice(cycle), name].join(" -> ");
      meta.orderingWarnings.push(warning);
      for (const member of stack.slice(cycle)) packages[member].blockers.push(warning);
      return;
    }
    stack.push(name);
    if (compareVersions(entry.suggestedVersion, baseline.packages[name].version) !== 1) {
      entry.blockers.push("invalid-bump：建议版本必须高于公开基线");
    }
    // 同批的已有运行时依赖也要先排库。未选入的旧依赖不因此被拉入发布集。
    const required = requiredRanges(index.get(name).manifest);
    for (const dep of Object.keys(required).sort()) {
      if (packages[dep]?.status === "pending" && !Object.hasOwn(entry.minDependencies, dep)) visit(dep);
    }
    for (const dep of Object.keys(entry.minDependencies).sort()) {
      const range = entry.minDependencies[dep];
      const local = Object.hasOwn(packages, dep) ? packages[dep] : null;
      if (local) visit(dep);
      if (local?.status === "blocked") {
        entry.blockers.push("dependency-blocked：依赖 " + dep + " 尚未就绪");
        continue;
      }
      // 延期包、未改动包、仓外依赖都只能用已核实版本，不能借用未发布的候选。
      const version = local?.status === "pending" ? local.suggestedVersion : baseline.packages[dep]?.version;
      if (!version) {
        entry.blockers.push("minDependency-unresolved：依赖 " + dep + " 无可核实版本");
      } else if (!satisfiesMinRange(range, version)) {
        entry.blockers.push("minDependency-unsatisfied：" + dep + "@" + version + " 不满足 " + range);
      } else if (!local) {
        meta.dependencyNotes.push(name + "：仓外依赖 " + dep + "@" + version + " 已由基线核对");
      }
    }
    stack.pop();
    done.add(name);
    if (entry.blockers.length) {
      entry.status = "blocked";
      entry.suggestedVersion = null;
    } else {
      order.push(name);
    }
  }
  for (const name of Object.keys(packages).sort()) visit(name);
  return order;
}

function trialSelection(index, release, requested) {
  const features = new Set();
  const deps = new Map();
  for (const [name, { manifest: m, entries }] of index) {
    if (!m || !entries) continue;
    if (["extensions", "skills", "prompts", "themes"].some((k) => Array.isArray(m.pi?.[k]) && m.pi[k].length)) {
      features.add(name);
    }
    const peers = Object.keys(m.peerDependencies ?? {}).filter((dep) => !m.peerDependenciesMeta?.[dep]?.optional);
    deps.set(name, [...new Set([...Object.keys(m.dependencies ?? {}), ...Object.keys(m.optionalDependencies ?? {}), ...peers])]);
  }
  function closure(roots) {
    const local = new Set(roots);
    const external = new Set();
    for (const name of local) {
      for (const dep of deps.get(name) ?? []) {
        if (index.has(dep)) local.add(dep);
        else external.add(dep);
      }
    }
    return { local, external };
  }
  // 默认试装有变更的功能包；只有库改动时，找真实消费它的功能入口。
  let entries = release.filter((name) => features.has(name));
  if (requested !== undefined) {
    if (!Array.isArray(requested) || requested.some((name) => !features.has(name))) {
      throw new PendingError("INVALID_TRY_ENTRY", "试装入口必须是已校验快照中的 Pi 功能包");
    }
    entries = [...new Set(requested)];
  } else if (!entries.length && release.length) {
    entries = [...features].filter((name) => {
      const { local } = closure([name]);
      return release.some((dep) => local.has(dep));
    });
  }
  const { local, external } = closure(entries);
  return {
    entries: entries.sort(),
    localCandidates: [...local].filter((n) => deps.has(n)).sort(),
    unavailable: [...local].filter((n) => !deps.has(n)).sort(),
    externalRequirements: [...external].sort(),
    note: "功能入口逐个独立试装，依赖由 npm 解析；仅列所需材料，不代表已安装或已备齐",
  };
}

/**
 * 生成只读待发报告。
 * @param {object} [options]
 * @param {string} [options.root] 仓库根（默认 process.cwd()）
 * @param {string} [options.ref] 目标提交（默认 HEAD）
 * @param {string} [options.sourceCommit] 非 git 夹具可直接给出固定提交
 * @param {string} [options.baselineFile] 基线文件；缺省读 baselinePaths(root).baselineFile
 * @param {object|string} [options.baseline] 直接注入基线记录（不写盘）
 * @param {string} [options.snapshotDir] 目标提交的开发快照目录或快照 ID
 * @param {string|string[]} [options.baselineSnapshotDir] 显式旧快照（[] 禁用）；省略时按每包来源提交、版本和 SRI 查本地缓存
 * @param {string[]} [options.tryEntries] 指定试装入口（npm 包名）
 * @param {string} [options.testBase] 测试集 git diff 基线提交
 * @param {string[]} [options.changedFiles] 直接注入变更文件列表（测试/夹具）
 * @param {object} [options.intents] 提交者意图与例外
 * @param {Date|string|number} [options.now]
 */
export function buildPending(options = {}) {
  const root = path.resolve(options.root ?? process.cwd());
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  if (!Number.isFinite(now.getTime())) throw new PendingError("INVALID_TIME", "now 不是合法时间");
  const meta = {
    root,
    baseline: { id: null, file: null, found: false },
    baselineSnapshot: { id: null, dir: null, error: null },
    snapshot: { id: null, dir: null, commit: null, dirty: null, toolchain: null, error: null, origin: null },
    test: { source: null, base: options.testBase ?? null, note: null },
    intentNotes: [],
    dependencyNotes: [],
    orderingWarnings: [],
  };

  // 基线（只读）。
  let baseline = null;
  if (options.baseline !== undefined && options.baseline !== null) {
    baseline = importBaseline(options.baseline);
    meta.baseline = { id: baseline.baselineId, file: null, found: true };
  } else {
    const file = options.baselineFile ? path.resolve(options.baselineFile) : baselinePaths(root).baselineFile;
    baseline = readBaseline(file, { required: false });
    meta.baseline = { id: baseline?.baselineId ?? null, file, found: Boolean(baseline) };
  }
  const baselineId = baseline?.baselineId ?? "baseline-missing";

  // 目标提交与快照。
  const explicitCommit = options.sourceCommit ?? null;
  if (explicitCommit !== null && !/^[0-9a-f]{7,40}$/.test(explicitCommit)) {
    throw new PendingError("INVALID_COMMIT", `sourceCommit 必须是 7-40 位小写十六进制：${explicitCommit}`);
  }
  const resolvedRef = explicitCommit ?? resolveCommit(root, options.ref ?? "HEAD");
  if (explicitCommit && options.ref) throw new PendingError("INVALID_COMMIT", "不可同时指定 ref 与 sourceCommit");
  if (!resolvedRef && (options.ref !== undefined || !options.snapshotDir)) {
    throw new PendingError("UNKNOWN_COMMIT", `无法解析目标提交 ${options.ref ?? "HEAD"}`);
  }
  const requestedCommit = resolvedRef;

  let snapshot = null;
  const snapshotResolution = resolveSnapshotDir(root, options.snapshotDir, requestedCommit);
  meta.snapshot.origin = snapshotResolution.origin;
  if (snapshotResolution.note && !snapshotResolution.dir) meta.snapshot.error = snapshotResolution.note;
  if (snapshotResolution.dir) {
    try {
      snapshot = verifySnapshot(snapshotResolution.dir, { formal: true });
      meta.snapshot.id = snapshot.snapshotId;
      meta.snapshot.dir = snapshot.snapshotDir;
      meta.snapshot.commit = snapshot.manifest.source.commit;
      meta.snapshot.dirty = snapshot.manifest.source.dirty;
      meta.snapshot.toolchain = snapshot.manifest.toolchain;
    } catch (error) {
      meta.snapshot.error = `${error.code ?? "SNAPSHOT_ERROR"}: ${error.message}`;
      if (snapshotResolution.origin !== "default") snapshot = null;
    }
  }

  const snapshotCommit = snapshot?.manifest?.source?.commit ?? null;
  let sourceCommit = requestedCommit ?? snapshotCommit;
  if (requestedCommit && snapshotCommit && !sameCommit(requestedCommit, snapshotCommit)) {
    meta.snapshot.error = `snapshot-commit-mismatch：指定提交 ${requestedCommit} 与快照提交 ${snapshotCommit} 不一致`;
  }
  if (snapshot && !meta.snapshot.error) {
    sourceCommit = snapshotCommit;
    if (baseline && snapshot.manifest.baselineId !== baselineId) {
      meta.snapshot.error = "snapshot-baseline-mismatch：快照与报告基线 ID 不一致";
    }
  }
  if (!sourceCommit) {
    throw new PendingError("UNKNOWN_COMMIT", "既无法解析目标提交也没有可比对的快照提交");
  }

  // 旧实包快照（可选；只用于逐文件比较，只读取 SRI 与基线一致的包的 tgz）。
  const oldPackages = new Map();
  meta.baselineSnapshots = [];
  const snapshotUsable = Boolean(snapshot && !meta.snapshot.error);
  const candidatePackages = snapshotUsable ? snapshot.manifest.packages : null;
  const automatic = options.baselineSnapshotDir === undefined;
  const needed = Object.keys(candidatePackages ?? {}).filter(name => {
    const pin = baseline?.packages[name];
    return pin && pin.sri !== candidatePackages[name].sri && /^[0-9a-f]{40}$/.test(pin.sourceCommit);
  });
  const matches = (manifest, name) => {
    const pin = baseline?.packages[name], pkg = manifest.packages?.[name];
    return pin && pkg && pin.sri === pkg.sri && pin.version === pkg.version &&
      (!automatic || pin.sourceCommit === manifest.source.commit);
  };
  const history = automatic
    ? (needed.length ? cachedSnapshots(root) : [])
    : [options.baselineSnapshotDir ?? []].flat().map(dir => ({ dir }));
  for (const { dir, manifest } of history) {
    if (automatic && needed.every(name => oldPackages.has(name))) break;
    if (automatic && !needed.some(name => !oldPackages.has(name) && matches(manifest, name))) continue;
    const detail = { id: null, dir: path.resolve(dir), error: null };
    try {
      const old = verifySnapshot(detail.dir, { formal: true });
      detail.id = old.snapshotId;
      for (const name of automatic ? needed : Object.keys(old.manifest.packages)) {
        if (matches(old.manifest, name) && !oldPackages.has(name)) oldPackages.set(name, old);
      }
    } catch (error) {
      if (automatic) continue; // 损坏的缓存不作证据；找不到合格旧包的项仍逐包阻断。
      detail.error = error.message;
    }
    meta.baselineSnapshots.push(detail);
  }
  meta.baselineSnapshot = meta.baselineSnapshots[0] ?? meta.baselineSnapshot;
  const byName = packageIndex(root, snapshotUsable ? snapshot : null);
  if (!byName.size) throw new PendingError("EMPTY_SNAPSHOT", "候选快照没有任何工作区包");
  const workspaces = [...byName.values()].map((info) => info.workspace);

  // 逐包判定。
  const recordPackages = {};
  const diffDetails = {};
  for (const [name, info] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const baseEntry = baseline?.packages?.[name] ?? null;
    const candEntry = candidatePackages?.[name] ?? null;
    if (!baseline) {
      recordPackages[name] = emptyEntry(name, "blocked", "无可用公开基线，不推断首次发布", {
        blockers: ["baseline-missing：无可用公开基线，不能把未知差异当首次发布"],
      });
      continue;
    }
    if (!baseEntry) {
      recordPackages[name] = emptyEntry(name, "blocked", "公开基线中没有该包，不自动推断首次发布", {
        blockers: ["baseline-missing：公开基线缺少该包，需显式登记并核实名称"],
      });
      continue;
    }
    if (!snapshotUsable) {
      const why = meta.snapshot.error || "未提供目标提交的开发快照（只读报告不打包、不联网）";
      recordPackages[name] = emptyEntry(name, "blocked", `候选不可用：${why}`, {
        blockers: [`snapshot-unavailable：${why}`],
      });
      continue;
    }
    if (info.error || (candEntry.sri === baseEntry.sri && candEntry.version !== baseEntry.version)) {
      recordPackages[name] = emptyEntry(name, "blocked", "包内清单、版本或摘要冲突", {
        blockers: [info.error ?? "version-mismatch：同一摘要对应不同版本"],
      });
      continue;
    }
    if (candEntry.sri === baseEntry.sri) {
      recordPackages[name] = emptyEntry(name, "unchanged", "打包内容摘要与核实基线一致（" + candEntry.version + "）");
      continue;
    }
    const baselineSnapshot = oldPackages.get(name);
    const diffBasisDigest = `摘要不同：基线 ${baseEntry.sri} 候选 ${candEntry.sri}`;
    if (!baselineSnapshot) {
      recordPackages[name] = emptyEntry(name, "blocked", diffBasisDigest, {
        blockers: ["digest-only-diff：仅摘要不同且无与基线一致的旧实包可比对，差异来源未明，不自动选发"],
      });
      continue;
    }
    let diff, old;
    try {
      old = readPackedPackage(baselineSnapshot, baselineSnapshot.manifest.packages[name]);
      diff = diffTarEntries(old.entries, info.entries);
    } catch (error) {
      recordPackages[name] = emptyEntry(name, "blocked", diffBasisDigest, {
        blockers: [`content-diff-failed：无法逐文件比较旧实包与候选：${error.message}`],
      });
      continue;
    }
    diffDetails[name] = diff;
    if (diff.kind === "metadata-only" || diff.kind === "permission") {
      const blockers =
        diff.kind === "permission"
          ? [`permission-diff：包内权限不同（${describeDiff(diff)}），需复核打包环境`]
          : ["toolchain-or-metadata-diff：解包内容一致但摘要不同（仅打包元数据/工具链差异），不当作功能变更"];
      recordPackages[name] = emptyEntry(name, "blocked", `存在打包元数据或权限差异：${describeDiff(diff)}`, { blockers });
      continue;
    }
    if (diff.kind === "docs-only") {
      recordPackages[name] = emptyEntry(name, "deferred", `仅随包 README/CHANGELOG 变更：${describeDiff(diff)}`, {
        reason: "仅随包文档修改，默认随下次发布带上（deferred）",
      });
      continue;
    }
    const review = needsReview(diff, old.manifest, info.manifest);
    if (review) {
      recordPackages[name] = emptyEntry(name, "blocked", describeDiff(diff), { blockers: [review] });
      continue;
    }
    if (compareVersions(candEntry.version, baseEntry.version) < 0) {
      recordPackages[name] = emptyEntry(name, "blocked", `候选版本回退：${candEntry.version} < 基线 ${baseEntry.version}`, {
        blockers: [`version-regressed：候选版本 ${candEntry.version} 低于基线 ${baseEntry.version}`],
      });
      continue;
    }
    const suggestedVersion =
      compareVersions(candEntry.version, baseEntry.version) > 0
        ? candEntry.version
        : bumpPatch(baseEntry.version);
    recordPackages[name] = emptyEntry(
      name,
      "pending",
      `打包内容与基线不同：${describeDiff(diff)}`,
      { suggestedVersion },
    );
    const prior = requiredRanges(old.manifest);
    for (const [dep, range] of Object.entries(requiredRanges(info.manifest))) {
      if (range !== prior[dep]) addMinimum(recordPackages[name], dep, range);
    }
  }

  // 提交者意图（暂缓/阻断/建议版本/最低依赖/依赖新接口）。
  applyIntents(recordPackages, options.intents, meta);

  const releaseOrder = planRelease(recordPackages, baseline, byName, meta);

  // 组装 A0 严格 pending 记录。
  const recordMaterial = { sourceCommit, baselineId, packages: recordPackages };
  const pendingId = derivePendingId({ ...recordMaterial, snapshotId: meta.snapshot.id });
  const rawRecord = {
    format: RECORD_FORMAT,
    formatVersion: FORMAT_VERSION,
    kind: PENDING_KIND,
    pendingId,
    createdAt: isoNow(now),
    sourceCommit,
    baselineId,
    packages: recordPackages,
  };
  const record = validateRecord(rawRecord, { expectedKind: PENDING_KIND });

  // 测试集：复用 ci-changed.mjs（不改 CI 选择语义）。
  const graph = testGraph(root, byName, workspaces);
  let testSelection;
  let testFiles = null;
  if (Array.isArray(options.changedFiles)) {
    testFiles = options.changedFiles;
    meta.test.source = "provided-files";
  } else if (options.testBase) {
    try {
      testFiles = gitChangedFiles(root, options.testBase, sourceCommit);
      meta.test.source = `git:${options.testBase}..${sourceCommit}`;
    } catch (error) {
      meta.test.note = `git diff 不可用（${error.message}），扩大到全部测试`;
      meta.test.source = "fail-open-git";
    }
  }
  if (testFiles !== null) {
    testSelection = select(testFiles, workspaces, graph);
  } else {
    const anyBlocked = Object.values(recordPackages).some((entry) => entry.status === "blocked");
    if (anyBlocked || meta.test.note) {
      // 变更未知时仅扩大测试集，发布集保留独立判定。
      testSelection = {
        pkgs: workspaces.map(wsBasename).sort(),
        all: true,
        why: meta.test.note || "存在基线/快照未知的包，测试集 fail-open 到全仓（发布集不随之扩大）",
      };
      meta.test.source = meta.test.source || "fail-open-unknown";
    } else {
      const changedNames = Object.entries(recordPackages)
        .filter(([, entry]) => entry.status === "pending" || entry.status === "deferred")
        .map(([name]) => name);
      testFiles = changedNames.map((name) => `${byName.get(name).workspace}/package.json`);
      testSelection = select(testFiles, workspaces, graph);
      meta.test.source = "content-diff";
    }
  }

  const testPackages = [...byName].filter(([, info]) =>
    testSelection.all || testSelection.pkgs.includes(wsBasename(info.workspace))).map(([name]) => name).sort();

  const reasons = {};
  for (const [name, entry] of Object.entries(recordPackages)) {
    reasons[name] = {
      baselineVersion: baseline?.packages[name]?.version ?? null,
      candidateVersion: candidatePackages?.[name]?.version ?? null,
      status: entry.status,
      reason: entry.reason ?? entry.diffBasis,
      diffBasis: entry.diffBasis,
      blockers: entry.blockers ?? [],
      ...(entry.minDependencies && Object.keys(entry.minDependencies).length > 0
        ? { minDependencies: entry.minDependencies }
        : {}),
      ...(diffDetails[name] ? { changes: diffDetails[name] } : {}),
    };
  }

  return {
    record,
    sets: {
      test: {
        packages: testPackages,
        matrixKeys: testSelection.pkgs,
        all: testSelection.all,
        why: testSelection.why,
        source: meta.test.source,
        ...(testFiles ? { files: testFiles } : {}),
      },
      tryInstall: trialSelection(byName, releaseOrder, options.tryEntries),
      release: {
        packages: releaseOrder,
        order: releaseOrder,
        reasons: Object.fromEntries(
          releaseOrder.map((name) => [
            name,
            {
              suggestedVersion: recordPackages[name].suggestedVersion,
              minDependencies: recordPackages[name].minDependencies ?? {},
              diffBasis: recordPackages[name].diffBasis,
              reason: recordPackages[name].reason ?? recordPackages[name].diffBasis,
            },
          ]),
        ),
      },
    },
    reasons,
    summary: {
      total: Object.keys(recordPackages).length,
      unchanged: Object.values(recordPackages).filter((e) => e.status === "unchanged").length,
      pending: Object.values(recordPackages).filter((e) => e.status === "pending").length,
      deferred: Object.values(recordPackages).filter((e) => e.status === "deferred").length,
      blocked: Object.values(recordPackages).filter((e) => e.status === "blocked").length,
    },
    meta,
  };
}

// ───────────────────────────── CLI（只读） ─────────────────────────────

function formatHuman(report) {
  const { record, sets, reasons, summary, meta } = report;
  const lines = [];
  lines.push("待发报告（只读；不联网、不改版本文件、不打包）");
  lines.push(`源码提交: ${record.sourceCommit}`);
  lines.push(`基线: ${meta.baseline.found ? record.baselineId : "缺失（baseline-missing）"}`);
  lines.push(
    `快照: ${
      meta.snapshot.id ? `${meta.snapshot.id}（${meta.snapshot.commit}）` : `不可用：${meta.snapshot.error ?? "未提供"}`
    }`,
  );
  if (meta.snapshot.id && meta.snapshot.error) lines.push("快照冲突: " + meta.snapshot.error);
  for (const item of meta.baselineSnapshots) lines.push("旧实包快照: " + (item.id ?? item.error));
  lines.push(
    `统计: 共 ${summary.total}，unchanged ${summary.unchanged}，pending ${summary.pending}，deferred ${summary.deferred}，blocked ${summary.blocked}`,
  );
  lines.push("");
  lines.push(
    `发布集: ${sets.release.packages.length ? sets.release.packages.join(", ") : "（空）"}`,
  );
  for (const name of sets.release.packages) {
    const info = sets.release.reasons[name];
    const deps = Object.entries(info.minDependencies || {})
      .map(([dep, range]) => `${dep} ${range}`)
      .join(", ");
    lines.push(`  - ${name}@${reasons[name].baselineVersion} → ${info.suggestedVersion}: ${info.diffBasis}${deps ? `（下限 ${deps}）` : ""}`);
    if (info.reason !== info.diffBasis) lines.push(`    说明: ${info.reason}`);
  }
  lines.push(
    `试装集: 功能包=[${sets.tryInstall.entries.join(", ")}]，本地候选闭包=[${sets.tryInstall.localCandidates.join(", ")}]`,
  );
  lines.push(
    `测试集: all=${sets.test.all}（${sets.test.why}）pkgs=[${sets.test.packages.join(", ")}]`,
  );
  if (sets.tryInstall.externalRequirements.length) lines.push("试装仓外依赖（待核实）: " + sets.tryInstall.externalRequirements.join(", "));
  if (sets.tryInstall.unavailable.length) lines.push("试装缺失候选: " + sets.tryInstall.unavailable.join(", "));
  const others = Object.entries(reasons).filter(([, r]) => r.status === "deferred" || r.status === "blocked");
  if (others.length > 0) {
    lines.push("");
    lines.push("暂缓及阻断原因:");
    for (const [name, info] of others) {
      const blockers = info.blockers?.length ? ` | 阻塞: ${info.blockers.join("；")}` : "";
      lines.push(`  - ${name} [${info.status}]: ${info.reason}${blockers}`);
    }
  }
  if (meta.intentNotes.length) {
    lines.push("");
    for (const note of meta.intentNotes) lines.push(`意图备注: ${note}`);
  }
  if (meta.dependencyNotes.length) {
    lines.push("");
    for (const note of meta.dependencyNotes) lines.push(`依赖备注: ${note}`);
  }
  if (meta.orderingWarnings.length) {
    lines.push("");
    for (const note of meta.orderingWarnings) lines.push(`顺序警告: ${note}`);
  }
  lines.push("");
  lines.push("提示：本报告不访问 npm、不写盘、不改版本；发布仍需人工确认与后续冻结批次。");
  return lines.join("\n");
}

function parseArgs(argv) {
  const options = { json: false };
  const rest = [...argv];
  while (rest.length > 0) {
    const arg = rest.shift();
    if (arg === "--json") { options.json = true; continue; }
    if (arg === "-h" || arg === "--help") { options.help = true; continue; }
    const flags = {
      "--ref": "ref", "--base": "testBase", "--baseline": "baselineFile", "--snapshot": "snapshotDir",
      "--baseline-snapshot": "baselineSnapshotDir", "--source-commit": "sourceCommit",
      "--try": "tryEntries", "--intents": "intents",
    };
    if (!Object.hasOwn(flags, arg)) throw new PendingError("INVALID_ARGUMENT", "未知参数：" + arg);
    const key = flags[arg];
    const value = rest.shift();
    if (!value?.trim() || value.startsWith("-")) throw new PendingError("INVALID_ARGUMENT", "缺少参数值：" + arg);
    if (key === "tryEntries" || key === "baselineSnapshotDir") (options[key] ??= []).push(value);
    else if (Object.hasOwn(options, key)) throw new PendingError("INVALID_ARGUMENT", "重复参数：" + arg);
    else options[key] = key === "intents" ? JSON.parse(fs.readFileSync(value, "utf8")) : value;
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  if (options.help) {
    console.log(
      "用法: python3 bin/pi-plugins pending [--json] [--ref <ref>] [--baseline <file>] " +
        "[--snapshot <dir-or-id>] [--baseline-snapshot <dir>]... [--base <ref>] [--try <npm-name>]... [--intents <file.json>]\n" +
        "默认查看 HEAD 与本地基线；未备齐材料显示 blocked，不联网、不构建、不安装。\n" +
        "--base 只限定测试差异；--try 指定试装功能入口。默认按基线来源提交、版本和 SRI 查旧包缓存；指定旧快照（可重复）则仅用指定目录。\n" +
        '意图 JSON 示例：{"pi-agent-handoff":{"requiresNewApi":{"pi-plugin-kit":"0.6.22"}}}',
    );
    return 0;
  }
  try {
    const report = buildPending(options);
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatHuman(report));
    return 0;
  } catch (error) {
    console.error(`pending 失败：${error.code ? `${error.code}: ` : ""}${error.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
