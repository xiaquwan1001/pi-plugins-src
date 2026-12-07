// pi-session-integrity core 单测：影子副本 / 尾行修复 / 恢复 / 审计（全部离线，不启动 pi）
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  auditSessions,
  envValue,
  inspect,
  listSnapshots,
  readMeta,
  repairTail,
  restore,
  shadowDir,
  pruneShadows,
  shadowPath,
  sync,
  syncAll,
  trimShadowTail,
} from "../core.mjs";

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-"));

/** 造一个最小合法会话文件。lines = 额外写入的条目数。 */
function makeSession({ entries = 3, dir } = {}) {
  const root = dir ?? tmpRoot();
  const file = path.join(root, "sessions", "proj", "2026-12-07T00-00-00-000Z_test.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: "sess-1", timestamp: new Date().toISOString(), cwd: root };
  const body = [header];
  let parentId = null;
  for (let i = 0; i < entries; i += 1) {
    const id = `e${i}`;
    body.push({ type: "message", id, parentId, timestamp: new Date().toISOString(), message: { role: "user", content: `msg-${i}` } });
    parentId = id;
  }
  fs.writeFileSync(file, body.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return { root, file, agentDir: path.join(root, "agent") };
}

const appendEntry = (file, i, parentId = null) => {
  fs.appendFileSync(file, `${JSON.stringify({ type: "message", id: `x${i}`, parentId, timestamp: new Date().toISOString(), message: { role: "user", content: `extra-${i}` } })}\n`);
};

test("第一次 sync = 建基线，把整份文件拷进影子", () => {
  const { file, agentDir } = makeSession({ entries: 3 });
  const result = sync(file, { agentDir });
  assert.equal(result.state, "baseline");
  assert.equal(fs.readFileSync(shadowPath(file, { agentDir }), "utf8"), fs.readFileSync(file, "utf8"));
  const meta = readMeta(shadowDir(file, { agentDir }));
  assert.equal(meta.size, fs.statSync(file).size);
});

test("增量 sync 只追加新增的完整行", () => {
  const { file, agentDir } = makeSession({ entries: 2 });
  sync(file, { agentDir });
  const before = fs.statSync(shadowPath(file, { agentDir })).size;
  appendEntry(file, 1);
  appendEntry(file, 2);
  const result = sync(file, { agentDir });
  assert.equal(result.state, "ok");
  assert.equal(result.appended, fs.statSync(file).size - before);
  assert.equal(fs.readFileSync(shadowPath(file, { agentDir }), "utf8"), fs.readFileSync(file, "utf8"));
});

test("半行（进程被杀）不会被写进影子，行完整后才补上", () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  sync(file, { agentDir });
  const line = `${JSON.stringify({ type: "message", id: "half", parentId: "e0", timestamp: new Date().toISOString(), message: { role: "user", content: "half" } })}`;
  fs.appendFileSync(file, line.slice(0, 40));
  const partial = sync(file, { agentDir });
  assert.equal(partial.appended, 0);
  assert.ok(partial.pending > 0);
  const shadowBefore = fs.readFileSync(shadowPath(file, { agentDir }), "utf8");
  assert.ok(!shadowBefore.includes("half"));

  fs.appendFileSync(file, `${line.slice(40)}\n`);
  const done = sync(file, { agentDir });
  assert.ok(done.appended > 0);
  assert.ok(fs.readFileSync(shadowPath(file, { agentDir }), "utf8").includes('"id":"half"'));
});

test("原始文件缩水 = 先把旧影子归档成快照，再重建基线", () => {
  const { file, agentDir } = makeSession({ entries: 3 });
  sync(file, { agentDir });
  const full = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, full.split("\n").slice(0, 3).join("\n")); // 只剩 header + 2 条（模拟重写/截断）
  const result = sync(file, { agentDir });
  assert.equal(result.state, "truncated");
  assert.ok(result.lostBytes > 0);
  assert.ok(result.archived && fs.existsSync(result.archived));
  const archived = zlib.gunzipSync(fs.readFileSync(result.archived)).toString("utf8");
  assert.equal(archived, full);
  assert.ok(listSnapshots(shadowDir(file, { agentDir })).length >= 1);
});

