// P1-4：session_start 等待件对齐单一入口 reconcileWaitingUnits 与 owner 标记（调用序列 + 审计顺序）。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  claimSessionStartOwner,
  clearWaitingUnit,
  hasSessionStartOwner,
  reconcileWaitingUnits,
  registerWaitingUnit,
  releaseSessionStartOwner,
} from "../index.mjs";

function caseRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-core-reconcile-"));
  const saved = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  t.after(() => {
    clearWaitingUnit("timer");
    clearWaitingUnit("bg");
    releaseSessionStartOwner();
    if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = saved;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function auditRecords(root) {
  const file = join(root, "audit.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function fakeUnits(calls, { timers = 0, jobs = 0, timerPruned = 0, bgPruned = { jobs: 0, dirs: 0 } } = {}) {
  registerWaitingUnit("timer", {
    adoptWaiting(by) {
      calls.push(`timer.adoptWaiting:${by}`);
      return timers;
    },
    prune() {
      calls.push("timer.prune");
      return timerPruned;
    },
    reconcile() {
      calls.push("timer.reconcile");
    },
  });
  registerWaitingUnit("bg", {
    adoptWaiting(by) {
      calls.push(`bg.adoptWaiting:${by}`);
      return jobs;
    },
    prune() {
      calls.push("bg.prune");
      return bgPruned;
    },
    refresh() {
      calls.push("bg.refresh");
    },
  });
}

test("reconcileWaitingUnits：adopt 策略按 adopt(timer→bg) → prune/audit → reconcile/refresh 顺序编排，审计顺序与字段固定", (t) => {
  const root = caseRoot(t);
  const calls = [];
  fakeUnits(calls, { timers: 2, jobs: 1, timerPruned: 3, bgPruned: { jobs: 4, dirs: 5 } });

  const result = reconcileWaitingUnits({ reason: "fork", policy: "adopt", cwd: "/tmp/p" });
  assert.deepEqual(result, { adoptedTimers: 2, adoptedJobs: 1, timerPruned: 3, bgPruned: { jobs: 4, dirs: 5 } });
  assert.deepEqual(calls, [
    "timer.adoptWaiting:fork",
    "bg.adoptWaiting:fork",
    "timer.prune",
    "timer.reconcile",
    "bg.prune",
    "bg.refresh",
  ]);

  const records = auditRecords(root);
  assert.deepEqual(records.map((r) => r.kind), ["wait-adopted", "timer-prune", "bg-prune"]);
  for (const record of records) delete record.ts;
  assert.deepEqual(records, [
    { kind: "wait-adopted", by: "fork", timers: 2, jobs: 1, cwd: "/tmp/p" },
    { kind: "timer-prune", removed: 3, cwd: "/tmp/p" },
    { kind: "bg-prune", jobs: 4, dirs: 5, cwd: "/tmp/p" },
  ]);
  assert.deepEqual(Object.keys(records[0]), ["kind", "by", "timers", "jobs", "cwd"], "wait-adopted 字段顺序逐字保持");
});

test("reconcileWaitingUnits：非 adopt 不收养；0 条不落审计；reconcile/refresh 仍执行", (t) => {
  const root = caseRoot(t);
  const calls = [];
  fakeUnits(calls);

  const result = reconcileWaitingUnits({ reason: "reload", policy: "own", cwd: "/tmp/p" });
  assert.deepEqual(result, { adoptedTimers: 0, adoptedJobs: 0, timerPruned: 0, bgPruned: { jobs: 0, dirs: 0 } });
  assert.deepEqual(calls, ["timer.prune", "timer.reconcile", "bg.prune", "bg.refresh"]);
  assert.deepEqual(auditRecords(root), [], "0 条收养/清理不写审计");
});

test("reconcileWaitingUnits：once 按 event 对象去重并返回缓存结果，新 event 仍执行，缺省不去重", (t) => {
  caseRoot(t);
  const calls = [];
  fakeUnits(calls, { timerPruned: 1 });
  const event = { reason: "reload" };
  const first = reconcileWaitingUnits({ reason: "reload", policy: "own", cwd: "/tmp/p", once: event });
  const second = reconcileWaitingUnits({ reason: "reload", policy: "own", cwd: "/tmp/p", once: event });
  assert.deepEqual(second, first, "同一 event 重复调用返回上次结果");
  assert.deepEqual(calls, ["timer.prune", "timer.reconcile", "bg.prune", "bg.refresh"], "同一 event 只编排一次");

  reconcileWaitingUnits({ reason: "reload", policy: "own", cwd: "/tmp/p", once: { reason: "reload" } });
  assert.equal(calls.length, 8, "新 event 对象应再编排一次（不是永久锁死）");

  reconcileWaitingUnits({ reason: "reload", policy: "own", cwd: "/tmp/p" });
  assert.equal(calls.length, 12, "once 缺省不去重");
});

test("reconcileWaitingUnits：未装 timer/bg（unit 缺失）安全跳过，不写审计", (t) => {
  const root = caseRoot(t);
  clearWaitingUnit("timer");
  clearWaitingUnit("bg");
  const result = reconcileWaitingUnits({ reason: "fork", policy: "adopt", cwd: "/tmp/p" });
  assert.deepEqual(result, { adoptedTimers: 0, adoptedJobs: 0, timerPruned: 0, bgPruned: { jobs: 0, dirs: 0 } });
  assert.deepEqual(auditRecords(root), []);
});

test("session_start owner 标记：claim/has/release 按 token 校验，不误清新实例的 claim", () => {
  const first = { package: "pi-auto", id: 1 };
  const second = { package: "pi-auto", id: 2 };
  try {
    releaseSessionStartOwner();
    assert.equal(hasSessionStartOwner(), false);
    assert.equal(claimSessionStartOwner(first), true);
    assert.equal(hasSessionStartOwner(), true);
    claimSessionStartOwner(second);
    releaseSessionStartOwner(first);
    assert.equal(hasSessionStartOwner(), true, "旧实例 release 不得清掉新实例的 claim");
    releaseSessionStartOwner(second);
    assert.equal(hasSessionStartOwner(), false);
    claimSessionStartOwner(first);
    releaseSessionStartOwner();
    assert.equal(hasSessionStartOwner(), false, "不传 token 强制清");
  } finally {
    releaseSessionStartOwner();
  }
});
