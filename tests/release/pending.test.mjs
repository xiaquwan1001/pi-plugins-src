// tests/release/pending.test.mjs — A2 只读待发报告与选包。
// 离线：只写临时夹具；被测报告不联网、不调用 npm、不写盘。
// 夹具小仓 + 真实 .tgz 内容差异（§3.2 连续修复/回退），另有 A2 仓外历史样本只读重放。

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { buildPending, PendingError } from "../../scripts/release/pending.mjs";
import { baselinePaths } from "../../scripts/release/baseline.mjs";
import { parseRecord, validateRecord } from "../../scripts/release/records.mjs";
import { deriveSnapshotId, snapshotPaths, sriOfBuffer, verifySnapshot } from "../../scripts/release/snapshot.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const NOW = new Date("2026-12-30T00:00:00.000Z");
const BASE_COMMIT = "1".repeat(40);
const CAND_COMMIT = "2".repeat(40);
const TOOLCHAIN = { node: "v26.13.1", npm: "12.2.3" };

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-pending-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ───────────────────────────── 最小 tar.gz 夹具（真实可解包内容） ─────────────────────────────

function tarHeader(name, size, mode, type) {
  const buf = Buffer.alloc(512);
  buf.write(name, 0, 100, "utf8");
  buf.write(mode.toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
  buf.write("0000000\0", 108, 8, "ascii");
  buf.write("0000000\0", 116, 8, "ascii");
  buf.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  buf.write("00000000000\0", 136, 12, "ascii");
  buf.write("        ", 148, 8, "ascii");
  buf.write(type, 156, 1, "ascii");
  buf.write("ustar\0", 257, 6, "ascii");
  buf.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return buf;
}

function buildTgz(files, gzipOptions = {}) {
  const chunks = [];
  for (const [rel, spec] of Object.entries(files)) {
    const content = typeof spec === "string" ? spec : spec.content;
    const mode = typeof spec === "string" ? 0o644 : (spec.mode ?? 0o644);
    const data = Buffer.from(content, "utf8");
    chunks.push(tarHeader(`package/${rel}`, data.length, mode, "0"));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks), gzipOptions);
}

function fixtureManifests() {
  return {
    "pi-plugin-kit": { version: "0.6.21", dependencies: {} },
    "pi-agent-handoff": { version: "0.17.0", pi: { extensions: ["index.mjs"] }, dependencies: { "pi-plugin-kit": ">=0.6.19" } },
    "pi-extra": { version: "1.0.0", dependencies: { "pi-plugin-kit": ">=0.6.19" } },
    "pi-notify-core": { version: "0.1.2", dependencies: {} },
  };
}

function makeRepo(base) {
  const root = path.join(base, "repo");
  const manifests = fixtureManifests();
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "pending-fixture-root", private: true, workspaces: Object.keys(manifests) }, null, 2),
  );
  for (const [name, meta] of Object.entries(manifests)) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(
      path.join(root, name, "package.json"),
      JSON.stringify({ name, ...meta }, null, 2),
    );
    fs.writeFileSync(path.join(root, name, "index.mjs"), `export default "${name}";\n`);
  }
  return { root, manifests };
}

function baseState() {
  return {
    kit: 'export const answer = 1;\n',
    kitMode: 0o644,
    kitGzip: {},
    handoff: 'export const handoff = "v1";\n',
    extra: 'export const extra = true;\n',
    notify: 'export const notify = "n1";\n',
    notifyReadme: "# pi-notify-core\n\n初始说明。\n",
  };
}

function snapshotPackages(state) {
  const manifests = fixtureManifests();
  const filesFor = (name) => {
    const meta = manifests[name];
    const pkgJson = JSON.stringify({ name, ...meta }, null, 2);
    if (name === "pi-plugin-kit") {
      return {
        files: {
          "package.json": pkgJson,
          "index.mjs": { content: state.kit, mode: state.kitMode },
          "README.md": "# pi-plugin-kit\n",
        },
        gzipOptions: state.kitGzip,
      };
    }
    if (name === "pi-agent-handoff") {
      return {
        files: {
          "package.json": pkgJson,
          "index.mjs": state.handoff,
          "README.md": "# pi-agent-handoff\n",
        },
      };
    }
    if (name === "pi-extra") {
      return {
        files: {
          "package.json": pkgJson,
          "index.mjs": state.extra,
          "README.md": "# pi-extra\n",
        },
      };
    }
    return {
      files: {
        "package.json": pkgJson,
        "index.mjs": state.notify,
        "README.md": state.notifyReadme,
      },
    };
  };
  return Object.keys(manifests).map((name) => ({
    name,
    path: name,
    version: manifests[name].version,
    dependencies: manifests[name].dependencies,
    ...filesFor(name),
  }));
}