test("换 inode（文件被替换）= 归档旧影子并按新文件重建", () => {
  const { file, agentDir } = makeSession({ entries: 2 });
  sync(file, { agentDir });
  fs.unlinkSync(file);
  makeSession({ entries: 4, dir: path.dirname(path.dirname(file)) });
  fs.renameSync(path.join(path.dirname(path.dirname(file)), "sessions", "proj", "2026-12-07T00-00-00-000Z_test.jsonl"), file);
  const result = sync(file, { agentDir });
  assert.equal(result.state, "rebased");
  assert.ok(result.archived);
});

test("repairTail：孤儿字节先落证，再截到最后一个完整行，meta 对齐", () => {
  const { file, agentDir } = makeSession({ entries: 2 });
  sync(file, { agentDir });
  const cleanSize = fs.statSync(file).size;
  fs.appendFileSync(file, '{"type":"message","id":"half","mess');
  const dirtySize = fs.statSync(file).size;
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old); // 半行是崩溃残骸（不是活进程正在写）

  const repaired = repairTail(file, { agentDir });
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.removedBytes, dirtySize - cleanSize);
  assert.equal(fs.statSync(file).size, cleanSize);
  assert.equal(fs.readFileSync(repaired.orphanPath, "utf8"), '{"type":"message","id":"half","mess');
  assert.equal(readMeta(shadowDir(file, { agentDir })).size, cleanSize);

  appendEntry(file, 9);
  const result = sync(file, { agentDir });
  assert.equal(result.state, "ok");
  assert.ok(fs.readFileSync(shadowPath(file, { agentDir }), "utf8").includes('"id":"x9"'));
});

test("repairTail：完整文件不动", () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  const before = fs.statSync(file).size;
  assert.deepEqual(repairTail(file, { agentDir }), { repaired: false, reason: "complete" });
  assert.equal(fs.statSync(file).size, before);
});

test("inspect：NUL 行 / 不可解析行 / 尾半行分别识别", () => {
  const { file } = makeSession({ entries: 2 });
  const clean = inspect(file);
  assert.equal(clean.tailPartial, false);
  assert.equal(clean.nulLines, 0);
  assert.equal(clean.badLines, 0);

  fs.appendFileSync(file, `${"\u0000".repeat(30)}\n`);
  fs.appendFileSync(file, "not-json\n");
  fs.appendFileSync(file, '{"type":"message","id":"tail"');
  const info = inspect(file);
  assert.equal(info.nulLines, 1);
  assert.equal(info.badLines, 1);
  assert.equal(info.tailPartial, true);
  assert.ok(info.tailBytes > 0);
});

test("restore：从影子 + 快照重建，按 id 去重、跳过坏行、报告悬空父节点", () => {
  const { file, agentDir } = makeSession({ entries: 3 });
  sync(file, { agentDir });
  // 制造一次截断 → 归档快照
  const full = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, full.split("\n").slice(0, 2).join("\n"));
  sync(file, { agentDir });
  // 再追加一条（父节点不在文件里）和一行垃圾
  fs.appendFileSync(file, `${JSON.stringify({ type: "message", id: "orphan", parentId: "gone", timestamp: new Date().toISOString(), message: { role: "user", content: "x" } })}\n`);
  fs.appendFileSync(file, "\u0000\u0000\u0000\n");
  sync(file, { agentDir });

  const out = path.join(path.dirname(file), "restored.jsonl");
  const result = restore(file, { agentDir, out });
  assert.equal(result.header, true);
  assert.equal(result.entries, 4); // e0,e1,e2,orphan
  assert.ok(result.duplicates >= 0);
  assert.equal(result.danglingParents, 1);
  assert.ok(result.dropped >= 1); // 那行 NUL
  const lines = fs.readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines[0].type, "session");
  const ids = new Set(lines.slice(1).map((entry) => entry.id));
  assert.deepEqual([...ids].sort(), ["e0", "e1", "e2", "orphan"]);
});

