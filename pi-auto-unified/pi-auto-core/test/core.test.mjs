// pi-auto-core 的共享运行时判据：状态根/状态契约/唤醒合并/句柄/判活契约（纯 Node，不启宿主）。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  addWaitingChangeListener,
  AUTO_API_VERSION,
  auditLegacyOnce,
  autoRoot,
  clearSharedWaker,
  clearWaitingChangeHandler,
  coalesceMs,
  createSessionScope,
  createSharedWake,
  createWaker,
  describeSession,
  initialKeepAlive,
  isOwnWaitingEntry,
  offerSharedWaker,
  parseAfter,
  pruneDeadSessionStates,
  readState,
  rehydrateState,
  notifyWaitingChange,
  removeWaitingChangeListener,
  sessionParked,
  setWaitingChangeHandler,
  statePath,
  timersPath,
  waitingPath,
  waitingRoot,
  writeState,
  writeWaitingEntry,
  removeWaitingEntries,
} from "../index.mjs";

test("autoRoot：默认 <agentDir>/state/auto，PI_AUTO_AGENT_STATE 优先", () => {
  const saved = { ...process.env };
  try {
    delete process.env.PI_AUTO_AGENT_STATE;
    delete process.env.PI_CODING_AGENT_DIR;
    assert.match(autoRoot(), /state[\\/]auto$/);
    process.env.PI_AUTO_AGENT_STATE = "/tmp/x-auto-root";
    assert.equal(autoRoot(), "/tmp/x-auto-root");
    assert.equal(statePath(7), "/tmp/x-auto-root/session-7.json");
    assert.equal(timersPath(7), "/tmp/x-auto-root/timers/7.json");
  } finally {
    for (const key of ["PI_AUTO_AGENT_STATE", "PI_CODING_AGENT_DIR"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("wake 合并：单条原样、多条汇总、dedupeKey 就地替换、clear(cwd) 只扣同目录", () => {
  const sent = [];
  const w = createWaker((text, opts) => sent.push({ text, opts }), { coalesceMs: 0 });
  w.wake({ text: "A", kind: "timer", cwd: "/p" });
  assert.equal(w.pending().length, 1);
  w.flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "A");
  w.wake({ text: "旧", dedupeKey: "timer:/p", cwd: "/p" });
  w.wake({ text: "新", dedupeKey: "timer:/p", cwd: "/p" });
  assert.equal(w.pending().length, 1);
  assert.match(w.pending()[0].text, /旧[\s\S]*新/, "同 key 合并保留两段文本（到达顺序）");
  w.wake({ text: "B", cwd: "/q" });
  assert.equal(w.clear("/p"), 1);
  assert.equal(w.pending().length, 1);
  w.dispose();
});

test("wake 同 key 合并：仍只注入一条消息，但两段文本都保留（顺序确定）", () => {
  const sent = [];
  const w = createWaker((text, opts) => sent.push({ text, opts }), { coalesceMs: 0 });
  w.wake({ text: "第一条：A", dedupeKey: "timer:1", cwd: "/p", kind: "timer" });
  w.wake({ text: "第二条：B", dedupeKey: "timer:1", cwd: "/p", kind: "timer" });
  assert.equal(w.pending().length, 1);
  assert.equal(w.flush(), 1, "只注入一条");
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.indexOf("第一条：A") < sent[0].text.indexOf("第二条：B"), "按到达顺序");
  assert.match(sent[0].text, /第二条：B/);
  w.dispose();
});

test("wake 异步宿主返回 rejected Promise：走 onError，不写 wake-delivered，不计成功", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-wake-"));
  const saved = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  try {
    const errors = [];
    const w = createWaker(() => Promise.reject(new Error("send failed")), {
      coalesceMs: 0,
      onError: (error) => errors.push(String(error)),
    });
    w.wake({ text: "发不出去", kind: "timer", cwd: "/p" });
    assert.equal(w.flush(), 0, "结果未知/失败时不计成功");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(errors.length, 1, "onError 被调用");
    assert.match(errors[0], /send failed/);
    const auditFile = join(root, "audit.log");
    const log = existsSync(auditFile) ? readFileSync(auditFile, "utf8") : "";
    assert.doesNotMatch(log, /wake-delivered/, "异步 rejection 不得写成功审计");
    w.dispose();
  } finally {
    if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = saved;
  }
});

test("wake 异步宿主返回 resolved Promise：resolve 后才写 wake-delivered", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-wake-ok-"));
  const saved = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  try {
    let resolveSend;
    const w = createWaker(() => new Promise((resolve) => (resolveSend = resolve)), { coalesceMs: 0 });
    w.wake({ text: "异步投递", kind: "timer", cwd: "/p" });
    assert.equal(w.flush(), 0, "同步签名不变，但异步结果未定时不计成功");
    const auditFile = join(root, "audit.log");
    await new Promise((r) => setTimeout(r, 5));
    const before = existsSync(auditFile) ? readFileSync(auditFile, "utf8") : "";
    assert.doesNotMatch(before, /wake-delivered/, "resolve 前不写成功审计");
    resolveSend();
    await new Promise((r) => setTimeout(r, 10));
    assert.match(readFileSync(auditFile, "utf8"), /wake-delivered/, "resolve 后写成功审计");
    w.dispose();
  } finally {
    if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = saved;
  }
});

test("coalesceMs / parseAfter：默认窗口与时长解析口径", () => {
  assert.equal(coalesceMs({}), 50);
  assert.equal(coalesceMs({ PI_AUTO_WAKE_MS: "0" }), 0);
  assert.equal(coalesceMs({ PI_AUTO_WAKE_MS: "abc" }), 50);
  const now = new Date(1_700_000_000_000);
  assert.equal(parseAfter("25m", now).getTime() - now.getTime(), 25 * 60_000);
  assert.throws(() => parseAfter("30", now));
});

test("会话状态：read/write/pruneDeadSessionStates 与回灌身份闸", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-"));
  const saved = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  try {
    const state = {
      pid: process.pid,
      cwd: "/tmp/proj",
      sessionId: "s1",
      keepAlive: true,
      rounds: 3,
      outcome: "completed",
      phase: "settle",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      handoffFired: [35, 45],
    };
    assert.equal(writeState(state), true);
    assert.equal(readState(process.pid).sessionId, "s1");
    assert.equal(rehydrateState(readState(process.pid), "/tmp/proj", "s1")?.rounds, 0, "同会话换实例：轮次归零");
    assert.deepEqual(rehydrateState(readState(process.pid), "/tmp/proj", "s1")?.handoffFired, [35, 45], "同会话保留已发阈值");
    assert.equal(rehydrateState(readState(process.pid), "/tmp/proj", "s2")?.keepAlive, false, "新会话回默认开关（默认关）");
    assert.equal(rehydrateState(readState(process.pid), "/tmp/proj", "s2")?.handoffFired, undefined, "换会话清空已发阈值");
    assert.equal(initialKeepAlive({}), false);
    assert.equal(initialKeepAlive({ PI_AUTO_DEFAULT_ON: "1" }), true);
    // 死 pid 的状态文件回收；本进程保留
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "session-999999.json"), JSON.stringify({ pid: 999_999, cwd: "/tmp", procStart: "1" }));
    assert.equal(pruneDeadSessionStates().removed, 1);
    assert.equal(existsSync(join(root, "session-999999.json")), false);
  } finally {
    if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = saved;
  }
});

