// 守卫装配缝（2026-12-08 拆分）：env 在 `createGuard` **调用时**读，不在模块顶层读 ——
// 否则一个进程里第二份守卫（不同 env / 不同 core 桩）会拿到第一次激活时冻住的口径。
import assert from "node:assert/strict";
import test from "node:test";
import * as core from "../core.mjs";
import { createGuard } from "../src/guard.mjs";

const HOOKS = ["agent_settled", "agent_start", "session_before_switch", "session_compact", "session_shutdown", "session_start"];

/** 只收钩子与命令的假宿主：本用例不跑 pi，也不该真扫盘。 */
function fakePi() {
  const registered = new Map();
  return { registered, on(event, handler) { registered.set(event, handler); } };
}

function withEnv(name, value, run) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return run();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

test("createGuard：env 在工厂里读，同一进程两份守卫各读各的", () => {
  const piA = fakePi();
  const piB = fakePi();
  const a = withEnv("PI_SESSION_INTEGRITY_BEAT_MS", "1000", () => createGuard(piA, { core }));
  const b = withEnv("PI_SESSION_INTEGRITY_BEAT_MS", "5000", () => createGuard(piB, { core }));

  assert.equal(a.config.beatMs, 1000);
  assert.equal(b.config.beatMs, 5000, "第二份守卫读的应是它创建时的 env（顶层读会冻在第一份的值上）");
  assert.notEqual(a.scan, b.scan, "状态机应是每份守卫各自的闭包");

  assert.deepEqual([...piA.registered.keys()].sort(), HOOKS);
  assert.deepEqual([...piB.registered.keys()].sort(), HOOKS);
  // 钩子只是登记：没开会话之前没有任何一次扫描/登记
  assert.equal(a.state().episode, null);
  assert.equal(a.state().amOwner, false);
  assert.equal(a.state().lastScanAt, 0);
});
