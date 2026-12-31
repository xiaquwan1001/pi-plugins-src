// P-1（keepalive-align-r2）：waiting 双轨（by-session + 在线 pid 投影）、null-deadline 30min、读剪枝、
// pruneWaiting、source 词表 mailbox|taskboard。正控 + 阴控都从公开导出面（index.mjs）走。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  describeSession,
  procStartTime,
  readWaitingBySessionEnvelope,
  readWaitingEnvelope,
  readWaitingEntries,
  readWaitingEntriesForSession,
  sortEntries,
  validExpectWake,
  WAITING_GRACE_MS,
  WAITING_SOURCES,
  waitingBySessionPath,
  waitingPath,
} from "../index.mjs";
import {
  pruneWaiting,
  removeWaitingEntries,
  removeWaitingForSession,
  writeWaitingEntry,
  writeWaitingForSession,
} from "pi-auto-core/waiting";

const MIN = 60_000;

/** 每个用例一个干净 autoRoot + opts（不污染真实状态根）。 */
function caseRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-waiting-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, opts: { env: { PI_AUTO_AGENT_STATE: root } } };
}

/** 造在线会话状态：`session-<pid>.json`（resolveSessionPid 的在线判据）。 */
function markOnline(root, sessionId, pid = process.pid) {
  writeFileSync(join(root, `session-${pid}.json`), JSON.stringify({ pid, sessionId, cwd: "/tmp/p", keepAlive: false, phase: "idle" }));
}

function readBySessionDisk(root, sessionId) {
  return JSON.parse(readFileSync(waitingBySessionPath(sessionId, { env: { PI_AUTO_AGENT_STATE: root } }), "utf8"));
}

function iso(ms) {
  return new Date(ms).toISOString();
}

test("Q1 双轨：离线无在线 pid 也写 by-session 成功（信封 contractVersion:3 / sessionId / entries）", (t) => {
  const { root, opts } = caseRoot(t);
  const deadline = iso(Date.now() + 60 * MIN);
  assert.equal(writeWaitingForSession("sess-offline", { source: "mailbox", ref: "msg-1", since: iso(Date.now()), deadline }, opts), true, "离线也必须写成功");
  const file = waitingBySessionPath("sess-offline", opts);
  assert.equal(file, join(root, "waiting", "by-session", "sess-offline.json"));
  const disk = readBySessionDisk(root, "sess-offline");
  assert.equal(disk.contractVersion, 3);
  assert.equal(disk.sessionId, "sess-offline");
  assert.equal(disk.entries.length, 1);
  assert.deepEqual(Object.keys(disk.entries[0]).sort(), ["deadline", "ref", "since", "source"]);
  assert.equal(disk.entries[0].source, "mailbox");
  assert.equal(disk.entries[0].ref, "msg-1");
  assert.equal(disk.entries[0].deadline, deadline);
  // 离线没有在线 pid ⇒ 不写 pid 投影（不猜 pid）
  assert.equal(existsSync(join(root, "waiting", `${process.pid}.json`)), false);
  assert.equal(readdirSync(join(root, "waiting")).filter((n) => /^\d+\.json$/.test(n)).length, 0);
  // 读侧：无 pid / pid 不可用也看得到 by-session 条目
  const entries = readWaitingEntriesForSession(undefined, "sess-offline", opts);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].ref, "msg-1");
});

test("Q1 双轨：在线双写（by-session + waiting/<pid>.json 投影），投影带 pid/procStart/sessionId 身份", (t) => {
  const { root, opts } = caseRoot(t);
  markOnline(root, "sess-online");
  const deadline = iso(Date.now() + 10 * MIN);
  assert.equal(writeWaitingForSession("sess-online", { source: "taskboard", ref: "t-1", since: iso(Date.now()), deadline }, opts), true);
  const bySession = readBySessionDisk(root, "sess-online");
  assert.equal(bySession.entries.length, 1);
  const pidDisk = JSON.parse(readFileSync(waitingPath(process.pid, opts), "utf8"));
  assert.equal(pidDisk.pid, process.pid);
  assert.equal(pidDisk.sessionId, "sess-online");
  assert.equal(pidDisk.procStart, procStartTime(process.pid), "投影写带真实 procStart 防 pid 复用");
  assert.equal(pidDisk.entries.length, 1);
  assert.equal(pidDisk.entries[0].ref, "t-1");
  // 合并读去重：两处同 (source,ref) ⇒ 只出一条
  const merged = readWaitingEntriesForSession(process.pid, "sess-online", opts);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].deadline, deadline);
});