test("restore：原文件仍完好时也能用影子重建（预演恢复）", () => {
  const { file, agentDir } = makeSession({ entries: 2 });
  sync(file, { agentDir });
  const result = restore(file, { agentDir });
  assert.equal(result.entries, 2);
  assert.ok(result.out && fs.existsSync(result.out));
  assert.notEqual(path.resolve(result.out), path.resolve(file));
});

test("restore --in-place：先备份再覆盖", () => {
  const { file, agentDir } = makeSession({ entries: 2 });
  sync(file, { agentDir });
  fs.appendFileSync(file, "\u0000\u0000\n");
  const result = restore(file, { agentDir, inPlace: true });
  assert.equal(path.resolve(result.out), path.resolve(file));
  assert.ok(result.backup && fs.existsSync(result.backup));
  assert.equal(inspect(file).nulLines, 0);
});

test("trimShadowTail：影子自身的半行被截掉，下一段不会粘连", () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  sync(file, { agentDir });
  const dir = shadowDir(file, { agentDir });
  fs.appendFileSync(path.join(dir, "shadow.jsonl"), '{"type":"mess');
  const dropped = trimShadowTail(dir);
  assert.ok(dropped > 0);
  assert.ok(fs.readFileSync(path.join(dir, "shadow.jsonl"), "utf8").endsWith("\n"));
});

test("sync：会话文件还不存在时报 missing，不建目录", () => {
  const root = tmpRoot();
  const file = path.join(root, "sessions", "x", "nope.jsonl");
  const result = sync(file, { agentDir: path.join(root, "agent") });
  assert.equal(result.state, "missing");
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test("auditSessions：只报坏文件，可恢复的标出来", () => {
  const { root, file, agentDir } = makeSession({ entries: 2 });
  const clean = path.join(path.dirname(file), "clean.jsonl");
  fs.writeFileSync(clean, fs.readFileSync(file));
  sync(file, { agentDir });
  fs.appendFileSync(file, "\u0000\u0000\u0000\n");

  const report = auditSessions({ root: path.join(root, "sessions"), agentDir });
  assert.equal(report.scanned, 2);
  assert.equal(report.damaged, 1);
  assert.equal(report.rows[0].file, file);
  assert.equal(report.rows[0].recoverable, true);
  assert.equal(report.restorable, 1);
});

test("不可解析的尾行不会让 restore 崩：全坏时返回空结果而不是写半份文件", () => {
  const { file, agentDir } = makeSession({ entries: 0 });
  sync(file, { agentDir });
  const dir = shadowDir(file, { agentDir });
  fs.writeFileSync(path.join(dir, "shadow.jsonl"), "\u0000\u0000garbage\n");
  const result = restore(file, { agentDir });
  assert.equal(result.header, false);
  assert.equal(result.out, null);
});

test("syncAll：给整库建基线，跳过非会话 jsonl，报告统计", () => {
  const { root, file, agentDir } = makeSession({ entries: 2 });
  const second = path.join(path.dirname(file), "second.jsonl");
  fs.writeFileSync(second, fs.readFileSync(file));
  const artifactDir = path.join(path.dirname(file), "subagent-artifacts");
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, "transcript.jsonl"), '{"recordType":"message","text":"not a session"}\n');
  const junk = path.join(path.dirname(file), "junk.jsonl");
  fs.writeFileSync(junk, '{"notASession":true}\n');

  const report = syncAll({ root: path.join(root, "sessions"), agentDir });
  assert.equal(report.scanned, 2); // transcript / junk 不算会话
  assert.equal(report.baselined, 2);
  assert.equal(report.failed, 0);
  assert.ok(report.bytes > 0);
  assert.ok(fs.existsSync(shadowPath(file, { agentDir })));
  assert.ok(fs.existsSync(shadowPath(second, { agentDir })));

  // 再跑一次：全部是增量 0（幂等）
  const again = syncAll({ root: path.join(root, "sessions"), agentDir });
  assert.equal(again.baselined, 0);
  assert.equal(again.appendedBytes, 0);
});

