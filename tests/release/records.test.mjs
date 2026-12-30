// tests/release/records.test.mjs — A0 五份数据契约的正/负例（纯逻辑，无需 node_modules / Verdaccio）。
//
// 夹具注入约定：夹具目录通过参数注入（loadFixture(name, { dir })），模块不读全局配置、不联网、
// 不起子进程；A1/B1/B2 直接复用 tests/release/fixtures/records/*.valid.json 这批样本。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  FORMAT_VERSION,
  RECEIPT_RESULTS,
  RECORD_FORMAT,
  RECORD_KINDS,
  RECORD_STORAGE,
  RecordError,
  assertArtifactPath,
  assertNpmPackageName,
  assertSri,
  computeSealDigest,
  isDurableRecord,
  isRebuildableRecord,
  packagesFromEntries,
  parseRecord,
  sealBatch,
  serializeRecord,
  validateRecord,
  validateRecordSet,
} from "../../scripts/release/records.mjs";

const DEFAULT_FIXTURE_DIR = new URL("./fixtures/records/", import.meta.url);

function loadFixture(name, { dir = DEFAULT_FIXTURE_DIR } = {}) {
  return readFileSync(new URL(name, dir), "utf8");
}

function draftFromFixture(name, { dir } = {}) {
  return JSON.parse(loadFixture(name, { dir }));
}

