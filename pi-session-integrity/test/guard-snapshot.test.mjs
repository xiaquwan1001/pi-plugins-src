// 行为快照（2026-12-21 R5 拆分前补）：用可记录 core 桩锁住 createGuard 的
// 「钩子 → core 调用序列 / state() / 通知」三面，拆分内部子模块后逐项不变。
// 不跑真实 /proc 扫描，也不写真实状态根：全部由桩返回确定值。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGuard } from "../src/guard.mjs";

const HOOKS = ["agent_settled", "agent_start", "session_before_switch", "session_compact", "session_shutdown", "session_start"];

function fakePi() {
  const registered = new Map();
  return { registered, on(event, handler) { registered.set(event, handler); } };
}

function withEnv(overrides, run) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function makeSessionFile(root) {
  const file = path.join(root, "sessions", "proj", "snapshot.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: "sess-snap", timestamp: new Date().toISOString(), cwd: root };
  fs.writeFileSync(file, `${JSON.stringify(header)}\n`);
  return file;
}

function recordingCore(options = {}) {
  const calls = [];
  const pointer = { current: null };
  let nextToken = 0;
  let conflict = options.conflict ?? { risk: false, reasons: [], others: [] };
  let inspectResult = options.inspect ?? { missing: false, tailPartial: false, tailFresh: true };
  let repairResult = options.repair ?? { repaired: false };
  let staleClaim = options.staleClaim ?? null;

  const core = {
    calls,
    pointer,
    setConflict(next) {
      conflict = next;
    },
    setInspect(next) {
      inspectResult = next;
    },
    setRepair(next) {
      repairResult = next;
    },
    setStaleClaim(next) {
      staleClaim = next;
    },
    envValue: (key, fallback) => process.env[`PI_SESSION_INTEGRITY_${key}`] ?? fallback,
    enabled: () => true,
    cancelSwitchEnabled: () => true,
    ensureViewerPointer(file, info) {
      calls.push({ fn: "ensureViewerPointer", token: info?.token ? "<token>" : null, instance: info?.instance ?? null });
      if (options.viewerBlocked) return { ok: false, owner: options.viewerBlocked, reason: "owned-by-live-process" };
      const token = info?.token ?? `tok-${++nextToken}`;
      if (pointer.current && pointer.current.token !== token) {
        return { ok: false, owner: pointer.current, reason: "owned-by-live-process" };
      }
      const refreshed = Boolean(pointer.current);
      pointer.current = { token, pid: process.pid, mode: "viewer", updatedAt: new Date().toISOString() };
      return { ok: true, owner: pointer.current, refreshed };
    },
    tryClaimOwner(file, info) {
      calls.push({ fn: "tryClaimOwner", token: info?.token ? "<token>" : null, instance: info?.instance ?? null });
      if (options.claimBlocked) return { ok: false, owner: options.claimBlocked, reason: "owned-by-live-process" };
      const token = info?.token ?? `tok-${++nextToken}`;
      const wasViewer = pointer.current?.token === token && pointer.current?.mode === "viewer";
      pointer.current = { token, pid: process.pid, mode: "owner", updatedAt: new Date().toISOString() };
      return { ok: true, owner: pointer.current, adopted: false, upgraded: wasViewer };
    },
    refreshOwner(file, opts) {
      const ok = Boolean(pointer.current && opts?.token === pointer.current.token);
      calls.push({ fn: "refreshOwner", ok });
      return ok ? { ...pointer.current, updatedAt: new Date().toISOString() } : null;
    },
    readOwner: () => pointer.current,
    writeClaim(file, payload) {
      calls.push({ fn: "writeClaim", mode: payload.mode, instance: payload.instance, hasToken: Boolean(payload.token) });
      return { claim: { ...payload, file } };
    },
    clearClaim(file, opts) {
      calls.push({ fn: "clearClaim", hasToken: Boolean(opts?.token) });
      return true;
    },
    releaseOwner(file, opts) {
      const ok = Boolean(pointer.current && pointer.current.token === opts?.token);
      calls.push({ fn: "releaseOwner", ok });
      if (ok) pointer.current = null;
      return ok;
    },
    detectConflicts(file, opts) {
      calls.push({ fn: "detectConflicts", scanProc: Boolean(opts?.scanProc), legacyShadow: Boolean(opts?.legacyShadow) });
      return conflict;
    },
    checkpointConflict(file, detection) {
      calls.push({ fn: "checkpointConflict", others: detection.others.map((row) => row.pid) });
      return { path: "/tmp/conflict-snapshot.json" };
    },
    describeOthers(others) {
      return (others ?? []).map((row) => `pid ${row.pid}`).join("；");
    },
    inspect(file, opts) {
      calls.push({ fn: "inspect", maxScanBytes: opts?.maxScanBytes ?? null });
      return inspectResult;
    },
    repairTail() {
      calls.push({ fn: "repairTail" });
      return repairResult;
    },
    pruneStaleClaims(opts) {
      calls.push({ fn: "pruneStaleClaims", selfInstance: opts?.selfInstance ?? null });
      return { removed: 0 };
    },
    readClaim(file, opts) {
      calls.push({ fn: "readClaim", instance: opts?.instance ?? null });
      return staleClaim;
    },
    claimAlive: (claim) => Boolean(claim?.alive),
    claimPath: (file, opts) => path.join(os.tmpdir(), `snapshot-${opts?.instance ?? "default"}.claim`),
  };
  return core;
}

function stateSnapshot(state) {
  const { lastScanAt, ...rest } = state;
  return { ...rest, lastScanAt: lastScanAt > 0 ? "<set>" : 0 };
}

function ctxFor(file, notices) {
  return {
    sessionManager: { getSessionFile: () => file },
    ui: { notify: (message, level) => notices.push({ level, message }) },
  };
}

/** 通知里的动态心跳秒数归一（桩的 updatedAt 是「现在」，只可能是 0/1 秒漂移）。 */
function normalizeNotices(notices) {
  return notices.map((row) => ({
    level: row.level,
    message: row.message.replace(/心跳 \d+s 前/g, "心跳 <N>s 前"),
  }));
}

test("行为快照：session_start( viewer ) → agent_start(升级 owner ) → settled → shutdown", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-guard-snap-"));
  const file = makeSessionFile(root);
  const notices = [];
  const core = recordingCore();
  const pi = fakePi();

  withEnv({ PI_RUNTIME_QUIET: "1", PI_SESSION_INTEGRITY_INSTANCE: "inst-snap" }, () => {
    const guard = createGuard(pi, { core });
    assert.deepEqual([...pi.registered.keys()].sort(), HOOKS);
    assert.deepEqual(guard.config, { beatMs: 15000, scanMs: 60000, scanMb: 0, softStreak: 2 });

    const ctx = ctxFor(file, notices);
    pi.registered.get("session_start")({ reason: "startup" }, ctx);
    assert.deepEqual(core.calls, [
      { fn: "ensureViewerPointer", token: null, instance: "inst-snap" },
      { fn: "inspect", maxScanBytes: 0 },
      { fn: "refreshOwner", ok: true },
      { fn: "writeClaim", mode: "viewer", instance: "inst-snap", hasToken: true },
      { fn: "pruneStaleClaims", selfInstance: "inst-snap" },
      { fn: "detectConflicts", scanProc: true, legacyShadow: true },
    ]);
    assert.deepEqual(stateSnapshot(guard.state()), {
      amOwner: false,
      amViewer: true,
      instance: "inst-snap",
      lastRoleFollow: false,
      viewer: true,
      episode: null,
      checkpoint: null,
      writingAsFollower: false,
      inTurn: false,
      lastScanAt: "<set>",
    });

    core.calls.length = 0;
    pi.registered.get("agent_start")({}, ctx);
    assert.deepEqual(core.calls, [
      { fn: "tryClaimOwner", token: "<token>", instance: "inst-snap" },
      { fn: "refreshOwner", ok: true },
      { fn: "writeClaim", mode: "session", instance: "inst-snap", hasToken: true },
    ]);
    assert.deepEqual(stateSnapshot(guard.state()), {
      amOwner: true,
      amViewer: false,
      instance: "inst-snap",
      lastRoleFollow: false,
      viewer: false,
      episode: null,
      checkpoint: null,
      writingAsFollower: false,
      inTurn: true,
      lastScanAt: "<set>",
    });

    core.calls.length = 0;
    pi.registered.get("agent_settled")({}, ctx);
    assert.deepEqual(core.calls, [
      { fn: "refreshOwner", ok: true },
      { fn: "writeClaim", mode: "session", instance: "inst-snap", hasToken: true },
      { fn: "detectConflicts", scanProc: false, legacyShadow: true },
    ]);
    assert.equal(guard.state().inTurn, false);
    assert.equal(guard.state().amOwner, true);
    assert.deepEqual(normalizeNotices(notices), []);

    core.calls.length = 0;
    pi.registered.get("session_shutdown")({}, ctx);
    assert.deepEqual(core.calls, [
      { fn: "releaseOwner", ok: true },
      { fn: "clearClaim", hasToken: true },
    ]);
    assert.deepEqual(guard.state(), {
      amOwner: false,
      amViewer: false,
      instance: "inst-snap",
      lastRoleFollow: false,
      viewer: true,
      episode: null,
      checkpoint: null,
      writingAsFollower: false,
      inTurn: false,
      lastScanAt: guard.state().lastScanAt,
    });
  });
});