function writeSnapshot(snapshotsRoot, { commit, packages, baselineId = "baseline-fixture-1", dirty = false }) {
  const entries = {};
  const artifacts = [];
  for (const pkg of packages) {
    const tgz = buildTgz(pkg.files, pkg.gzipOptions);
    const artifact = `packages/${pkg.name}/${pkg.name}-${pkg.version}.tgz`;
    entries[pkg.name] = {
      name: pkg.name,
      path: pkg.path,
      version: pkg.version,
      sri: sriOfBuffer(tgz),
      artifact,
      dependencies: pkg.dependencies ?? {},
    };
    artifacts.push({ artifact, tgz });
  }
  const record = {
    format: "pi-release-record",
    formatVersion: 1,
    kind: "snapshot",
    snapshotId: "snapshot-placeholder",
    createdAt: "2026-12-30T00:00:00.000Z",
    source: { commit, dirty },
    toolchain: TOOLCHAIN,
    baselineId,
    packages: entries,
  };
  record.snapshotId = deriveSnapshotId(record);
  const dir = path.join(snapshotsRoot, record.snapshotId);
  for (const { artifact, tgz } of artifacts) {
    const abs = path.join(dir, ...artifact.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, tgz);
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(record, null, 2));
  return { dir, record };
}

function baselineFromSnapshot(snapshotRecord) {
  const packages = {};
  for (const [name, entry] of Object.entries(snapshotRecord.packages)) {
    packages[name] = {
      name,
      version: entry.version,
      sri: entry.sri,
      registry: "https://registry.npmjs.org/",
      tag: "latest",
      sourceCommit: "unknown",
      verifiedAt: "2026-12-30T00:00:00.000Z",
    };
  }
  return {
    format: "pi-release-record",
    formatVersion: 1,
    kind: "baseline",
    baselineId: "baseline-fixture-1",
    createdAt: "2026-12-30T00:00:00.000Z",
    packages,
  };
}

function makeFixture(base) {
  const { root } = makeRepo(base);
  const snapshotsRoot = path.join(base, "snapshots");
  const baseSnap = writeSnapshot(snapshotsRoot, { commit: BASE_COMMIT, packages: snapshotPackages(baseState()) });
  const baseline = baselineFromSnapshot(baseSnap.record);
  const candidate = (patch = {}, options = {}) =>
    writeSnapshot(snapshotsRoot, {
      commit: CAND_COMMIT,
      packages: snapshotPackages({ ...baseState(), ...patch }),
      ...options,
    });
  return { root, snapshotsRoot, baseSnap, baseline, candidate };
}

function runPending(fixture, candidateSnap, extra = {}) {
  return buildPending({
    root: fixture.root,
    baseline: fixture.baseline,
    snapshotDir: candidateSnap.dir,
    baselineSnapshotDir: fixture.baseSnap.dir,
    sourceCommit: CAND_COMMIT,
    now: NOW,
    ...extra,
  });
}

