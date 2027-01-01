import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importBaseline } from "../../scripts/release/baseline.mjs";
import { buildSnapshot, sriOfFile } from "../../scripts/release/snapshot.mjs";
import { buildPlan, digest } from "../../scripts/release/plan.mjs";
import { FINAL_CHECKS, prepareCandidate, verifyFrozenBatch } from "../../scripts/release/freeze.mjs";
import { activeChildProcesses, clientEnvironment, DEFAULT_PROJECT_ROOT, importMaterials, installPackage,
  startRegistry, stopRegistry } from "../../scripts/release/registry/index.mjs";
import { checkTaskboardInstall, sealValidatedBatch, validateBatch } from "../../scripts/release/validate-batch.mjs";

// Independent Git repositories. No active workspaces, aliases or inherited npm cache.
const version = "1.0.0";
const baselineId = "baseline-batch-rehearsal";
const kit = "sample-kit", app = "sample-app", bridge = "outside-reader";
const target = { registry: `http://127.0.0.1:${49152 + process.pid % 16000}/`, tag: "latest" };
const probe = { method: "format", args: [7], expected: "item:7" };
const good = `export const legacy = n => 'item:' + n;`;
const added = `export const format = n => 'item:' + n;`;
const oldApp = `import {legacy} from '${kit}'; export const format = n => legacy(n);`;
const newApp = `import {format as next} from '${kit}'; export const format = n => next(n);`;
const intents = { [app]: { requiresNewApi: { [kit]: "batch" } } };
const manifest = (name, dep) => ({ name, version, type: "module", exports: "./index.mjs",
  ...(dep && { dependencies: { [dep]: `>=${version}` } }) });

function repo(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "d2-git-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "repo");
  fs.mkdirSync(root);
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test",
    "-c", "user.email=local-only", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=");
  async function pack(files, trees = []) {
    for (const [rel, data] of Object.entries(files)) {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
    }
    git("add", "--", ...trees, ...Object.keys(files));
    git("commit", "--quiet", "-m", "rehearsal");
    return buildSnapshot({ root, ref: git("rev-parse", "HEAD"), baselineId, snapshotRoot: path.join(base, "snapshots") });
  }
  return { root, pack };
}

const tar = (snapshot, name) => path.join(snapshot.snapshotDir, snapshot.manifest.packages[name].artifact);
async function fixture(t, withPi = false) {
  assert.ok(Object.values(os.networkInterfaces()).flat().every(i => i.internal), "requires loopback-only sandbox");
  const { root, pack } = repo(t);
  const workspaces = ["lib"];
  const files = { "lib/package.json": manifest(kit), "lib/index.mjs": good };
  if (withPi) {
    // Real Mailbox and its five libraries, from Git only. In this fixture an
    // old extension uses the wide-range library and guards its own behavior.
    const dirs = ["pi-mailbox", "pi-plugin-kit", "pi-auto-unified/pi-auto-core", "pi-session-registry",
      "pi-presence-contract", "pi-session-inject"];
    // Pin the 0.18.5 sources; current Mailbox is exercised by the HEAD consumer check.
    const oldCommit = "4abf8a59a89612c22385464da68b66593f8c9d44";
    const archive = execFileSync("git", ["archive", oldCommit, "--", ...dirs], { cwd: DEFAULT_PROJECT_ROOT, maxBuffer: 8388608 });
    execFileSync("tar", ["-xf", "-", "-C", root], { input: archive });
    workspaces.push(...dirs);
    // Old changelog and comment only. The retired upload path is no longer
    // publishable; keep the fixture's executable code and current scanner intact.
    for (const rel of ["CHANGELOG.md", "src/attachments.ts"]) {
      const file = path.join(root, "pi-mailbox", rel);
      const source = fs.readFileSync(file, "utf8");
      const oldPath = ["~", ".cache", "pi-hub", "uploads"].join("/");
      assert.equal(source.split(oldPath).length - 1, rel === "CHANGELOG.md" ? 2 : 1);
      fs.writeFileSync(file, source.replaceAll(oldPath, "<legacy upload directory>"));
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "pi-mailbox/package.json")));
    assert.equal(pkg.version, "0.18.5");
    pkg.dependencies[kit] = `>=${version}`;
    files["pi-mailbox/package.json"] = pkg;
    files["pi-mailbox/index.ts"] = fs.readFileSync(path.join(root, "pi-mailbox/index.ts"), "utf8") +
      `\nimport { legacy } from '${kit}'; if (legacy(7) !== 'item:7') throw Error('old consumer');\n`;
  } else {
    workspaces.push("feature");
    Object.assign(files, { "feature/package.json": manifest(app, kit), "feature/index.mjs": oldApp });
  }
  const base = await pack({ ...files, "package.json": { private: true, workspaces } }, workspaces);
  const dep = withPi ? kit : app;
  const external = await repo(t).pack({
    "package.json": { private: true, workspaces: ["reader"] }, "reader/package.json": manifest(bridge, dep),
    "reader/index.mjs": `import { ${withPi ? "legacy" : "format"} as call } from '${dep}'; export const format = n => call(n);`,
  });
  const baselineFiles = {};
  const baseline = importBaseline([base, external].flatMap(s => Object.values(s.manifest.packages).map(({ name, version, sri }) => {
    baselineFiles[name] = tar(s, name);
    return { name, version, sri, sourceCommit: s.manifest.source.commit, ...target };
  })), { baselineId });
  const probes = { [kit]: probe, [bridge]: probe, ...(!withPi && { [app]: probe }) };
  const dev = await pack({ "lib/index.mjs": `${good}\n${added}`, ...(!withPi && { "feature/index.mjs": newApp }) });
  async function prepare(changes = {}, snapshot = dev) {
    const options = { root, ref: snapshot.manifest.source.commit, baseline, baselineSnapshotDir: base.snapshotDir,
      snapshotDir: snapshot.snapshotDir, intents: changes };
    const { planId } = buildPlan(options);
    const candidate = await prepareCandidate({ ...options, planId, ...target });
    t.after(() => fs.rmSync(candidate.directory, { recursive: true, force: true }));
    return { candidate, candidateId: candidate.candidateId, baseline, baselineFiles, probes };
  }
  return { dev, pack, prepare };
}

