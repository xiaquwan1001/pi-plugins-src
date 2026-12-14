// 0.5.0「一个会话一个写者」的 core 单测：主人指针 / follower 不算写者 / 自动接管（全部离线）
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CORE_API_VERSION,
  OWNER_VERSION,
  claimIsWriter,
  detectConflicts,
  electOwner,
  ownerAlive,
  ownerPath,
  ensureViewerPointer,
  procStartTime,
  readClaim,
  readOwner,
  readOwnerMode,
  refreshOwner,
  releaseOwner,
  tryClaimOwner,
  writeClaim,
} from "../core.mjs";

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-owner-"));

/** 最小合法会话文件（与 core.test.mjs 同口径，独立一份避免互相依赖）。 */
function makeSession({ entries = 2 } = {}) {
  const root = tmpRoot();
  const file = path.join(root, "sessions", "proj", "s.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [{ type: "session", version: 3, id: "sess-1", timestamp: new Date().toISOString(), cwd: root }];
  let parentId = null;
  for (let i = 0; i < entries; i += 1) {
    lines.push({ type: "message", id: `e${i}`, parentId, timestamp: new Date().toISOString(), message: { role: "user", content: `m${i}` } });
    parentId = `e${i}`;
  }
  fs.writeFileSync(file, lines.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return { root, file, agentDir: path.join(root, "agent") };
}

test("契约版本 3：主人指针是新增面（claim 语义不变）", async () => {
  // core.mjs 拆成 re-export 面（实现在 src/*.mjs）后，**文件文本不再代表导出面** ⇒ 改查模块命名空间。
  const mod = await import("../core.mjs");
  assert.equal(CORE_API_VERSION, 3);
  assert.equal(mod.CORE_API_VERSION, 3, "命名空间里的版本号也要是 3");
  for (const name of ["tryClaimOwner", "refreshOwner", "releaseOwner", "electOwner", "ownerAlive", "claimIsWriter"]) {
    assert.equal(typeof mod[name], "function", `应导出可调用的 ${name}`);
  }
});

test("claimIsWriter：follower 活着也不算写者", () => {
  const { agentDir, file } = makeSession();
  // 一进程一 claim 文件：换 pid 才是另一条登记（ppid 一定活着）
  const follower = writeClaim(file, { token: "f", pid: process.ppid, mode: "follower", agentDir }).claim;
  assert.equal(claimIsWriter(follower, { agentDir, selfPid: -1 }), false, "follower 不参与风险判定");
  const writer = writeClaim(file, { token: "o", pid: process.ppid, mode: "session", agentDir }).claim;
  assert.equal(claimIsWriter(writer, { agentDir, selfPid: -1 }), true);
});

test("follower 的 claim 不会让 detectConflicts 报风险，但会出现在 followers 里", () => {
  const { agentDir, file } = makeSession();
  // 另一个进程的 follower 登记（假装 pid 1 还活着：把 startTime 设成它真实的，或用本进程再排除自己）
  writeClaim(file, { token: "f", pid: process.ppid, mode: "follower", beatMs: 15_000, agentDir });
  const detection = detectConflicts(file, { agentDir, selfPid: process.pid, scanProc: false });
  assert.equal(detection.risk, false, `follower 不算硬信号：${detection.reasons.join(",")}`);
  assert.equal(detection.followers.length, 1);
  assert.equal(detection.owner, null);
});

test("指针：先到者拿指针，后来者只读到；自己刷心跳有效", () => {
  const { agentDir, file } = makeSession();
  const first = tryClaimOwner(file, { token: "a", cwd: "/w" }, { agentDir });
  assert.equal(first.ok, true);
  assert.equal(ownerAlive(readOwner(file, { agentDir }), { agentDir }), true);
  const second = tryClaimOwner(file, { token: "b" }, { agentDir });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "owned-by-live-process");
  assert.equal(second.owner.pid, process.pid);
  assert.equal(refreshOwner(file, { agentDir, token: "b" }), null, "别人的 token 不能刷");
  assert.ok(refreshOwner(file, { agentDir, token: "a" }));
  assert.equal(ownerPath(file, { agentDir }).endsWith(".owner.json"), true);
});

test("死主可接管：心跳过期后新进程直接拿指针（adopted=true）", () => {
  const { agentDir, file } = makeSession();
  const p = ownerPath(file, { agentDir });
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    `${JSON.stringify({
      v: 1,
      token: "dead",
      pid: process.pid,
      startTime: "0",
      sessionFile: file,
      cwd: "/w",
      mode: "owner",
      claimedAt: new Date(Date.now() - 600_000).toISOString(),
      updatedAt: new Date(Date.now() - 600_000).toISOString(),
    })}\n`,
  );
  assert.equal(ownerAlive(readOwner(file, { agentDir }), { agentDir, selfPid: -1 }), false, "心跳过期 = 死主");
  const takeover = tryClaimOwner(file, { token: "alive" }, { agentDir, selfPid: -1 });
  assert.equal(takeover.ok, true);
  assert.equal(takeover.adopted, true);
  assert.equal(readOwner(file, { agentDir }).token, "alive");
});