test("syncAll：超过 maxFileBytes 的文件跳过而不是硬读", () => {
  const { root, file, agentDir } = makeSession({ entries: 2 });
  const report = syncAll({ root: path.join(root, "sessions"), agentDir, maxFileBytes: 10 });
  assert.equal(report.scanned, 1);
  assert.equal(report.skipped, 1);
  assert.equal(fs.existsSync(shadowPath(file, { agentDir })), false);
});

test("repairTail：刚被写过的尾半行不截（活进程正在追加），旧了才修", () => {
  const { file, agentDir } = makeSession({ entries: 2 });
  const cleanSize = fs.statSync(file).size;
  fs.appendFileSync(file, '{"type":"message","id":"inflight","mess');
  const dirtySize = fs.statSync(file).size;

  const fresh = repairTail(file, { agentDir });
  assert.equal(fresh.repaired, false);
  assert.equal(fresh.reason, "fresh");
  assert.equal(fs.statSync(file).size, dirtySize, "新鲜半行必须原样留着");

  // 把 mtime 拨回 1 分钟前（模拟崩溃残骸），再修
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  const repaired = repairTail(file, { agentDir });
  assert.equal(repaired.repaired, true);
  assert.equal(fs.statSync(file).size, cleanSize);
});

test("auditSessions：活进程正在写（新鲜尾半行）算 writing，不算损坏", () => {
  const { root, file, agentDir } = makeSession({ entries: 1 });
  fs.appendFileSync(file, '{"type":"message","id":"inflight","mess');
  const report = auditSessions({ root: path.join(root, "sessions"), agentDir });
  assert.equal(report.damaged, 0);
  assert.equal(report.writing, 1);
  assert.equal(report.rows[0].writing, true);
  assert.equal(report.rows[0].recoverable, false);

  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  const aged = auditSessions({ root: path.join(root, "sessions"), agentDir });
  assert.equal(aged.damaged, 1);
  assert.equal(aged.writing, 0);
});

test("pruneShadows：默认只报告孤儿影子，不删", () => {
  const { root, file, agentDir } = makeSession({ entries: 1 });
  sync(file, { agentDir });
  const gone = path.join(path.dirname(file), "gone.jsonl");
  fs.writeFileSync(gone, fs.readFileSync(file));
  sync(gone, { agentDir });
  fs.unlinkSync(gone);

  const dry = pruneShadows({ agentDir });
  assert.equal(dry.scanned, 2);
  assert.equal(dry.orphan, 1);
  assert.equal(dry.removed, 0);
  assert.ok(fs.existsSync(shadowPath(gone, { agentDir })), "dry-run 不许删影子");

  // 把孤儿影子的 meta 拨回 30 天前，再按 30 天删（判据确定，不靠计时）
  const metaFile = path.join(shadowDir(gone, { agentDir }), "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  meta.updatedAt = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  const pruned = pruneShadows({ agentDir, deleteOrphanDays: 30 });
  assert.equal(pruned.removed, 1);
  assert.equal(fs.existsSync(shadowPath(gone, { agentDir })), false);
  assert.ok(fs.existsSync(shadowPath(file, { agentDir })), "活会话的影子不许动");
});

test("envValue：新前缀优先，旧前缀作别名", () => {
  assert.equal(envValue("SYNC_MS", "30000", {}), "30000");
  assert.equal(envValue("SYNC_MS", "30000", { PI_SESSION_GUARD_SYNC_MS: "1000" }), "1000");
  assert.equal(
    envValue("SYNC_MS", "30000", { PI_SESSION_GUARD_SYNC_MS: "1000", PI_SESSION_INTEGRITY_SYNC_MS: "2000" }),
    "2000",
  );
  assert.equal(envValue("SYNC_MS", "30000", { PI_SESSION_INTEGRITY_SYNC_MS: "  " }), "30000");
});
