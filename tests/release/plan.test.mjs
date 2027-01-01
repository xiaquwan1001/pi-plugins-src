import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { importBaseline } from "../../scripts/release/baseline.mjs";
import { buildSnapshot, deriveSnapshotId, snapshotPaths, sriOfFile, verifySnapshot } from "../../scripts/release/snapshot.mjs";
import { buildPlan, digest } from "../../scripts/release/plan.mjs";
import { FINAL_CHECKS, freezeBatch, prepareCandidate, reviewBatch, verifyCandidate, verifyFrozenBatch } from "../../scripts/release/freeze.mjs";

// Inert, unbound rehearsal targets. No listener, request or host configuration.
const registry = port => `http://127.0.0.1:${port}/`;
const testPort = 49152 + (process.pid % 16000);
const target = { registry: registry(testPort), tag: "latest" };
const baselineId = "baseline-d1-fixture";
const newApi = { app: { requiresNewApi: { kit: "batch" } } };
const intents = {
  kit: [{ level: "patch" }, { level: "minor", reason: "new API" }, { level: "patch" }],
  app: [{ requiresNewApi: [{ package: "kit", minimum: "1.1.0" }] }, newApi.app],
};

function repo(t) {
  const directory = fs.mkdtempSync("/tmp/pi-plan-test-");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, "repo");
  fs.mkdirSync(root);
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
    "-c", "user.email=local-fixture", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=");
  const commit = (message, changes) => {
    for (const [file, value] of Object.entries(changes)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), typeof value === "string" ? value : JSON.stringify(value));
    }
    git("add", "--", ...Object.keys(changes));
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const pack = ref => buildSnapshot({ root, baselineId, ref, snapshotRoot: path.join(directory, "packs") });
  return { directory, root, git, commit, pack };
}

// Only a contract fixture. No registry, installation, consumer validation or approval here.
function mockAcceptance(candidate) {
  return { candidateId: candidate.candidateId, snapshotId: candidate.snapshotId, commit: candidate.commit,
    verifiedAt: new Date().toISOString(), checks: Object.fromEntries(FINAL_CHECKS.map(key =>
      [key, { result: "pass", evidence: { fixture: key, ...(key === "scan" && { reviewedScans: digest(candidate.scans) }) } }])) };
}

