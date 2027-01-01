// D1: read-only policy over A2. No packing, checkout, registry lookup or version writes.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { baselinePaths, compareVersions, importBaseline, parseVersion, readBaseline } from "./baseline.mjs";
import { buildPending, caretFloor, intersectCaret, stable } from "./pending.mjs";
import { verifySnapshot } from "./snapshot.mjs";

const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const levels = ["patch", "minor", "major"];

export function digest(value) {
  const json = JSON.stringify(value, (_, item) => plain(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  return createHash("sha256").update(json).digest("hex");
}

export function planBaseline({ root = process.cwd(), baseline, baselineFile }) {
  if (baseline != null && baselineFile != null) throw new Error("基线输入不唯一");
  return baseline != null ? importBaseline(baseline) :
    readBaseline(baselineFile ?? baselinePaths(root).baselineFile, { required: false });
}

function bump(version, level) {
  const { major, minor, patch } = parseVersion(version);
  if (level === "major") return `${major + 1}.0.0`;
  if (level === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

// Levels are relative to the *same published version*, never to the previous intent.
function proposedVersion({ baselineVersion: base, candidateVersion: current }, changes) {
  if (!stable(base) || !stable(current)) throw new Error("非稳定版本需要单独复核");
  const versions = [bump(base, "patch"), current];
  for (const { level, suggestedVersion } of changes) {
    if (level !== undefined) {
      if (!levels.includes(level)) throw new Error("未知版本级别");
      versions.push(bump(base, level));
    }
    if (suggestedVersion !== undefined) {
      if (!stable(suggestedVersion) || compareVersions(suggestedVersion, base) !== 1) throw new Error("建议版本须高于基线");
      versions.push(suggestedVersion);
    }
  }
  if (!versions.every(stable)) throw new Error("版本溢出");
  return versions.sort(compareVersions).at(-1);
}

// Only the range subset understood by A2. Never widen a pin or drop a stronger floor.
function intersect(a, b, dep) {
  if (a === b || b === "*") return a;
  if (a === "*") return b;
  if (caretFloor(a) || caretFloor(b)) return intersectCaret(a, b, dep);
  const x = a.replace(/^>=\s*/, ""), y = b.replace(/^>=\s*/, "");
  if (stable(x) && stable(y)) {
    const cmp = compareVersions(x, y);
    if (b.startsWith(">=") && cmp >= 0) return a;
    if (a.startsWith(">=") && cmp <= 0) return b;
  }
  throw new Error(`依赖范围冲突：${dep}`);
}

function combine(changes, declared, versions, locals) {
  const floors = new Map(Object.entries(declared).filter(([dep]) => locals.has(dep)));
  const blockers = [], reasons = [];
  let deferred = false;
  function demand(dep, value, api) {
    if (!Object.hasOwn(declared, dep)) throw new Error(`未声明运行依赖：${dep}`);
    if (value === "batch") {
      value = versions.get(dep);
      api = true;
    }
    const floor = (!api && caretFloor(value)) || (typeof value === "string" && value.replace(/^>=\s*/, ""));
    if (!stable(floor)) throw new Error(`缺少明确依赖下限：${dep}`);
    const range = api ? `>=${floor}` : value;
    floors.set(dep, intersect(floors.get(dep) ?? declared[dep], range, dep));
  }
  for (const change of changes) {
    const { status, reason, minDependencies, requiresNewApi } = change;
    if (![undefined, "pending", "blocked", "deferred"].includes(status)) throw new Error("意图状态无效");
    if (reason !== undefined) {
      if (typeof reason !== "string" || !reason.trim()) throw new Error("缺少变更说明");
      reasons.push(reason);
    }
    if (status === "deferred") deferred = true;
    if (status === "blocked") blockers.push(...(change.blockers ?? [reason || "提交者标记阻断"]));
    if (minDependencies !== undefined) {
      if (!plain(minDependencies)) throw new Error("依赖下限格式无效");
      for (const [dep, range] of Object.entries(minDependencies)) demand(dep, range, false);
    }
    if (requiresNewApi !== undefined) {
      const rows = Array.isArray(requiresNewApi) ? requiresNewApi.map(i => [i.package, i.minimum]) :
        plain(requiresNewApi) ? Object.entries(requiresNewApi) : [];
      if (!rows.length) throw new Error("缺少新接口依赖下限");
      for (const [dep, value] of rows) demand(dep, value, true);
    }
  }
  if (blockers.length) return { status: "blocked", blockers };
  if (deferred) return { status: "deferred", reason: reasons.join("；") || "提交者暂缓" };
  for (const [dep, range] of floors) {
    if (!caretFloor(range) && !stable(range.replace(/^>=\s*/, ""))) throw new Error(`缺少可核实依赖下限：${dep}`);
  }
  return { minDependencies: Object.fromEntries(floors), ...(reasons.length && { reason: reasons.join("；") }) };
}

function mergedIntents(facts, snapshot, intents) {
  if (!plain(intents)) throw new Error("意图应按 npm 名索引");
  const allowed = ["level", "suggestedVersion", "status", "blockers", "reason", "minDependencies", "requiresNewApi"];
  const changes = new Map(), versions = new Map(), result = new Map();
  for (const [name, value] of Object.entries(intents)) {
    if (!Object.hasOwn(facts.reasons, name)) throw new Error(`未知包：${name}`);
    const list = Array.isArray(value) ? value : [value];
    for (const item of list) {
      if (!plain(item) || Object.keys(item).some(k => !allowed.includes(k)) ||
          (item.blockers !== undefined && (item.status !== "blocked" || !Array.isArray(item.blockers) || !item.blockers.length))) {
        throw new Error(`意图字段无效：${name}`);
      }
    }
    changes.set(name, list);
  }
  const locals = new Set(Object.keys(facts.reasons));
  // A2's first provisional order may be blocked by a floor which a higher bump will meet.
  for (const [name, info] of Object.entries(facts.reasons)) {
    if (info.changes?.kind !== "content") continue; // No resurrecting a revert or a docs-only change.
    try {
      versions.set(name, proposedVersion(info, changes.get(name) ?? []));
    } catch (error) {
      result.set(name, { status: "blocked", blockers: [error.message] });
    }
  }
  for (const [name, suggestedVersion] of versions) {
    try {
      const declared = snapshot.packages[name].dependencies;
      const merged = combine(changes.get(name) ?? [], declared, versions, locals);
      result.set(name, { suggestedVersion, ...merged });
    } catch (error) {
      result.set(name, { status: "blocked", blockers: [error.message] });
    }
  }
  return Object.fromEntries(result);
}

// A hotfix is a reviewed, single patch on the published commit, not a filter over moving HEAD.
function checkEmergency(root, emergency, plan, baseline, snapshot, history) {
  const { reason, fixCommit, baseCommit, package: entry } = emergency;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  if (!["security", "data-loss", "uninstallable", "critical-regression"].includes(reason) ||
      !plan.order.includes(entry) || fixCommit !== plan.sourceCommit || !/^[0-9a-f]{40}$/.test(baseCommit) ||
      git("rev-list", "-1", "--parents", fixCommit).trim() !== `${fixCommit} ${baseCommit}`) {
    throw new Error("紧急修复必须是从已发基线直接派生的指定单提交");
  }
  const necessary = new Set([entry]);
  for (const name of necessary) {
    const pkg = plan.packages[name], base = baseline.packages[name];
    if (base.sourceCommit !== baseCommit || pkg.version !== bump(base.version, "patch") ||
        !history.some(old => old.source.commit === baseCommit && old.packages[name]?.sri === base.sri)) {
      throw new Error(`紧急修复缺少匹配的已发补丁基线：${name}`);
    }
    for (const dep of pkg.dependsOn) {
      const range = pkg.minDependencies[dep];
      const floor = caretFloor(range) ?? range.replace(/^>=\s*/, "");
      if (compareVersions(floor, baseline.packages[dep].version) === 1) necessary.add(dep);
    }
  }
  const files = git("diff", "--no-renames", "--name-only", "-z", baseCommit, fixCommit, "--").split("\0").filter(Boolean);
  if (necessary.size !== plan.order.length || files.some(file =>
    !plan.order.some(name => file.startsWith(`${snapshot.packages[name].path}/`)))) {
    throw new Error("紧急修复夹带非必需变更");
  }
}

export function buildPlan(options = {}) {
  const { root = process.cwd(), ref = "HEAD", snapshotDir, baselineSnapshotDir, intents = {}, emergency = null } = options;
  const baseline = planBaseline(options);
  const input = { root, ref, snapshotDir, baselineSnapshotDir, baseline, baselineFile: options.baselineFile };
  const facts = buildPending(input);
  const { meta } = facts;
  if (meta.snapshot.error && (snapshotDir || meta.snapshot.dir)) throw new Error(meta.snapshot.error);
  const history = meta.baselineSnapshots.map(old => {
    if (old.error) throw new Error(old.error);
    const { manifest } = verifySnapshot(old.dir, { formal: true });
    if (old.id !== manifest.snapshotId) throw new Error("旧实包快照漂移");
    return manifest;
  });
  const snapshot = meta.snapshot.dir && verifySnapshot(meta.snapshot.dir, { formal: true }).manifest;
  const merged = mergedIntents(facts, snapshot, intents);
  const report = buildPending({ ...input, snapshotDir: meta.snapshot.dir, ref: facts.record.sourceCommit, intents: merged });
  if (report.meta.snapshot.id !== meta.snapshot.id || report.meta.baseline.id !== meta.baseline.id ||
      digest(report.meta.baselineSnapshots) !== digest(meta.baselineSnapshots) ||
      (snapshot && (snapshot.snapshotId !== meta.snapshot.id || snapshot.source.commit.length !== 40))) {
    throw new Error("计划材料漂移或非完整提交");
  }
  const { record, sets, summary, reasons } = report;
  const order = sets.release.order;
  const packages = Object.fromEntries(order.map((name, index) => {
    const { suggestedVersion, minDependencies } = record.packages[name];
    const dependsOn = order.filter(dep => Object.hasOwn(minDependencies, dep));
    return [name, { name, version: suggestedVersion, minDependencies, order: index, dependsOn }];
  }));
  const plan = {
    sourceCommit: record.sourceCommit, baselineId: record.baselineId, baselineDigest: digest(baseline),
    snapshotId: meta.snapshot.id, pendingId: record.pendingId, emergency, order, packages,
  };
  if (emergency !== null) checkEmergency(root, emergency, plan, baseline, snapshot, history);
  const planId = `plan-${digest({ plan, intents, history: history.map(h => h.snapshotId).sort() })}`;
  const testOnly = sets.test.packages.filter(name => !order.includes(name));
  return { planId, ...plan, summary, reasons, testOnly };
}

function formatPlan(plan) {
  const lines = [`只读版本计划 ${plan.planId}（非发布许可）`, `提交 ${plan.sourceCommit} 基线 ${plan.baselineId}`,
    `快照 ${plan.snapshotId ?? "未备齐"}`, `发布顺序：${plan.order.join(" → ") || "（空）"}`];
  for (const name of plan.order) {
    const pkg = plan.packages[name], info = plan.reasons[name];
    lines.push(`${name}@${info.baselineVersion} → ${pkg.version}：${info.reason}；依赖下限 ${JSON.stringify(pkg.minDependencies)}`);
  }
  lines.push(`只测不发：${plan.testOnly.join(", ") || "（空）"}`);
  for (const [name, info] of Object.entries(plan.reasons)) {
    if (["deferred", "blocked"].includes(info.status)) lines.push(`${name} [${info.status}] ${info.blockers.join("；") || info.reason}`);
  }
  return lines.join("\n");
}

function main(args) {
  const flags = { "--ref": "ref", "--baseline": "baselineFile", "--snapshot": "snapshotDir",
    "--baseline-snapshot": "baselineSnapshotDir", "--intents": "intents", "--emergency": "emergency" };
  const options = {};
  while (args.length) {
    const flag = args.shift();
    if (flag === "--help" || flag === "-h") {
      console.log('release plan [--ref HEAD] [--baseline FILE] [--snapshot DIR_OR_ID] [--baseline-snapshot DIR]... [--json] [--intents FILE] [--emergency FILE]\n' +
        '默认按每包基线来源提交、版本和 SRI 查本地旧包；--baseline-snapshot 仅使用指定目录。\n' +
        '意图示例：{"lib":[{"level":"patch"},{"level":"minor"}],"app":{"requiresNewApi":{"lib":"batch"}}}\n' +
        '紧急修复：{package, reason, fixCommit, baseCommit}，仅支持 security/data-loss/uninstallable/critical-regression。');
      return;
    }
    if (flag === "--json") { options.json = true; continue; }
    const value = args.shift(), key = flags[flag];
    if (!Object.hasOwn(flags, flag) || !value?.trim() || value.startsWith("-")) throw new Error(`参数错误：${flag}`);
    if (key === "baselineSnapshotDir") (options[key] ??= []).push(value);
    else if (Object.hasOwn(options, key)) throw new Error(`重复参数：${flag}`);
    else options[key] = ["intents", "emergency"].includes(key) ? JSON.parse(fs.readFileSync(value, "utf8")) : value;
  }
  const plan = buildPlan(options);
  console.log(options.json ? JSON.stringify(plan, null, 2) : formatPlan(plan));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(`release plan 失败：${error.message}`); process.exitCode = 1; }
}
