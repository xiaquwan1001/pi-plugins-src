// 真双进程并发首写 e2e（0.6.0 遗留 2）：用**真子进程**（`node --input-type=module -e`）同时接管
// 同一份 viewer 指针，验证 `owners/<key>.lock/` 临界区把「read→write 假 CAS」的窗口收成 0：
// 每轮**恰好一个**子进程拿到 `mode:"owner"`，输家 `refreshOwner` 必须失败。
//
// 为什么必须真子进程：`process.ppid` 扮演「另一个进程」只能验状态机，验不了「同时」——
// 同一进程内的顺序调用永远不会暴露 read→write 的竞态。这里两个子进程按绝对时间戳自旋对齐后同时动手。
//
// 另外两条锁自身的行为：活持有者占锁 ⇒ 2 s 超时退 follower（不阻塞心跳）；残留锁（死 pid /
// 锁龄超 5 s）⇒ 强夺并往 `owners/lock-steals.log` 记审计。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import * as core from "../core.mjs";

const CORE_URL = pathToFileURL(path.resolve(import.meta.dirname, "../core.mjs")).href;
const ROUNDS = 20;

/** 一份完整（尾行不残缺）的会话文件：本用例不跑 pi，只关心指针仲裁。 */
function makeSession(root, name) {
  const file = path.join(root, "sessions", "proj", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: `sess-${name}`, timestamp: new Date().toISOString(), cwd: root };
  const message = { type: "message", id: "e0", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } };
  fs.writeFileSync(file, [header, message].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return file;
}

/** 子进程脚本：自旋到 `startAt` 后调 `tryClaimOwner` / `refreshOwner`，把结果 JSON 打到 stdout。 */
const CHILD_CODE = `
import { tryClaimOwner, refreshOwner } from ${JSON.stringify(CORE_URL)};
const job = JSON.parse(process.env.PI_SI_JOB);
while (Date.now() < Number(job.startAt)) {}
const claim = tryClaimOwner(job.file, { token: job.token, cwd: "/w" }, { agentDir: job.agentDir });
const refreshed = refreshOwner(job.file, { agentDir: job.agentDir, token: job.token });
// 赢家要多活一会儿：否则它一退出，输家下一拍读到的就是「死主」指针，按设计可以接手（那是正确行为，
// 但会让本轮出现「两家都 ok」）。这里模拟真 pi：持针者在线期间，另一个进程必须被挡住。
while (Date.now() < Number(job.holdUntil)) {}
process.stdout.write(JSON.stringify({
  pid: process.pid,
  token: job.token,
  ok: claim.ok,
  mode: claim.owner?.mode ?? null,
  reason: claim.reason ?? null,
  tookOverViewer: Boolean(claim.tookOverViewer),
  refreshed: Boolean(refreshed),
}));
`;

function runChild(job) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD_CODE], {
      env: { ...process.env, PI_SI_JOB: JSON.stringify(job) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`子进程退出码 ${code}：${err}`));
        return;
      }
      try {
        resolve(JSON.parse(out));
      } catch (error) {
        reject(new Error(`子进程输出不是 JSON（${error.message}）：${out}`));
      }
    });
  });
}

test("真双进程同时首写 20 轮：每轮恰好一家 owner，输家 refreshOwner 失败", { timeout: 60_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-takeover-"));
  const agentDir = path.join(root, "agent");
  const winsByPid = new Map();

  for (let round = 0; round < ROUNDS; round += 1) {
    const file = makeSession(root, `round-${round}.jsonl`);
    // 现场：父进程（一定活着）先以 viewer 指针占位 —— 两个子进程都要来「首写接管」
    const viewer = core.ensureViewerPointer(file, { pid: process.pid, token: `viewer-${round}` }, { agentDir });
    assert.equal(viewer.ok, true, `第 ${round} 轮 viewer 占位失败：${viewer.reason}`);

    // 绝对时间戳对齐：两个子进程都自旋到同一毫秒再动手（都是新进程，各自 ~50-100ms 启动）
    const startAt = Date.now() + 250;
    const jobs = [0, 1].map((slot) => ({
      agentDir,
      file,
      token: `writer-${round}-${slot}`,
      startAt,
      holdUntil: startAt + 400,
    }));
    const results = await Promise.all(jobs.map(runChild));

    const winners = results.filter((row) => row.ok);
    assert.equal(winners.length, 1, `第 ${round} 轮必须恰好一家拿到写权：${JSON.stringify(results)}`);
    const [winner] = winners;
    const loser = results.find((row) => !row.ok);

    assert.equal(winner.mode, "owner", `第 ${round} 轮赢家必须是 mode:"owner"`);
    assert.equal(winner.tookOverViewer, true, `第 ${round} 轮赢家是接管活 viewer（发送即接管）`);
    assert.equal(winner.refreshed, true, `第 ${round} 轮赢家的心跳必须刷得上`);
    assert.equal(loser.reason, "owned-by-live-process", `第 ${round} 轮输家被活 owner 挡住：${loser.reason}`);
    assert.equal(loser.refreshed, false, `第 ${round} 轮输家 refreshOwner 必须失败（token 已不是自己的）`);

    const pointer = core.readOwner(file, { agentDir });
    assert.equal(pointer?.mode, "owner", `第 ${round} 轮最终指针是 owner`);
    assert.equal(pointer.pid, winner.pid, `第 ${round} 轮最终指针 pid = 赢家 pid（只有一个写者）`);
    assert.equal(pointer.token, winner.token, `第 ${round} 轮最终指针 token = 赢家 token`);
    assert.notEqual(pointer.pid, loser.pid, `第 ${round} 轮输家没有留下指针`);
    assert.equal(fs.existsSync(path.join(core.ownersDir({ agentDir }), `${core.sessionKey(file)}.lock`)), false, `第 ${round} 轮锁必须释放`);

    winsByPid.set(winner.pid, (winsByPid.get(winner.pid) ?? 0) + 1);
  }

  assert.equal(winsByPid.size, ROUNDS, "每轮一个独立子进程：20 轮应出现 20 个不同赢家 pid");
});

