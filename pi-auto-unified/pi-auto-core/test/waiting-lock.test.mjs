// P1-1：waiting 信封 RMW 的跨进程文件锁（<目标文件>.lock）。正控 + 阴控。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  readWaitingBySessionEnvelope,
  waitingBySessionPath,
} from "../index.mjs";
import {
  pruneWaiting,
  writeWaitingForSession,
} from "pi-auto-core/waiting";
import { acquireWaitingLock, releaseWaitingLock, waitingLockPath, withWaitingLock } from "../src/waiting-lock.mjs";

const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const INDEX_URL = pathToFileURL(join(import.meta.dirname, "..", "src", "waiting-api.mjs")).href;

function caseRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, opts: { env: { PI_AUTO_AGENT_STATE: root } } };
}

function runChild(script, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", script, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    const stdout = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr }));
  });
}

test("P1-1 跨进程并发写同一 by-session：多子进程各写多条，条目一条不丢、无锁文件残留", async (t) => {
  const { root, opts } = caseRoot(t);
  const workers = 5;
  const perWorker = 16;
  const startAt = Date.now() + 250;
  const script = `
import { writeWaitingForSession } from ${JSON.stringify(INDEX_URL)};
const [prefix, count, startAt] = process.argv.slice(1);
while (Date.now() < Number(startAt)) {}
const now = Date.now();
for (let i = 0; i < Number(count); i++) {
  const ok = writeWaitingForSession("sess-concurrent", {
    source: "mailbox",
    ref: prefix + "-" + i,
    since: new Date(now).toISOString(),
    deadline: new Date(now + 60 * 60 * 1000).toISOString(),
  });
  if (!ok) { console.error("write failed", prefix, i); process.exit(2); }
}
`;
  const env = { ...process.env, PI_AUTO_AGENT_STATE: root };
  const results = await Promise.all(
    Array.from({ length: workers }, (_, i) => runChild(script, [`w${i}`, String(perWorker), String(startAt)], env)),
  );
  for (const r of results) assert.equal(r.code, 0, `子进程应成功退出：stderr=${r.stderr}`);

  const envelope = readWaitingBySessionEnvelope("sess-concurrent", opts);
  assert.ok(envelope, "并发写后信封可读");
  const refs = new Set(envelope.entries.map((e) => e.ref));
  assert.equal(refs.size, workers * perWorker, `并发写不得丢条目（期望 ${workers * perWorker}，实际 ${refs.size}）`);
  for (let i = 0; i < workers; i++) {
    for (let j = 0; j < perWorker; j++) assert.ok(refs.has(`w${i}-${j}`), `缺条目 w${i}-${j}`);
  }
  // 写入后不残留锁文件
  const bySessionDir = join(root, "waiting", "by-session");
  assert.deepEqual(readdirSync(bySessionDir).filter((n) => n.endsWith(".lock")), []);
  assert.deepEqual(readdirSync(join(root, "waiting")).filter((n) => n.endsWith(".lock")), []);
});

test("P1-1 阴控：活锁占用时 writeWaitingForSession 返回 false、原信封不动、不删别人的锁、落 waiting-lock-failed", (t) => {
  const { root, opts } = caseRoot(t);
  const sid = "sess-live-lock";
  const now = Date.now();
  assert.equal(
    writeWaitingForSession(sid, { source: "mailbox", ref: "keep-1", since: iso(now), deadline: iso(now + MIN) }, opts),
    true,
  );
  const file = waitingBySessionPath(sid, opts);
  const before = readFileSync(file, "utf8");
  const lockPath = waitingLockPath(file);
  writeFileSync(lockPath, JSON.stringify({ token: "other-live", pid: process.pid, at: Date.now() }));

  const savedEnv = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  let ok;
  try {
    ok = writeWaitingForSession(
      sid,
      { source: "mailbox", ref: "blocked-1", since: iso(now), deadline: iso(now + MIN) },
      { ...opts, lockAttempts: 2, lockRetryDelayMs: 5 },
    );
  } finally {
    if (savedEnv === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = savedEnv;
  }
  assert.equal(ok, false, "拿不到锁必须返回 false");
  assert.equal(readFileSync(file, "utf8"), before, "拿不到锁不得改写原信封");
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "other-live", "释放不得误删别人的活锁");
  const auditLog = readFileSync(join(root, "audit.log"), "utf8");
  assert.match(auditLog, /"kind":"waiting-lock-failed"/);
  assert.match(auditLog, /"op":"writeWaitingForSession"/);
});

