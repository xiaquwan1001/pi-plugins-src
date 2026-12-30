import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  attachWaitingUnit, claimSessionStartOwner, getSharedWaker, getWaitingUnit,
  planAdoptWaiting, reconcileWaitingUnits, releaseSessionStartOwner,
} from "../index.mjs";

function isolate(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-waiting-unit-"));
  const previous = process.env.PI_AUTO_AGENT_STATE;
  process.env.PI_AUTO_AGENT_STATE = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_AUTO_AGENT_STATE;
    else process.env.PI_AUTO_AGENT_STATE = previous;
    rmSync(root, { recursive: true, force: true });
  });
}

const ctx = (sessionId) => ({ cwd: "/proj", sessionManager: { getSessionId: () => sessionId } });

function attach(kind, sent = []) {
  const hooks = attachWaitingUnit({
    kind,
    send: (text, options) => sent.push({ kind, text, ...options }),
    createUnit: (wake, onChange, selfScope, receiving) => ({
      wake, selfScope, receiving,
      entries: [{ id: kind, sessionId: "parent" }],
      adopted: [],
      disposed: [],
      adoptWaiting() {
        this.adopted.push(selfScope().sessionId);
        const plan = planAdoptWaiting(this.entries, selfScope().sessionId);
        this.entries = plan.entries;
        return plan.ids.length;
      },
      dispose(...args) { this.disposed.push(args); },
    }),
  });
  return { ...hooks, unit: getWaitingUnit(kind), waker: getSharedWaker() };
}

for (const order of [["timer", "bg"], ["bg", "timer"]]) {
  test(`无 owner，${order.join(" → ")}：首次对齐前两类都有新 scope；同事件仅收养一次`, (t) => {
    isolate(t);
    const pair = order.map(kind => attach(kind));
    const first = { reason: "fork" };
    const second = { reason: "fork" };
    try {
      for (const hook of pair) hook.start(first, ctx("child"));
      for (const { unit } of pair) {
        assert.deepEqual(unit.adopted, ["child"]);
        assert.equal(unit.entries[0].sessionId, "child");
      }
      for (const hook of pair) hook.start(second, ctx("next"));
      pair[1].start(first, ctx("child")); // 迟到的重复通知不能把新 scope 回滚。
      for (const { unit } of pair) {
        assert.deepEqual(unit.adopted, ["child", "next"]);
        assert.equal(unit.selfScope().sessionId, "next");
      }
    } finally {
      for (const hook of pair) hook.shutdown({ reason: "reload" });
    }
  });
}

for (const kind of ["bg", "timer"]) {
  test(`旧入口先对齐后，${kind} 仍初始化本实例 scope，迟到重复事件不能回滚`, (t) => {
    isolate(t);
    const current = attach(kind);
    let pruned = 0;
    current.unit.prune = () => { pruned++; };
    const first = { reason: "startup" };
    const second = { reason: "reload" };
    try {
      // 旧入口只初始化自己的 scope，然后用同一事件对齐两类单元。
      for (const [event, id] of [[first, "child"], [second, "next"]]) {
        reconcileWaitingUnits({ reason: event.reason, once: event });
        current.start(event, ctx(id));
        assert.equal(current.unit.selfScope().sessionId, id);
      }
      current.start(first, { ...ctx("stale"), get cwd() { throw new Error("stale ctx"); } });
      assert.equal(current.unit.selfScope().sessionId, "next");
      assert.equal(pruned, 2, "只补归属，不重复编排");
    } finally {
      current.shutdown({ reason: "reload" });
    }
  });
}

test("owner 在场仍更新本地兜底，旧 ctx 不回滚，也不自行收养", (t) => {
  isolate(t);
  const owner = {};
  const timer = attach("timer");
  claimSessionStartOwner(owner);
  try {
    timer.start({ reason: "fork" }, ctx("child"));
    const scope = timer.unit.selfScope();
    assert.equal(scope.sessionId, "child");
    assert.ok(scope.startedAt);
    assert.equal(timer.unit.receiving(), true);
    timer.start({ reason: "fork" }, { get sessionManager() { throw new Error("stale"); } });
    assert.deepEqual(timer.unit.selfScope(), scope);
    assert.deepEqual(timer.unit.adopted, []);
  } finally {
    releaseSessionStartOwner(owner);
    timer.shutdown({ reason: "reload" });
  }
});

test("旧实例的启动和退出不干扰新实例；Timer 接收原因，BG 无参释放", (t) => {
  isolate(t);
  const old = attach("timer");
  const bg = attach("bg");
  const timer = attach("timer");
  const reload = { reason: "reload" };
  try {
    timer.start(reload, ctx("current"));
    old.start({ reason: "fork" }, ctx("stale"));
    timer.unit.wake({ text: "pending" });
    old.shutdown(reload);
    assert.deepEqual(old.unit.disposed, [[reload]]);
    assert.deepEqual(timer.unit.disposed, []);
    assert.equal(getWaitingUnit("timer"), timer.unit);
    assert.equal(getWaitingUnit("bg"), bg.unit);
    assert.equal(getSharedWaker(), timer.waker);
    assert.equal(timer.waker.pending().length, 1);
    assert.equal(timer.unit.selfScope().sessionId, "current");
    assert.equal(bg.unit.selfScope().sessionId, "current");
  } finally {
    bg.shutdown(reload);
    timer.shutdown(reload);
  }
  assert.deepEqual(bg.unit.disposed, [[]]);
  assert.equal(timer.waker.pending().length, 0);
  assert.equal(getSharedWaker(), undefined);
});

test("两类消息合并走当前共享 waker，同一队列可按 cwd 清场", (t) => {
  isolate(t);
  const sent = [];
  const timer = attach("timer", sent);
  const bg = attach("bg", sent);
  try {
    for (const { unit } of [timer, bg]) unit.wake({ text: "discard", cwd: "/off" });
    timer.unit.wake({ kind: "timer", text: "alarm", cwd: "/other" });
    bg.unit.wake({ kind: "bg", text: "done", cwd: "/other", deliverAs: "followUp" });
    assert.equal(getSharedWaker().clear("/off"), 2);
    assert.equal(timer.waker.pending().length, 0);
    assert.equal(bg.waker.flush(), 2);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].kind, "bg");
    assert.equal(sent[0].deliverAs, "followUp");
    assert.match(sent[0].text, /alarm.*done/s);
    assert.doesNotMatch(sent[0].text, /discard/);
  } finally {
    timer.shutdown({ reason: "quit" });
    bg.shutdown({ reason: "quit" });
  }
});
