// P-7（keepalive-align-r2 Q10）：跨仓夹具（与 hub H-5 同份样本）消费测试。
//
// 夹具目录：`.pi/plans/keepalive-align-r2/evidence/fixtures/keepalive-r2/`（镜像真实状态根相对路径）。
// 这里只依赖 P-1 的公开导出（waiting 读取 / validExpectWake / procStartTime）+ 夹具自身 schema，
// 不 import 别的插件（pending/outbox/queued 用结构断言与本文件内的 P-2 回执解析副本）。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  procStartTime,
  readWaitingBySessionEnvelope,
  readWaitingEnvelope,
  readWaitingEntriesForSession,
  validExpectWake,
} from "../index.mjs";

const FIXTURE_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../.pi/plans/keepalive-align-r2/evidence/fixtures/keepalive-r2",
);
const manifest = JSON.parse(readFileSync(join(FIXTURE_ROOT, "manifest.json"), "utf8"));
const FIXED_NOW = Date.parse(manifest.fixedNow);
const SEALED_AT = "9999-12-31T23:59:59.999Z";

const fixture = (rel) => join(FIXTURE_ROOT, rel);
const readFixture = (rel) => readFileSync(fixture(rel), "utf8");
const readFixtureJson = (rel) => JSON.parse(readFixture(rel));
const sha256 = (file) => crypto.createHash("sha256").update(readFileSync(file)).digest("hex");

/** 每个用例一个干净 autoRoot；把夹具 waiting/ 整棵复制成真实目录布局。 */
function caseRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-fixtures-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(FIXTURE_ROOT, "waiting"), join(root, "waiting"), { recursive: true });
  return { root, opts: { env: { PI_AUTO_AGENT_STATE: root } } };
}

/** 列夹具目录下除 README.md / manifest.json 外的全部样本相对路径。 */
function listSampleFiles(dir = FIXTURE_ROOT, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listSampleFiles(full, out);
    else if (entry.name !== "README.md" && entry.name !== "manifest.json") out.push(relative(FIXTURE_ROOT, full));
  }
  return out.sort();
}

/** P-2 `pi-taskboard/src/mailbox.mjs#parseQueuedReceipt` 的同式副本（本包不跨插件 import）。 */
function parseQueuedReceipt(stdout) {
  const line = String(stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^queued\b/.test(l));
  if (!line) return null;
  const field = (name) => {
    const m = new RegExp(`(?:^|\\s)${name}=(\\S+)`).exec(line);
    return m ? m[1] : undefined;
  };
  return { queued: true, offline: true, queuedId: field("id"), queuedSessionId: field("session"), queuedFile: field("file") };
}

test("manifest：固定时钟 + 镜像集与 sha256 自校验（H-5 同份对齐基线）", () => {
  assert.equal(manifest.fixedNow, "2026-12-20T12:00:00.000Z");
  const listed = [...manifest.mirrorForH5].sort();
  assert.deepEqual(listed, Object.keys(manifest.sha256).sort(), "mirrorForH5 与 sha256 键集合一致");
  assert.deepEqual(listSampleFiles(), listed, "盘上样本恰为清单列出的文件（无未登记/陈旧样本）");
  for (const rel of listed) {
    assert.equal(sha256(fixture(rel)), manifest.sha256[rel], `${rel} sha256 与 manifest 一致`);
  }
});

test("waiting 正样本：by-session 被 P-1 读取/validExpectWake 正确识别；null-deadline 有效/失效同口径", (t) => {
  const { opts } = caseRoot(t);
  const envelope = readWaitingBySessionEnvelope("sess-fixture-1", opts);
  assert.ok(envelope, "正样本信封可读");
  assert.equal(envelope.contractVersion, 3);
  assert.equal(envelope.sessionId, "sess-fixture-1");
  const entries = validExpectWake(envelope.entries, FIXED_NOW);
  assert.equal(entries.length, 2, "两条条目在 fixedNow 均有效");
  assert.deepEqual(
    entries.map((e) => `${e.source}/${e.ref}`),
    ["mailbox/msg-1", "taskboard/task-1"],
  );
  const mailboxEntry = entries.find((e) => e.ref === "msg-1");
  assert.equal(mailboxEntry.deadline, "2026-12-27T11:55:00.000Z");
  assert.equal(Date.parse(mailboxEntry.deadline) - Date.parse(mailboxEntry.since), 7 * 86_400_000, "mailbox waiting = queuedAt+7d");
  // 读路径（离线无 pid）同样可见两条
  const read = readWaitingEntriesForSession(undefined, "sess-fixture-1", { ...opts, now: FIXED_NOW });
  assert.equal(read.length, 2);

  // deadline=null：since 距 fixedNow 10min < 30min 宽限 ⇒ 有效
  const nullValid = readWaitingEntriesForSession(undefined, "sess-null-deadline-valid", { ...opts, now: FIXED_NOW });
  assert.equal(nullValid.length, 1);
  assert.equal(nullValid[0].deadline, null);
});

