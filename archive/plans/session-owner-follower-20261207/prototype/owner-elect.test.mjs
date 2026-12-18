import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  claimAlive,
  electOwner,
  readOwner,
  refreshOwner,
  releaseOwner,
  tryClaimOwner,
} from "./owner-elect.mjs";

const NOW = Date.parse("2026-12-07T13:00:00Z");
const beat = (offsetMs = 0) => new Date(NOW - offsetMs).toISOString();
const claim = (over = {}) => ({
  v: 1,
  token: "t",
  pid: 100,
  startTime: "1000",
  sessionFile: "/sessions/x.jsonl",
  cwd: "/tmp",
  mode: "owner",
  startedAt: beat(0),
  updatedAt: beat(0),
  ...over,
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "owner-elect-"));

test("follower 既不算写者，也不参与选举", () => {
  const claims = [
    { claim: claim({ pid: 1, mode: "follower" }), alive: true },
    { claim: claim({ pid: 2 }) },
  ];
  const r = electOwner(claims, { now: NOW });
  assert.equal(r.owner.claim.pid, 2);
  assert.equal(r.followers.length, 1);
  assert.equal(claimAlive(claim({ mode: "follower" }), { now: NOW }), false);
});

test("两个活写者：按 (startedAt, pid) 稳定选，两个进程算出的结果一致", () => {
  const older = claim({ pid: 900, startedAt: beat(5000), updatedAt: beat(0) });
  const newer = claim({ pid: 100, startedAt: beat(0), updatedAt: beat(0) });
  const a = electOwner([{ claim: older }, { claim: newer }], { now: NOW }).owner.claim;
  const b = electOwner([{ claim: newer }, { claim: older }], { now: NOW }).owner.claim;
  assert.equal(a.pid, 900);
  assert.equal(b.pid, 900);
  // 同一毫秒双启：pid 兜底，顺序无关
  const t1 = claim({ pid: 7, startedAt: beat(0) });
  const t2 = claim({ pid: 3, startedAt: beat(0) });
  assert.equal(electOwner([{ claim: t1 }, { claim: t2 }], { now: NOW }).owner.claim.pid, 3);
});

test("心跳过期 / starttime 对不上 = 死主，不能当 owner", () => {
  assert.equal(claimAlive(claim({ updatedAt: beat(60_000) }), { now: NOW }), false);
  const startTimeOf = (pid) => (pid === 100 ? "9999" : "1000");
  assert.equal(claimAlive(claim(), { now: NOW, startTimeOf }), false);
  assert.equal(claimAlive(claim(), { now: NOW, startTimeOf: () => "1000" }), true);
  assert.equal(claimAlive(claim(), { now: NOW, startTimeOf: () => null }), false);
});

test("指针：先到者成为主人，后者读到同一份（不产生第二个主人）", () => {
  const dir = tmp();
  const a = tryClaimOwner(dir, "k", claim({ pid: 11, token: "a" }), { now: NOW });
  const b = tryClaimOwner(dir, "k", claim({ pid: 22, token: "b" }), { now: NOW });
  assert.equal(a.ok, true);
  assert.equal(b.ok, false);
  assert.equal(b.reason, "owned-by-live-process");
  assert.equal(b.owner.pid, 11);
  assert.equal(readOwner(dir, "k").pid, 11);
});

test("死主可接管，且接管后原主人不能靠 refresh 抢回", () => {
  const dir = tmp();
  fs.mkdirSync(dir, { recursive: true });
  const dead = claim({ pid: 41, token: "dead", updatedAt: beat(120_000) });
  fs.writeFileSync(path.join(dir, "k.owner.json"), `${JSON.stringify(dead)}\n`);
  const takeover = tryClaimOwner(dir, "k", claim({ pid: 42, token: "alive" }), { now: NOW });
  assert.equal(takeover.ok, true);
  assert.equal(takeover.adopted, true);
  assert.equal(readOwner(dir, "k").pid, 42);
  assert.equal(refreshOwner(dir, "k", { token: "dead", now: NOW }), null);
  assert.equal(refreshOwner(dir, "k", { token: "alive", now: NOW + 1000 }).pid, 42);
});

test("releaseOwner 只删自己那份", () => {
  const dir = tmp();
  tryClaimOwner(dir, "k", claim({ pid: 51, token: "mine" }), { now: NOW });
  assert.equal(releaseOwner(dir, "k", { token: "other" }), false);
  assert.equal(readOwner(dir, "k").pid, 51);
  assert.equal(releaseOwner(dir, "k", { token: "mine" }), true);
  assert.equal(readOwner(dir, "k"), null);
});

test("并发抢指针：多次抢只可能有一个赢，输家都读到赢家", () => {
  const dir = tmp();
  const results = [];
  for (let i = 0; i < 8; i += 1) {
    results.push(tryClaimOwner(dir, "k", claim({ pid: 600 + i, token: `t${i}` }), { now: NOW }));
  }
  const winners = results.filter((r) => r.ok);
  assert.equal(winners.length, 1);
  const winnerPid = readOwner(dir, "k").pid;
  for (const r of results.filter((x) => !x.ok)) assert.equal(r.owner.pid, winnerPid);
});
