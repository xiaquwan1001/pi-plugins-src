/**
 * src/claim.mjs —— claim 心跳（0.4 起的「谁在写这份会话」登记，一进程一文件）。
 *
 * claim 是**观测面**：心跳/展示/pid 复用校验靠它；「谁是主人」的权威指针在 src/owner.mjs。
 * 判断冲突只看写者：`session` / `follower-writing` 是写者；`follower` 与 `viewer` 都不算
 * （`viewer` 是 0.6.0 的「打开会话但还没写」态：进程活着、看得见冲突，但不占 owner、不参与风险判定）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_BEAT_MS,
  DEFAULT_TTL_MS,
  canonicalSessionPath,
  claimPath,
  claimsDir,
  envValue,
  nowIso,
  readJson,
  writeJson,
} from "./paths.mjs";
import { pidAlive, procStartTime } from "./proc.mjs";

export const CLAIM_VERSION = 1;

export function claimTtlMs(opts = {}) {
  const beat = Number(opts.beatMs ?? envValue("BEAT_MS", DEFAULT_BEAT_MS));
  const safe = Number.isFinite(beat) && beat > 0 ? beat : DEFAULT_BEAT_MS;
  return Math.max(DEFAULT_TTL_MS, safe * 3);
}

/** 为一个会话文件登记「我（这个 pid）正在写」。心跳原子覆盖；token 用于只删自己的登记。 */
export function writeClaim(file, opts = {}) {
  const sessionFile = canonicalSessionPath(file);
  const target = claimPath(sessionFile, opts);
  const pid = opts.pid ?? process.pid;
  const claim = {
    v: CLAIM_VERSION,
    token: opts.token ?? crypto.randomBytes(8).toString("hex"),
    pid,
    startTime: procStartTime(pid),
    sessionFile,
    cwd: opts.cwd ?? process.cwd(),
    mode: opts.mode ?? "session",
    startedAt: opts.startedAt ?? nowIso(),
    updatedAt: nowIso(),
  };
  writeJson(target, claim);
  return { file: target, claim };
}

export function readClaim(file, opts = {}) {
  return readJson(claimPath(file, opts));
}

/** 只删「token 对得上」的那份登记；别人的 claim 一律不动。 */
export function clearClaim(file, opts = {}) {
  const target = claimPath(file, opts);
  const claim = readJson(target);
  if (!claim) return false;
  const selfPid = opts.pid ?? process.pid;
  if (opts.token ? claim.token !== opts.token : claim.pid !== selfPid) return false;
  try {
    fs.unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

/** 列出所有 claim 文件（含已失效的；用 `claimAlive` 判定）。 */
export function listClaims(opts = {}) {
  let names;
  try {
    names = fs.readdirSync(claimsDir(opts));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(claimsDir(opts), name);
    const claim = readJson(file);
    if (!claim) continue;
    out.push({ file, key: name.slice(0, -5).replace(/-\d+$/, ""), claim, alive: claimAlive(claim, opts) });
  }
  return out;
}

/** claim 是否属于一个还活着的进程（pid 在 + starttime 对得上 + 心跳没过期）。 */
export function claimAlive(claim, opts = {}) {
  if (!claim || typeof claim.pid !== "number") return false;
  if (claim.pid === (opts.selfPid ?? process.pid)) return false;
  if (!pidAlive(claim.pid, claim.startTime)) return false;
  const age = Date.now() - Date.parse(claim.updatedAt ?? "");
  if (!Number.isFinite(age)) return false;
  return age <= claimTtlMs(opts);
}

/**
 * 一条 claim 是不是「写者」：活着且不是 follower / viewer。检测只看写者，
 * 跟随者与旁观者（`viewer`：打开会话、尚未写）都不该触发告警。
 */
export function claimIsWriter(claim, opts = {}) {
  if (!claim || claim.mode === "follower" || claim.mode === "viewer") return false;
  return claimAlive(claim, opts);
}

/**
 * 清掉「登记者进程确实已经不在」的 claim 文件（崩溃/强杀留的残骸）。
 * 只看 pid + starttime：心跳过期但进程还活着的登记一律留着（它可能只是被挂起了）。
 * @returns {{removed:number}}
 */
export function pruneStaleClaims(opts = {}) {
  let removed = 0;
  for (const row of listClaims(opts)) {
    const claim = row.claim;
    if (claim.pid === (opts.selfPid ?? process.pid)) continue;
    if (pidAlive(claim.pid, claim.startTime)) continue;
    try {
      fs.unlinkSync(row.file);
      removed += 1;
    } catch {
      /* 删不掉就留着，下次再清 */
    }
  }
  return { removed };
}