test("Q1 撤销双删：removeWaitingForSession 两处同撤；任一单删残留仍被合并读看到（阴控）", (t) => {
  const { root, opts } = caseRoot(t);
  markOnline(root, "sess-rm");
  const deadline = iso(Date.now() + 10 * MIN);
  assert.equal(writeWaitingForSession("sess-rm", { source: "taskboard", ref: "t-1", since: iso(Date.now()), deadline }, opts), true);
  assert.equal(removeWaitingForSession("sess-rm", { source: "taskboard", ref: "t-1" }, opts), true);
  assert.deepEqual(readBySessionDisk(root, "sess-rm").entries, [], "by-session 条目已撤（空信封留给 pruneWaiting 收）");
  assert.deepEqual(JSON.parse(readFileSync(waitingPath(process.pid, opts), "utf8")).entries, [], "pid 投影条目已同撤");
  assert.equal(readWaitingEntriesForSession(process.pid, "sess-rm", opts).length, 0);

  // 阴控：只恢复 by-session（残留 pid 投影）⇒ 合并读仍看到 1 条（单删一处不算撤）
  assert.equal(writeWaitingForSession("sess-rm", { source: "mailbox", ref: "m-2", since: iso(Date.now()), deadline }, opts), true);
  const bySessionFile = waitingBySessionPath("sess-rm", opts);
  writeFileSync(bySessionFile, JSON.stringify({ contractVersion: 3, sessionId: "sess-rm", entries: [] }));
  assert.equal(readWaitingEntriesForSession(process.pid, "sess-rm", opts).length, 1, "残留 pid 投影会被读到 ⇒ 必须两处同撤");
  assert.equal(removeWaitingForSession("sess-rm", { source: "mailbox", ref: "m-2" }, opts), true);
  assert.equal(readWaitingEntriesForSession(process.pid, "sess-rm", opts).length, 0);
});

test("Q1 合并去重：同 (source,ref) 取更晚 deadline（pid 更晚 / by-session 更晚两向），异 ref 都保留", (t) => {
  const { root, opts } = caseRoot(t);
  markOnline(root, "sess-merge");
  const now = Date.now();
  const early = iso(now + 10 * MIN);
  const late = iso(now + 30 * MIN);
  const latest = iso(now + 60 * MIN);
  assert.equal(writeWaitingForSession("sess-merge", { source: "taskboard", ref: "t-1", since: iso(now), deadline: early }, opts), true);

  // 方向 A：pid 投影刷新到更晚 deadline ⇒ 合并取更晚
  assert.equal(writeWaitingEntry({ pid: process.pid, sessionId: "sess-merge", source: "taskboard", ref: "t-1", since: iso(now), deadline: late }, opts), true);
  let merged = readWaitingEntriesForSession(process.pid, "sess-merge", { ...opts, now });
  assert.equal(merged.length, 1, "同 (source,ref) 去重成一条");
  assert.equal(merged[0].deadline, late);

  // 方向 B：by-session 刷新到更晚（pid 投影留着旧值）⇒ 合并仍取更晚
  assert.equal(writeWaitingForSession("sess-merge", { source: "taskboard", ref: "t-1", since: iso(now), deadline: latest }, opts), true);
  writeFileSync(waitingPath(process.pid, opts), JSON.stringify({ contractVersion: 3, pid: process.pid, procStart: procStartTime(process.pid), sessionId: "sess-merge", entries: [{ source: "taskboard", ref: "t-1", since: iso(now), deadline: early }] }));
  merged = readWaitingEntriesForSession(process.pid, "sess-merge", { ...opts, now });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].deadline, latest, "by-session 的更晚 deadline 胜出");

  // 异 ref / 异 source 不去重
  assert.equal(writeWaitingForSession("sess-merge", { source: "mailbox", ref: "t-1", since: iso(now), deadline: early }, opts), true);
  assert.equal(writeWaitingForSession("sess-merge", { source: "taskboard", ref: "t-2", since: iso(now), deadline: early }, opts), true);
  merged = readWaitingEntriesForSession(process.pid, "sess-merge", { ...opts, now });
  assert.equal(merged.length, 3);
});