test("waiting 正样本：pid 投影（模板身份绑定到当前进程）与 by-session 合并去重取更晚 deadline", (t) => {
  const { root, opts } = caseRoot(t);
  const template = readFixtureJson("waiting/424242.json");
  const procStart = procStartTime(process.pid);
  assert.equal(typeof procStart, "string", "当前测试进程 procStart 可解析");
  // 夹具保留固定模板以保 hash；消费时只绑定机器本地身份（pid/procStart），内容其余字段不动。
  const bound = { ...template, pid: process.pid, procStart };
  writeFileSync(join(root, "waiting", `${process.pid}.json`), JSON.stringify(bound, null, 2));

  const envelope = readWaitingEnvelope(process.pid, opts);
  assert.ok(envelope, "绑定身份后的 pid 投影可读");
  assert.equal(envelope.contractVersion, 3);
  assert.equal(envelope.sessionId, "sess-fixture-1");
  assert.equal(envelope.entries.length, 1);
  assert.equal(envelope.entries[0].ref, "task-1");

  const merged = readWaitingEntriesForSession(process.pid, "sess-fixture-1", { ...opts, now: FIXED_NOW });
  assert.equal(merged.length, 2, "by-session + pid 投影合并后按 (source,ref) 去重");
  const taskboard = merged.find((e) => e.source === "taskboard");
  assert.equal(taskboard.ref, "task-1");
  assert.equal(taskboard.deadline, "2026-12-20T12:30:00.000Z", "同键取更晚 deadline（pid 投影 12:30 > by-session 12:20）");
  assert.equal(taskboard.since, "2026-12-20T11:58:00.000Z", "取更晚 deadline 那条的 since");
  assert.ok(merged.some((e) => e.source === "mailbox" && e.ref === "msg-1"), "by-session 的 mailbox 条目保留");
});

test("waiting 坏样本：坏 JSON/缺 source/缺 ref/过期/身份不符一律丢弃（fail-open）", (t) => {
  const { opts } = caseRoot(t);
  const readAtFixed = (sid) => readWaitingEntriesForSession(undefined, sid, { ...opts, now: FIXED_NOW });

  assert.equal(readWaitingBySessionEnvelope("sess-bad-json", opts), null, "坏 JSON ⇒ 信封 null");
  assert.deepEqual(readAtFixed("sess-bad-json"), []);

  const missingSource = readWaitingBySessionEnvelope("sess-bad-missing-source", opts);
  assert.equal(missingSource.entries.length, 0, "缺 source 的条目被 normalizeEntry 丢弃");
  assert.deepEqual(readAtFixed("sess-bad-missing-source"), []);

  const missingRef = readWaitingBySessionEnvelope("sess-bad-missing-ref", opts);
  assert.equal(missingRef.entries.length, 0, "缺 ref 的条目被丢弃");
  assert.deepEqual(readAtFixed("sess-bad-missing-ref"), []);

  assert.equal(readWaitingBySessionEnvelope("sess-bad-expired", opts).entries.length, 1, "结构有效但已过期");
  assert.deepEqual(readAtFixed("sess-bad-expired"), [], "过期条目读时剪枝");

  assert.equal(readWaitingBySessionEnvelope("sess-bad-session-mismatch", opts), null, "sessionId 与文件名不符 ⇒ 整份不认");
  assert.deepEqual(readAtFixed("sess-bad-session-mismatch"), []);

  // null-deadline：距 fixedNow 40min >= 30min 宽限 ⇒ 失效；回到 since+10min 则有效（证明是宽限判定而非结构丢弃）
  assert.equal(readWaitingBySessionEnvelope("sess-stale-null-deadline", opts).entries.length, 1);
  assert.deepEqual(readAtFixed("sess-stale-null-deadline"), []);
  const earlier = readWaitingEntriesForSession(undefined, "sess-stale-null-deadline", {
    ...opts,
    now: Date.parse("2026-12-20T11:30:00.000Z"),
  });
  assert.equal(earlier.length, 1, "宽限内仍有效（失效来自 null-deadline 30min 口径）");

  // pid 投影坏样本
  assert.equal(readWaitingEnvelope(424243, opts), null, "pid 坏 JSON ⇒ null");
  assert.equal(readWaitingEnvelope(424244, opts), null, "文件名 pid 与信封 pid 不符 ⇒ null");
});

