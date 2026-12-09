// 守卫装配缝（2026-12-08 拆分）：env 在 `createGuard` **调用时**读，不在模块顶层读 ——
// 否则一个进程里第二份守卫（不同 env / 不同 core 桩）会拿到第一次激活时冻住的口径。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

// ---- P1-7：丢了主人指针但本轮仍在写时，claim 不许再自报 follower
test("丢主瞬间：本轮在跑 ⇒ mode 仍是写者（session）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-guard-"));
  const agentDir = path.join(root, "agent");
  const file = path.join(root, "sessions", "proj", "s.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: new Date().toISOString(), cwd: root })}\n`,
  );
  const ctx = { sessionManager: { getSessionFile: () => file }, ui: { notify() {} } };

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    const pi = fakePi();
    const guard = createGuard(pi, { core });
    pi.registered.get("session_start")({ reason: "startup" }, ctx);
    pi.registered.get("agent_start")({}, ctx);
    assert.equal(guard.state().amOwner, true, "开会话时抢到了主人指针");
    assert.equal(guard.state().inTurn, true, "回合进行中要能从 state() 看到");

    // 模拟「心跳过期被别人接手」：磁盘上的主人换成另一个**活** pid + 过期心跳（pid 活，指针已判死）
    const mine = core.readOwner(file);
    const taken = {
      ...mine,
      token: "other-owner",
      pid: process.ppid,
      startTime: core.procStartTime(process.ppid),
      updatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    };
    fs.writeFileSync(core.ownerPath(file), `${JSON.stringify(taken, null, 2)}\n`);
    assert.equal(core.pidAlive(taken.pid, taken.startTime), true, "前提：新主人 pid 还活着");
    assert.equal(core.ownerAlive(taken), false, "前提：心跳过期 ⇒ 指针判死");

    guard.scan(ctx, "test"); // 下一拍：refreshOwner 返 null

    assert.equal(guard.state().amOwner, false, "refreshOwner 失败后不再是主人");
    assert.equal(core.readClaim(file)?.mode, "session", "还在写这份文件，claim 必须是写者而不是 follower");
  });
});

test("丢主瞬间：空闲（没在跑回合）⇒ mode 仍是 follower（阴性方向）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-guard-"));
  const agentDir = path.join(root, "agent");
  const file = path.join(root, "sessions", "proj", "s.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: new Date().toISOString(), cwd: root })}\n`,
  );
  const ctx = { sessionManager: { getSessionFile: () => file }, ui: { notify() {} } };

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    const pi = fakePi();
    const guard = createGuard(pi, { core });
    pi.registered.get("session_start")({ reason: "startup" }, ctx);
    const mine = core.readOwner(file);
    fs.writeFileSync(
      core.ownerPath(file),
      `${JSON.stringify(
        { ...mine, token: "other-owner", pid: process.ppid, startTime: core.procStartTime(process.ppid), updatedAt: new Date(Date.now() - 10 * 60_000).toISOString() },
        null,
        2,
      )}\n`,
    );

    guard.scan(ctx, "test");

    assert.equal(guard.state().inTurn, false, "会话开着但没跑回合");
    assert.equal(core.readClaim(file)?.mode, "follower", "空闲丢主仍是跟随者（别把 follower 全变成 session）");
  });
});