test("Q4 null-deadline：since + WAITING_GRACE_MS(30min) 判失效（31min 死 / 10min 活 / 未来 deadline 活）", () => {
  assert.equal(WAITING_GRACE_MS, 30 * MIN);
  const now = Date.now();
  const mk = (ageMin) => ({ source: "mailbox", ref: "r", since: iso(now - ageMin * MIN), deadline: null });
  assert.equal(validExpectWake([mk(31)], now).length, 0, "31min null-deadline 失效");
  assert.equal(validExpectWake([mk(10)], now).length, 1, "10min null-deadline 仍有效");
  assert.equal(validExpectWake([{ source: "mailbox", ref: "r", since: iso(now - 1000), deadline: iso(now + MIN) }], now).length, 1);
  assert.equal(validExpectWake([{ source: "mailbox", ref: "r", since: iso(now - 1000), deadline: iso(now - 1) }], now).length, 0, "过期 deadline 失效");
});

test("Q4 读时剪枝：readWaitingEntriesForSession 剪掉过期/null-deadline 超窗；pid 失效/离线仍见 by-session", (t) => {
  const { root, opts } = caseRoot(t);
  const sid = "sess-prune-read";
  const now = Date.now();
  mkdirSync(join(root, "waiting", "by-session"), { recursive: true });
  writeFileSync(
    waitingBySessionPath(sid, opts),
    JSON.stringify({
      contractVersion: 3,
      sessionId: sid,
      entries: [
        { source: "mailbox", ref: "expired-deadline", since: iso(now - 5 * MIN), deadline: iso(now - MIN) },
        { source: "mailbox", ref: "stale-null", since: iso(now - 31 * MIN), deadline: null },
        { source: "mailbox", ref: "fresh-null", since: iso(now - 10 * MIN), deadline: null },
        { source: "taskboard", ref: "future", since: iso(now - MIN), deadline: iso(now + 10 * MIN) },
      ],
    }),
  );
  const pruned = readWaitingEntriesForSession(undefined, sid, { ...opts, now });
  assert.deepEqual(
    pruned.map((e) => `${e.source}:${e.ref}`),
    ["mailbox:fresh-null", "taskboard:future"],
    "读时剪掉过期与 null-deadline 31min，保留 10min 与未来 deadline",
  );
  // 缺省 now（当前时刻）同样剪枝
  assert.equal(readWaitingEntriesForSession(undefined, sid, opts).length, 2);

  // pid 失效（procStart 不匹配 ⇒ 在线身份核对失败）：pid 投影被忽略，by-session 仍可见
  writeFileSync(waitingPath(process.pid, opts), JSON.stringify({ contractVersion: 3, pid: process.pid, procStart: "999999999", sessionId: sid, entries: [{ source: "mailbox", ref: "ghost", since: iso(now), deadline: iso(now + 10 * MIN) }] }));
  assert.equal(readWaitingEnvelope(process.pid, opts), null, "死/复用 pid 信封读不出");
  const visible = readWaitingEntriesForSession(process.pid, sid, { ...opts, now });
  assert.deepEqual(visible.map((e) => e.ref), ["fresh-null", "future"], "pid 投影失效时 by-session 仍可见（离线/pid 失效可见）");
});

test("Q1/Q4 describeSession 读路径合并 by-session：没有 waiting/<pid>.json 也输出 waiting/parked/reasons", (t) => {
  const { root, opts } = caseRoot(t);
  const sid = "sess-desc";
  const now = Date.now();
  markOnline(root, sid);
  const deadline = iso(now + 10 * MIN);
  assert.equal(writeWaitingForSession(sid, { source: "mailbox", ref: "m-1", since: iso(now), deadline }, opts), true);
  // 删掉 pid 投影，只剩 by-session：describeSession 仍要看到
  rmSync(waitingPath(process.pid, opts));
  const got = describeSession({ pid: process.pid, sessionId: sid, env: opts.env, now });
  assert.equal(got.found, true);
  assert.equal(got.waiting, true);
  assert.equal(got.expectWake.length, 1);
  assert.equal(got.expectWake[0].ref, "m-1");
  assert.ok(got.reasons.includes("waiting"));
  assert.equal(got.parked, true);
  assert.equal(got.inactive, false);
  assert.equal(got.nextWakeAt, deadline);
  // 字段面不变：仍是 v3 的固定键
  assert.deepEqual(Object.keys(got).sort(), [
    "expectWake",
    "found",
    "idleDueAt",
    "inactive",
    "keepAlive",
    "nextWakeAt",
    "parked",
    "pendingBg",
    "pendingTimers",
    "pendingWork",
    "phase",
    "problem",
    "reasons",
    "waiting",
  ]);
});

