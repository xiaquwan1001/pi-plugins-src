// scripts/release/pending.mjs — A2：只读待发报告与选包（设计报告 §3、§4.5）
//
// 口径：
//   1. 从每包已核实公开基线算到指定提交（开发快照），分别给出「测试集 / 试装集 / 发布集」及原因。
//   2. 只读、离线：不联网、不调用 npm view / npm pack / 安装，不写任何文件，不改版本文件。
//      未指定基线/快照时安全降级为 blocked（绝不推断首次发布，也不自动选发）。
//   3. 测试集复用 scripts/ci-changed.mjs 的 select/loadDependencyGraph（不改 CI 选择语义）；
//      测试集 fail-open 到全仓也不扩大发布集。
//   4. 发布集判定不能只看 SRI：
//        - SRI 与基线一致            → unchanged；
//        - 有旧实包（SRI 与基线一致）→ 逐文件比较真实打包内容；
//            解包内容一致但字节不同 → blocked（仅打包元数据/工具链差异）；
//            仅权限不同             → blocked（权限差异需复核）；
//            仅 README/CHANGELOG    → deferred（默认随下次发布带上）；
//            其它内容差异           → pending（按版本给出建议）；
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

import { loadDependencyGraph, select } from "../ci-changed.mjs";
import { baselinePaths, compareVersions, readBaseline } from "./baseline.mjs";
import { FORMAT_VERSION, PENDING_STATUSES, RECORD_FORMAT, validateRecord } from "./records.mjs";
import { snapshotPaths, verifySnapshot } from "./snapshot.mjs";

export const PENDING_KIND = "pending";
export const PENDING_SETS = Object.freeze(["test", "tryInstall", "release"]);
export const DOC_ONLY_RE = /(^|\/)(readme|changelog)(\.[a-z0-9]+)?$/i;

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

function satisfiesMinRange(range, version) {
  const text = String(range).trim();
  if (/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(text)) return compareVersions(version, text) === 0;
  const ge = /^>=\s*(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(text);
  if (ge) return compareVersions(version, ge[1]) >= 0;
  return false;
}

// ───────────────────────────── 工作区与提交解析 ─────────────────────────────

function discoverPackageIndex(root, workspaces) {
  const byName = new Map();
  for (const workspace of workspaces) {
    const manifestFile = path.join(root, workspace, "package.json");
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    } catch (error) {
      throw new PendingError("WORKSPACE_MANIFEST", `读取 ${workspace}/package.json 失败：${error.message}`);
    }
    if (!manifest || typeof manifest.name !== "string" || manifest.name.trim() === "") {
      throw new PendingError("WORKSPACE_MANIFEST", `${workspace}/package.json 缺少合法 npm 包名`);
    }
    if (byName.has(manifest.name)) {
      throw new PendingError("DUPLICATE_PACKAGE_NAME", `workspace 包名重复：${manifest.name}`);
    }
    byName.set(manifest.name, { name: manifest.name, workspace, manifest });
  }
  return byName;
}