test("活 viewer 指针可被另一进程首写接管：mode 升 owner、换新 token（Q2 发送即接管）", () => {
  // 为什么必须可抢：A 只是打开看了一眼（viewer，没在写）；新来的写者若退成 follower 仍会写同一份 jsonl
  // ⇒ 两个进程同时追加（D2 要防的双写）。接管换 token ⇒ A 下一拍刷不上心跳，自己降成 follower。
  const { agentDir, file } = makeSession();
  const viewer = ensureViewerPointer(file, { pid: process.ppid, token: "viewer-a" }, { agentDir });
  assert.equal(viewer.ok, true);
  assert.equal(readOwnerMode(file, { agentDir }), "viewer");

  const taken = tryClaimOwner(file, { token: "writer-b" }, { agentDir });
  assert.equal(taken.ok, true);
  assert.equal(taken.tookOverViewer, true, "可审计：这次是接管活 viewer，不是接手死主");
  assert.equal(taken.adopted, true);
  assert.equal(readOwnerMode(file, { agentDir }), "owner", "接管后同一份指针就是 owner");
  assert.equal(readOwner(file, { agentDir }).token, "writer-b");
  assert.equal(readOwner(file, { agentDir }).pid, process.pid);
  assert.equal(refreshOwner(file, { agentDir, token: "viewer-a" }), null, "原 viewer 已不是持针者");
  assert.equal(tryClaimOwner(file, { token: "viewer-a", pid: process.ppid }, { agentDir }).ok, false, "它要写只能重新裁定");
});

test("阴性：活 owner 指针不可被接管（只能 follower，escape 语义不变）", () => {
  const { agentDir, file } = makeSession();
  assert.equal(tryClaimOwner(file, { pid: process.ppid, token: "owner-a" }, { agentDir }).ok, true);
  assert.equal(readOwnerMode(file, { agentDir }), "owner");

  const loser = tryClaimOwner(file, { token: "writer-b" }, { agentDir });
  assert.equal(loser.ok, false);
  assert.equal(loser.reason, "owned-by-live-process");
  assert.equal(readOwner(file, { agentDir }).token, "owner-a", "活写者的指针一个字节都不许动");
  assert.equal(readOwnerMode(file, { agentDir }), "owner");
});

test("指针版本不符 = 死主：旧版 `v` 不算主人，也不挡接管", () => {
  // `OWNER_VERSION` 只写不校验的后果：升级后旧指针被当成活主人，新进程永远拿不到指针（也不会报错）。
  const { agentDir, file } = makeSession();
  const p = ownerPath(file, { agentDir });
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const legacy = {
    v: OWNER_VERSION + 1,
    token: "from-the-future",
    pid: process.pid,
    startTime: procStartTime(process.pid),
    sessionFile: file,
    cwd: "/w",
    mode: "owner",
    claimedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(p, `${JSON.stringify(legacy)}\n`);

  assert.equal(readOwner(file, { agentDir }), null, "读侧不认的版本就等于没指针");
  assert.equal(ownerAlive(legacy, { agentDir, selfPid: -1 }), false, "版本不符 = 死主（pid 活着也不算）");
  assert.equal(refreshOwner(file, { agentDir, token: "from-the-future" }), null, "不能给不认识的指针续命");

  const takeover = tryClaimOwner(file, { token: "after-upgrade" }, { agentDir, selfPid: -1 });
  assert.equal(takeover.ok, true, "死主可接管");
  assert.equal(takeover.adopted, true);
  const now = readOwner(file, { agentDir });
  assert.equal(now.token, "after-upgrade");
  assert.equal(now.v, OWNER_VERSION, "接管后写回本版版本号");
});

test("claim 竞态耗尽（attempts 用完仍未建出指针）⇒ claim-race-retried-out，不动别人的指针", () => {
  // 分支存在的理由：三个回合都碰 EEXIST（每次都被更快的对手抢回）时不能假装成功，
  // 也不能把自己的想法当成主人 —— 返回读到的那个指针 + 一个可辨认的理由。用 `attempts: 0` 把
  // 「一次都没抢到」这条出口钉住（真抢三回合要靠时序，不稳定）。
  const { agentDir, file } = makeSession();
  const p = ownerPath(file, { agentDir });
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const winner = {
    v: OWNER_VERSION,
    token: "winner",
    pid: process.ppid,
    startTime: procStartTime(process.ppid),
    sessionFile: file,
    cwd: "/w",
    mode: "owner",
    claimedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(p, `${JSON.stringify(winner)}\n`);

  const res = tryClaimOwner(file, { token: "loser" }, { agentDir, attempts: 0 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "claim-race-retried-out");
  assert.equal(res.owner.token, "winner", "返回的是现场读到的那个指针");
  assert.equal(readOwner(file, { agentDir }).token, "winner", "抢输的一方不能动别人的指针");
});

test("electOwner：主人 / 写者 / follower 三路分得清（含自己）", () => {
  const { agentDir, file } = makeSession();
  tryClaimOwner(file, { token: "owner" }, { agentDir });
  writeClaim(file, { token: "w", pid: process.ppid, mode: "session", agentDir });
  writeClaim(file, { token: "f", pid: 1, mode: "follower", agentDir });
  const roles = electOwner(file, { agentDir, selfPid: -1 });
  assert.equal(roles.owner.token, "owner");
  assert.equal(roles.followers.length, 1);
  assert.equal(roles.writers.some((row) => row.claim.mode === "follower"), false);
});

test("releaseOwner 只删 token 对得上的那份；shutdown 让位后别人能拿", () => {
  const { agentDir, file } = makeSession();
  tryClaimOwner(file, { token: "mine" }, { agentDir });
  assert.equal(releaseOwner(file, { agentDir, token: "other" }), false);
  assert.equal(readOwner(file, { agentDir }).token, "mine");
  assert.equal(releaseOwner(file, { agentDir, token: "mine" }), true);
  assert.equal(readOwner(file, { agentDir }), null);
  assert.equal(tryClaimOwner(file, { token: "next" }, { agentDir }).ok, true);
});