test("Q4 pruneWaiting：清死信封 / 过期条目 / 空 by-session，保留有效与未过期条目", (t) => {
  const { root, opts } = caseRoot(t);
  const now = Date.now();
  const waitingDir = join(root, "waiting");
  const bySessionDir = join(waitingDir, "by-session");
  mkdirSync(bySessionDir, { recursive: true });

  // ① 有效 pid 信封（本进程）：一条过期 + 一条有效 ⇒ 剪掉过期、保留有效
  const livePidFile = waitingPath(process.pid, opts);
  writeFileSync(
    livePidFile,
    JSON.stringify({
      contractVersion: 3,
      pid: process.pid,
      procStart: procStartTime(process.pid),
      sessionId: "sess-live",
      entries: [
        { source: "mailbox", ref: "expired", since: iso(now - 40 * MIN), deadline: iso(now - MIN) },
        { source: "taskboard", ref: "keep", since: iso(now - MIN), deadline: iso(now + 30 * MIN) },
      ],
    }),
  );
  // ② 死信封：pid 不在（999999）
  const deadPidFile = join(waitingDir, "999999.json");
  writeFileSync(deadPidFile, JSON.stringify({ contractVersion: 3, pid: 999999, procStart: "123", sessionId: "sess-dead", entries: [{ source: "mailbox", ref: "x", since: iso(now), deadline: iso(now + MIN) }] }));
  // ③ 死信封：坏 JSON
  const badPidFile = join(waitingDir, "999998.json");
  writeFileSync(badPidFile, "{not json");
  // ④ by-session 空文件（撤销后残留）
  assert.equal(writeWaitingForSession("sess-empty", { source: "mailbox", ref: "m-1", since: iso(now), deadline: iso(now + MIN) }, opts), true);
  assert.equal(removeWaitingForSession("sess-empty", { source: "mailbox", ref: "m-1" }, opts), true);
  // ⑤ by-session 条目全部过期 ⇒ 删文件
  writeWaitingForSession("sess-all-expired", { source: "mailbox", ref: "m-old", since: iso(now - 40 * MIN), deadline: iso(now - MIN) }, opts);
  // ⑥ by-session 坏 JSON ⇒ 删文件
  writeFileSync(join(bySessionDir, "sess-bad.json"), "{bad");
  // ⑦ by-session 有效条目 ⇒ 保留
  assert.equal(writeWaitingForSession("sess-keep", { source: "taskboard", ref: "t-keep", since: iso(now), deadline: iso(now + 30 * MIN) }, opts), true);

  const stats = pruneWaiting(root, { now });
  assert.ok(stats.removedFiles >= 4, `死信封/坏件/空文件至少删 4 个，实际 ${JSON.stringify(stats)}`);
  assert.equal(existsSync(deadPidFile), false, "pid 不在的死信封被删");
  assert.equal(existsSync(badPidFile), false, "坏 JSON 死信封被删");
  assert.equal(existsSync(join(bySessionDir, "sess-empty.json")), false, "空 by-session 文件被删");
  assert.equal(existsSync(join(bySessionDir, "sess-all-expired.json")), false, "条目全过期的 by-session 被删");
  assert.equal(existsSync(join(bySessionDir, "sess-bad.json")), false, "坏 JSON by-session 被删");

  // 有效内容不误删
  assert.equal(existsSync(livePidFile), true, "有效 pid 信封保留");
  const liveAfter = JSON.parse(readFileSync(livePidFile, "utf8"));
  assert.deepEqual(liveAfter.entries.map((e) => e.ref), ["keep"], "只剪过期条目，有效条目保留");
  const keepAfter = readBySessionDisk(root, "sess-keep");
  assert.deepEqual(keepAfter.entries.map((e) => e.ref), ["t-keep"], "有效 by-session 保留");
});

