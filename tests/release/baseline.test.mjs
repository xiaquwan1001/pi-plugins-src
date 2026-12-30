// tests/release/baseline.test.mjs — A1 公开基线的本地导入/读取/导出、显式刷新候选差异与回执推进。
// 纯逻辑、离线：不联网、不起子进程、不需要 node_modules / Verdaccio；复用 A0 公共样本
// tests/release/fixtures/records/*.valid.json（只读，不改写样本）。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BASELINE_KIND,
  BaselineError,
  RUNTIME_UNKNOWN,
  advanceBaselineFromReceipt,
  baselinePaths,
  exportBaseline,
  importBaseline,
  readBaseline,
  readCandidateCache,
  refreshBaseline,
  writeCandidateCache,
} from "../../scripts/release/baseline.mjs";
import { RecordError } from "../../scripts/release/records.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(TEST_DIR, "fixtures", "records");

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), "utf8"));
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-baseline-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function expectCode(errorClass, code, fn) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof errorClass, `应抛 ${errorClass.name}，实际 ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code, `期望错误码 ${code}，实际 ${error.code}: ${error.message}`);
    return true;
  });
}

test("本地导入 / 导出 / 读取往返：持久基线与可重建缓存分开", () => {
  withTempDir((base) => {
    const paths = baselinePaths(path.join(base, "project"));
    assert.equal(path.dirname(paths.durableDir), path.join(base, ".pi-release", "project"));
    assert.match(paths.baselineFile, /project[\\/]baseline[\\/]baseline\.json$/);
    assert.match(paths.candidateCacheFile, /project[\\/]cache[\\/]candidates\.json$/);
    assert.notEqual(paths.baselineFile, paths.candidateCacheFile);

    const imported = importBaseline(fs.readFileSync(path.join(FIXTURE_DIR, "baseline.valid.json"), "utf8"));
    assert.equal(imported.kind, BASELINE_KIND);
    assert.deepEqual(Object.keys(imported.packages).sort(), [
      "pi-agent-handoff",
      "pi-auto-unattended",
      "pi-notify-core",
      "pi-plugin-kit",
    ]);

    const exported = exportBaseline(imported, paths.baselineFile);
    assert.ok(exported.bytes > 0);
    assert.match(exported.sha256, /^[0-9a-f]{64}$/);
    const readBack = readBaseline(paths.baselineFile);
    assert.deepEqual(readBack, imported, "导出后读回应与导入记录完全一致");

    // 显式条目导入（数组形态）：未给提交时为 unknown，不伪造历史标签/提交。
    const explicit = importBaseline(
      [
        {
          name: "pkg-explicit",
          version: "1.0.0",
          sri: imported.packages["pi-plugin-kit"].sri,
          registry: "https://registry.npmjs.org/",
        },
      ],
      { baselineId: "baseline-explicit-0001", now: new Date("2026-12-30T00:00:00.000Z") },
    );
    assert.equal(explicit.packages["pkg-explicit"].sourceCommit, "unknown");
    assert.equal(explicit.packages["pkg-explicit"].tag, "latest");
    assert.equal(explicit.packages["pkg-explicit"].verifiedAt, "2026-12-30T00:00:00.000Z");

    // 写入可重建缓存后清掉缓存目录：持久基线仍在。
    writeCandidateCache({ "pi-plugin-kit": { version: "1.2.0", sri: imported.packages["pi-plugin-kit"].sri } }, paths.candidateCacheFile);
    assert.equal(readCandidateCache(paths.candidateCacheFile).missing, false);
    fs.rmSync(paths.cacheDir, { recursive: true, force: true });
    assert.deepEqual(readBaseline(paths.baselineFile), imported, "删掉缓存不得丢基线");
    assert.equal(readCandidateCache(paths.candidateCacheFile).missing, true);
    assert.deepEqual(readCandidateCache(paths.candidateCacheFile).packages, {});
  });
});

test("无标签但有已核实摘要可判一致；未知提交单独可见；运行时不据磁盘/摘要推断", () => {
  const baseline = importBaseline(loadFixture("baseline.valid.json"));
  const kit = baseline.packages["pi-plugin-kit"];
  assert.equal(kit.sourceCommit, "unknown", "夹具应覆盖无标签/未知提交情形");

  const report = refreshBaseline({
    baseline,
    candidates: {
      "pi-plugin-kit": { version: "1.2.0", sri: kit.sri, sourceCommit: "unknown" },
    },
    observations: {
      "pi-plugin-kit": { status: "ok", version: "1.2.0" },
    },
    now: new Date("2026-12-30T01:00:00.000Z"),
  });
  const entry = report.packages["pi-plugin-kit"];
  assert.equal(report.writes, false, "刷新只读，不得写基线");
  assert.equal(report.firstReleaseInferred, false);
  assert.equal(entry.status, "consistent");
  assert.equal(entry.digestRelation, "match");
  assert.equal(entry.commitStatus, "unknown");
  assert.equal(entry.action, "no-change");
  assert.ok(entry.reasons.includes("verified-digest-match"));
  assert.ok(entry.reasons.includes("source-commit-unknown"));
  assert.deepEqual(entry.runtime, { status: "unknown", loaded: null, note: RUNTIME_UNKNOWN.note });
  assert.equal(entry.runtime.loaded, null);
});

test("元数据超时、未知提交、同号异摘要分别可辨", () => {
  const baseline = importBaseline(loadFixture("baseline.valid.json"));
  const receipt = loadFixture("receipt.valid.json");
  const kit = baseline.packages["pi-plugin-kit"];
  const handoff = baseline.packages["pi-agent-handoff"];
  const auto = baseline.packages["pi-auto-unattended"];

  const report = refreshBaseline({
    baseline,
    candidates: {
      "pi-plugin-kit": { version: kit.version, sri: kit.sri },
      "pi-agent-handoff": { version: handoff.version, sri: receipt.packages["pi-plugin-kit"].sri },
      "pi-auto-unattended": { version: "8.3.0", sri: receipt.packages["pi-plugin-kit"].sri },
    },
    observations: {
      "pi-notify-core": { status: "timeout", error: "ETIMEDOUT" },
    },
    now: new Date("2026-12-30T01:00:00.000Z"),
  });

  const timeout = report.packages["pi-notify-core"];
  assert.equal(timeout.status, "pending-verification");
  assert.equal(timeout.action, "retry-later");
  assert.ok(timeout.reasons.includes("metadata-timeout"));
  assert.equal(timeout.digestRelation, "not-verified");
  assert.equal(timeout.firstReleaseInferred, false);

  const conflict = report.packages["pi-agent-handoff"];
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.digestRelation, "same-version-different-digest");
  assert.equal(conflict.action, "stop-conflict");
  assert.ok(conflict.reasons.includes("same-version-different-digest"));

  const advance = report.packages["pi-auto-unattended"];
  assert.equal(advance.status, "candidate-advance");
  assert.equal(advance.action, "needs-confirmation");
  assert.equal(advance.confirmable, true);
  assert.ok(advance.reasons.includes("version-differs"));

  const unknownCommit = report.packages["pi-plugin-kit"];
  assert.equal(unknownCommit.status, "consistent");
  assert.equal(unknownCommit.commitStatus, "unknown");

  // 四类状态互不混淆
  assert.equal(new Set([timeout.status, conflict.status, advance.status, unknownCommit.status]).size, 4);
  assert.ok(report.summary.total >= 4);
  assert.equal(report.summary.consistent, 1);
  assert.equal(report.summary["pending-verification"], 1);
  assert.equal(report.summary.conflict, 1);
  assert.equal(report.summary["candidate-advance"], 1);
});

test("显式刷新只给候选差异，不默认改写已核实基线", () => {
  withTempDir((base) => {
    const paths = baselinePaths(path.join(base, "project"));
    assert.equal(path.dirname(paths.durableDir), path.join(base, ".pi-release", "project"));
    const baseline = importBaseline(loadFixture("baseline.valid.json"));
    exportBaseline(baseline, paths.baselineFile);
    const beforeText = fs.readFileSync(paths.baselineFile, "utf8");
    const beforeBaseline = structuredClone(baseline);
    const beforeStat = fs.statSync(paths.baselineFile);

    const report = refreshBaseline({
      baseline,
      candidates: {
        "pi-auto-unattended": { version: "8.3.0", sri: baseline.packages["pi-plugin-kit"].sri },
      },
      now: new Date("2026-12-30T01:00:00.000Z"),
    });
    assert.equal(report.writes, false);
    assert.equal(report.packages["pi-auto-unattended"].status, "candidate-advance");
    assert.deepEqual(baseline, beforeBaseline, "刷新不得修改传入基线对象");
    assert.equal(fs.readFileSync(paths.baselineFile, "utf8"), beforeText, "刷新不得改写基线文件内容");
    assert.equal(fs.statSync(paths.baselineFile).mtimeMs, beforeStat.mtimeMs, "刷新不得触碰基线文件");
  });
});

test("丢失基线不推断全量首发；基线内缺包也不当新包", () => {
  const missingReport = refreshBaseline({
    baseline: null,
    candidates: {
      "pi-plugin-kit": { version: "1.2.0", sri: "sha512-Iwkue7mhycIAC3QPx4+P36/v/yScj7Wl1QVgBwDGge0KvSIsMwIiT30nPfDwoUqg4bT9efk8PvHYABtKMir67A==" },
    },
    observations: { "pi-plugin-kit": { status: "ok", version: "1.2.0" } },
    now: new Date("2026-12-30T01:00:00.000Z"),
  });
  assert.equal(missingReport.baselineMissing, true);
  assert.equal(missingReport.firstReleaseInferred, false);
  assert.equal(missingReport.summary.total, 1);
  assert.equal(missingReport.summary.blocked, 1);
  assert.equal(missingReport.summary["candidate-advance"], 0);
  const missingEntry = missingReport.packages["pi-plugin-kit"];
  assert.equal(missingEntry.status, "blocked");
  assert.ok(missingEntry.reasons.includes("baseline-missing"));
  assert.equal(missingEntry.action, "blocked");
  assert.equal(missingEntry.firstReleaseInferred, false);
  assert.equal(JSON.stringify(missingReport).includes("first-release"), false, "不得出现首次发布推断");

  const baseline = importBaseline(loadFixture("baseline.valid.json"));
  const extraReport = refreshBaseline({
    baseline,
    candidates: { "brand-new-pkg": { version: "1.0.0", sri: baseline.packages["pi-plugin-kit"].sri } },
    now: new Date("2026-12-30T01:00:00.000Z"),
  });
  const extra = extraReport.packages["brand-new-pkg"];
  assert.equal(extra.status, "blocked");
  assert.equal(extra.action, "blocked");
  assert.ok(extra.reasons.includes("baseline-package-missing"));
  assert.equal(extra.firstReleaseInferred, false);
  assert.equal(extraReport.firstReleaseInferred, false);
});

test("缓存损坏或缺失不丢基线，只标候选未准备", () => {
  withTempDir((base) => {
    const paths = baselinePaths(path.join(base, "project"));
    assert.equal(path.dirname(paths.durableDir), path.join(base, ".pi-release", "project"));
    const baseline = importBaseline(loadFixture("baseline.valid.json"));
    exportBaseline(baseline, paths.baselineFile);
    fs.mkdirSync(paths.cacheDir, { recursive: true });
    fs.writeFileSync(paths.candidateCacheFile, "{ not-json");

    const cache = readCandidateCache(paths.candidateCacheFile);
    assert.equal(cache.missing, false);
    assert.match(cache.error, /不是合法 JSON/);
    assert.deepEqual(cache.packages, {});
    assert.deepEqual(readBaseline(paths.baselineFile), baseline, "缓存损坏不得影响持久基线");

    const report = refreshBaseline({ baseline, candidates: cache.packages, now: new Date("2026-12-30T01:00:00.000Z") });
    for (const name of Object.keys(baseline.packages)) {
      const entry = report.packages[name];
      assert.equal(entry.status, "candidate-missing");
      assert.equal(entry.action, "blocked");
      assert.ok(entry.reasons.includes("candidate-not-prepared"));
      assert.equal(entry.baseline.version, baseline.packages[name].version);
    }
  });
});

test("仅按已确认的逐包回执推进基线；同号异摘要与未确认回执不推进", () => {
  const baseline = importBaseline(loadFixture("baseline.valid.json"));
  const receipt = loadFixture("receipt.valid.json");
  const before = structuredClone(baseline);

  const proof = { snapshot: loadFixture("snapshot.valid.json"), batch: loadFixture("batch.valid.json"), sourceBaseline: baseline };
  expectCode(BaselineError, "MISSING_BATCH_PROOF", () => advanceBaselineFromReceipt(baseline, receipt));
  const advanced = advanceBaselineFromReceipt(baseline, receipt, {
    ...proof,
    now: new Date("2026-12-30T02:00:00.000Z"),
  });
  assert.equal(advanced.writes, false);
  assert.deepEqual(advanced.advanced, [{ name: "pi-plugin-kit", from: "1.2.0", to: "1.3.0" }]);
  assert.deepEqual(advanced.conflicts, []);
  assert.equal(advanced.baseline.packages["pi-plugin-kit"].version, "1.3.0");
  assert.equal(advanced.baseline.packages["pi-plugin-kit"].sri, receipt.packages["pi-plugin-kit"].sri);
  assert.equal(advanced.baseline.packages["pi-plugin-kit"].sourceCommit, proof.batch.commit);
  const replay = advanceBaselineFromReceipt(advanced.baseline, receipt, proof);
  assert.deepEqual(replay.baseline, advanced.baseline, "重放不得改变基线 ID 或时间戳");
  const wrongTarget = structuredClone(receipt);
  wrongTarget.packages["pi-plugin-kit"].registry = "https://other.invalid/";
  const stopped = advanceBaselineFromReceipt(baseline, wrongTarget, proof);
  assert.equal(stopped.conflicts[0].reason, "target-changed");
  assert.deepEqual(stopped.baseline, baseline);
  const stale = structuredClone(advanced.baseline);
  stale.packages["pi-plugin-kit"].version = "2.0.0";
  assert.deepEqual(advanceBaselineFromReceipt(stale, receipt, proof).baseline, stale);
  const wrong = structuredClone(receipt);
  wrong.packages["pi-plugin-kit"].sri = baseline.packages["pi-agent-handoff"].sri;
  expectCode(RecordError, "RECEIPT_CONFLICT", () => advanceBaselineFromReceipt(baseline, wrong, proof));
  assert.deepEqual(baseline, before, "推进返回新基线，不就地改传入对象");
  // 新基线通过 A0 契约往返
  const roundTrip = importBaseline(JSON.stringify(advanced.baseline));
  assert.deepEqual(roundTrip, advanced.baseline);

  // 负例 1：未确认（awaiting-approval / pending-verification）不推进
  const unconfirmed = structuredClone(receipt);
  unconfirmed.receiptId = "receipt-awaiting-0001";
  unconfirmed.packages["pi-plugin-kit"].result = "awaiting-approval";
  const skippedAdvance = advanceBaselineFromReceipt(baseline, unconfirmed);
  assert.deepEqual(skippedAdvance.advanced, []);
  assert.deepEqual(skippedAdvance.skipped, [{ name: "pi-plugin-kit", reason: "receipt-awaiting-approval" }]);
  assert.deepEqual(skippedAdvance.baseline, baseline);

  // 负例 2：同号异摘要（回执宣称 1.2.0 但摘要不同）必须停，不覆盖已核实基线
  const conflicting = structuredClone(receipt);
  conflicting.receiptId = "receipt-conflict-0001";
  conflicting.packages["pi-plugin-kit"].version = "1.2.0";
  const conflictAdvance = advanceBaselineFromReceipt(baseline, conflicting);
  assert.deepEqual(conflictAdvance.advanced, []);
  assert.equal(conflictAdvance.conflicts.length, 1);
  assert.equal(conflictAdvance.conflicts[0].reason, "same-version-different-digest");
  assert.equal(conflictAdvance.baseline.packages["pi-plugin-kit"].sri, baseline.packages["pi-plugin-kit"].sri);
});

test("本地候选不能掩盖公开观察；未核实、回退或错误版本都不建议推进", () => {
  const baseline = loadFixture("baseline.valid.json");
  const name = "pi-plugin-kit";
  const kit = baseline.packages[name];
  const otherSri = baseline.packages["pi-agent-handoff"].sri;
  const compare = (candidate, observed) => refreshBaseline({
    baseline, candidates: { [name]: candidate }, observations: { [name]: observed },
  }).packages[name];
  const conflict = compare(kit, { version: kit.version, sri: otherSri });
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.metadata.sri, otherSri);
  assert.equal(conflict.candidate.sri, kit.sri);
  assert.equal(compare(kit, { version: "2.0.0" }).status, "pending-verification");
  for (const candidate of [{ version: "2.0.0" }, { version: "bad", sri: otherSri },
    { version: "2.0.0", sri: "invalid" }, { version: "0.9.0", sri: otherSri }]) {
    const entry = compare(candidate);
    assert.equal(entry.confirmable, false);
    assert.notEqual(entry.status, "candidate-advance");
  }
  const now = new Date(baseline.createdAt);
  assert.notEqual(importBaseline([kit], { now }).baselineId,
    importBaseline([{ ...kit, sri: otherSri }], { now }).baselineId);
});

test("负例：非法基线输入与契约违规被拒绝", () => {
  expectCode(RecordError, "MISSING_DIGEST", () =>
    importBaseline([
      { name: "no-sri", version: "1.0.0", registry: "https://registry.npmjs.org/" },
    ]),
  );
  expectCode(RecordError, "UNKNOWN_FORMAT", () => importBaseline({ format: "wrong", formatVersion: 1, kind: "baseline" }));
  expectCode(BaselineError, "INVALID_BASELINE_INPUT", () => importBaseline(42));
  expectCode(BaselineError, "BASELINE_MISSING", () => readBaseline("/nonexistent/baseline.json"));
  assert.equal(readBaseline("/nonexistent/baseline.json", { required: false }), null);
  withTempDir((base) => {
    const baseline = importBaseline(loadFixture("baseline.valid.json"));
    const tampered = structuredClone(baseline);
    tampered.packages["pi-plugin-kit"].sri = "sha512-not-base64";
    expectCode(RecordError, "INVALID_SRI", () => exportBaseline(tampered, path.join(base, "baseline.json")));
  });
});

test("默认无外部请求：baseline.mjs 不引用子进程/网络模块", () => {
  const source = fs.readFileSync(path.join(TEST_DIR, "..", "..", "scripts", "release", "baseline.mjs"), "utf8");
  assert.equal(source.includes("node:child_process"), false);
  assert.equal(source.includes("child_process"), false);
  assert.equal(source.includes("node:http"), false);
  assert.equal(source.includes("node:https"), false);
  assert.equal(source.includes("fetch("), false);
  assert.equal(source.includes("execFile"), false);
  assert.equal(source.includes("spawn("), false);
});
