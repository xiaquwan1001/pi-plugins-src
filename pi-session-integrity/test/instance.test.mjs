// 0.8.0「同 pid 多实例」的写者身份：`(pid, instance)` 两维才算是「我」。
//
// 这一组用例的核心是**阴性对照**：没有 instance 维时，同一 pid 的两个写者对同一份会话文件
// 会被 claimAlive 当成「自己」、claim 文件名也会撞在一起互相覆盖 ⇒ detectConflicts 返回 risk=false。
// 本文件在 0.7.x 的代码上必须红（见 lane-C/gate-c.sh 的旧代码复跑），在 0.8.0 上全绿。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  claimAlive,
  claimIsWriter,
  claimPath,
  clearClaim,
  detectConflicts,
  ensureViewerPointer,
  listClaims,
  ownerAlive,
  ownerPath,
  readClaim,
  readOwner,
  releaseOwner,
  tryClaimOwner,
  writeClaim,
} from "../core.mjs";

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-instance-"));

function makeSession(name = "s.jsonl") {
  const root = tmpRoot();
  const file = path.join(root, "sessions", "proj", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: new Date().toISOString(), cwd: root })}\n`);
  return { root, file, agentDir: path.join(root, "agent") };
}

const A = "inst-aaaa";
const B = "inst-bbbb";

test("同 pid 两个实例：claim 不互相覆盖，两个文件都在", () => {
  const { file, agentDir } = makeSession();
  const a = writeClaim(file, { token: "ta", instance: A, mode: "session", agentDir });
  const b = writeClaim(file, { token: "tb", instance: B, mode: "session", agentDir });
  assert.notEqual(a.file, b.file, "两个实例必须落在不同 claim 文件（0.7.x 会同名覆盖）");
  const rows = listClaims({ agentDir }).filter((row) => row.claim.sessionFile === file);
  assert.equal(rows.length, 2, "两个实例的登记都要看得见");
  assert.deepEqual(rows.map((row) => row.claim.instance).sort(), [A, B]);
});

test("阴性对照：同 pid 异实例写同一份文件 ⇒ detectConflicts 必须报风险（旧代码是 risk=false）", () => {
  const { file, agentDir } = makeSession();
  writeClaim(file, { token: "ta", instance: A, mode: "session", agentDir });
  writeClaim(file, { token: "tb", instance: B, mode: "session", agentDir });

  const bClaim = readClaim(file, { instance: B, agentDir });
  assert.equal(claimAlive(bClaim, { selfPid: process.pid, selfInstance: A, agentDir }), true, "同 pid 的另一实例按心跳判活");
  assert.equal(claimIsWriter(bClaim, { selfPid: process.pid, selfInstance: A, agentDir }), true);

  const detection = detectConflicts(file, { selfPid: process.pid, selfInstance: A, scanProc: false, agentDir });
  assert.equal(detection.risk, true, "同一份文件上确实还有第二个写者");
  assert.equal(detection.others.length, 1);
  assert.equal(detection.others[0].instance, B);
  assert.equal(detection.others[0].pid, process.pid);

  // 反向：B 看 A 也应看见（对称，不是「后写者特权」）
  const mirrored = detectConflicts(file, { selfPid: process.pid, selfInstance: B, scanProc: false, agentDir });
  assert.equal(mirrored.risk, true);
  assert.equal(mirrored.others[0].instance, A);
});

test("同实例自己看不自己：自己的 claim 不算别人的写者", () => {
  const { file, agentDir } = makeSession();
  writeClaim(file, { token: "ta", instance: A, mode: "session", agentDir });
  const detection = detectConflicts(file, { selfPid: process.pid, selfInstance: A, scanProc: false, agentDir });
  assert.equal(detection.risk, false, "只有自己一份登记 ⇒ 无风险");
  assert.equal(detection.others.length, 0);
});

test("主人指针：同 pid 异实例抢不到（活 owner），同实例刷新不换 token", () => {
  const { file, agentDir } = makeSession();
  const first = tryClaimOwner(file, { token: "own-a", instance: A, agentDir }, { selfInstance: A, agentDir });
  assert.equal(first.ok, true);

  const other = tryClaimOwner(file, { token: "own-b", instance: B, agentDir }, { selfInstance: B, agentDir });
  assert.equal(other.ok, false, "同一进程里的另一个实例也是「另一个写者」");
  assert.equal(other.reason, "owned-by-live-process");
  assert.equal(readOwner(file, { agentDir }).token, "own-a", "指针仍是 A 的");

  const refreshed = ensureViewerPointer(file, { instance: A, agentDir }, { selfInstance: A, agentDir });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.owner.token, "own-a");
  assert.equal(refreshed.owner.mode, "owner", "同实例再打开不许把 owner 降成 viewer");

  assert.equal(ownerAlive(readOwner(file, { agentDir }), { selfPid: process.pid, selfInstance: B, agentDir }), true);
});

test("不同文件、同 pid 的两个实例：各自都是 owner（正向用例）", () => {
  const one = makeSession("a.jsonl");
  const two = makeSession("b.jsonl");
  const a = tryClaimOwner(one.file, { token: "t1", instance: A, agentDir: one.agentDir }, { selfInstance: A, agentDir: one.agentDir });
  const b = tryClaimOwner(two.file, { token: "t2", instance: B, agentDir: two.agentDir }, { selfInstance: B, agentDir: two.agentDir });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(readOwner(one.file, { agentDir: one.agentDir }).instance, A);
  assert.equal(readOwner(two.file, { agentDir: two.agentDir }).instance, B);
});

test("旧指针没有 instance 字段：按 pid 兼容（升级瞬间不许把自己判成别人）", () => {
  const { file, agentDir } = makeSession();
  // 0.7.x 写下的指针：没有 instance
  fs.mkdirSync(path.dirname(ownerPath(file, { agentDir })), { recursive: true });
  const legacy = {
    v: 1,
    token: "legacy",
    pid: process.pid,
    startTime: null,
    sessionFile: file,
    cwd: "/tmp",
    mode: "owner",
    claimedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(ownerPath(file, { agentDir }), `${JSON.stringify(legacy)}\n`);
  assert.equal(ownerAlive(legacy, { selfPid: process.pid, selfInstance: A, agentDir }), true, "旧指针同 pid ⇒ 自己");

  const refreshed = ensureViewerPointer(file, { instance: A, agentDir }, { selfInstance: A, agentDir });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.owner.token, "legacy", "沿用旧 token");
  assert.equal(refreshed.owner.mode, "owner", "不降级");
  assert.equal(refreshed.owner.instance, undefined, "不擅自给旧指针补实例字段（语义由 pid 兜底）");
  releaseOwner(file, { token: "legacy", agentDir });
});

test("旧 claim 没有 instance 字段：同 pid 仍按「自己」处理（兼容窗）", () => {
  const { file, agentDir } = makeSession();
  const legacy = { v: 1, token: "t", pid: process.pid, startTime: null, sessionFile: file, cwd: "/tmp", mode: "session", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(claimPath(file, { agentDir })), { recursive: true });
  fs.writeFileSync(claimPath(file, { agentDir }), `${JSON.stringify(legacy)}\n`);
  assert.equal(claimAlive(legacy, { selfPid: process.pid, selfInstance: A, agentDir }), false, "旧登记同 pid = 自己");
  const detection = detectConflicts(file, { selfPid: process.pid, selfInstance: A, scanProc: false, agentDir });
  assert.equal(detection.risk, false, "不许因为升级把旧登记报成冲突");
});

test("带实例的 claim 能被不带实例的读路径看见（状态面板/CLI 不出现「未登记」）", () => {
  const { file, agentDir } = makeSession();
  writeClaim(file, { token: "ta", instance: A, mode: "session", agentDir });
  const seen = readClaim(file, { agentDir });
  assert.equal(seen?.instance, A, "readClaim 未给实例时应退回「本 pid 心跳最新的一份」");
  assert.equal(clearClaim(file, { token: "ta", agentDir }), true, "clearClaim 也要能删掉带实例后缀的那份");
  assert.equal(readClaim(file, { agentDir }), null);
});

test("clearClaim 无 token 且同 pid 多候选 ⇒ false（不删不猜）；单候选保持旧行为", () => {
  const { file, agentDir } = makeSession();
  const a = writeClaim(file, { token: "ta", instance: A, mode: "session", agentDir });
  const b = writeClaim(file, { token: "tb", instance: B, mode: "session", agentDir });
  assert.notEqual(a.file, b.file);

  assert.equal(clearClaim(file, { agentDir }), false, "同 pid 两条候选且无 token ⇒ 不删、不猜");
  assert.equal(fs.existsSync(a.file), true, "A 的 claim 仍在");
  assert.equal(fs.existsSync(b.file), true, "B 的 claim 仍在");

  // 带 token 仍能精确删自己那一份
  assert.equal(clearClaim(file, { token: "tb", agentDir }), true);
  // 只剩单候选 ⇒ 无 token 也能删（旧行为）
  assert.equal(clearClaim(file, { agentDir }), true, "单候选按旧行为删掉");
  assert.equal(fs.existsSync(a.file), false);
});

test("实例值规范化折叠：一次性告警，但不改变身份/判定结果", () => {
  const { file, agentDir } = makeSession();
  const warnings = [];
  const orig = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    // 合规值不告警
    writeClaim(file, { token: "plain", instance: "rev-plain", agentDir });
    assert.equal(warnings.length, 0);

    // rev1! 与 rev1 折叠成同一身份（判定口径不变）
    assert.equal(
      claimPath(file, { instance: "rev1!", agentDir }),
      claimPath(file, { instance: "rev1", agentDir }),
      "规范化折叠后落到同一个 claim 文件",
    );
    writeClaim(file, { token: "t-fold", instance: "rev1!", agentDir });
    assert.equal(warnings.length, 1, "折叠时告警一次");

    // 再折叠（前 32 位相同的长值）不再重复告警
    const long = `${"x".repeat(32)}-tail`;
    writeClaim(file, { token: "t-long", instance: long, agentDir });
    assert.equal(warnings.length, 1, "一次性：不重复刷屏");
    assert.equal(readClaim(file, { instance: long, agentDir })?.instance, "x".repeat(32));
  } finally {
    console.warn = orig;
  }
});