test("锁被活持有者占住 ⇒ 等满 2 s 超时退 follower（owner-lock-busy），不写指针", { timeout: 10_000 }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-busy-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root, "s.jsonl");
  const lockDir = path.join(core.ownersDir({ agentDir }), `${core.sessionKey(file)}.lock`);
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(
    path.join(lockDir, "holder.json"),
    JSON.stringify({ pid: process.pid, startTime: core.procStartTime(process.pid), at: new Date().toISOString() }),
  );

  const startedAt = Date.now();
  const res = core.tryClaimOwner(file, { token: "late-writer" }, { agentDir });
  const elapsed = Date.now() - startedAt;

  assert.equal(res.ok, false);
  assert.equal(res.reason, "owner-lock-busy", "等锁超时 = 退 follower 的信号，不是抢到/被活主挡住");
  assert.ok(elapsed >= 1900 && elapsed < 5000, `应约 2 s 放弃（实测 ${elapsed}ms）`);
  assert.equal(fs.existsSync(core.ownerPath(file)), false, "锁内一步都没写：指针仍不存在");
});

test("残留锁：死 pid 立即强夺、锁龄超 5 s 的活持有者也强夺，各记一条审计", { timeout: 10_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-stale-"));
  const agentDir = path.join(root, "agent");
  const auditLog = path.join(core.ownersDir({ agentDir }), "lock-steals.log");

  // 1) 死 pid：先起一个子进程并等它退出，拿一个确定已死的 pid 当残骸持有者
  const dead = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    child.on("close", () => resolve(child.pid));
  });
  const fileDead = makeSession(root, "dead.jsonl");
  const lockDead = path.join(core.ownersDir({ agentDir }), `${core.sessionKey(fileDead)}.lock`);
  fs.mkdirSync(lockDead, { recursive: true });
  fs.writeFileSync(path.join(lockDead, "holder.json"), JSON.stringify({ pid: dead, startTime: undefined, at: new Date().toISOString() }));

  const viaDead = core.ensureViewerPointer(fileDead, { token: "after-dead" }, { agentDir });
  assert.equal(viaDead.ok, true, `死 pid 的残留锁应被立即强夺：${viaDead.reason}`);
  assert.equal(core.readOwner(fileDead, { agentDir })?.token, "after-dead");
  assert.equal(fs.existsSync(lockDead), false, "强夺后锁目录已换成新持有者并随释放删除");

  // 2) 活 pid 但锁龄超 5 s（进程被挂起/在锁内崩溃的现场）：同样强夺
  const fileOld = makeSession(root, "old.jsonl");
  const lockOld = path.join(core.ownersDir({ agentDir }), `${core.sessionKey(fileOld)}.lock`);
  fs.mkdirSync(lockOld, { recursive: true });
  fs.writeFileSync(
    path.join(lockOld, "holder.json"),
    JSON.stringify({ pid: process.pid, startTime: core.procStartTime(process.pid), at: new Date().toISOString() }),
  );
  const old = new Date(Date.now() - 30_000);
  fs.utimesSync(lockOld, old, old);

  const viaAge = core.ensureViewerPointer(fileOld, { token: "after-age" }, { agentDir });
  assert.equal(viaAge.ok, true, `锁龄超 5 s 应被强夺：${viaAge.reason}`);
  assert.equal(core.readOwner(fileOld, { agentDir })?.token, "after-age");

  const audit = fs.readFileSync(auditLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(audit.length, 2, `每次强夺记一条审计：${JSON.stringify(audit)}`);
  assert.deepEqual(audit.map((row) => row.why), ["dead-pid", "age"]);
  assert.equal(audit[0].holder?.pid, dead, "审计里留着原持有者 pid");
  assert.equal(audit[1].selfPid, process.pid, "审计里记谁抢的");
});