function expectRecordError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof RecordError, `应抛 RecordError，实际是 ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code, `期望错误码 ${code}，实际 ${error.code}: ${error.message}`);
    return true;
  });
}

const VALID_FIXTURES = [
  ["baseline.valid.json", "baseline"],
  ["snapshot.valid.json", "snapshot"],
  ["pending.valid.json", "pending"],
  ["batch.valid.json", "batch"],
  ["receipt.valid.json", "receipt"],
];

test("五份有效夹具都带固定格式版本并通过校验", () => {
  for (const [file, kind] of VALID_FIXTURES) {
    const record = parseRecord(loadFixture(file), { expectedKind: kind });
    assert.equal(record.format, RECORD_FORMAT);
    assert.equal(record.formatVersion, FORMAT_VERSION);
    assert.equal(record.kind, kind);
    assert.ok(Object.keys(record.packages).length > 0, `${file} 应含包样本`);
  }
});

test("有效记录往返（parse → serialize → parse）后字段不丢", () => {
  for (const [file, kind] of VALID_FIXTURES) {
    const original = parseRecord(loadFixture(file), { expectedKind: kind });
    const serialized = serializeRecord(original);
    const roundTripped = parseRecord(serialized, { expectedKind: kind });
    assert.deepEqual(roundTripped, original, `${file} 往返后字段应完全一致`);
    // 二次序列化稳定，说明没有字段被静默丢弃或重排。
    assert.equal(serializeRecord(roundTripped), serialized, `${file} 二次序列化应稳定`);
    // 顶层与每个包条目的字段集合都保留。
    assert.deepEqual(Object.keys(roundTripped).sort(), Object.keys(original).sort());
    assert.deepEqual(Object.keys(roundTripped.packages).sort(), Object.keys(original.packages).sort());
    for (const [name, entry] of Object.entries(original.packages)) {
      assert.deepEqual(Object.keys(roundTripped.packages[name]).sort(), Object.keys(entry).sort(), `${file} 包 ${name} 字段不丢`);
    }
  }
});

test("五份有效夹具组成引用一致的记录集合", () => {
  const records = VALID_FIXTURES.map(([file, kind]) => parseRecord(loadFixture(file), { expectedKind: kind }));
  const validated = validateRecordSet(records);
  assert.equal(validated.length, 5);
  const batch = validated.find((record) => record.kind === "batch");
  assert.equal(batch.sealed, true);
  assert.equal(batch.sealDigest, computeSealDigest(batch));
});

test("拒绝未知格式、未知版本、未知类型和未知字段", () => {
  const baseline = draftFromFixture("baseline.valid.json");

  expectRecordError(() => validateRecord({ ...baseline, format: "other-format" }), "UNKNOWN_FORMAT");
  expectRecordError(() => validateRecord({ ...baseline, formatVersion: FORMAT_VERSION + 1 }), "UNSUPPORTED_FORMAT_VERSION");
  expectRecordError(() => validateRecord({ ...baseline, kind: "manifest" }), "UNKNOWN_RECORD_KIND");
  expectRecordError(() => validateRecord({ ...baseline, unexpectedField: true }), "UNKNOWN_FIELD");
  expectRecordError(
    () => validateRecord({ ...baseline, packages: { ...baseline.packages, broken: { version: "1.0.0" } } }),
    "MISSING_FIELD",
  );
  // 未知格式夹具（另带未知 formatVersion）也要被拒绝。
  expectRecordError(
    () => parseRecord(loadFixture("unknown-format.invalid.json")),
    "UNSUPPORTED_FORMAT_VERSION",
  );
  // 非 JSON / 非法 kind 拒绝。
  expectRecordError(() => parseRecord("{not json"), "INVALID_JSON");
  expectRecordError(() => validateRecord(parseRecord(loadFixture("baseline.valid.json")), { expectedKind: "snapshot" }), "UNEXPECTED_KIND");
});

test("拒绝同包冲突（重复包名键、重复条目、键值不一致、回执与批次冲突）", () => {
  // 原始 JSON 中同包重复键（JSON.parse 会静默覆盖，必须显式拒绝）。
  expectRecordError(() => parseRecord(loadFixture("duplicate-package.invalid.json")), "DUPLICATE_PACKAGE");

  // 从条目数组建索引时同包重复。
  expectRecordError(
    () =>
      packagesFromEntries([
        { name: "pi-plugin-kit", version: "1.3.0" },
        { name: "pi-plugin-kit", version: "1.3.1" },
      ]),
    "DUPLICATE_PACKAGE",
  );

  // 包名键与条目 name 冲突。
  const snapshot = draftFromFixture("snapshot.valid.json");
  const [firstPkg] = Object.keys(snapshot.packages);
  snapshot.packages[firstPkg] = { ...snapshot.packages[firstPkg], name: "pi-agent-handoff" };
  expectRecordError(() => validateRecord(snapshot), "PACKAGE_KEY_MISMATCH");

  // 回执与批次目标版本/摘要不一致（非 conflict 结果）视为冲突。
  const baseline = draftFromFixture("baseline.valid.json");
  const snap = draftFromFixture("snapshot.valid.json");
  const batch = draftFromFixture("batch.valid.json");
  const receipt = draftFromFixture("receipt.valid.json");
  const receiptPkgName = Object.keys(receipt.packages)[0];
  receipt.packages[receiptPkgName].version = "9.9.9";
  expectRecordError(() => validateRecordSet([baseline, snap, batch, receipt]), "RECEIPT_CONFLICT");
});

test("拒绝越出快照目录的产物路径", () => {
  expectRecordError(() => parseRecord(loadFixture("escape-artifact.invalid.json")), "ARTIFACT_PATH_ESCAPE");

  for (const bad of [
    "../outside/pkg.tgz",
    "nested/../../outside/pkg.tgz",
    "/tmp/pkg.tgz",
    "C:/tmp/pkg.tgz",
    "nested\\pkg.tgz",
  ]) {
    expectRecordError(() => assertArtifactPath(bad), bad.includes("\\") || bad.includes("..") || bad.startsWith("/") || /^[A-Za-z]:/.test(bad) ? "ARTIFACT_PATH_ESCAPE" : "INVALID_ARTIFACT_PATH");
  }
  for (const bad of ["", "pkg.tar.gz", "manifest.json", "nested/.tgz"]) {
    expectRecordError(() => assertArtifactPath(bad), "INVALID_ARTIFACT_PATH");
  }
  // 快照目录内的相对路径（含子目录）合法。
  assert.equal(assertArtifactPath("pi-plugin-kit-1.3.0.tgz"), "pi-plugin-kit-1.3.0.tgz");
  assert.equal(assertArtifactPath("nested/dir/pi-plugin-kit-1.3.0.tgz"), "nested/dir/pi-plugin-kit-1.3.0.tgz");
});

test("拒绝摘要缺失或格式错误", () => {
  expectRecordError(() => parseRecord(loadFixture("missing-digest.invalid.json")), "MISSING_DIGEST");

  // 各类记录删掉 sri 都必须报 MISSING_DIGEST。
  for (const file of ["baseline.valid.json", "snapshot.valid.json", "batch.valid.json", "receipt.valid.json"]) {
    const draft = draftFromFixture(file);
    const [name] = Object.keys(draft.packages);
    delete draft.packages[name].sri;
    expectRecordError(() => validateRecord(draft), "MISSING_DIGEST");
    draft.packages[name].sri = "";
    expectRecordError(() => validateRecord(draft), "MISSING_DIGEST");
    draft.packages[name].sri = null;
    expectRecordError(() => validateRecord(draft), "MISSING_DIGEST");
  }

  expectRecordError(() => assertSri(undefined), "MISSING_DIGEST");
  expectRecordError(() => assertSri("sha512-not-valid-base64!!"), "INVALID_SRI");
  expectRecordError(() => assertSri("md5-AAAA"), "INVALID_SRI");
  expectRecordError(() => assertSri("sha512-AAAA"), "INVALID_SRI");
  expectRecordError(() => assertSri(42), "INVALID_SRI");
});

test("封存批次只读：篡改字段或换快照后拒绝，重新封存后接受", () => {
  const baseline = parseRecord(loadFixture("baseline.valid.json"));
  const snapshot = parseRecord(loadFixture("snapshot.valid.json"));
  const batch = parseRecord(loadFixture("batch.valid.json"));

  // 篡改封存批次的包版本（不重算 sealDigest）。
  const tampered = structuredClone(batch);
  const [name] = Object.keys(tampered.packages);
  tampered.packages[name].version = "9.9.9";
  expectRecordError(() => validateRecord(tampered), "BATCH_TAMPERED");

  // 篡改后重新封存可得到新批次，但若与快照不一致，集合校验仍拒绝。
  const resealed = sealBatch(tampered);
  assert.equal(resealed.sealed, true);
  expectRecordError(() => validateRecordSet([baseline, snapshot, resealed]), "SNAPSHOT_MISMATCH");

  // dirty 快照不得进入冻结批次。
  const dirtySnapshot = structuredClone(snapshot);
  dirtySnapshot.source.dirty = true;
  dirtySnapshot.snapshotId = "snapshot-dirty-sample";
  dirtySnapshot.packages = structuredClone(snapshot.packages);
  const dirtyBatch = sealBatch({
    ...structuredClone(batch),
    batchId: "batch-dirty-sample",
    snapshotId: "snapshot-dirty-sample",
  });
  expectRecordError(() => validateRecordSet([baseline, dirtySnapshot, dirtyBatch]), "DIRTY_SNAPSHOT");

  // 未知引用与重复 ID。
  expectRecordError(() => validateRecordSet([snapshot]), "UNRESOLVED_REFERENCE");
  expectRecordError(() => validateRecordSet([baseline, baseline]), "DUPLICATE_ID");

  // 批次依赖顺序：依赖必须排在本包之前且在本批内。
  const badOrder = draftFromFixture("batch.valid.json");
  const names = Object.keys(badOrder.packages);
  const dependent = names.find((pkgName) => (badOrder.packages[pkgName].dependsOn ?? []).length > 0);
  const dependency = badOrder.packages[dependent].dependsOn[0];
  badOrder.packages[dependency].order = badOrder.packages[dependent].order + 1;
  expectRecordError(() => sealBatch(badOrder), "DEPENDENCY_ORDER");
  badOrder.packages[dependent].dependsOn = ["pi-not-in-batch"];
  badOrder.packages[dependency].order = 0;
  badOrder.packages[dependent].order = 1;
  expectRecordError(() => sealBatch(badOrder), "UNKNOWN_DEPENDENCY");
});

test("待发状态规则：pending 必须有建议版本，blocked/deferred 必须说明", () => {
  const pending = draftFromFixture("pending.valid.json");
  const statuses = new Set(Object.values(pending.packages).map((entry) => entry.status));
  for (const status of ["unchanged", "pending", "deferred", "blocked"]) {
    assert.ok(statuses.has(status), `样本应覆盖待发状态 ${status}`);
  }
  for (const [name, entry] of Object.entries(pending.packages)) {
    if (entry.status === "pending") {
      const broken = structuredClone(pending);
      broken.packages[name].suggestedVersion = null;
      expectRecordError(() => validateRecord(broken), "INVALID_FIELD");
    }
    if (entry.status === "blocked") {
      const broken = structuredClone(pending);
      broken.packages[name].blockers = [];
      expectRecordError(() => validateRecord(broken), "INVALID_FIELD");
    }
    if (entry.status === "deferred") {
      const broken = structuredClone(pending);
      delete broken.packages[name].reason;
      expectRecordError(() => validateRecord(broken), "INVALID_FIELD");
    }
  }
});

test("包名以 npm 名识别，不接受工作区目录路径", () => {
  assert.equal(assertNpmPackageName("pi-plugin-kit"), "pi-plugin-kit");
  assert.equal(assertNpmPackageName("@scope/pkg-name"), "@scope/pkg-name");
  for (const bad of ["pi-auto-unified/pi-auto", "../pi-plugin-kit", "pi-plugin-kit/", "", "Pi-Upper", ".hidden"]) {
    expectRecordError(() => assertNpmPackageName(bad), "INVALID_PACKAGE_NAME");
  }
  assert.ok(RECORD_KINDS.includes("baseline"));
  assert.ok(RECEIPT_RESULTS.includes("confirmed"));
});

test("存储分类：基线与回执持久，快照与待发可重建可清", () => {
  for (const kind of ["baseline", "receipt", "batch"]) {
    assert.equal(RECORD_STORAGE[kind].durable, true);
    assert.equal(RECORD_STORAGE[kind].clearing, "forbidden");
    assert.equal(isDurableRecord(kind), true);
    assert.equal(isRebuildableRecord(kind), false);
  }
  for (const kind of ["snapshot", "pending"]) {
    assert.equal(RECORD_STORAGE[kind].durable, false);
    assert.equal(RECORD_STORAGE[kind].clearing, "safe");
    assert.equal(isDurableRecord(kind), false);
    assert.equal(isRebuildableRecord(kind), true);
  }
  expectRecordError(() => isDurableRecord("unknown"), "UNKNOWN_RECORD_KIND");
});

test("快照映射一一对应，显式声明依赖；不能用非规范路径别名复用产物", () => {
  const snapshot = draftFromFixture("snapshot.valid.json");
  const kit = snapshot.packages["pi-plugin-kit"];
  const handoff = snapshot.packages["pi-agent-handoff"];
  for (const field of ["artifact", "path"]) {
    const previous = handoff[field];
    handoff[field] = kit[field];
    expectRecordError(() => validateRecord(snapshot), "DUPLICATE_PATH");
    handoff[field] = previous;
  }
  for (const alias of ["dir/../pkg.tgz", "./pkg.tgz", "dir//pkg.tgz"]) {
    expectRecordError(() => assertArtifactPath(alias), "ARTIFACT_PATH_ESCAPE");
  }
  delete handoff.dependencies;
  expectRecordError(() => validateRecord(snapshot), "MISSING_FIELD");
  handoff.dependencies = new Map([["pi-plugin-kit", "^1.3.0"]]);
  expectRecordError(() => serializeRecord(snapshot), "INVALID_FIELD");
});

test("未封存批次不能出回执，依赖只认批次自身的包名键", () => {
  const [baseline, snapshot, batch, receipt] = ["baseline", "snapshot", "batch", "receipt"]
    .map(kind => draftFromFixture(kind + ".valid.json"));
  batch.sealed = false;
  delete batch.sealDigest;
  validateRecordSet([baseline, snapshot, batch]);
  expectRecordError(() => validateRecordSet([baseline, snapshot, batch, receipt]), "UNSEALED_BATCH");
  batch.packages["pi-agent-handoff"].dependsOn = ["constructor"];
  expectRecordError(() => validateRecord(batch), "UNKNOWN_DEPENDENCY");
});

test("基线不能记录无效日期或非规范版本；共享样本与待发状态一致", () => {
  const baseline = draftFromFixture("baseline.valid.json");
  const snapshot = draftFromFixture("snapshot.valid.json");
  const pending = draftFromFixture("pending.valid.json");
  for (const [name, pkg] of Object.entries(snapshot.packages)) {
    const unchanged = pending.packages[name].status === "unchanged";
    assert.equal(pkg.sri === baseline.packages[name].sri, unchanged, name);
    assert.equal(pkg.version === baseline.packages[name].version, unchanged, name);
  }
  expectRecordError(() => validateRecord({ ...baseline, createdAt: "2026-02-31T01:02:03Z" }), "INVALID_FIELD");
  for (const version of ["08.03.0", "1.0.0-1..test", "1.0.0-01", "1.0.0+build."]) {
    baseline.packages["pi-plugin-kit"].version = version;
    expectRecordError(() => validateRecord(baseline), "INVALID_FIELD");
  }
  baseline.packages["pi-plugin-kit"].version = "1.0.0-rc.1+build.001";
  validateRecord(baseline);
  expectRecordError(() => isDurableRecord("constructor"), "UNKNOWN_RECORD_KIND");
});

test("纯逻辑模块不依赖网络、子进程、Verdaccio 或 node_modules", () => {
  const source = readFileSync(new URL("../../scripts/release/records.mjs", import.meta.url), "utf8");
  const imports = [...source.matchAll(/^\s*import\s+[^;]*?from\s+"([^"]+)";?$/gm)].map((match) => match[1]);
  assert.deepEqual(imports.sort(), ["node:crypto", "node:path"]);
  for (const forbidden of ["child_process", "node:http", "node:https", "fetch(", "verdaccio", "npm_config"]) {
    assert.equal(source.includes(forbidden), false, `records.mjs 不得依赖 ${forbidden}`);
  }
  // 夹具注入：同一夹具可从注入目录读取，不需要仓内 node_modules。
  const baseline = parseRecord(loadFixture("baseline.valid.json", { dir: DEFAULT_FIXTURE_DIR }));
  assert.equal(baseline.kind, "baseline");
});