test("D1: real fixed Git trees, offline B1 packs and A2 selection", async t => {
  const { directory, root, git, commit, pack } = repo(t);
  const kit = { name: "kit", version: "1.2.3", main: "index.js" };
  const app = { name: "app", version: "3.0.0", main: "index.js", dependencies: { kit: ">=1.2.0" } };
  const lib = "library/index.js", consumer = "nested/feature/index.js";
  const baseCommit = commit("published", {
    "package.json": { name: "fixtures", private: true, workspaces: ["library", "nested/feature", "catalog"] },
    "library/package.json": kit, [lib]: "module.exports = 0;",
    "nested/feature/package.json": app, [consumer]: "require('kit');",
    "catalog/package.json": { name: "pi-plugins-ecosystem", version: "0.1.0" }, "catalog/catalog.json": ["kit", "app"],
  });
  const base = await pack(baseCommit);
  const baseline = importBaseline(Object.values(base.manifest.packages).map(({ name, sri, version }) =>
    ({ name, sri, version, sourceCommit: baseCommit, ...target })), { baselineId });
  const input = { root, baseline, baselineSnapshotDir: base.snapshotDir };
  const fixCommit = commit("fix 1 with affected consumer", { [lib]: "module.exports = 1;", [consumer]: "if (!require('kit')) throw Error();" });
  const first = await pack(fixCommit);
  await t.test("hotfix: pinned direct child and only mandatory closure of one reviewed fix", () => {
    const emergency = { package: "app", baseCommit, fixCommit, reason: "security" };
    const hot = { ...input, emergency, snapshotDir: first.snapshotDir, intents: newApi };
    assert.deepEqual(buildPlan(hot).order, ["kit", "app"]);
    assert.throws(() => buildPlan({ ...hot, intents: {} }), /夹带/);
    assert.throws(() => buildPlan({ ...hot, emergency: { ...emergency, reason: "minor" } }), /指定单提交/);
    const unknown = structuredClone(baseline);
    unknown.packages.kit.sourceCommit = "unknown";
    assert.throws(() => buildPlan({ ...hot, baseline: unknown }), /已发补丁基线/);
  });

  commit("fix 2", { [lib]: "module.exports = 2;" });
  const ref = commit("fix 3", { [lib]: "module.exports = 3;" });
  const dev = await pack(ref);
  const options = { ...input, ref, snapshotDir: dev.snapshotDir };
  const plan = buildPlan({ ...options, intents });
  const request = { ...options, intents, ...target, planId: plan.planId };
  await t.test("discovering the same verified history produces the same pinned plan", () => {
    const dir = path.join(snapshotPaths(root).snapshotsDir, base.snapshotId);
    fs.cpSync(base.snapshotDir, dir, { recursive: true });
    const cached = buildPlan({ root, baseline, snapshotDir: dev.snapshotDir, intents });
    assert.equal(cached.planId, plan.planId);
    assert.deepEqual(cached.order, ["kit", "app"]);
  });
  await t.test("three patches → one version; highest bump wins, consumer only, not catalog", () => {
    const auto = buildPlan(options);
    assert.equal(auto.packages.kit.version, "1.2.4");
    assert.equal(auto.packages.app.minDependencies.kit, ">=1.2.0");
    assert.deepEqual(plan.order, ["kit", "app"]);
    assert.deepEqual(plan.packages.app.dependsOn, ["kit"]);
    assert.equal(plan.packages.kit.version, "1.3.0");
    assert.equal(plan.packages.app.minDependencies.kit, ">=1.3.0");
    assert.equal(plan.reasons["pi-plugins-ecosystem"].status, "unchanged");
    const major = buildPlan({ ...options, intents: { kit: [...intents.kit, { level: "major" }] } });
    assert.equal(major.packages.kit.version, "2.0.0");
    assert.equal(buildPlan({ ...options, intents: { app: intents.app.slice(0, 1) } }).packages.app.minDependencies.kit, ">=1.2.0");
    assert.equal(buildPlan({ ...options, intents }).planId, plan.planId);
    assert.equal(git("status", "--porcelain"), "");
    assert.throws(() => buildPlan({ ...options, emergency: { package: "app", reason: "security", baseCommit, fixCommit: ref } }), /指定单提交/);
  });

  await t.test("deferral, unknown baseline, missing lower bound or wrong dependency only block affected branches", () => {
    const firstReport = buildPlan({ ...input, snapshotDir: first.snapshotDir, ref: fixCommit, intents: newApi });
    assert.deepEqual(firstReport.order, ["kit", "app"]);
    const kitOnly = buildPlan({ ...options, intents: { app: { status: "deferred", reason: "not this window" } } });
    assert.deepEqual(kitOnly.order, ["kit"]);
    assert.ok(kitOnly.testOnly.includes("app"));
    const deferred = buildPlan({ ...options, intents: { ...newApi, kit: { status: "deferred", reason: "later" } } });
    assert.equal(deferred.reasons.kit.reason, "later");
    assert.equal(deferred.reasons.app.status, "blocked");
    const missing = structuredClone(baseline);
    delete missing.packages.kit;
    assert.equal(buildPlan({ ...options, baseline: missing }).summary.blocked, 2);
    for (const requiresNewApi of [{ kit: null }, [{ package: "kit" }], { missing: "1.0.0" }, { kit: "9.0.0" }]) {
      const partial = buildPlan({ ...options, intents: { app: { requiresNewApi } } });
      assert.deepEqual(partial.order, ["kit"]);
      assert.equal(partial.reasons.app.status, "blocked");
    }
    assert.deepEqual(buildPlan({ ...options, baselineSnapshotDir: [] }).order, []);
  });

  await t.test("reject stale plan, non-loopback target, mismatched source and even a relabelled valid dev snapshot", async () => {
    assert.throws(() => buildPlan({ ...options, snapshotDir: first.snapshotDir }), /commit-mismatch/);
    await assert.rejects(prepareCandidate({ ...request, intents: {} }), /计划已变更/);
    await assert.rejects(prepareCandidate({ ...request, registry: "https://invalid.example/" }), /回环/);
    const forged = structuredClone(first.manifest);
    forged.source.commit = ref;
    forged.snapshotId = deriveSnapshotId(forged);
    const snapshotDir = path.join(directory, forged.snapshotId);
    fs.cpSync(first.snapshotDir, snapshotDir, { recursive: true });
    const file = path.join(snapshotDir, "manifest.json");
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, JSON.stringify(forged));
    verifySnapshot(snapshotDir, { formal: true });
    const { planId } = buildPlan({ ...request, snapshotDir });
    await assert.rejects(prepareCandidate({ ...request, snapshotDir, planId }), /重打/);
  });

  const candidate = await prepareCandidate(request);
  t.after(() => fs.rmSync(candidate.directory, { recursive: true, force: true }));
  const approved = { candidate, candidateId: candidate.candidateId, baseline, acceptance: mockAcceptance(candidate) };
  await t.test("single isolated version commit; actual tgz contains the planned versions and floor", () => {
    const repo = path.join(candidate.directory, "repo");
    assert.equal(execFileSync("git", ["rev-parse", "HEAD^"], { cwd: repo, encoding: "utf8" }).trim(), ref);
    assert.deepEqual(execFileSync("git", ["diff", "--name-only", ref, candidate.commit], { cwd: repo, encoding: "utf8" })
      .trim().split("\n"), ["library/package.json", "nested/feature/package.json"]);
    const snapshot = verifyCandidate(approved);
    assert.deepEqual(snapshot.artifacts.map(a => a.name), plan.order);
    for (const name of plan.order) {
      const { file } = snapshot.artifacts.find(item => item.name === name);
      const packed = JSON.parse(execFileSync("tar", ["-xOzf", file, "package/package.json"]));
      assert.equal(packed.version, plan.packages[name].version);
      if (name === "app") assert.equal(packed.dependencies.kit, ">=1.3.0");
      assert.equal(sriOfFile(file), candidate.packages[name].sri);
      assert.notEqual(sriOfFile(file), dev.manifest.packages[name].sri);
    }
    assert.equal(git("rev-parse", "HEAD"), ref);
    assert.equal(git("status", "--porcelain"), "");
  });

  const { confirmationDigest } = reviewBatch(approved);
  const confirmed = { ...approved, confirmationDigest };
  const batch = freezeBatch(confirmed);
  const frozen = { batch, confirmationDigest, baseline, snapshotDir: candidate.snapshotDir };
  await t.test("final acceptance only; missing, skipped, altered checks or drift invalidate prior confirmation", () => {
    assert.throws(() => reviewBatch({ ...approved, acceptance: undefined }), /验收报告/);
    for (const mutate of [
      x => x.acceptance.snapshotId = dev.snapshotId, x => delete x.acceptance.checks.minimum,
      x => delete x.acceptance.checks.scan.evidence.reviewedScans, x => x.candidate.scans.pop(),
      x => x.acceptance.checks.contracts.result = "skip", x => x.acceptance.checks.install.evidence = {},
      x => x.acceptance.checks.scan.evidence.fixture = "different", x => x.candidate.packages.kit.tag = "next",
      x => x.candidate.packages.app.minDependencies.kit = ">=1.2.0", x => x.baseline.packages.app.tag = "other",
      x => x.candidate.snapshotDir = dev.snapshotDir,
    ]) {
      const edited = structuredClone(confirmed);
      mutate(edited);
      assert.throws(() => freezeBatch(edited));
    }
    for (const mutate of [
      x => x.batch.commit = ref, x => x.batch.snapshotId = dev.snapshotId, x => x.batch.packages.app.version = "3.0.5",
      x => x.batch.packages.app.registry = registry(testPort + 1), x => x.batch.packages.app.tag = "next",
      x => x.batch.packages.app.sri = x.batch.packages.kit.sri, x => x.batch.acceptance.evidence.pop(),
      x => x.confirmationDigest = "unapproved", x => x.baseline.packages.kit.tag = "other",
    ]) {
      const edited = structuredClone(frozen);
      mutate(edited);
      assert.throws(() => verifyFrozenBatch(edited));
    }
  });

  await t.test("new HEAD and revert affect only the new proposal; D3 rechecks original bytes", async () => {
    const later = commit("revert consumer; new fix", { [consumer]: "require('kit');", [lib]: "module.exports = 4;",
      "catalog/README.md": "Docs only" });
    const next = buildPlan({ ...input, intents, snapshotDir: (await pack(later)).snapshotDir });
    assert.deepEqual(next.order, ["kit"]);
    assert.equal(next.reasons.app.status, "unchanged");
    assert.equal(next.reasons["pi-plugins-ecosystem"].status, "deferred");
    assert.notEqual(next.planId, plan.planId);
    const resumed = verifyFrozenBatch(JSON.parse(JSON.stringify(frozen)));
    assert.deepEqual(resumed.artifacts.map(a => a.name), ["kit", "app"]);
    assert.deepEqual(resumed.batch, batch);
    const file = resumed.artifacts[0].file;
    fs.chmodSync(file, 0o600);
    fs.copyFileSync(path.join(dev.snapshotDir, dev.manifest.packages.kit.artifact), file);
    assert.throws(() => verifyFrozenBatch(frozen), /摘要不符/);
  });
  await t.test("stable caret preserves the major bound across selection and stricter API floors", async () => {
    const ref = commit("bounded dependency", {
      "nested/feature/package.json": { ...app, dependencies: { kit: "^1.0.0" } },
      [consumer]: "require('kit'); // bounded",
    });
    const options = { ...input, ref, snapshotDir: (await pack(ref)).snapshotDir };
    assert.equal(buildPlan(options).packages.app.minDependencies.kit, "^1.0.0");
    const api = buildPlan({ ...options, intents: newApi });
    assert.equal(api.packages.app.minDependencies.kit, "^1.2.4");
    const demand = kit => buildPlan({ ...options, intents: { app: { minDependencies: { kit } } } });
    assert.equal(demand("1.2.4").packages.app.minDependencies.kit, "1.2.4");
    assert.equal(demand(">=0.9.0").packages.app.minDependencies.kit, "^1.0.0");
    assert.equal(demand("^1.2.2").packages.app.minDependencies.kit, "^1.2.2");
    for (const invalid of ["^0.9.0", "^1.2", "^1.2.3-pre", "^2.0.0", "2.0.0", ">=2.0.0", "^1.02.0"]) {
      assert.equal(demand(invalid).reasons.app.status, "blocked", invalid);
    }
    const nextMajor = buildPlan({ ...options, intents: { kit: { level: "major" } } });
    assert.deepEqual(nextMajor.order, ["kit"]);
    assert.match(nextMajor.reasons.app.blockers.join(" "), /不满足/);
    const incompatible = buildPlan({ ...options, intents: { kit: { level: "major" }, ...newApi } });
    assert.equal(incompatible.reasons.app.status, "blocked");
  });
  await t.test("dependency cycle blocks both", async () => {
    const cycle = commit("cycle", { "library/package.json": { ...kit, dependencies: { app: ">=3.0.0" } },
      [consumer]: "require('kit'); // updated" });
    const blocked = buildPlan({ ...input, snapshotDir: (await pack(cycle)).snapshotDir });
    assert.deepEqual(blocked.order, []);
    assert.equal(blocked.summary.blocked, 2);
    assert.match(blocked.reasons.app.blockers.join(" "), /循环/);
  });
});