test("判活契约：AUTO_API_VERSION=4，无状态 fail-open，keepAlive 即 parked", () => {
  assert.equal(AUTO_API_VERSION, 4);
  assert.deepEqual(
    { found: describeSession({}).found, parked: sessionParked({}), problem: describeSession({}).problem },
    { found: false, parked: false, problem: "no-pid" },
  );
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-live-"));
  const saved = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  try {
    writeState({
      pid: process.pid,
      cwd: "/tmp/p",
      sessionId: "s1",
      keepAlive: true,
      rounds: 0,
      outcome: "completed",
      phase: "idle-wait",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      procStart: undefined,
    });
    const live = describeSession({ pid: process.pid, sessionId: "s1", cwd: "/tmp/p" });
    assert.equal(live.found, true);
    assert.equal(live.parked, true);
    assert.equal(live.inactive, false);
  } finally {
    if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = saved;
  }
});

test("v3 waiting：有效 expectWake ⇒ waiting/parked、reasons+waiting、inactive=false、nextWakeAt 含 deadline；过期/坏件 fail-open", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-wait-"));
  const saved = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  try {
    writeState({
      pid: process.pid,
      cwd: "/tmp/p",
      sessionId: "s1",
      keepAlive: false,
      rounds: 0,
      outcome: "completed",
      phase: "idle",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const now = Date.now();
    const deadline = new Date(now + 60_000).toISOString();
    assert.equal(waitingPath(process.pid), join(root, "waiting", `${process.pid}.json`));
    assert.equal(writeWaitingEntry({ pid: process.pid, sessionId: "s1", source: "taskboard", since: new Date(now).toISOString(), deadline, ref: "t-1" }), true);
    const got = describeSession({ pid: process.pid, sessionId: "s1", now });
    assert.equal(got.waiting, true);
    assert.equal(got.expectWake.length, 1);
    assert.equal(got.expectWake[0].ref, "t-1");
    assert.equal(got.parked, true);
    assert.ok(got.reasons.includes("waiting"));
    assert.equal(got.inactive, false);
    assert.equal(got.nextWakeAt, deadline);
    // 排序稳定：mailbox < taskboard；同 source 按 ref
    writeWaitingEntry({ pid: process.pid, sessionId: "s1", source: "mailbox", since: new Date(now).toISOString(), deadline: null, ref: "m-1" });
    const sorted = describeSession({ pid: process.pid, sessionId: "s1", now });
    assert.deepEqual(sorted.expectWake.map((e) => `${e.source}:${e.ref}`), ["mailbox:m-1", "taskboard:t-1"]);
    // deadline 过期 ⇒ 过滤掉，waiting=false（没有 waiting 的 off 会话仍按旧口径 inactive）
    const expired = describeSession({ pid: process.pid, sessionId: "s1", now: now + 120_000 });
    assert.equal(expired.expectWake.length, 1, "deadline 过期的 taskboard 被过滤，deadline=null 的 mailbox 仍在（交 hub 30min 兜底）");
    assert.equal(expired.waiting, true);
    assert.equal(removeWaitingEntries({ pid: process.pid, sessionId: "s1", source: "mailbox" }), true);
    const none = describeSession({ pid: process.pid, sessionId: "s1", now: now + 120_000 });
    assert.equal(none.waiting, false);
    assert.equal(none.parked, false);
    assert.equal(none.inactive, true);
    // 坏件 / sessionId 不匹配 / procStart 不匹配 ⇒ fail-open
    const file = waitingPath(process.pid);
    writeFileSync(file, "{not json");
    assert.equal(describeSession({ pid: process.pid, sessionId: "s1" }).waiting, false);
    writeFileSync(file, JSON.stringify({ contractVersion: 3, pid: process.pid, procStart: "999999999", sessionId: "s1", entries: [{ source: "taskboard", since: new Date().toISOString(), deadline: null }] }));
    assert.equal(describeSession({ pid: process.pid, sessionId: "s1" }).waiting, false);
    writeFileSync(file, JSON.stringify({ contractVersion: 3, pid: process.pid, sessionId: "s2", entries: [{ source: "taskboard", since: new Date().toISOString(), deadline: null }] }));
    assert.equal(describeSession({ pid: process.pid, sessionId: "s1" }).waiting, false);
  } finally {
    if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = saved;
  }
});

test("共享槽多播：两个 listener 都收到、退订一个、单个抛错隔离、旧 changeHandler 兼容", () => {
  const calls = [];
  const first = () => calls.push("first");
  const boom = () => {
    calls.push("boom");
    throw new Error("listener boom");
  };
  const second = () => calls.push("second");
  const legacy = () => calls.push("legacy");
  const unsubs = [addWaitingChangeListener(first), addWaitingChangeListener(boom), addWaitingChangeListener(second)];
  try {
    setWaitingChangeHandler(legacy);
    notifyWaitingChange();
    assert.deepEqual(calls, ["first", "boom", "second", "legacy"], "两个 listener + 抛错隔离 + 旧 changeHandler 都执行");

    calls.length = 0;
    unsubs[0]();
    removeWaitingChangeListener(second);
    notifyWaitingChange();
    assert.deepEqual(calls, ["boom", "legacy"], "退订的 listener 不再收到，其余照常");
  } finally {
    for (const unsubscribe of unsubs) unsubscribe();
    clearWaitingChangeHandler(legacy);
  }
});

test("autoRoot/waitingRoot：opts.env PI_AUTO_AGENT_STATE 优先，其次 opts.agentDir/env 的 agentDir（单一实现）", () => {
  assert.equal(autoRoot({ env: { PI_AUTO_AGENT_STATE: "  /tmp/x-auto  " } }), "/tmp/x-auto", "trim 后生效");
  assert.equal(autoRoot({ env: { PI_CODING_AGENT_DIR: "/tmp/agent" } }), "/tmp/agent/state/auto");
  assert.equal(autoRoot({ env: {}, agentDir: "/tmp/override" }), "/tmp/override/state/auto");
  assert.equal(waitingRoot({ env: {}, agentDir: "/tmp/override" }), "/tmp/override/state/auto", "waitingRoot 委托同一实现");
  assert.equal(
    autoRoot({ env: { PI_AUTO_AGENT_STATE: "/tmp/env-root" }, agentDir: "/tmp/override" }),
    "/tmp/env-root",
    "env 覆盖 agentDir",
  );
});

test("auditLegacyOnce：同批指纹（pid+kind+排序 ids）只落一条，异批各落一条", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-audit-once-"));
  const saved = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  try {
    auditLegacyOnce(910001, "timer-legacy-retired", ["b", "a"], { pid: 910001 });
    auditLegacyOnce(910001, "timer-legacy-retired", ["a", "b"], { pid: 910001 });
    auditLegacyOnce(910001, "bg-legacy-retired", ["a", "b"], { pid: 910001 });
    auditLegacyOnce(910002, "timer-legacy-retired", ["a", "b"], { pid: 910002 });
    const lines = readFileSync(join(root, "audit.log"), "utf8").trim().split("\n");
    assert.equal(lines.length, 3, "同批只一条；kind/pid 不同各算一批");
    const kinds = lines.map((line) => JSON.parse(line).kind);
    assert.deepEqual(kinds, ["timer-legacy-retired", "bg-legacy-retired", "timer-legacy-retired"]);
  } finally {
    if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = saved;
  }
});

