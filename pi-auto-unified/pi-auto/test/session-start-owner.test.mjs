import assert from "node:assert/strict";
import test from "node:test";
import { createHost } from "./helpers.mjs";

function instrumentWaitingUnits(calls, { timer, bg }) {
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

test("单入口：session_start(reload) 每个等待件编排动作只调 1 次（旧双跑会调 2 次）", async () => {
  const h = createHost({ sessionId: "s1" });
  const calls = [];
  try {
    instrumentWaitingUnits(calls, h.units);
    await h.boot({ reason: "reload" });
    for (const label of ["timer.prune", "timer.reconcile", "bg.prune", "bg.refresh"]) {
      assert.equal(calls.filter((c) => c === label).length, 1, `${label} 只应执行 1 次（实际 ${calls.filter((c) => c === label).length}）`);
    }
    assert.deepEqual(calls.filter((c) => c.endsWith("adoptWaiting")), [], "reload 不收养");
  } finally {
    await h.shutdown("reload");
    h.cleanup();
  }
});

test("单入口：session_start(fork) adopt 每单元只调 1 次（旧双跑会调 2 次）", async () => {
  const h = createHost({ sessionId: "s2", parentSession: "/tmp/s1.jsonl" });
  const calls = [];
  try {
    instrumentWaitingUnits(calls, h.units);
    await h.boot({ reason: "fork" });
    for (const label of ["timer.adoptWaiting", "bg.adoptWaiting", "timer.prune", "timer.reconcile", "bg.prune", "bg.refresh"]) {
      assert.equal(calls.filter((c) => c === label).length, 1, `${label} 只应执行 1 次（实际 ${calls.filter((c) => c === label).length}）`);
    }
  } finally {
    h.cleanup();
  }
});

test("v9 stands down per legacy unit without overwriting the v8 slot", async (t) => {
  const key = Symbol.for("pi.auto.runtime.v1");
  assert.equal(globalThis[key], undefined);
  const slot = { units: { timer: {} } };
  globalThis[key] = slot;
  t.after(() => { delete globalThis[key]; });
  const h = createHost();
  t.after(() => h.cleanup());
  await h.boot();
  assert.equal(h.tools.auto_timer, undefined);
  assert.equal(h.commands.timer, undefined);
  assert.ok(h.tools.auto_bg && h.tools.auto_switch);
  assert.match(h.audit(), /legacy-unit-loaded/);
  assert.equal(globalThis[key], slot);
});