function gitOut(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function resolveCommit(root, ref) {
  if (!ref) return null;
  try {
    const out = gitOut(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
    if (/^[0-9a-f]{40}$/.test(out)) return out;
  } catch {
    // 非 git 仓或 ref 不可达：短 SHA 仍可作为固定输入（测试夹具）。
  }
  if (/^[0-9a-f]{7,40}$/.test(ref)) return ref;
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
  const out = gitOut(root, ["diff", "--name-only", "--no-renames", `${base}..${head}`]);
  return out ? out.split("\n").filter(Boolean) : [];
}

// ───────────────────────────── tgz 内容比较（真实打包文件） ─────────────────────────────

function readTarEntries(tgzBytes) {
  let tar;
  try {
    tar = zlib.gunzipSync(tgzBytes);
  } catch (error) {
    throw new PendingError("TARBALL_CORRUPT", `无法解压 .tgz：${error.message}`);
  }
  const readStr = (buf, start, len) => {
    const slice = buf.subarray(start, start + len);
    const zero = slice.indexOf(0);
    return slice.subarray(0, zero === -1 ? slice.length : zero).toString("utf8");
  };
  const entries = new Map();
  let offset = 0;
  let paxPath = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = readStr(header, 0, 100);
    const prefix = readStr(header, 345, 155);
    const mode = parseInt(readStr(header, 100, 8).trim() || "0", 8) & 0o777;
    const size = parseInt(readStr(header, 124, 12).trim() || "0", 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, Math.min(dataStart + size, tar.length));
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === "g") continue;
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
    if (!name) continue;
    if (type === "0" || type === "\0" || type === "7") {
      entries.set(name, { type: "file", mode, sha256: sha256Hex(data) });
    } else if (type === "5") {
      entries.set(name, { type: "dir", mode, sha256: null });
    } else {
      entries.set(name, { type: "other", mode, sha256: null });
    }
  }
  return entries;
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
    if (base.type !== cand.type || base.sha256 !== cand.sha256) changed.push(name);
    else if (base.mode !== cand.mode) modeChanged.push(name);
  }
  for (const name of baseEntries.keys()) {
    if (!candEntries.has(name)) removed.push(name);
  }
  added.sort();
  removed.sort();
  changed.sort();
  modeChanged.sort();
  const contentPaths = [...added, ...removed, ...changed];
  if (contentPaths.length === 0) {
    return {
      kind: modeChanged.length ? "mode-only" : "metadata-only",
      added,
      removed,
      changed,
      modeChanged,
    };
  }
  const docsOnly = contentPaths.every((p) => DOC_ONLY_RE.test(p));
  return { kind: docsOnly ? "docs-only" : "content", added, removed, changed, modeChanged };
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
  const snapshotsDir = snapshotPaths(root).snapshotsDir;
  if (!fs.existsSync(snapshotsDir)) return { dir: null, origin: "default", note: "未提供快照且默认缓存目录不存在" };
  const matches = [];
  for (const entry of fs.readdirSync(snapshotsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("snapshot-")) continue;
    const manifestFile = path.join(snapshotsDir, entry.name, "manifest.json");
    if (!fs.existsSync(manifestFile)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      if (manifest?.source?.dirty === true) continue;
      if (requestedCommit && sameCommit(manifest?.source?.commit, requestedCommit)) {
        matches.push(path.join(snapshotsDir, entry.name));
      }
    } catch {
      // 损坏的默认缓存快照不作为候选。
    }
  }
  if (matches.length === 1) return { dir: matches[0], origin: "default" };
  if (matches.length > 1) {
    return { dir: null, origin: "default", note: `默认缓存中有 ${matches.length} 个同提交快照，需显式指定` };
  }
  return { dir: null, origin: "default", note: "未提供快照且默认缓存中没有该提交的干净快照" };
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

function applyIntents(recordPackages, intents, meta) {
  if (!intents) return;
  for (const [name, intent] of Object.entries(intents)) {
    if (!Object.hasOwn(recordPackages, name)) {
      throw new PendingError("INVALID_INTENT", `intents 指向未知包：${name}`);
    }
    if (!intent || typeof intent !== "object" || Array.isArray(intent)) {
      throw new PendingError("INVALID_INTENT", `包 ${name} 的 intent 必须是对象`);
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
        if (typeof intent.diffBasis === "string" && intent.diffBasis.trim()) entry.diffBasis = intent.diffBasis;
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
      entry.minDependencies = { ...(entry.minDependencies || {}), ...intent.minDependencies };
    }
    if (intent.requiresNewApi && entry.status !== "unchanged") {
      const pairs = Array.isArray(intent.requiresNewApi)
        ? intent.requiresNewApi.map((item) => [item.package, item.minimum])
        : Object.entries(intent.requiresNewApi);
      for (const [dep, minimum] of pairs) {
        if (typeof dep !== "string" || typeof minimum !== "string") {
          throw new PendingError("INVALID_INTENT", `包 ${name} 的 requiresNewApi 条目不合法`);
        }
        const range = /^[^\d]*$/.test(minimum) ? minimum : `>=${minimum}`;
        entry.minDependencies = { ...(entry.minDependencies || {}), [dep]: range };
      }
    }
  }
}

function plannedVersionOf(name, recordPackages, candidatePackages, baseline) {
  const entry = recordPackages[name];
  if (entry && entry.status === "pending" && typeof entry.suggestedVersion === "string") {
    return entry.suggestedVersion;
  }
  const candidate = candidatePackages?.[name];
  if (candidate && typeof candidate.version === "string") return candidate.version;
  const base = baseline?.packages?.[name];
  if (base && typeof base.version === "string") return base.version;
  return null;
}