test("P1-1 正控：陈旧锁（token/at 或 mtime 超过 5s）可被夺取并成功写入，写入后不残留锁文件", (t) => {
  const { root, opts } = caseRoot(t);
  const now = Date.now();

  // ① 锁内容 at 陈旧（token 超过 5s）
  const sidA = "sess-stale-a";
  const fileA = waitingBySessionPath(sidA, opts);
  mkdirSync(join(root, "waiting", "by-session"), { recursive: true });
  writeFileSync(waitingLockPath(fileA), JSON.stringify({ token: "stale-a", pid: 999_999, at: now - 6_000 }));
  assert.equal(
    writeWaitingForSession(sidA, { source: "mailbox", ref: "a-1", since: iso(now), deadline: iso(now + MIN) }, opts),
    true,
    "陈旧锁（at 超 5s）应可夺取",
  );
  assert.equal(readWaitingBySessionEnvelope(sidA, opts)?.entries[0]?.ref, "a-1");
  assert.equal(existsSync(waitingLockPath(fileA)), false, "写后不得残留锁文件");

  // ② 锁文件 mtime 陈旧（内容 at 看似新鲜也不该挡住回收）
  const sidB = "sess-stale-b";
  const fileB = waitingBySessionPath(sidB, opts);
  writeFileSync(waitingLockPath(fileB), JSON.stringify({ token: "stale-b", pid: 999_999, at: Date.now() }));
  const old = new Date(Date.now() - 6_000);
  utimesSync(waitingLockPath(fileB), old, old);
  assert.equal(
    writeWaitingForSession(sidB, { source: "mailbox", ref: "b-1", since: iso(now), deadline: iso(now + MIN) }, opts),
    true,
    "陈旧锁（mtime 超 5s）应可夺取",
  );
  assert.equal(readWaitingBySessionEnvelope(sidB, opts)?.entries[0]?.ref, "b-1");
  assert.equal(existsSync(waitingLockPath(fileB)), false);
});

test("P1-1 锁释放按 token 校验：正常释放删自己的锁；锁已被别人换掉时不误删", (t) => {
  const { root } = caseRoot(t);
  const file = join(root, "waiting", "by-session", "sess-token.json");
  const lockPath = waitingLockPath(file);

  const first = acquireWaitingLock(file);
  assert.ok(first);
  assert.equal(existsSync(lockPath), true);
  assert.equal(releaseWaitingLock(first), true);
  assert.equal(existsSync(lockPath), false);

  const second = acquireWaitingLock(file);
  assert.ok(second);
  writeFileSync(lockPath, JSON.stringify({ token: "someone-else", pid: process.pid, at: Date.now() }));
  assert.equal(releaseWaitingLock(second), false, "token 不匹配不得删除");
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "someone-else");
  rmSync(lockPath, { force: true });
});

