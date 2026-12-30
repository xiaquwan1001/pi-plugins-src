// D1 rehearsal only. No publish, tag, baseline update, installation or approval transport.
// prepareCandidate({...planOptions, planId, registry, tag}) owns a fresh private /tmp tree.
// Keep candidateId independently pinned. D2 runs against verifyCandidate(...).artifacts;
// reviewBatch takes its final report, NOT a development test status. The reviewer pins
// confirmationDigest separately. D3 must recheck verifyFrozenBatch before using any bytes.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { buildPlan, digest, planBaseline } from "./plan.mjs";
import { buildSnapshot, discoverWorkspaces, verifySnapshot } from "./snapshot.mjs";
import { computeSealDigest, FORMAT_VERSION, RECORD_FORMAT, sealBatch, validateRecord, validateRecordSet } from "./records.mjs";

function requireMatch(ok, message) {
  if (!ok) throw new Error(message);
}

function target(registry, tag) {
  requireMatch(typeof registry === "string" && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(registry) &&
    Number(new URL(registry).port) > 0 && typeof tag === "string" && /^[A-Za-z][A-Za-z0-9._-]*$/.test(tag),
  "仅允许显式回环演练目标和标签");
}

// Import the exact commit into an independent object store. Never checkout, stage or
// commit into the caller's repo; no remote, hardlinks, inherited Git config or hooks.
function checkout(root, commit, dir) {
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "file", GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" };
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: dir, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
  git("init", "--quiet", "--template=");
  git("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance", root, commit);
  git("checkout", "--quiet", "--detach", commit);
  requireMatch(git("rev-parse", "HEAD") === commit && !git("status", "--porcelain"), "临时副本来源不一致");
  // A reproducible version commit, even when the caller has already advanced HEAD.
  env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = git("show", "-s", "--format=%cI", commit);
  return git;
}