async function blocked(input, exitCode, pattern) {
  await assert.rejects(validateBatch(input), e => {
    assert.equal(e.exitCode, exitCode, e.message);
    assert.match(e.message, pattern);
    console.log(`blocked rc=${exitCode} ${e.message}`);
    return true;
  });
}

test("D2: real development success does not qualify a final combination", async t => {
  const { prepare, dev, pack } = await fixture(t);
  await t.test("development: whole snapshot resolves from loopback and runs", async () => {
    const h = await startRegistry();
    try {
      await importMaterials(h, Object.values(dev.manifest.packages).map(p => ({ ...p, tarball: tar(dev, p.name) })));
      const { consumerDir, tree } = await installPackage(h, { name: app });
      assert.equal(tree.length, 2);
      for (const p of tree) assert.equal(p.integrity, dev.manifest.packages[p.name].sri);
      const out = execFileSync(process.execPath, ["--input-type=module", "-e", `import {format} from '${app}'; console.log(format(7));`],
        { cwd: consumerDir, env: clientEnvironment(h).env, encoding: "utf8" });
      assert.equal(out.trim(), "item:7");
    } finally {
      assert.ok((await stopRegistry(h)).portReleased);
    }
  });
  await t.test("omitted library: only old published bytes are available; new API fails", async () => {
    const input = await prepare({ [kit]: { status: "deferred", reason: "later" } });
    assert.deepEqual(Object.keys(input.candidate.packages), [app]);
    await blocked(input, 1, /install sample-app: 实装 API 调用/);
    await blocked({ ...input, baselineFiles: { ...input.baselineFiles, [kit]: tar(dev, kit) } }, 1, /sri-mismatch/);
  });
  await t.test("adding the library without tightening the range fails a real minimum install", async () => {
    const input = await prepare();
    assert.equal(input.candidate.packages[app].minDependencies[kit], ">=1.0.0");
    await blocked(input, 1, /minimum sample-app: 实装 API 调用/);
  });
  const input = await prepare(intents);
  const { candidate, baselineFiles, probes } = input;
  assert.equal(candidate.packages[app].minDependencies[kit], ">=1.0.1");
  await t.test("no supplied passes, missing artifacts, unverified extras or omitted cross-repo tests", async () => {
    await blocked({ ...input, probes: { [kit]: probe, [app]: probe } }, 77, /缺必要行为契约 outside-reader/);
    await blocked({ ...input, baselineFiles: { ...baselineFiles, [kit]: undefined } }, 77, /缺基线材料/);
    await blocked({ ...input, baselineFiles: { ...baselineFiles, extra: tar(dev, kit) } }, 1, /未核实包/);
    await blocked({ ...input, probes: { ...probes, [bridge]: { result: "pass" } } }, 1, /JSON/);
    await blocked({ ...input, acceptance: { result: "pass" } }, 1, /注入/);
    await blocked({ ...input, probes: { ...probes, [bridge]: () => true } }, 1, /clone/i);
    await blocked({ ...input, candidate: { ...candidate, snapshotDir: dev.snapshotDir } }, 1, /不匹配/);
    await blocked({ ...input, candidate: { ...candidate, scans: [] } }, 1, /漂移/);
  });
  await t.test("external consumer actually executes and the wrong result blocks", async () => {
    await blocked({ ...input, probes: { ...probes, [bridge]: { ...probe, expected: "wrong" } } }, 1, /outside-reader.*行为/);
  });
  await t.test("old wide-range consumer must keep working when its dependency is updated", async () => {
    const broken = await pack({ "lib/index.mjs": added });
    await blocked(await prepare(intents, broken), 1, /upgrade sample-app: 实装 API 调用/);
  });
  await t.test("a declared lower floor absent from the verified set is not approximated by latest", async () => {
    const appPkg = { ...manifest(app, kit), dependencies: { [kit]: ">=0.9.0" } };
    const lower = await pack({ "feature/package.json": appPkg });
    const low = await prepare({}, lower);
    assert.equal(low.candidate.packages[app].minDependencies[kit], ">=0.9.0");
    await blocked(low, 77, /缺已核实下限 sample-app → sample-kit@0.9.0/);
  });
  await t.test("strict final privacy review blocks an unresolved advisory", async () => {
    const advisory = await pack({ "lib/index.mjs": `${good}\n${added}\n// ${["~", ".pi", "agent", "settings.json"].join("/")}` });
    const dirty = await prepare(intents, advisory);
    assert.ok(dirty.candidate.scans.some(s => s.hits.length));
    await blocked(dirty, 1, /扫描/);
  });
  await t.test("correct batch, isolated npm ci, exact floors, old locks, consumer contracts and D3 handoff", async () => {
    const result = await validateBatch(input);
    const { acceptance, artifacts, confirmationDigest } = result;
    assert.deepEqual(Object.keys(acceptance.checks), FINAL_CHECKS);
    assert.equal(acceptance.candidateId, input.candidateId);
    assert.notEqual(acceptance.snapshotId, dev.snapshotId);
    for (const check of Object.values(acceptance.checks)) {
      assert.equal(check.result, "pass");
      assert.ok(check.evidence.rows.length);
    }
    const rows = k => acceptance.checks[k].evidence.rows;
    assert.deepEqual(rows("install").map(r => r.name).sort(), [app, bridge, kit].sort());
    for (const [i, row] of rows("install").entries()) {
      const replay = rows("replay")[i];
      assert.notEqual(row.registry, target.registry);
      assert.equal(row.registry, replay.registry);
      assert.equal(row.lock, replay.lock);
      assert.deepEqual(row.installed, replay.installed);
      assert.ok(replay.requests.filter(r => r.path.endsWith(".tgz") && r.statusCode === 200).length >= row.installed.length);
    }
    assert.equal(rows("minimum").find(r => r.name === app).installed[1].version, "1.0.1");
    assert.equal(acceptance.checks.scan.evidence.reviewedScans, digest(candidate.scans));
    const upgrade = rows("upgrade").find(r => r.name === app);
    assert.notEqual(upgrade.prior.lock, upgrade.updated.lock);
    assert.deepEqual(upgrade.prior.installed.map(p => p.version), [version, version]);
    assert.deepEqual(upgrade.updated.installed.map(p => p.version), [version, "1.0.1"]);
    assert.deepEqual(rows("contracts")[0].after.loaded, [bridge, app, kit].sort());
    console.log("verified", candidate.candidateId, FINAL_CHECKS.map(k => `${k}:${rows(k).length}`).join(" "),
      "GET tgz fresh/ci", ...["install", "replay"].map(k => rows(k).flatMap(r => r.requests).filter(r => r.path.endsWith(".tgz")).length));
    assert.throws(() => sealValidatedBatch(structuredClone(result), confirmationDigest), /实测/);
    assert.throws(() => sealValidatedBatch(result, "other"), /确认/);
    const { batch } = sealValidatedBatch(result, confirmationDigest);
    const resume = { batch, confirmationDigest, baseline: input.baseline, snapshotDir: candidate.snapshotDir };
    console.log("D3 originals", ...artifacts.map(p => `${p.name}@${candidate.packages[p.name].version} ${p.sri}`));
    console.log("D3 evidence", ...batch.acceptance.evidence);
    const reopened = verifyFrozenBatch(JSON.parse(JSON.stringify(resume)));
    assert.deepEqual(reopened.artifacts, artifacts);
    assert.deepEqual(artifacts.map(p => p.name), [kit, app]);
    for (const p of artifacts) assert.equal(sriOfFile(p.file), candidate.packages[p.name].sri);
    rows("contracts").pop();
    assert.throws(() => sealValidatedBatch(result, confirmationDigest), /变化/);
    const file = artifacts[0].file;
    fs.chmodSync(file, 0o600);
    fs.copyFileSync(tar(dev, kit), file);
    await blocked(input, 1, /摘要不符/);
    assert.throws(() => verifyFrozenBatch(resume), /摘要不符/);
  });
  assert.equal(activeChildProcesses().length, 0);
});