function checkMinDependencies(recordPackages, candidatePackages, baseline, knownWorkspaces, meta) {
  for (const [name, entry] of Object.entries(recordPackages)) {
    if (entry.status === "blocked" || entry.status === "unchanged") continue;
    const deps = entry.minDependencies || {};
    for (const [dep, range] of Object.entries(deps)) {
      if (!knownWorkspaces.has(dep)) {
        meta.dependencyNotes.push(`${name}: 外部依赖下限 ${dep}${range} 未在本仓候选内核实`);
        continue;
      }
      const depVersion = plannedVersionOf(dep, recordPackages, candidatePackages, baseline);
      if (!depVersion) {
        entry.blockers = [...entry.blockers, `minDependency-unresolved：依赖 ${dep} 无候选或基线版本`];
        continue;
      }
      if (!satisfiesMinRange(range, depVersion)) {
        entry.blockers = [
          ...entry.blockers,
          `minDependency-unsatisfied：${dep}@${depVersion} 不满足 ${name} 要求的 ${dep}${range}`,
        ];
      }
      if (recordPackages[dep] && recordPackages[dep].status === "blocked") {
        entry.blockers = [...entry.blockers, `dependency-blocked：依赖 ${dep} 尚未就绪`];
      }
    }
    if (entry.blockers.length > 0 && entry.status === "pending") {
      entry.status = "blocked";
      entry.suggestedVersion = null;
    }
  }
}

