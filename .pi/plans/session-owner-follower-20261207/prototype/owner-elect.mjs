/**
 * 「一个会话一个写者」的主人选举原型（纯逻辑 + 最小 fs），供 PLAN 的 A lane 落地参考。
 *
 * 口径（与 pi-session-integrity 0.4.1 的 claim 面兼容，不新增会话文件写入）：
 * - 每个进程仍然写自己的 claim 心跳 `<claims>/<key>-<pid>.json`（0.4.1 已有）；
 * - **follower 不算写者**：claim.mode = "follower" 一律不参与选举、不算冲突硬信号；
 * - 权威指针 `<owners>/<key>.owner.json` 用 `wx`（O_CREAT|O_EXCL）原子创建：
 *   两个进程同时启动时，只有一家能建出来，另一家读到的是同一份；
 * - 指针里的进程死了（心跳过期 / pid 不在 / starttime 对不上）才允许接管，接管是
 *   「先 unlink 再 wx 重试」，输的一方重新读，不会出现两个主人。
 *
 * 为什么不用「min(startedAt)」当唯一真源：同一毫秒双启只能靠 pid 兜底，而且选举结果
 * 依赖「双方都已经写下 claim」这个时间窗；指针是原子的，没有这个窗。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CLAIM_TTL_MS = 45_000;
export const OWNER_VERSION = 1;

/** claim 是否属于一个还活着的**写者**（follower 一律 false）。 */
export function claimAlive(claim, opts = {}) {
  if (!claim || typeof claim.pid !== "number") return false;
  if (claim.mode === "follower") return false;
  const now = opts.now ?? Date.now();
  const ttl = opts.ttl ?? CLAIM_TTL_MS;
  const beat = Date.parse(claim.updatedAt ?? "");
  if (!Number.isFinite(beat) || now - beat > ttl) return false;
  const startTimeOf = opts.startTimeOf;
  if (typeof startTimeOf === "function" && claim.startTime !== undefined) {
    const actual = startTimeOf(claim.pid);
    if (actual === null || actual === undefined) return false;
    if (String(actual) !== String(claim.startTime)) return false;
  }
  return true;
}

/**
 * 从一堆 claim 里推主人（指针缺失时的兜底口径，也是 /session-integrity 展示用的）。
 * 排序键 = (startedAt, pid)：所有进程算出的结果一致。
 * @returns {{owner: any|null, live: any[], followers: any[], stale: any[]}}
 */
export function electOwner(claims = [], opts = {}) {
  const live = [];
  const followers = [];
  const stale = [];
  for (const item of claims) {
    const claim = item?.claim ?? item;
    if (!claim || typeof claim.pid !== "number") continue;
    if (claim.mode === "follower") followers.push(item);
    else if (claimAlive(claim, opts)) live.push(item);
    else stale.push(item);
  }
  live.sort((a, b) => {
    const ca = a.claim ?? a;
    const cb = b.claim ?? b;
    const ta = Date.parse(ca.startedAt ?? "") || 0;
    const tb = Date.parse(cb.startedAt ?? "") || 0;
    if (ta !== tb) return ta - tb;
    return ca.pid - cb.pid;
  });
  return { owner: live[0] ?? null, live, followers, stale };
}

/** 路径口径：owner 指针与会话 key 一一对应（key 由调用方给，和 claims 用同一个）。 */
export function ownerPath(ownerDir, key) {
  return path.join(ownerDir, `${key}.owner.json`);
}

export function readOwner(ownerDir, key) {
  try {
    return JSON.parse(fs.readFileSync(ownerPath(ownerDir, key), "utf8"));
  } catch {
    return null;
  }
}

/**
 * 尝试成为主人。
 * @returns {{ok:true, owner:any, adopted:boolean}} | {{ok:false, owner:any|null, reason:string}}
 */
export function tryClaimOwner(ownerDir, key, owner, opts = {}) {
  const file = ownerPath(ownerDir, key);
  const record = { v: OWNER_VERSION, ...owner, claimedAt: owner.claimedAt ?? new Date().toISOString() };
  fs.mkdirSync(ownerDir, { recursive: true });
  const attempts = opts.attempts ?? 3;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.writeFileSync(file, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
      return { ok: true, owner: record, adopted: i > 0 };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const current = readOwner(ownerDir, key);
      if (current && claimAlive(current, opts)) return { ok: false, owner: current, reason: "owned-by-live-process" };
      // 死主：先摘掉指针再抢（抢输的一方下一轮 EEXIST → 读到新主人）
      try {
        fs.unlinkSync(file);
      } catch {
        /* 别人已经摘了 */
      }
    }
  }
  return { ok: false, owner: readOwner(ownerDir, key), reason: "claim-race-retried-out" };
}

/** 只刷自己那份（token 对不上就不动）：心跳过期 = 别人可以接管，所以必须定期刷。 */
export function refreshOwner(ownerDir, key, { token, now = Date.now() } = {}) {
  const current = readOwner(ownerDir, key);
  if (!current || current.token !== token) return null;
  const next = { ...current, updatedAt: new Date(now).toISOString() };
  const tmp = `${ownerPath(ownerDir, key)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, ownerPath(ownerDir, key));
  return next;
}

/** 主动让位（shutdown 用）：只删 token 对得上的那份。 */
export function releaseOwner(ownerDir, key, { token } = {}) {
  const current = readOwner(ownerDir, key);
  if (!current || (token !== undefined && current.token !== token)) return false;
  try {
    fs.unlinkSync(ownerPath(ownerDir, key));
    return true;
  } catch {
    return false;
  }
}

export function defaultOwnerDir(agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi/agent")) {
  return path.join(agentDir, "session-integrity", "owners");
}