test("D2: Taskboard alone, exact Git floors, a real Pi and an independent Node reader fixture", async t => {
  assert.deepEqual(Object.keys(os.networkInterfaces()), ["lo"]);
  const { root, pack } = repo(t);
  const board = "pi-taskboard", reader = "outside-board-reader";
  // Source fixtures, not production npm attestations. Keep the direct floors
  // fixed even when newer libraries are available in the development tree.
  const sources = {
    [board]: "7f4ca96154740c94353f813183c382a685a18427",
    "pi-auto-unified/pi-auto-core": "3aae501c43eff93b9c81b0971392c26a16de9f96",
    "pi-last-report": "7f356032f759ad6902f84a8b6d8165090103873c",
    "pi-session-jsonl": "3bf2b44427f9591f3a815aac069a7e6f7cd57fe7",
    "pi-plugin-kit": "4528725b295a09d288cd37d6c5c7f0d14298c35c",
    "pi-notify-core": "4528725b295a09d288cd37d6c5c7f0d14298c35c",
  };
  function unpack(dir, ref) {
    const input = execFileSync("git", ["archive", ref, "--", dir], { cwd: DEFAULT_PROJECT_ROOT, maxBuffer: 8388608 });
    execFileSync("tar", ["-xf", "-", "-C", root], { input });
  }
  for (const [dir, ref] of Object.entries(sources)) unpack(dir, ref);
  const workspaces = Object.keys(sources);
  const base = await pack({ "package.json": { private: true, workspaces } }, workspaces);
  const external = await repo(t).pack({
    "package.json": { private: true, workspaces: ["reader"] },
    "reader/package.json": { ...manifest(reader), dependencies: {
      [board]: ">=0.15.0", "pi-last-report": ">=0.3.4", "pi-notify-core": ">=0.2.0",
    } },
    "reader/index.mjs": `
      import { inspectTaskboardClaims } from 'pi-taskboard/contract';
      import { readLastReport } from 'pi-last-report/service';
      import { NOTIFY_CORE_API_VERSION } from 'pi-notify-core';
      export function inspect() {
        const state = inspectTaskboardClaims({sessionId:'isolated'});
        return [state.apiVersion, state.reason, typeof readLastReport, NOTIFY_CORE_API_VERSION];
      }`,
  });
  const baselineFiles = {};
  const baseline = importBaseline([base, external].flatMap(s => Object.values(s.manifest.packages).map(p => {
    baselineFiles[p.name] = tar(s, p.name);
    return { name: p.name, version: p.version, sri: p.sri, sourceCommit: s.manifest.source.commit, ...target };
  })), { baselineId });
  fs.rmSync(path.join(root, board), { recursive: true });
  // Pin the other side too: newer HEADs may legitimately raise their floors.
  unpack(board, "56f46384ecab7149167c4390c112a2ff3674617d");
  const dev = await pack({}, [board]);
  const options = { root, ref: dev.manifest.source.commit, baseline, baselineSnapshotDir: base.snapshotDir,
    snapshotDir: dev.snapshotDir, intents: { [board]: { level: "minor" } } };
  const plan = buildPlan(options);
  assert.deepEqual(plan.order, [board]);
  assert.equal(plan.packages[board].minDependencies["pi-auto-core"], "^1.0.0");
  const candidate = await prepareCandidate({ ...options, planId: plan.planId, ...target });
  t.after(() => fs.rmSync(candidate.directory, { recursive: true, force: true }));
  const input = { candidate, candidateId: candidate.candidateId, baseline, baselineFiles };
  await blocked({ ...input, probes: {} }, 77, /缺必要行为契约 outside-board-reader/);
  const diagnostic = await checkTaskboardInstall(input);
  assert.equal(diagnostic.diagnosticOnly, true);
  assert.equal(diagnostic.install.lock, diagnostic.replay.lock);
  assert.equal(diagnostic.install.behavior.load.contract, 2);
  assert.equal(diagnostic.acceptance, undefined);
  assert.throws(() => sealValidatedBatch(diagnostic), /实测/);
  await assert.rejects(checkTaskboardInstall({ ...input, baselineFiles: {} }), /缺基线材料/);
  await assert.rejects(checkTaskboardInstall({ ...input, baselineFiles: { ...baselineFiles,
    "pi-auto-core": baselineFiles["pi-plugin-kit"] } }), /sri-mismatch/);
  const probes = { [reader]: { method: "inspect", args: [], expected: [2, "missing-db", "function", 1] } };
  const { acceptance: { checks } } = await validateBatch({ ...input, probes });
  const [minimum] = checks.minimum.evidence.rows;
  assert.deepEqual(minimum.installed.map(p => p.name + "@" + p.version).sort(), ["pi-auto-core@1.0.0",
    "pi-last-report@0.3.4", "pi-notify-core@0.2.0", "pi-plugin-kit@0.6.23", "pi-session-jsonl@0.2.0", "pi-taskboard@0.16.0"]);
  assert.deepEqual(minimum.behavior.load.rpc.commands, ["board"]);
  const [upgrade] = checks.upgrade.evidence.rows;
  assert.equal(upgrade.name, reader);
  for (const [row, v] of [[upgrade.prior, "0.15.0"], [upgrade.updated, "0.16.0"]]) {
    assert.equal(row.installed.find(p => p.name === board).version, v);
    assert.equal(row.behavior.taskboard.load.contract, 2);
  }
  assert.equal(checks.contracts.evidence.rows[0].name, reader);
  assert.equal(activeChildProcesses().length, 0);
});