function expectCode(code, fn) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof PendingError, `应抛 PendingError，实际 ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code);
    return true;
  });
}

// ───────────────────────────── §3.2 连续修复 / 依赖新接口 / 撤销 ─────────────────────────────

test("§3.2：连续三次修 kit，待发报告始终只有一行 kit 且建议版本合并", () => {
  withTempDir((base) => {
    const fixture = makeFixture(base);
    const patches = [
      { kit: 'export const answer = 10;\n' },
      { kit: 'export const answer = 20;\n' },
      { kit: 'export const answer = 30;\n' },
    ];
    const snapshots = patches.map((patch) => fixture.candidate(patch));
    assert.equal(new Set(snapshots.map((s) => s.record.snapshotId)).size, 3, "三次修改应是可区分的开发快照");
    for (const snap of snapshots) {
      const report = runPending(fixture, snap);
      validateRecord(report.record, { expectedKind: "pending" });
      assert.deepEqual(report.sets.release.packages, ["pi-plugin-kit"]);
      assert.equal(report.record.packages["pi-plugin-kit"].status, "pending");
      assert.equal(report.record.packages["pi-plugin-kit"].suggestedVersion, "0.6.22");
      for (const other of ["pi-agent-handoff", "pi-extra", "pi-notify-core"]) {
        assert.equal(report.record.packages[other].status, "unchanged");
      }
      // 测试集含 kit 与传递消费者；发布集只有 kit。
      assert.deepEqual(report.sets.test.packages, ["pi-agent-handoff", "pi-extra", "pi-plugin-kit"]);
      assert.equal(report.sets.test.all, false);
      assert.deepEqual(report.sets.tryInstall.entries, ["pi-agent-handoff"]);
      assert.deepEqual(report.sets.tryInstall.localCandidates, ["pi-agent-handoff", "pi-plugin-kit"]);
    }
  });
});

test("§3.2：第四次 handoff 依赖 kit 新接口 → 增加 handoff 与最低依赖，只带必要的；撤销后消失", () => {
  withTempDir((base) => {
    const fixture = makeFixture(base);
    const kitFix = { kit: 'export const answer = 30;\n' };
    const apiChange = { ...kitFix, handoff: 'import { answer } from "pi-plugin-kit"; export const handoff = answer;\n' };
    const intents = {
      "pi-agent-handoff": { requiresNewApi: { "pi-plugin-kit": "0.6.22" } },
    };
    const withApi = fixture.candidate(apiChange);
    const report = runPending(fixture, withApi, { intents });
    validateRecord(report.record, { expectedKind: "pending" });
    assert.deepEqual(report.sets.release.packages, ["pi-plugin-kit", "pi-agent-handoff"], "先发 kit 再发 handoff");
    const handoff = report.record.packages["pi-agent-handoff"];
    assert.equal(handoff.status, "pending");
    assert.equal(handoff.suggestedVersion, "0.17.1");
    assert.deepEqual(handoff.minDependencies, { "pi-plugin-kit": ">=0.6.22" });
    // 仅被回归的消费者 pi-extra 不进入发布集，但在测试集中。
    assert.equal(report.record.packages["pi-extra"].status, "unchanged");
    assert.deepEqual(report.sets.test.packages, ["pi-agent-handoff", "pi-extra", "pi-plugin-kit"]);
    assert.deepEqual(report.sets.tryInstall.entries, ["pi-agent-handoff"]);
    assert.deepEqual(report.sets.tryInstall.localCandidates, ["pi-agent-handoff", "pi-plugin-kit"]);

    // 撤销第四次修改：候选回到只有 kit 修复，即使 intent 仍在，handoff 也从待发中消失。
    const reverted = fixture.candidate(kitFix);
    const afterRevert = runPending(fixture, reverted, { intents });
    validateRecord(afterRevert.record, { expectedKind: "pending" });
    assert.equal(afterRevert.record.packages["pi-agent-handoff"].status, "unchanged");
    assert.deepEqual(afterRevert.sets.release.packages, ["pi-plugin-kit"]);
    assert.ok(
      afterRevert.meta.intentNotes.some((note) => note.includes("pi-agent-handoff")),
      "撤销后的 intent 不应强行把 handoff 拉回待发",
    );

    // 全部回退到基线内容：发布集为空。
    const fullRevert = fixture.candidate({});
    const back = runPending(fixture, fullRevert);
    validateRecord(back.record, { expectedKind: "pending" });
    assert.deepEqual(back.sets.release.packages, []);
    assert.equal(back.summary.unchanged, 4);
    assert.equal(back.summary.pending, 0);
  });
});

// ───────────────────────────── 未知差异 / 工具链 / 文档 / 依赖下限 ─────────────────────────────

test("默认按包发现不同提交的旧实包；不借用其他提交、dirty、篡改或显式排除的缓存", () => {
  withTempDir(base => {
    const f = makeFixture(base);
    const cache = snapshotPaths(f.root).snapshotsDir;
    const other = "3".repeat(40);
    const kit = "pi-plugin-kit", app = "pi-agent-handoff";
    const pins = f.baseline.packages;
    pins[kit].sourceCommit = BASE_COMMIT;
    pins[app].sourceCommit = other;
    const packs = snapshotPackages(baseState());
    const first = writeSnapshot(cache, { commit: BASE_COMMIT, packages: packs });
    // 同版、同摘要但来自别的提交，或相同提交的 dirty 快照，都不能自动作证。
    writeSnapshot(cache, { commit: other, packages: packs, dirty: true });
    writeSnapshot(cache, { commit: other, packages: snapshotPackages({ ...baseState(), handoff: "wrong bytes" }) });
    const cand = f.candidate({ kit: "updated", handoff: "updated", extra: "updated" });
    const report = baselineSnapshotDir => runPending(f, cand, { baselineSnapshotDir });
    assert.equal(report().reasons[app].status, "blocked");
    assert.equal(report().reasons[kit].status, "pending");
    const second = writeSnapshot(cache, { commit: other, packages: packs, baselineId: "baseline-earlier" });
    const both = report();
    assert.deepEqual(both.sets.release.order, [kit, app]);
    assert.equal(both.meta.baselineSnapshots.length, 2);
    assert.equal(both.reasons["pi-extra"].status, "blocked", "未知提交不猜测");
    assert.deepEqual(report([]).sets.release.order, []);
    assert.equal(report(first.dir).meta.baselineSnapshots.length, 1);
    assert.equal(report(first.dir).reasons["pi-extra"].status, "pending", "显式旧快照仍按版本与 SRI 匹配");
    fs.appendFileSync(path.join(second.dir, second.record.packages[app].artifact), "corrupt");
    assert.equal(report().reasons[app].status, "blocked");
    assert.equal(report().reasons[kit].status, "pending");
  });
});

test("只有摘要不同且无旧实包可比 → blocked，不自动选发；测试可 fail-open 但不扩大发布集", () => {
  withTempDir((base) => {
    const fixture = makeFixture(base);
    const changed = fixture.candidate({ kit: 'export const answer = 99;\n' });
    const report = runPending(fixture, changed, { baselineSnapshotDir: undefined });
    validateRecord(report.record, { expectedKind: "pending" });
    const kit = report.record.packages["pi-plugin-kit"];
    assert.equal(kit.status, "blocked");
    assert.ok(kit.blockers.some((b) => b.startsWith("digest-only-diff")));
    assert.deepEqual(report.sets.release.packages, []);
    assert.equal(report.sets.test.all, true, "未知差异时测试 fail-open 到全仓");
    assert.deepEqual(report.sets.tryInstall.entries, []);

    // 明确的变更文件（根文件触发 ci-changed fail-open）也不扩大发布集。
    const known = runPending(fixture, changed, { changedFiles: ["package.json"] });
    assert.equal(known.record.packages["pi-plugin-kit"].status, "pending");
    assert.equal(known.sets.test.all, true);
    assert.deepEqual(known.sets.release.packages, ["pi-plugin-kit"]);

    // 损坏/被篡改的快照：不产出任何可发布候选。
    const tampered = path.join(base, "tampered", changed.record.snapshotId);
    fs.cpSync(changed.dir, tampered, { recursive: true });
    const artifact = changed.record.packages["pi-plugin-kit"].artifact;
    const artifactAbs = path.join(tampered, ...artifact.split("/"));
    fs.writeFileSync(artifactAbs, Buffer.from("not a tarball"));
    const bad = runPending(fixture, { dir: tampered });
    assert.match(bad.meta.snapshot.error, /SNAPSHOT_ARTIFACT_TAMPERED/);
    assert.equal(bad.summary.pending, 0);
    assert.deepEqual(bad.sets.release.packages, []);
    assert.ok(Object.values(bad.record.packages).every((entry) => entry.status === "blocked"));
  });
});

test("权限差异与仅打包元数据差异 → blocked，不当作功能变更", () => {
  withTempDir((base) => {
    const fixture = makeFixture(base);
    const modeOnly = fixture.candidate({ kitMode: 0o600 });
    const modeReport = runPending(fixture, modeOnly);
    assert.equal(modeReport.record.packages["pi-plugin-kit"].status, "blocked");
    assert.ok(modeReport.record.packages["pi-plugin-kit"].blockers.some((b) => b.startsWith("permission-diff")));
    assert.deepEqual(modeReport.sets.release.packages, []);

    const metaOnly = fixture.candidate({ kitGzip: { level: 1 } });
    const metaReport = runPending(fixture, metaOnly);
    assert.equal(metaReport.record.packages["pi-plugin-kit"].status, "blocked");
    assert.ok(
      metaReport.record.packages["pi-plugin-kit"].blockers.some((b) => b.startsWith("toolchain-or-metadata-diff")),
    );
    assert.deepEqual(metaReport.sets.release.packages, []);
  });
});

test("仅 README/CHANGELOG 变更 → deferred，不进入发布集，但测试集仍覆盖", () => {
  withTempDir((base) => {
    const fixture = makeFixture(base);
    const docs = fixture.candidate({ notifyReadme: "# pi-notify-core\n\n更新说明。\n" });
    const report = runPending(fixture, docs);
    validateRecord(report.record, { expectedKind: "pending" });
    const notify = report.record.packages["pi-notify-core"];
    assert.equal(notify.status, "deferred");
    assert.match(notify.reason, /文档|README/);
    assert.equal(notify.suggestedVersion, null);
    assert.deepEqual(report.sets.release.packages, []);
    assert.ok(report.sets.test.packages.includes("pi-notify-core"));
  });
});

test("最低依赖未满足或依赖被阻断 → blocked", () => {
  withTempDir((base) => {
    const fixture = makeFixture(base);
    // 只改 handoff，并声明需要 kit >=0.6.22；kit 未改（仍 0.6.21）→ 不满足。
    const onlyHandoff = fixture.candidate({ handoff: 'export const handoff = "v2";\n' });
    const unsatisfied = runPending(fixture, onlyHandoff, {
      intents: { "pi-agent-handoff": { requiresNewApi: { "pi-plugin-kit": "0.6.22" } } },
    });
    const handoff = unsatisfied.record.packages["pi-agent-handoff"];
    assert.equal(handoff.status, "blocked");
    assert.ok(handoff.blockers.some((b) => b.startsWith("minDependency-unsatisfied")));
    assert.deepEqual(unsatisfied.sets.release.packages, []);

    // kit 有内容差异但被提交者阻断 → 依赖它的 handoff 也被阻断。
    const withKit = fixture.candidate({ kit: 'export const answer = 5;\n', handoff: 'export const handoff = "v2";\n' });
    const blockedDep = runPending(fixture, withKit, {
      intents: {
        "pi-plugin-kit": { status: "blocked", reason: "等待安全复核" },
        "pi-agent-handoff": { requiresNewApi: { "pi-plugin-kit": "0.6.22" } },
      },
    });
    assert.equal(blockedDep.record.packages["pi-plugin-kit"].status, "blocked");
    assert.equal(blockedDep.record.packages["pi-agent-handoff"].status, "blocked");
    assert.ok(
      blockedDep.record.packages["pi-agent-handoff"].blockers.some((b) => b.startsWith("dependency-blocked")),
    );
    assert.deepEqual(blockedDep.sets.release.packages, []);
  });
});

test("缺基线 / 缺快照时不推断首次发布，只读降级为 blocked", () => {
  withTempDir((base) => {
    const fixture = makeFixture(base);
    const changed = fixture.candidate({ kit: 'export const answer = 7;\n' });

    // 单包缺基线。
    const partial = {
      ...fixture.baseline,
      packages: { ...fixture.baseline.packages },
    };
    delete partial.packages["pi-notify-core"];
    const missingOne = runPending(fixture, changed, { baseline: partial });
    assert.equal(missingOne.record.packages["pi-notify-core"].status, "blocked");
    assert.ok(
      missingOne.record.packages["pi-notify-core"].blockers.some((b) => b.startsWith("baseline-missing")),
    );
    // 其它包仍能正常计算。
    assert.deepEqual(missingOne.sets.release.packages, ["pi-plugin-kit"]);

    // 完全无基线：全部 blocked，不推断首发，发布集为空，测试 fail-open。
    const noBaseline = runPending(fixture, changed, { baseline: undefined, baselineFile: path.join(base, "absent.json") });
    validateRecord(noBaseline.record, { expectedKind: "pending" });
    assert.equal(noBaseline.record.baselineId, "baseline-missing");
    assert.equal(noBaseline.summary.blocked, 4);
    assert.deepEqual(noBaseline.sets.release.packages, []);
    assert.equal(noBaseline.sets.test.all, true);

    // 未指定快照（且默认缓存没有该提交）：全部 blocked，不打包、不联网。
    const noSnap = buildPending({
      root: fixture.root,
      baseline: fixture.baseline,
      sourceCommit: CAND_COMMIT,
      now: NOW,
    });
    validateRecord(noSnap.record, { expectedKind: "pending" });
    assert.equal(noSnap.summary.blocked, 4);
    assert.deepEqual(noSnap.sets.release.packages, []);
    assert.match(noSnap.meta.snapshot.error, /未提供快照|缓存/);

    // 快照提交与指定提交不一致 → 全部 blocked。
    const mismatch = runPending(fixture, changed, { sourceCommit: "3".repeat(40) });
    assert.equal(mismatch.summary.pending, 0);
    assert.match(mismatch.meta.snapshot.error, /snapshot-commit-mismatch/);
  });
});

test("按固定快照而非移动的工作树选包，基线 ID 或版本冲突必须阻断", () => {
  withTempDir((base) => {
    const f = makeFixture(base);
    const changed = f.candidate({ kit: "changed" });
    const stale = runPending(f, changed, { baseline: { ...f.baseline, baselineId: "baseline-other" } });
    assert.deepEqual(stale.sets.release.packages, []);
    assert.match(stale.meta.snapshot.error, /baseline-mismatch/);
    const sameBytes = structuredClone(f.baseline);
    sameBytes.packages["pi-agent-handoff"].version = "9.0.0";
    assert.equal(runPending(f, changed, { baseline: sameBytes }).record.packages["pi-agent-handoff"].status, "blocked");
    fs.writeFileSync(path.join(f.root, "package.json"), JSON.stringify({ workspaces: ["pi-extra"] }));
    const r = runPending(f, changed);
    assert.equal(r.summary.total, 4);
    assert.deepEqual(r.sets.release.packages, ["pi-plugin-kit"]);
    assert.equal(r.sets.test.all, true);
    assert.equal(r.sets.test.packages.length, 4);
    assert.deepEqual(r.sets.tryInstall.entries, ["pi-agent-handoff"]);
  });
});

test("依赖下限阻断传递到更早遍历的消费者，不借用暂缓包版本或未经核实的仓外版本", () => {
  withTempDir((base) => {
    const f = makeFixture(base);
    const snap = f.candidate({ kit: "k2", handoff: "h2", notify: "n2" });
    const consumer = { requiresNewApi: { "pi-plugin-kit": "0.6.22" } };
    const transitive = runPending(f, snap, { intents: {
      "pi-agent-handoff": consumer,
      "pi-plugin-kit": { minDependencies: { "pi-extra": ">=2.0.0" } },
    } });
    assert.deepEqual(transitive.sets.release.packages, ["pi-notify-core"]);
    assert.equal(transitive.record.packages["pi-agent-handoff"].status, "blocked");
    const newer = snapshotPackages({ ...baseState(), kit: "k2", handoff: "h2" });
    const kit = newer.find((p) => p.name === "pi-plugin-kit");
    kit.version = "0.6.22";
    kit.files["package.json"] = JSON.stringify({ ...JSON.parse(kit.files["package.json"]), version: kit.version });
    const delayed = runPending(f, f.candidate({}, { packages: newer }), { intents: {
      "pi-agent-handoff": consumer, "pi-plugin-kit": { status: "deferred" },
    } });
    assert.deepEqual(delayed.sets.release.packages, []);
    const external = runPending(f, snap, { intents: {
      "pi-agent-handoff": { minDependencies: { "outside-lib": ">=2.1.0" } },
    } });
    assert.equal(external.record.packages["pi-agent-handoff"].status, "blocked");
    const baseWithLib = structuredClone(f.baseline);
    baseWithLib.packages["outside-lib"] = { ...f.baseline.packages["pi-extra"], name: "outside-lib", version: "2.1.0" };
    const verified = runPending(f, snap, { baseline: baseWithLib, intents: {
      "pi-agent-handoff": { minDependencies: { "outside-lib": ">=2.1.0" } },
    } });
    assert.equal(verified.record.packages["pi-agent-handoff"].status, "pending");
  });
});

test("有环只阻断相关包；拒绝倒退版、未知 ref 和重复键基线", () => {
  withTempDir((base) => {
    const f = makeFixture(base);
    const snap = f.candidate({ kit: "k2", handoff: "h2", extra: "e2", notify: "n2" });
    const r = runPending(f, snap, { intents: {
      "pi-plugin-kit": { minDependencies: { "pi-agent-handoff": ">=0.17.1" } },
      "pi-agent-handoff": { requiresNewApi: { "pi-plugin-kit": ">=0.6.22" } },
      "pi-extra": { minDependencies: { "pi-plugin-kit": ">=0.6.22" } },
    } });
    assert.deepEqual(r.sets.release.packages, ["pi-notify-core"]);
    assert.match(r.meta.orderingWarnings.join(), /循环/);
    const downgrade = runPending(f, snap, { intents: { "pi-agent-handoff": { suggestedVersion: "0.16.0" } } });
    assert.equal(downgrade.record.packages["pi-agent-handoff"].status, "blocked");
    expectCode("UNKNOWN_COMMIT", () => runPending(f, snap, { sourceCommit: undefined, ref: "missing-ref" }));
    const duplicate = JSON.stringify(f.baseline).replace('"packages":', '"packages":{},"packages":');
    assert.throws(() => runPending(f, snap, { baseline: duplicate }), /DUPLICATE/);
  });
});

test("试装可独立指定功能入口；库不能当入口；损坏的包清单不自动选发", () => {
  withTempDir((base) => {
    const f = makeFixture(base);
    const reverted = f.candidate({});
    const r = runPending(f, reverted, { tryEntries: ["pi-agent-handoff"] });
    assert.deepEqual(r.sets.release.packages, []);
    assert.deepEqual(r.sets.tryInstall.entries, ["pi-agent-handoff"]);
    assert.deepEqual(r.sets.tryInstall.localCandidates, ["pi-agent-handoff", "pi-plugin-kit"]);
    expectCode("INVALID_TRY_ENTRY", () => runPending(f, reverted, { tryEntries: ["pi-plugin-kit"] }));
    const bad = snapshotPackages(baseState());
    bad.find((p) => p.name === "pi-plugin-kit").files["package.json"] = '{"name":"wrong","version":"0.6.21"}';
    const invalid = runPending(f, f.candidate({}, { packages: bad }));
    assert.equal(invalid.record.packages["pi-plugin-kit"].status, "blocked");
    assert.deepEqual(invalid.sets.release.packages, []);
  });
});

test("候选清单自身提高依赖下限时也必须核对，不靠人工再填一次", () => {
  withTempDir((base) => {
    const f = makeFixture(base);
    function raised(kit) {
      const packages = snapshotPackages({ ...baseState(), kit });
      const handoff = packages.find((p) => p.name === "pi-agent-handoff");
      handoff.dependencies["pi-plugin-kit"] = ">=0.6.22";
      handoff.files["package.json"] = JSON.stringify({ ...JSON.parse(handoff.files["package.json"]), dependencies: handoff.dependencies });
      return f.candidate({}, { packages });
    }
    const blocked = runPending(f, raised(baseState().kit));
    assert.equal(blocked.record.packages["pi-agent-handoff"].status, "blocked");
    const ok = runPending(f, raised("kit v2"));
    assert.deepEqual(ok.sets.release.order, ["pi-plugin-kit", "pi-agent-handoff"]);
    assert.deepEqual(ok.record.packages["pi-agent-handoff"].minDependencies, { "pi-plugin-kit": ">=0.6.22" });
    const weaker = runPending(f, raised(baseState().kit), { intents: {
      "pi-agent-handoff": { minDependencies: { "pi-plugin-kit": ">=0.6.19" } },
    } });
    assert.equal(weaker.record.packages["pi-agent-handoff"].status, "blocked");
  });
});

test("清单仅重排、同号不同输入和权限混合变更不能混淆", () => {
  withTempDir((base) => {
    const f = makeFixture(base);
    const packs = snapshotPackages(baseState());
    packs[0].files["package.json"] = JSON.stringify(JSON.parse(packs[0].files["package.json"]));
    const jsonOnly = runPending(f, f.candidate({}, { packages: packs }));
    assert.equal(jsonOnly.record.packages["pi-plugin-kit"].status, "blocked");
    const mixed = runPending(f, f.candidate({ kit: "code", kitMode: 0o755 }));
    assert.equal(mixed.record.packages["pi-plugin-kit"].status, "blocked");
    const a = runPending(f, f.candidate({ kit: "code-a" }));
    const b = runPending(f, f.candidate({ kit: "code-b" }));
    assert.notEqual(a.record.pendingId, b.record.pendingId);
    const invalidBase = runPending(f, f.candidate({ kit: "code" }), { testBase: "invalid-ref" });
    assert.equal(invalidBase.sets.test.all, true);
    assert.deepEqual(invalidBase.sets.release.packages, ["pi-plugin-kit"]);
  });
});

test("未分类文件、仅版本变化和缺少旧包不得自动选发；各包可使用不同的旧快照", () => {
  withTempDir((base) => {
    const f = makeFixture(base);
    const packs = snapshotPackages(baseState());
    const kit = packs.find((p) => p.name === "pi-plugin-kit");
    kit.files["unknown.blob"] = "review first";
    const unknown = runPending(f, f.candidate({}, { packages: packs }));
    assert.equal(unknown.record.packages["pi-plugin-kit"].status, "blocked");
    delete kit.files["unknown.blob"];
    kit.version = "0.6.22";
    kit.files["package.json"] = JSON.stringify({ ...JSON.parse(kit.files["package.json"]), version: kit.version });
    const versionOnly = runPending(f, f.candidate({}, { packages: packs }));
    assert.equal(versionOnly.record.packages["pi-plugin-kit"].status, "blocked");
    const first = f.candidate({ kit: "kit-changed" });
    const second = f.candidate({ handoff: "handoff-changed" });
    const both = f.candidate({ kit: "kit-new", handoff: "handoff-new" });
    const r = runPending(f, both, { baselineSnapshotDir: [first.dir, second.dir] });
    assert.deepEqual(r.sets.release.order, ["pi-plugin-kit", "pi-agent-handoff"]);
    const partial = runPending(f, both, { baselineSnapshotDir: [first.dir] });
    assert.equal(partial.record.packages["pi-plugin-kit"].status, "blocked");
    assert.deepEqual(partial.sets.release.packages, ["pi-agent-handoff"]);
  });
});

test("A0 严格记录、确定性与只读语义", () => {
  withTempDir((base) => {
    const fixture = makeFixture(base);
    const changed = fixture.candidate({ kit: 'export const answer = 42;\n' });
    const beforeBaseline = fs.existsSync(baselinePaths(fixture.root).durableDir);
    const beforeEntries = fs.readdirSync(fixture.root).sort();
    const first = runPending(fixture, changed);
    const second = runPending(fixture, changed);
    validateRecord(first.record, { expectedKind: "pending" });
    const roundTrip = parseRecord(JSON.stringify(first.record), { expectedKind: "pending" });
    assert.deepEqual(roundTrip, first.record, "pending 记录往返字段不丢");
    assert.equal(first.record.pendingId, second.record.pendingId, "相同输入产生相同记录 ID");
    assert.equal(first.record.pendingId, first.record.pendingId.toLowerCase());
    assert.equal(fs.existsSync(baselinePaths(fixture.root).durableDir), beforeBaseline, "不得写基线目录");
    assert.deepEqual(fs.readdirSync(fixture.root).sort(), beforeEntries, "不得写源码树");
    assert.equal(fs.existsSync(baselinePaths(fixture.root).candidateCacheFile), false, "不得写候选缓存");
    for (const [name, entry] of Object.entries(first.record.packages)) {
      assert.equal(entry.name, name);
      assert.ok(["unchanged", "pending", "deferred", "blocked"].includes(entry.status));
      assert.equal(typeof entry.diffBasis, "string");
    }
    // 非法参数与未知 intent 包必须失败，不静默。
    expectCode("INVALID_COMMIT", () => runPending(fixture, changed, { sourceCommit: "ZZZ" }));
    expectCode("INVALID_INTENT", () => runPending(fixture, changed, { intents: { "pi-nope": { status: "blocked" } } }));
  });
});

test("CLI：python3 bin/pi-plugins pending 只读输出（无基线/快照为 blocked，退出码 0）", (t) => {
  const probe = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    t.skip("缺少 python3");
    return;
  }
  const before = fs.existsSync(baselinePaths(REPO_ROOT).baselineFile);
  const out = spawnSync("python3", ["bin/pi-plugins", "pending", "--json"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const report = JSON.parse(out.stdout);
  validateRecord(report.record, { expectedKind: "pending" });
  assert.equal(report.record.kind, "pending");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  assert.equal(report.record.sourceCommit, head);
  assert.equal(fs.existsSync(baselinePaths(REPO_ROOT).baselineFile), before, "CLI 不得写基线");
});

// ───────────────────────────── 仓外历史样本只读重放（A2 验收） ─────────────────────────────

test("历史样本重放：4abf8a59 候选对已核实同版基线，仅 Auto 有内容差异", (t) => {
  const evidenceDir = path.resolve(REPO_ROOT, "..", "evidence", "A2");
  const baselineFile = path.join(evidenceDir, "historical-baseline.json");
  const historyFile = path.join(evidenceDir, "history.json");
  if (!fs.existsSync(baselineFile) || !fs.existsSync(historyFile)) {
    t.skip("缺少 A2 仓外历史材料（historical-baseline.json / history.json）");
    return;
  }
  const baseline = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
  const history = JSON.parse(fs.readFileSync(historyFile, "utf8"));
  const oldResult = history.results.find((item) => item.ref.startsWith("cb134b07"));
  const candResult = history.results.find((item) => item.ref.startsWith("4abf8a59"));
  assert.ok(oldResult && candResult, "history.json 应含 cb134b07（旧实包）与 4abf8a59（候选）两个快照");
  const oldDir = path.resolve(REPO_ROOT, oldResult.snapshotDir);
  const candDir = path.resolve(REPO_ROOT, candResult.snapshotDir);

  // 只读 verifySnapshot 两个仓外快照（不写缓存、不 pack）。
  const oldSnap = verifySnapshot(oldDir, { formal: true });
  const candSnap = verifySnapshot(candDir, { formal: true });
  assert.equal(candSnap.manifest.source.commit, candResult.ref);
  // 触达旧实包时只有 Auto 用发布标签 cb134b07 的实包；其余包按各自 SRI 对照。
  assert.equal(
    oldSnap.manifest.packages["pi-auto-unattended"].sri,
    baseline.packages["pi-auto-unattended"].sri,
    "cb134b07 的 Auto 实包应与已核实基线摘要一致",
  );

  // Replay selection against the matching workspace manifests. A newer checkout
  // deliberately selects the entire test matrix on dependency drift.
  const report = withTempDir(root => {
    const manifests = Object.values(candSnap.manifest.packages).map(pkg => pkg.path + "/package.json");
    const archive = execFileSync("git", ["archive", candResult.ref, "--", "package.json", ...manifests], { cwd: REPO_ROOT });
    execFileSync("tar", ["-xf", "-", "-C", root], { input: archive });
    return buildPending({
      root, baseline, snapshotDir: candDir, baselineSnapshotDir: oldDir,
      sourceCommit: candResult.ref, now: NOW,
    });
  });
  validateRecord(report.record, { expectedKind: "pending" });
  assert.deepEqual(report.sets.release.packages, ["pi-auto-unattended"], "仅 Auto 进入发布集");
  assert.equal(report.record.packages["pi-auto-unattended"].status, "pending");
  assert.equal(report.record.packages["pi-auto-unattended"].suggestedVersion, "8.2.1");
  assert.deepEqual(report.sets.test.packages, ["pi-auto-unattended"]);
  assert.deepEqual(report.sets.test.matrixKeys, ["pi-auto"]);
  assert.deepEqual(report.sets.tryInstall.externalRequirements, ["pi-hub-client"]);
  assert.equal(report.summary.total, 30);
  assert.equal(report.summary.pending, 1);
  assert.equal(report.summary.blocked, 0);
  assert.equal(report.summary.deferred, 0);
  assert.equal(report.summary.unchanged, 29);
  for (const [name, entry] of Object.entries(report.record.packages)) {
    if (name === "pi-auto-unattended") continue;
    assert.equal(entry.status, "unchanged", `${name} 应与基线摘要一致`);
  }
  // 只读：历史快照目录与证据目录未新增文件。
  assert.equal(report.meta.baselineSnapshot.id, oldResult.snapshotId);
  assert.equal(report.meta.snapshot.id, candResult.snapshotId);
});