test("pending / outbox / queued stdout 样本：结构与关键字段断言 + 跨表一致（与 waiting 同份对齐）", () => {
  // pending 正样本
  const pendingGood = readFixtureJson("pending/sess-fixture-1/msg-1.json");
  assert.equal(pendingGood.id, "msg-1");
  assert.equal(pendingGood.toSessionId, "sess-fixture-1");
  assert.equal(pendingGood.from, "taskboard");
  assert.equal(pendingGood.deliverAs, "followUp");
  assert.equal(typeof pendingGood.text, "string");
  assert.ok(Number.isFinite(Date.parse(pendingGood.ts)));

  // pending 坏样本：坏 JSON 抛错（drain 会跳过/留待 7d GC）
  assert.throws(() => JSON.parse(readFixture("pending/sess-fixture-1/msg-bad-json.json")), SyntaxError);

  // pending 重复样本：两个文件同 id ⇒ 按 id+sessionId 去重只算一条
  const dupA = readFixtureJson("pending/sess-fixture-1/msg-dup.json");
  const dupB = readFixtureJson("pending/sess-fixture-1/msg-dup-copy.json");
  assert.equal(dupA.id, "msg-dup");
  assert.equal(dupB.id, dupA.id, "重复样本同 message id");
  assert.equal(dupB.toSessionId, dupA.toSessionId);
  const parsedIds = [];
  for (const name of readdirSync(fixture("pending/sess-fixture-1")).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const msg = JSON.parse(readFixture(`pending/sess-fixture-1/${name}`));
      if (msg && typeof msg === "object" && typeof msg.id === "string") parsedIds.push(`${msg.toSessionId}\u0000${msg.id}`);
    } catch {
      /* 坏样本被跳过 */
    }
  }
  assert.equal(parsedIds.length, 3, "坏 JSON 被跳过：可解析 pending 文件 = 正 1 + 重复 2");
  assert.equal(new Set(parsedIds).size, 2, "按 (sessionId, id) 去重后只有 msg-1 与 msg-dup");

  // queued stdout 正样本（P-2 parseQueuedReceipt 同式）
  const queued = parseQueuedReceipt(readFixture("mailbox-send/queued.stdout.txt"));
  assert.deepEqual(
    { queued: queued.queued, offline: queued.offline, queuedId: queued.queuedId, queuedSessionId: queued.queuedSessionId },
    { queued: true, offline: true, queuedId: "msg-1", queuedSessionId: "sess-fixture-1" },
  );
  assert.match(queued.queuedFile, /\/pending\/sess-fixture-1\/msg-1\.json$/);
  assert.equal(parseQueuedReceipt(readFixture("mailbox-send/online.stdout.txt")), null, "在线回执无 queued 行 ⇒ null");

  // outbox 行样本（P-2 notify_outbox 表行形状）
  const requiredColumns = [
    "attempt",
    "attempts",
    "board",
    "created_at",
    "deadline",
    "event",
    "id",
    "last_error",
    "message_id",
    "next_retry_at",
    "payload",
    "target_kind",
    "target_value",
    "task_id",
  ];
  const row = readFixtureJson("outbox/row.json");
  assert.deepEqual(Object.keys(row).sort(), requiredColumns);
  assert.equal(row.target_kind, "session");
  assert.equal(row.target_value, "sess-fixture-1");
  assert.equal(row.attempts, 1);
  assert.match(row.message_id, /^taskboard:task-1:1:done:v2$/);
  const msgMatch = /^taskboard:([^:]+):(\d+):([^:]+):v(\d+)$/.exec(row.message_id);
  assert.equal(msgMatch[1], row.task_id);
  assert.equal(Number(msgMatch[2]), row.attempt);
  assert.equal(msgMatch[3], row.event);
  assert.equal(Date.parse(row.deadline) - Date.parse(row.created_at), 30 * 60_000, "outbox deadline = now + 30min（与 lease 同源默认）");
  assert.equal(Date.parse(row.next_retry_at) - Date.parse(row.created_at), 15_000, "首次退避 15s");

  const sealed = readFixtureJson("outbox/row-sealed.json");
  assert.deepEqual(Object.keys(sealed).sort(), requiredColumns);
  assert.equal(sealed.next_retry_at, SEALED_AT, "封存哨兵 = NOTIFY_OUTBOX_SEALED_AT");
  assert.equal(sealed.last_error, "sealed:deferred");
  assert.ok(Date.parse(sealed.next_retry_at) > Date.parse(sealed.deadline), "封存行永不再被 next_retry_at <= now 选中");

  // 跨表一致：waiting mailbox/msg-1 ↔ pending msg-1 ↔ queued stdout
  const waiting = readFixtureJson("waiting/by-session/sess-fixture-1.json");
  const mailboxWaiting = waiting.entries.find((e) => e.source === "mailbox");
  assert.equal(mailboxWaiting.ref, pendingGood.id);
  assert.equal(queued.queuedId, pendingGood.id);
  assert.equal(queued.queuedSessionId, waiting.sessionId);
  assert.ok(queued.queuedFile.endsWith(`/pending/${queued.queuedSessionId}/${queued.queuedId}.json`));
  assert.equal(sealed.attempts, 2);
});