test("Q6/Q1 坏件丢弃：坏 JSON / 缺 source / 缺 ref / 未知 source（含 subagent）一律不算有效", (t) => {
  const { root, opts } = caseRoot(t);
  assert.deepEqual(WAITING_SOURCES, ["mailbox", "taskboard"], "词表收窄为 mailbox|taskboard");
  const now = Date.now();
  const sid = "sess-junk";
  mkdirSync(join(root, "waiting", "by-session"), { recursive: true });
  writeFileSync(
    waitingBySessionPath(sid, opts),
    JSON.stringify({
      contractVersion: 3,
      sessionId: sid,
      entries: [
        { source: "mailbox", ref: "ok", since: iso(now), deadline: iso(now + 10 * MIN) },
        { source: "mailbox", since: iso(now), deadline: iso(now + 10 * MIN) },
        { source: "mailbox", ref: "", since: iso(now), deadline: iso(now + 10 * MIN) },
        { ref: "no-source", since: iso(now), deadline: iso(now + 10 * MIN) },
        { source: "subagent", ref: "legacy", since: iso(now), deadline: iso(now + 10 * MIN) },
        { source: "mailbox", ref: "bad-since", since: "not-a-date", deadline: iso(now + 10 * MIN) },
      ],
    }),
  );
  const entries = readWaitingEntriesForSession(undefined, sid, { ...opts, now });
  assert.deepEqual(entries.map((e) => e.ref), ["ok"], "只有缺字段/未知 source 之外的那条有效");
  assert.equal(readWaitingBySessionEnvelope(sid, opts).sessionId, sid);

  // 坏 JSON / sessionId 不符 ⇒ fail-open 空
  writeFileSync(waitingBySessionPath("sess-badjson", opts), "{bad");
  assert.equal(readWaitingEntriesForSession(undefined, "sess-badjson", opts).length, 0);
  writeFileSync(waitingBySessionPath(sid, opts), JSON.stringify({ contractVersion: 3, sessionId: "someone-else", entries: [{ source: "mailbox", ref: "ok", since: iso(now), deadline: iso(now + 10 * MIN) }] }));
  assert.equal(readWaitingEntriesForSession(undefined, sid, { ...opts, now }).length, 0, "sessionId 不符的信封不认");

  // subagent 不再被接受/产出
  assert.equal(writeWaitingForSession("sess-sub", { source: "subagent", ref: "x", since: iso(now), deadline: null }, opts), false);
  assert.equal(existsSync(waitingBySessionPath("sess-sub", opts)), false, "subagent 不落盘");
  assert.equal(writeWaitingEntry({ pid: process.pid, sessionId: "sess-sub", source: "subagent", ref: "x", since: iso(now), deadline: null }, opts), false);
});

test("向后兼容：旧调用签名（2 参读 / writeWaitingEntry / removeWaitingEntries / 三参写）行为不变", (t) => {
  const { root, opts } = caseRoot(t);
  const sid = "sess-compat";
  markOnline(root, sid);
  const now = Date.now();
  const deadline = iso(now + 10 * MIN);
  assert.equal(writeWaitingEntry({ pid: process.pid, sessionId: sid, source: "mailbox", ref: "m-1", since: iso(now), deadline }, opts), true);
  assert.equal(readWaitingEntries(process.pid, opts).length, 1);
  assert.equal(readWaitingEntriesForSession(process.pid, sid, opts).length, 1, "2 参旧签名仍可读（合并 by-session + pid 投影）");
  assert.equal(removeWaitingEntries({ pid: process.pid, sessionId: sid, source: "mailbox", ref: "m-1" }, opts), true);
  assert.equal(readWaitingEntries(process.pid, opts).length, 0);
  assert.equal(sortEntries([{ source: "taskboard", ref: "b", since: iso(now), deadline: null }, { source: "mailbox", ref: "a", since: iso(now), deadline: null }])[0].source, "mailbox");
});