test("行为快照：follower 提示 + 修尾通知 + 冲突告警 + 拒绝切进被写会话", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-guard-snap-"));
  const file = makeSessionFile(root);
  const target = makeSessionFile(path.join(root, "other"));
  const notices = [];
  const heldBy = { pid: 4242, token: "other", mode: "owner", updatedAt: new Date().toISOString() };
  const conflict = {
    risk: true,
    reasons: ["claim"],
    others: [{ pid: 4242, instance: null, cmdline: "", ageMs: 1000, source: "claim" }],
  };
  const core = recordingCore({
    viewerBlocked: heldBy,
    claimBlocked: heldBy,
    inspect: { missing: false, tailPartial: true, tailFresh: false },
    repair: { repaired: true, removedBytes: 37, orphanPath: "/tmp/orphan-snapshot.bin" },
    conflict,
  });
  const pi = fakePi();

  withEnv({ PI_RUNTIME_QUIET: "1", PI_SESSION_INTEGRITY_INSTANCE: "inst-snap" }, () => {
    const guard = createGuard(pi, { core });
    const ctx = ctxFor(file, notices);

    pi.registered.get("session_start")({ reason: "startup" }, ctx);
    assert.deepEqual(core.calls, [
      { fn: "ensureViewerPointer", token: null, instance: "inst-snap" },
      { fn: "inspect", maxScanBytes: 0 },
      { fn: "tryClaimOwner", token: null, instance: "inst-snap" },
      { fn: "repairTail" },
      { fn: "writeClaim", mode: "viewer", instance: "inst-snap", hasToken: true },
      { fn: "pruneStaleClaims", selfInstance: "inst-snap" },
      { fn: "detectConflicts", scanProc: true, legacyShadow: true },
      { fn: "checkpointConflict", others: [4242] },
    ]);
    assert.equal(guard.state().lastRoleFollow, true);
    assert.equal(guard.state().amViewer, false);
    assert.equal(guard.state().viewer, true);
    assert.equal(guard.state().episode, "4242|claim");
    assert.equal(guard.state().checkpoint, "/tmp/conflict-snapshot.json");

    core.calls.length = 0;
    pi.registered.get("agent_start")({}, ctx);
    assert.deepEqual(core.calls, [
      { fn: "tryClaimOwner", token: null, instance: "inst-snap" },
      { fn: "writeClaim", mode: "session", instance: "inst-snap", hasToken: true },
    ]);
    assert.equal(guard.state().writingAsFollower, true);
    assert.equal(guard.state().inTurn, true);

    core.calls.length = 0;
    const switched = pi.registered.get("session_before_switch")({ targetSessionFile: target }, ctx);
    assert.deepEqual(switched, { cancel: true });
    assert.deepEqual(core.calls, [{ fn: "detectConflicts", scanProc: true, legacyShadow: true }]);

    assert.deepEqual(normalizeNotices(notices), [
      {
        level: "warning",
        message:
          "🛟 跟随者登记：这份会话的主人是指针 pid 4242（心跳 <N>s 前）。\n" +
          "本插件只登记、**不拦输入** —— 你在这里发的消息仍会写进同一个文件并与主人分叉。\n" +
          "把话交给主人（pi-mailbox / 只读跟随），或用 /session-integrity-fork 让位，才不会多出一条支。",
      },
      {
        level: "info",
        message:
          "🛟 会话尾行不完整（37 字节，通常是上次进程没写完）：已把孤儿字节存到 /tmp/orphan-snapshot.bin 并截到最后一个完整行。",
      },
      {
        level: "warning",
        message:
          "🛟 检测到「多进程同写」风险：pid 4242 也在用这份会话文件。\n" +
          "已留一个分歧点快照（/tmp/conflict-snapshot.json），不再复制任何历史。\n" +
          "要彻底避开双写，用 /session-integrity-fork 换到自己的新会话文件继续（当前文件留给对方）。",
      },
      {
        level: "warning",
        message:
          "🛟 拒绝切进这个会话：pid 4242 正在写它。\n" +
          "两个进程同时追加会把历史写成双叉。确认对方已经退出后再切，或临时用 PI_SESSION_INTEGRITY_CANCEL_SWITCH=off 关掉这道闸。",
      },
    ]);

    core.calls.length = 0;
    pi.registered.get("session_shutdown")({}, ctx);
    assert.deepEqual(core.calls, [{ fn: "clearClaim", hasToken: true }]);
  });
});
