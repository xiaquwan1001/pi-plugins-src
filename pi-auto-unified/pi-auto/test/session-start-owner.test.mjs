// P1-4：session_start 等待件对齐单一 owner（pi-auto）+ 单一入口（reconcileWaitingUnits）。
// 判别性：同装 pi-auto+timer+bg 时每次 session_start 只应编排一次（旧双跑实现会每项调 2 次）。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  bgIndexPath,
  clearWaitingUnit,
  getWaitingUnit,
  hasSessionStartOwner,
  procStartTime,
  releaseSessionStartOwner,
  timersPath,
} from "pi-auto-core";
import registerTimer from "../../pi-auto-timer/extensions/pi-auto-timer.ts";
import registerBg from "../../pi-auto-bg/extensions/pi-auto-bg.ts";
import { createHost } from "./helpers.mjs";

function instrumentWaitingUnits(calls) {
  const timer = getWaitingUnit("timer");
  const bg = getWaitingUnit("bg");
  assert.ok(timer && bg, "timer/bg 单元已注册到共享槽");
  const wrap = (unit, name, label) => {
    const orig = unit[name];
    unit[name] = function (...args) {
      calls.push(label);
      return orig.apply(this, args);
    };
  };
  for (const name of ["adoptWaiting", "prune", "reconcile"]) wrap(timer, name, `timer.${name}`);
  for (const name of ["adoptWaiting", "prune", "refresh"]) wrap(bg, name, `bg.${name}`);
}

test("同装 pi-auto+timer+bg：session_start(reload) 每个等待件编排动作只调 1 次（旧双跑会调 2 次）", async () => {
  const h = createHost({ sessionId: "s1" });
  const calls = [];
  try {
    assert.equal(hasSessionStartOwner(), true, "pi-auto 初始化即 claim owner");
    instrumentWaitingUnits(calls);
    await h.boot({ reason: "reload" });
    for (const label of ["timer.prune", "timer.reconcile", "bg.prune", "bg.refresh"]) {
      assert.equal(calls.filter((c) => c === label).length, 1, `${label} 只应执行 1 次（实际 ${calls.filter((c) => c === label).length}）`);
    }
    assert.deepEqual(calls.filter((c) => c.endsWith("adoptWaiting")), [], "reload 不收养");
  } finally {
    await h.shutdown("reload");
    assert.equal(hasSessionStartOwner(), false, "shutdown release owner");
    h.cleanup();
  }
});

test("同装 pi-auto+timer+bg：session_start(fork) adopt 每单元只调 1 次（旧双跑会调 2 次）", async () => {
  const h = createHost({ sessionId: "s2", parentSession: "/tmp/s1.jsonl" });
  const calls = [];
  try {
    instrumentWaitingUnits(calls);
    await h.boot({ reason: "fork" });
    for (const label of ["timer.adoptWaiting", "bg.adoptWaiting", "timer.prune", "timer.reconcile", "bg.prune", "bg.refresh"]) {
      assert.equal(calls.filter((c) => c === label).length, 1, `${label} 只应执行 1 次（实际 ${calls.filter((c) => c === label).length}）`);
    }
  } finally {
    h.cleanup();
  }
});

/** 独立运行的最小假宿主：只注册指定扩展，不装 pi-auto（无 owner）。 */
function standaloneHost({ dir, sessionId, cwd, parentSession = null, register }) {
  const events = {};
  const sent = [];
  const api = {
    registerTool: () => undefined,
    registerCommand: () => undefined,
    on: (event, handler) => ((events[event] ??= []).push(handler), undefined),
    sendMessage: (message, opts) => { if (opts?.triggerTurn) sent.push(message.content); },
  };
  const ctx = {
    cwd,
    mode: "tui",
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => cwd,
      getSessionFile: () => join(dir, "s.jsonl"),
      getHeader: () => ({ type: "session", version: 3, id: sessionId, cwd, parentSession }),
    },
    ui: { setStatus: () => undefined, notify: () => undefined },
    isIdle: () => true,
    getContextUsage: () => ({ tokens: null, contextWindow: 200_000, percent: null }),
  };
  for (const registrar of Array.isArray(register) ? register : [register]) registrar(api);
  const emit = async (event, payload = {}) => {
    for (const handler of events[event] ?? []) await handler(payload, ctx);
  };
  return { emit, sent };
}