test("P1-1 TOCTOU：写锁后被并发回收者替换/删除时本次不视为持锁，不删别人 token 的锁，重试后重新拿锁", (t) => {
  const { root } = caseRoot(t);
  const file = join(root, "waiting", "by-session", "sess-toctou.json");
  const lockPath = waitingLockPath(file);
  const origWriteFileSync = fs.writeFileSync;

  // 场景 ①：wx 创建并写入本 token 后，锁文件被并发回收者替换成别人的 token。
  let replaced = false;
  fs.writeFileSync = function (target, data, ...rest) {
    const result = origWriteFileSync.call(this, target, data, ...rest);
    if (typeof target === "number" && !replaced) {
      replaced = true;
      origWriteFileSync.call(this, lockPath, JSON.stringify({ token: "stolen", pid: process.pid, at: Date.now() }));
    }
    return result;
  };
  const savedEnv = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  let stolenResult;
  let wrote = 0;
  try {
    stolenResult = withWaitingLock(file, { lockAttempts: 2, lockRetryDelayMs: 1 }, "toctou-probe", () => {
      wrote += 1;
      return "written";
    });
  } finally {
    fs.writeFileSync = origWriteFileSync;
    if (savedEnv === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = savedEnv;
  }
  assert.equal(stolenResult.locked, false, "token 复核不一致不得当作持锁");
  assert.equal(wrote, 0, "被抢走后不得当作持锁写盘");
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "stolen", "不得 unlink 别人 token 的锁");
  rmSync(lockPath, { force: true });

  // 场景 ②：wx 创建并写入本 token 后，锁文件被并发回收者删除；本次不视为持锁，重试仍能重新拿到锁。
  let deleted = false;
  fs.writeFileSync = function (target, data, ...rest) {
    const result = origWriteFileSync.call(this, target, data, ...rest);
    if (typeof target === "number" && !deleted) {
      deleted = true;
      rmSync(lockPath, { force: true });
    }
    return result;
  };
  let handle;
  try {
    handle = acquireWaitingLock(file, { lockAttempts: 2, lockRetryDelayMs: 1 });
  } finally {
    fs.writeFileSync = origWriteFileSync;
  }
  assert.ok(handle, "被删后可重试拿到锁");
  assert.equal(releaseWaitingLock(handle), true);
  assert.equal(existsSync(lockPath), false, "释放后不残留锁文件");
});

test("P1-1 pruneWaiting 不把 .lock 当信封：回收陈旧锁，活锁对应的空信封不抢删", (t) => {
  const { root, opts } = caseRoot(t);
  const dir = join(root, "waiting", "by-session");
  mkdirSync(dir, { recursive: true });
  const sid = "sess-prune-lock";

  // 陈旧锁 ⇒ prune 回收锁文件本身，不把它当信封删（也不影响统计口径的假文件）。
  const staleLock = join(dir, `${sid}.json.lock`);
  writeFileSync(staleLock, JSON.stringify({ token: "stale-prune", pid: 999_999, at: Date.now() - 6_000 }));
  const old = new Date(Date.now() - 6_000);
  utimesSync(staleLock, old, old);
  const file = waitingBySessionPath(sid, opts);
  writeFileSync(file, JSON.stringify({ contractVersion: 3, sessionId: sid, entries: [] }));

  // 活锁占着另一份空信封 ⇒ prune 拿不到锁就不回写/不删（避免和并发写者打架）。
  const liveSid = "sess-prune-live";
  const liveFile = waitingBySessionPath(liveSid, opts);
  writeFileSync(liveFile, JSON.stringify({ contractVersion: 3, sessionId: liveSid, entries: [] }));
  writeFileSync(waitingLockPath(liveFile), JSON.stringify({ token: "live-prune", pid: process.pid, at: Date.now() }));

  const stats = pruneWaiting(root, { lockAttempts: 1, lockRetryDelayMs: 1 });
  assert.equal(existsSync(staleLock), false, "陈旧 .lock 被回收");
  assert.equal(existsSync(file), false, "陈旧锁回收后空信封照常清理");
  assert.equal(existsSync(liveFile), true, "活锁期间不抢删/抢写");
  assert.equal(JSON.parse(readFileSync(waitingLockPath(liveFile), "utf8")).token, "live-prune", "活锁不被误删");
  assert.ok(stats.removedFiles >= 1);
});