test("D2: real B3 Mailbox loads the affected old consumer with final bytes only", async t => {
  const { prepare } = await fixture(t, true);
  const input = await prepare();
  const result = await validateBatch(input);
  const row = result.acceptance.checks.upgrade.evidence.rows.find(r => r.name === "pi-mailbox");
  const load = row.updated.behavior.load;
  for (const evidence of [row.prior, row.updated]) {
    const { requests, registry } = evidence.behavior;
    assert.match(registry, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(requests.filter(r => r.path.endsWith(".tgz") && r.statusCode === 200).length, 7);
    assert.equal(evidence.installed.length, 7);
    console.log("B3 verified GET", registry, requests.length, "requests; 7 tarballs");
  }
  assert.deepEqual(load.rpc.commands, ["mailbox"]);
  assert.equal(load.rpc.presenceFiles, 1);
  assert.equal(row.updated.installed.find(p => p.name === kit).sri, input.candidate.packages[kit].sri);
  assert.notEqual(row.prior.behavior.viewId, row.updated.behavior.viewId);
  assert.deepEqual(result.artifacts.map(p => p.name), [kit]);
  assert.equal(activeChildProcesses().length, 0);
  console.log("B3 Mailbox", load.piVersion, load.rpc, row.updated.installed.length, "packages");
});
