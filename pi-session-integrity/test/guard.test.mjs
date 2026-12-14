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

    // 模拟「被另一活进程接管」：磁盘上的主人换成另一个**活** pid + 新鲜心跳（指针活着，刷不上）
    const mine = core.readOwner(file);
    const taken = {
      ...mine,
      token: "other-owner",
      pid: process.ppid,
      startTime: core.procStartTime(process.ppid),
      mode: "owner",
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(core.ownerPath(file), `${JSON.stringify(taken, null, 2)}\n`);
    assert.equal(core.pidAlive(taken.pid, taken.startTime), true, "前提：新主人 pid 还活着");
    assert.equal(core.ownerAlive(taken), true, "前提：指针是活的 ⇒ 本进程要不回来");

    guard.scan(ctx, "test"); // 下一拍：refreshOwner 返 null

    assert.equal(guard.state().amOwner, false, "refreshOwner 失败后不再是主人");
    assert.equal(core.readClaim(file)?.mode, "session", "还在写这份文件，claim 必须是写者而不是 follower");
  });
});

test("丢主瞬间：空闲（没在跑回合）⇒ mode 是 viewer（0.6.0：没写就只是打开看）", () => {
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
    // 会话开着但没跑回合：指针是 viewer 态，不当写者（0.6.0 延迟升级）
    assert.equal(core.readOwnerMode(file), "viewer", "打开会话只建 viewer 指针");
    const mine = {
      v: 1,
      token: "other-owner",
      pid: process.ppid,
      startTime: core.procStartTime(process.ppid),
      sessionFile: file,
      mode: "owner",
      updatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    };
    fs.mkdirSync(path.dirname(core.ownerPath(file)), { recursive: true });
    fs.writeFileSync(core.ownerPath(file), `${JSON.stringify(mine, null, 2)}\n`);

    guard.scan(ctx, "test");

    assert.equal(guard.state().inTurn, false, "会话开着但没跑回合");
    assert.equal(guard.state().viewer, true, "既不是主人也没在写 ⇒ viewer");
    assert.equal(core.readClaim(file)?.mode, "viewer", "空闲未写就是 viewer，不是写者");
    assert.equal(core.claimIsWriter(core.readClaim(file), { selfPid: -1 }), false, "viewer 不算写者");
  });
});

// ---- reviewer finding 4：guard 级「另一活 pid 持针 + 心跳过期（stale 死主）⇒ 死亡主人可被重拿」无用例
test("stale 死主：另一活 pid 持针但心跳过期 ⇒ scan 一拍后 amOwner===true（死亡主人可被重拿）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-guard-"));
  const agentDir = path.join(root, "agent");
  const file = path.join(root, "sessions", "proj", "s.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: new Date().toISOString(), cwd: root })}\n`,
  );
  const ctx = { sessionManager: { getSessionFile: () => file }, ui: { notify() {} } };
  /** 另一活 pid（ppid 一定活着）留下的 owner 指针，心跳已过期 = 死主。 */
  const stalePointer = (token) => ({
    v: 1,
    token,
    pid: process.ppid,
    startTime: core.procStartTime(process.ppid),
    sessionFile: file,
    mode: "owner",
    updatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
  });

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    fs.mkdirSync(path.dirname(core.ownerPath(file)), { recursive: true });
    fs.writeFileSync(core.ownerPath(file), `${JSON.stringify(stalePointer("dead-a"))}\n`);
    assert.equal(core.pidAlive(process.ppid, core.procStartTime(process.ppid)), true, "前提：持针进程还活着");
    assert.equal(core.ownerAlive(core.readOwner(file), { selfPid: -1 }), false, "前提：心跳过期 = 死主");

    const pi = fakePi();
    const guard = createGuard(pi, { core });
    // ① 冷启动：打开会话时就把死主指针摘掉，不必等人工删文件（此刻仍是 viewer：打开 ≠ 写者）
    pi.registered.get("session_start")({ reason: "startup" }, ctx);
    assert.equal(core.readOwner(file)?.pid, process.pid, "死主指针被摘掉，指针归本进程");
    assert.equal(core.readOwnerMode(file), "viewer");
    assert.equal(core.readOwner(file)?.token === "dead-a", false);

    // ② 真要写 ⇒ 升 owner；随后指针被换成另一个 stale 死主指针（另一活 pid + 过期心跳）
    pi.registered.get("agent_start")({}, ctx);
    assert.equal(guard.state().amOwner, true);
    const myToken = core.readOwner(file)?.token;
    fs.writeFileSync(core.ownerPath(file), `${JSON.stringify(stalePointer("dead-b"))}\n`);

    guard.scan(ctx, "test"); // 一拍：refreshOwner 刷不上 ⇒ 按 owner 角色重裁 ⇒ 死主可拿回

    assert.equal(guard.state().amOwner, true, "死亡主人的指针可被重拿：一拍 scan 后仍是/回到 owner");
    assert.equal(core.readOwnerMode(file), "owner");
    assert.equal(core.readOwner(file)?.pid, process.pid);
    assert.equal(core.readOwner(file)?.token, myToken, "重拿沿用本进程的 token");
    assert.equal(core.readOwner(file)?.token === "dead-b", false);

    pi.registered.get("session_shutdown")({}, ctx);
  });
});