function orderReleaseNames(recordPackages) {
  const pending = Object.entries(recordPackages)
    .filter(([, entry]) => entry.status === "pending")
    .map(([name]) => name)
    .sort();
  const pendingSet = new Set(pending);
  const deps = new Map(
    pending.map((name) => {
      const list = Object.keys(recordPackages[name].minDependencies || {})
        .filter((dep) => pendingSet.has(dep) && dep !== name)
        .sort();
      return [name, list];
    }),
  );
  const order = [];
  const state = new Map();
  const warnings = [];
  const visit = (name, trail) => {
    const st = state.get(name) || 0;
    if (st === 2) return true;
    if (st === 1) {
      const cycle = [...trail.slice(trail.indexOf(name)), name];
      warnings.push(`minDependencies 出现循环：${cycle.join(" -> ")}`);
      return false;
    }
    state.set(name, 1);
    for (const dep of deps.get(name) || []) {
      if (!visit(dep, [...trail, name])) return false;
    }
    state.set(name, 2);
    order.push(name);
    return true;
  };
  for (const name of pending) {
    if (!visit(name, [])) {
      return { order: [], warnings };
    }
  }
  return { order, warnings };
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
 * @param {string} [options.baselineSnapshotDir] 旧实包快照（仅用于逐文件比较，只读）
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

  let rootPkg;
  try {
    rootPkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  } catch (error) {
    throw new PendingError("ROOT_MANIFEST", `读取根 package.json 失败：${error.message}`);
  }
  const workspaces = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
  if (workspaces.length === 0) throw new PendingError("INVALID_WORKSPACES", "根 package.json 缺少 workspaces");
  const byName = discoverPackageIndex(root, workspaces);

  // 基线（只读）。
  let baseline = null;
  if (options.baseline !== undefined && options.baseline !== null) {
    baseline = loadBaselineInput(options.baseline);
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
  if (!resolvedRef && !options.snapshotDir) {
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
  if (!sourceCommit) {
    throw new PendingError("UNKNOWN_COMMIT", "既无法解析目标提交也没有可比对的快照提交");
  }

  // 旧实包快照（可选；只用于逐文件比较，只读取 SRI 与基线一致的包的 tgz）。
  let baselineSnapshot = null;
  if (options.baselineSnapshotDir) {
    try {
      baselineSnapshot = verifySnapshot(path.resolve(options.baselineSnapshotDir), { formal: false });
      meta.baselineSnapshot = { id: baselineSnapshot.snapshotId, dir: baselineSnapshot.snapshotDir, error: null };
    } catch (error) {
      meta.baselineSnapshot.error = `${error.code ?? "SNAPSHOT_ERROR"}: ${error.message}`;
    }
  }

  const snapshotUsable =
    snapshot !== null && !(meta.snapshot.error || "").startsWith("snapshot-commit-mismatch");
  const candidatePackages = snapshotUsable ? snapshot.manifest.packages : null;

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
    if (!candEntry) {
      recordPackages[name] = emptyEntry(name, "blocked", "开发快照缺少该包", {
        blockers: ["snapshot-missing-package：快照 manifest 中没有该包，不推断已删除或未发布"],
      });
      continue;
    }
    if (candEntry.sri === baseEntry.sri) {
      recordPackages[name] = emptyEntry(name, "unchanged", `打包内容摘要与核实基线一致（${candEntry.version}）`);
      continue;
    }
    // SRI 不同：必须有与基线摘要一致的旧实包才能逐文件比对，否则不自动选发。
    const baseSnapEntry =
      baselineSnapshot && baselineSnapshot.manifest.packages[name]?.sri === baseEntry.sri &&
      baselineSnapshot.manifest.packages[name]?.version === baseEntry.version
        ? baselineSnapshot.manifest.packages[name]
        : null;
    const diffBasisDigest = `摘要不同：基线 ${baseEntry.sri} 候选 ${candEntry.sri}`;
    if (!baseSnapEntry) {
      recordPackages[name] = emptyEntry(name, "blocked", diffBasisDigest, {
        blockers: ["digest-only-diff：仅摘要不同且无与基线一致的旧实包可比对，差异来源未明，不自动选发"],
      });
      continue;
    }
    let diff;
    try {
      const oldBytes = fs.readFileSync(path.join(baselineSnapshot.snapshotDir, ...baseSnapEntry.artifact.split("/")));
      const newBytes = fs.readFileSync(path.join(snapshot.snapshotDir, ...candEntry.artifact.split("/")));
      diff = diffTarEntries(readTarEntries(oldBytes), readTarEntries(newBytes));
    } catch (error) {
      recordPackages[name] = emptyEntry(name, "blocked", diffBasisDigest, {
        blockers: [`content-diff-failed：无法逐文件比较旧实包与候选：${error.message}`],
      });
      continue;
    }
    diffDetails[name] = diff;
    if (diff.kind === "metadata-only" || diff.kind === "mode-only") {
      const blockers =
        diff.kind === "mode-only"
          ? [`permission-diff：解包内容一致但权限不同（${describeDiff(diff)}），需复核打包环境`]
          : ["toolchain-or-metadata-diff：解包内容一致但摘要不同（仅打包元数据/工具链差异），不当作功能变更"];
      recordPackages[name] = emptyEntry(name, "blocked", `仅打包元数据/权限差异：${describeDiff(diff)}`, { blockers });
      continue;
    }
    if (diff.kind === "docs-only") {
      recordPackages[name] = emptyEntry(name, "deferred", `仅随包 README/CHANGELOG 变更：${describeDiff(diff)}`, {
        reason: "仅随包文档修改，默认随下次发布带上（deferred）",
      });
      continue;
    }
    // 真实内容差异。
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
  }

  // 提交者意图（暂缓/阻断/建议版本/最低依赖/依赖新接口）。
  applyIntents(recordPackages, options.intents, meta);

  // 依赖下限核对（用本批计划发布版本，而不是候选源码版本）。
  const knownWorkspaces = new Set(byName.keys());
  let snapshotForCheck = snapshotUsable ? candidatePackages : null;
  checkMinDependencies(recordPackages, snapshotForCheck, baseline, knownWorkspaces, meta);

  // 发布顺序（先库后消费者），循环依赖阻断相关包。
  const orderResult = orderReleaseNames(recordPackages);
  meta.orderingWarnings = orderResult.warnings;
  if (orderResult.warnings.length > 0) {
    // 有环：把环内无法排序的 pending 包降为 blocked，不自动放行。
    const pendingNames = Object.entries(recordPackages)
      .filter(([, entry]) => entry.status === "pending")
      .map(([name]) => name);
    const ordered = new Set(orderResult.order);
    for (const name of pendingNames) {
      if (!ordered.has(name)) {
        const entry = recordPackages[name];
        entry.status = "blocked";
        entry.blockers = [...(entry.blockers || []), ...orderResult.warnings];
        entry.suggestedVersion = null;
      }
    }
  }
  const releaseOrder = orderReleaseNames(recordPackages).order;

  // 组装 A0 严格 pending 记录。
  const recordMaterial = { sourceCommit, baselineId, packages: recordPackages };
  const pendingId = derivePendingId(recordMaterial);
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
  const graph = loadDependencyGraph(root, workspaces);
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
      meta.test.note = `baseline diff 不可用（${error.message}），改用内容差异推导`;
    }
  }
  if (testFiles !== null) {
    testSelection = select(testFiles, workspaces, graph);
    if (!meta.test.source) meta.test.source = "content-diff";
  } else {
    const anyBlocked = Object.values(recordPackages).some((entry) => entry.status === "blocked");
    if (anyBlocked) {
      // 变更未知时测试集 fail-open 到全仓，但发布集仍是 blocked 的包（不扩大发布集）。
      testSelection = {
        pkgs: workspaces.map(wsBasename).sort(),
        all: true,
        why: "存在基线/快照未知的包，测试集 fail-open 到全仓（发布集不随之扩大）",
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

  // 试装集：只把要试的功能包交给安装器；沿运行时依赖闭包列本地候选，其余交给 npm。
  const tryEntries = [...releaseOrder];
  const closure = new Set(tryEntries);
  const queue = [...tryEntries];
  while (queue.length > 0) {
    const name = queue.shift();
    const deps =
      candidatePackages?.[name]?.dependencies ??
      (() => {
        const manifest = byName.get(name)?.manifest ?? {};
        const merged = {};
        for (const field of ["peerDependencies", "dependencies", "optionalDependencies"]) {
          if (manifest[field] && typeof manifest[field] === "object") {
            Object.assign(merged, manifest[field]);
          }
        }
        return merged;
      })();
    for (const depName of Object.keys(deps || {})) {
      if (byName.has(depName) && !closure.has(depName)) {
        closure.add(depName);
        queue.push(depName);
      }
    }
  }

  const reasons = {};
  for (const [name, entry] of Object.entries(recordPackages)) {
    reasons[name] = {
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
        packages: testSelection.pkgs,
        all: testSelection.all,
        why: testSelection.why,
        source: meta.test.source,
        ...(testFiles ? { files: testFiles } : {}),
      },
      tryInstall: {
        entries: tryEntries,
        localCandidates: [...closure].sort(),
        note: "只把功能包交给安装器，内部库由 npm 解析；不把全家桶塞进消费者根目录",
      },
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

function loadBaselineInput(input) {
  // 复用 baseline.mjs 的严格导入；不写盘。
  if (typeof input === "string") return parseBaselineString(input);
  if (input && typeof input === "object" && ("kind" in input || "format" in input)) {
    return validateRecord(input, { expectedKind: "baseline" });
  }
  throw new PendingError("INVALID_BASELINE_INPUT", "options.baseline 必须是 baseline 记录或 JSON 字符串");
}

function parseBaselineString(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new PendingError("INVALID_BASELINE_INPUT", `基线 JSON 解析失败：${error.message}`);
  }
  return validateRecord(parsed, { expectedKind: "baseline" });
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
  if (meta.baselineSnapshot.id) lines.push(`旧实包快照: ${meta.baselineSnapshot.id}`);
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
      .map(([dep, range]) => `${dep}${range}`)
      .join(", ");
    lines.push(`  - ${name} → ${info.suggestedVersion}: ${info.diffBasis}${deps ? `（下限 ${deps}）` : ""}`);
  }
  lines.push(
    `试装集: 功能包=[${sets.tryInstall.entries.join(", ")}]，本地候选闭包=[${sets.tryInstall.localCandidates.join(", ")}]`,
  );
  lines.push(
    `测试集: all=${sets.test.all}（${sets.test.why}）pkgs=[${sets.test.packages.join(", ")}]`,
  );
  const others = Object.entries(reasons).filter(([, r]) => r.status !== "unchanged");
  if (others.length > 0) {
    lines.push("");
    lines.push("非 unchanged 包及原因:");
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
    if (arg === "--json") options.json = true;
    else if (arg === "--ref") options.ref = rest.shift();
    else if (arg === "--base") options.testBase = rest.shift();
    else if (arg === "--baseline") options.baselineFile = rest.shift();
    else if (arg === "--snapshot") options.snapshotDir = rest.shift();
    else if (arg === "--baseline-snapshot") options.baselineSnapshotDir = rest.shift();
    else if (arg === "--source-commit") options.sourceCommit = rest.shift();
    else if (arg === "-h" || arg === "--help") options.help = true;
    else throw new PendingError("INVALID_ARGUMENT", `未知参数：${arg}`);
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
      "用法: node scripts/release/pending.mjs [--json] [--ref <ref>] [--baseline <file>] " +
        "[--snapshot <dir-or-id>] [--baseline-snapshot <dir>] [--base <ref>]",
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

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  process.exit(main(process.argv.slice(2)));
}