function writeVersions(root, git, plan, snapshot) {
  const { byName } = discoverWorkspaces(root);
  const changed = [];
  for (const pkg of Object.values(plan.packages)) {
    const ws = byName.get(pkg.name);
    requireMatch(ws?.path === snapshot.packages[pkg.name].path, "候选工作区不匹配");
    const relative = `${ws.path}/package.json`, file = path.join(root, relative);
    requireMatch(fs.realpathSync(file) === file && fs.lstatSync(file).isFile(), "拒绝非普通版本文件");
    const manifest = structuredClone(ws.pkg);
    manifest.version = pkg.version;
    for (const [dep, range] of Object.entries(pkg.minDependencies)) {
      const sections = ["dependencies", "peerDependencies", "optionalDependencies"]
        .filter(field => Object.hasOwn(manifest[field] ?? {}, dep));
      requireMatch(sections.length === 1, `无法唯一确定依赖下限位置：${dep}`);
      manifest[sections[0]][dep] = range;
    }
    if (!isDeepStrictEqual(manifest, ws.pkg)) {
      fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
      changed.push(relative);
    }
  }
  if (changed.length) git("add", "--", ...changed);
  const staged = git("diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
  requireMatch(isDeepStrictEqual(staged.sort(), changed.sort()), "版本提交范围不符");
  git("-c", "user.name=Release rehearsal", "-c", "user.email=local-rehearsal", "commit",
    "--quiet", "--allow-empty", "--no-gpg-sign", "-m", `Rehearse ${plan.planId}`);
  requireMatch(!git("status", "--porcelain") && git("rev-parse", "HEAD^") === plan.sourceCommit, "版本提交来源漂移");
  return git("rev-parse", "HEAD");
}

function candidateKey({ planId, baselineDigest, sourceCommit, developmentId, commit, snapshotId, packages, scans }) {
  return `candidate-${digest({ planId, baselineDigest, sourceCommit, developmentId, commit, snapshotId, packages, scans })}`;
}

export async function prepareCandidate(options) {
  const { planId, registry, tag } = options;
  target(registry, tag);
  const root = fs.realpathSync(options.root ?? process.cwd());
  const baseline = planBaseline(options);
  requireMatch(baseline, "无可核实基线");
  const plan = buildPlan({ ...options, root, baseline, baselineFile: undefined });
  requireMatch(planId === plan.planId, "只读计划已变更，须重新复核");
  requireMatch(plan.order.length && plan.snapshotId, "无可冻结候选");
  requireMatch(!Object.keys(process.env).some(key => /^(GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|CONFIG_COUNT|CONFIG_PARAMETERS))$/.test(key)),
    "请先隔离 Git 环境");
  const directory = fs.mkdtempSync("/tmp/pi-release-rehearsal-");
  try {
    const repo = path.join(directory, "repo");
    fs.mkdirSync(repo, { mode: 0o700 });
    const git = checkout(root, plan.sourceCommit, repo);
    // Use B1's normal blocking policy. Advisory findings from the final pack are
    // preserved for explicit review by D2, not silently treated as passing a scan.
    const pack = ref => buildSnapshot({ root: repo, snapshotRoot: path.join(directory, "snapshots"),
      baselineId: plan.baselineId, ref });
    // Self-consistent manifest + SRI alone cannot establish provenance. Reproduce the
    // entire development snapshot (including packages outside the proposed batch).
    const source = await pack(plan.sourceCommit);
    requireMatch(source.snapshotId === plan.snapshotId, "源提交重打与开发快照不符");
    if (plan.emergency) {
      const old = await pack(plan.emergency.baseCommit);
      for (const name of plan.order) {
        requireMatch(old.manifest.packages[name]?.sri === baseline.packages[name].sri, "紧急批次已发基线无法复现");
      }
    }
    const commit = writeVersions(repo, git, plan, source.manifest);
    const final = await pack(commit);
    const packages = Object.fromEntries(plan.order.map(name => {
      const entry = final.manifest.packages[name];
      return [name, { ...plan.packages[name], registry, tag, sri: entry.sri }];
    }));
    const candidate = { directory, snapshotDir: final.snapshotDir, planId, baselineDigest: plan.baselineDigest,
      sourceCommit: plan.sourceCommit, developmentId: source.snapshotId, commit, snapshotId: final.snapshotId, packages,
      scans: final.scans.filter(({ name }) => Object.hasOwn(packages, name)) };
    candidate.candidateId = candidateKey(candidate);
    verifyCandidate({ candidate, candidateId: candidate.candidateId, baseline });
    return candidate; // Caller retains this private tree through D2/D3, then disposes it.
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function checkArtifacts(record, baseline, snapshotDir) {
  const snapshot = verifySnapshot(snapshotDir, { formal: true });
  const { manifest } = snapshot;
  requireMatch(manifest.source.commit === record.commit && manifest.snapshotId === record.snapshotId &&
    manifest.baselineId === baseline.baselineId, "最终提交、快照或基线不匹配");
  for (const [name, pkg] of Object.entries(record.packages)) {
    target(pkg.registry, pkg.tag);
    const actual = manifest.packages[name];
    requireMatch(actual?.name === name && actual.version === pkg.version && actual.sri === pkg.sri,
      `最终包版本或 SRI 不匹配：${name}`);
    for (const [dep, range] of Object.entries(pkg.minDependencies)) {
      requireMatch(actual.dependencies[dep] === range, `最终包下限与计划不符：${name} → ${dep}`);
    }
  }
  // Snapshot metadata covers the entire fixed tree; never offer out-of-batch
  // artifacts as inputs to installation or upload.
  const artifacts = snapshot.artifacts.filter(({ name }) => Object.hasOwn(record.packages, name))
    .sort((a, b) => record.packages[a.name].order - record.packages[b.name].order);
  return { ...snapshot, artifacts };
}

export function verifyCandidate({ candidate, candidateId, baseline }) {
  validateRecord(baseline, { expectedKind: "baseline" });
  requireMatch(candidateId === candidate.candidateId && candidateKey(candidate) === candidateId &&
    digest(baseline) === candidate.baselineDigest, "候选、目标或基线漂移");
  requireMatch(candidate.developmentId !== candidate.snapshotId && candidate.sourceCommit !== candidate.commit &&
    Object.keys(candidate.packages).length, "不能以开发快照代替最终候选");
  return checkArtifacts(candidate, baseline, candidate.snapshotDir);
}

// Trusted D2 boundary: final report bound to this exact candidate. Each required check
// supplies {result:'pass', evidence:<nonempty JSON object>}. Keep full reports in D2;
// only their digests enter A0. A missing, skipped or failed check is never approval.
export const FINAL_CHECKS = Object.freeze(["install", "replay", "minimum", "upgrade", "scan", "contracts"]);

export function reviewBatch({ candidate, candidateId, baseline, acceptance }) {
  const snapshot = verifyCandidate({ candidate, candidateId, baseline });
  const { commit, snapshotId, packages } = candidate;
  requireMatch(acceptance?.candidateId === candidateId && acceptance.commit === commit &&
    acceptance.snapshotId === snapshotId, "缺少对应最终候选的验收报告");
  const checks = acceptance.checks ?? {};
  const evidence = [candidateId, `baseline-sha256:${digest(baseline)}`];
  for (const key of new Set([...FINAL_CHECKS, ...Object.keys(checks).sort()])) {
    const check = checks[key];
    requireMatch(Object.hasOwn(checks, key) && check?.result === "pass" && check.evidence &&
      typeof check.evidence === "object" && !Array.isArray(check.evidence) && Object.keys(check.evidence).length,
    `最终验收未通过或缺证：${key}`);
    evidence.push(`${key}-sha256:${digest(check.evidence)}`);
  }
  requireMatch(checks.scan?.evidence?.reviewedScans === digest(candidate.scans), "最终包扫描结果未复核");
  const { verifiedAt } = acceptance;
  const batch = { format: RECORD_FORMAT, formatVersion: FORMAT_VERSION, kind: "batch",
    batchId: `batch-${digest({ candidateId, acceptance })}`, createdAt: verifiedAt, commit, snapshotId,
    packages, acceptance: { evidence, verifiedAt }, sealed: false };
  const [, , draft] = validateRecordSet([baseline, snapshot.manifest, batch]);
  return { draft, confirmationDigest: computeSealDigest(draft) };
}

// Re-derive instead of trusting an edited draft; compare to an independently kept pin.
export function freezeBatch(options) {
  const { draft, confirmationDigest } = reviewBatch(options);
  requireMatch(confirmationDigest === options.confirmationDigest, "确认已失效，须重新验收确认");
  return sealBatch(draft);
}

// Resume from the original (pre-receipt) baseline and sealed bytes, never current HEAD.
export function verifyFrozenBatch({ batch, confirmationDigest, baseline, snapshotDir }) {
  const record = validateRecord(batch, { expectedKind: "batch" });
  requireMatch(record.sealed && record.sealDigest === confirmationDigest, "批次未封存或不符原确认");
  requireMatch(record.acceptance.evidence[1] === `baseline-sha256:${digest(baseline)}`, "原始基线已变化");
  const snapshot = checkArtifacts(record, baseline, snapshotDir);
  validateRecordSet([baseline, snapshot.manifest, record]);
  return { batch: record, snapshot, artifacts: snapshot.artifacts };
}