function standaloneCase(t, sessionId) {
  const dir = mkdtempSync(join(tmpdir(), "pi-auto-standalone-"));
  const stateRoot = join(dir, "state", "auto");
  const saved = {
    PI_AUTO_AGENT_STATE: process.env.PI_AUTO_AGENT_STATE,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
  };
  delete process.env.PI_SUBAGENT_CHILD;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_AUTO_AGENT_STATE = stateRoot;
  releaseSessionStartOwner();
  clearWaitingUnit("timer");
  clearWaitingUnit("bg");
  t.after(() => {
    releaseSessionStartOwner();
    clearWaitingUnit("timer");
    clearWaitingUnit("bg");
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir: stateRoot, cwd: join(dir, "proj"), sessionId };
}

function auditKinds(stateRoot) {
  try {
    return readFileSync(join(stateRoot, "audit.log"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line).kind);
  } catch {
    return [];
  }
}

test("独立 pi-auto-timer（无 owner）：session_start 仍走同一 reconcileWaitingUnits 完成收养/清理/对齐", async (t) => {
  const { dir, cwd, sessionId } = standaloneCase(t, "s2");
  assert.equal(hasSessionStartOwner(), false, "未装 pi-auto ⇒ 无 owner");
  mkdirSync(dirname(timersPath(process.pid)), { recursive: true });
  writeFileSync(
    timersPath(process.pid),
    JSON.stringify({
      v: 2,
      pid: process.pid,
      procStart: procStartTime() ?? null,
      entries: [
        {
          id: "tm-old",
          dueAt: Date.now() + 3_600_000,
          note: "old",
          createdAt: new Date().toISOString(),
          source: "agent",
          cwd,
          sessionId: "old-session",
          origin: "session",
        },
      ],
    }),
  );
  writeFileSync(timersPath(999_999), JSON.stringify({ v: 2, pid: 999_999, procStart: "x", entries: [] }));

  const host = standaloneHost({ dir, sessionId, cwd, register: registerTimer });
  await host.emit("session_start", { reason: "fork" });

  const disk = JSON.parse(readFileSync(timersPath(process.pid), "utf8"));
  assert.equal(disk.entries[0].sessionId, "s2", "独立 timer 的 fork 收养仍生效");
  const kinds = auditKinds(dir);
  assert.ok(kinds.includes("timer-adopted"), `审计应有 timer-adopted（实际 ${kinds.join(",")}）`);
  assert.ok(kinds.includes("timer-prune"), `审计应有 timer-prune（实际 ${kinds.join(",")}）`);
  assert.ok(kinds.includes("wait-adopted"), `统一入口审计应有 wait-adopted（实际 ${kinds.join(",")}）`);
  await host.emit("session_shutdown", { reason: "reload" });
});

test("同装 pi-auto-timer + pi-auto-bg（无 owner）：一次 session_start 只编排一次，新 event 再执行一次", async (t) => {
  const { dir, cwd, sessionId } = standaloneCase(t, "s2");
  assert.equal(hasSessionStartOwner(), false, "未装 pi-auto ⇒ 无 owner");
  const host = standaloneHost({ dir, sessionId, cwd, register: [registerTimer, registerBg] });
  const calls = [];
  instrumentWaitingUnits(calls);
  const expectOnce = (phase) => {
    for (const label of ["timer.prune", "timer.reconcile", "bg.prune", "bg.refresh"]) {
      const count = calls.filter((c) => c === label).length;
      assert.equal(count, 1, `${label} ${phase}只应执行 1 次（实际 ${count}）`);
    }
  };
  await host.emit("session_start", { reason: "reload" });
  expectOnce("同一 event（首次）");
  calls.length = 0;
  await host.emit("session_start", { reason: "reload" });
  expectOnce("新 event ");
  await host.emit("session_shutdown", { reason: "reload" });
});

test("独立 pi-auto-bg（无 owner）：session_start 仍走同一 reconcileWaitingUnits 完成收养/清理/对齐", async (t) => {
  const { dir, cwd, sessionId } = standaloneCase(t, "s2");
  assert.equal(hasSessionStartOwner(), false, "未装 pi-auto ⇒ 无 owner");
  const jobDir = join(dir, "bg", "bg-old");
  mkdirSync(jobDir, { recursive: true });
  writeFileSync(join(jobDir, "out.log"), "running");
  mkdirSync(dirname(bgIndexPath(process.pid)), { recursive: true });
  writeFileSync(
    bgIndexPath(process.pid),
    JSON.stringify({
      v: 2,
      pid: process.pid,
      procStart: procStartTime() ?? null,
      entries: [
        {
          id: "bg-old",
          pid: process.pid,
          command: "sleep 1",
          cwd,
          log: join(jobDir, "out.log"),
          rcFile: join(jobDir, "rc"),
          startedAt: new Date().toISOString(),
          timeoutMs: 3_600_000,
          deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
          sessionId: "old-bg-session",
          origin: "session",
        },
      ],
    }),
  );

  const host = standaloneHost({ dir, sessionId, cwd, register: registerBg });
  await host.emit("session_start", { reason: "fork" });

  const disk = JSON.parse(readFileSync(bgIndexPath(process.pid), "utf8"));
  assert.equal(disk.entries[0].sessionId, "s2", "独立 bg 的 fork 收养仍生效");
  const kinds = auditKinds(dir);
  assert.ok(kinds.includes("bg-adopted"), `审计应有 bg-adopted（实际 ${kinds.join(",")}）`);
  assert.ok(kinds.includes("wait-adopted"), `统一入口审计应有 wait-adopted（实际 ${kinds.join(",")}）`);
  await host.emit("session_shutdown", { reason: "reload" });
});