test("isOwnWaitingEntry：shared 恒属；同 sessionId 才属；缺/空 sessionId 不算（阴性）", () => {
  assert.equal(isOwnWaitingEntry({ origin: "shared" }, "s1"), true, "shared 条目跨会话归属");
  assert.equal(isOwnWaitingEntry({ sessionId: "s1", origin: "session" }, "s1"), true);
  assert.equal(isOwnWaitingEntry({ sessionId: "s2" }, "s1"), false, "别的会话不属");
  assert.equal(isOwnWaitingEntry({}, "s1"), false, "v1 条目无 sessionId 不属");
  assert.equal(isOwnWaitingEntry({ sessionId: "" }, ""), false, "空 sessionId 不当成命中（避免空串互等）");
  assert.equal(isOwnWaitingEntry(null, "s1"), false);
});

test("createSessionScope：无状态走 fallback 且 fail-open 接收；有状态按 sessionId/startedAt 与 keepAlive", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-scope-"));
  const saved = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  try {
    const fallback = { sessionId: "fb-session", startedAt: "2026-01-01T00:00:00.000Z" };
    const scope = createSessionScope(fallback);
    assert.deepEqual(scope.selfScope(), { sessionId: "fb-session", startedAt: "2026-01-01T00:00:00.000Z" }, "无状态用 fallback");
    assert.equal(scope.receiving(), true, "无状态 fail-open 为接收");
    assert.deepEqual(createSessionScope().selfScope(), { sessionId: "unknown", startedAt: "" }, "无 fallback 回默认值");

    writeState({
      pid: process.pid,
      cwd: "/tmp/p",
      sessionId: "state-session",
      keepAlive: false,
      rounds: 0,
      outcome: "completed",
      phase: "idle",
      startedAt: "2026-02-02T00:00:00.000Z",
      updatedAt: new Date().toISOString(),
    });
    assert.deepEqual(scope.selfScope(), { sessionId: "state-session", startedAt: "2026-02-02T00:00:00.000Z" }, "状态优先于 fallback");
    assert.equal(scope.receiving(), false, "keepAlive=false 不接收");
  } finally {
    if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = saved;
  }
});

test("createSharedWake：无共享槽走 ownWaker，有共享槽优先共享，清槽后回落 ownWaker", () => {
  const own = [];
  const shared = [];
  const makeWaker = (sink) => ({ wake: (message) => sink.push(message), flush: () => 0, clear: () => 0, pending: () => [], dispose: () => {} });
  const ownWaker = makeWaker(own);
  const sharedWaker = makeWaker(shared);
  const wake = createSharedWake(ownWaker);
  try {
    wake({ text: "a" });
    assert.deepEqual(own.map((m) => m.text), ["a"], "无共享槽回落自己的 waker");
    offerSharedWaker(sharedWaker);
    wake({ text: "b" });
    assert.deepEqual(shared.map((m) => m.text), ["b"], "共享槽优先");
    assert.equal(own.length, 1, "共享槽生效时不再写自己的队列");
  } finally {
    clearSharedWaker(sharedWaker);
    clearSharedWaker(ownWaker);
  }
  wake({ text: "c" });
  assert.deepEqual(own.map((m) => m.text), ["a", "c"], "清槽后回到自己的 waker");
});
