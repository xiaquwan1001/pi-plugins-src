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
  claimInstance,
  claimPath,
  claimsDir,
  envValue,
  nowIso,
  readJson,
  sameInstance,
  sessionKey,
  writeJson,
} from "./paths.mjs";
import { pidAlive, procStartTime } from "./proc.mjs";

export const CLAIM_VERSION = 1;

export function claimTtlMs(opts = {}) {
  const beat = Number(opts.beatMs ?? envValue("BEAT_MS", DEFAULT_BEAT_MS));
  const safe = Number.isFinite(beat) && beat > 0 ? beat : DEFAULT_BEAT_MS;
  return Math.max(DEFAULT_TTL_MS, safe * 3);
}

/** 为一个会话文件登记「我（这个 pid + 实例）正在写」。心跳原子覆盖；token 用于只删自己的登记。 */
export function writeClaim(file, opts = {}) {
  const sessionFile = canonicalSessionPath(file);
  const target = claimPath(sessionFile, opts);
  const pid = opts.pid ?? process.pid;
  const instance = claimInstance(opts);
  const claim = {
    v: CLAIM_VERSION,
    token: opts.token ?? crypto.randomBytes(8).toString("hex"),
    pid,
    // 同进程多实例（一个 node 宿主托管 N 个会话）靠这一维区分；老调用方不传就没有这个字段。
    ...(instance ? { instance } : {}),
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

/** 同一份会话在本进程下的全部 claim 文件（带实例后缀的新名 + 旧名），按心跳从新到旧。 */
function selfClaimFiles(sessionFile, opts = {}) {
  const pid = opts.pid ?? process.pid;
  const key = sessionKey(sessionFile);
  let names = [];
  try {
    names = fs.readdirSync(claimsDir(opts));
  } catch {
    return [];
  }
  const mine = names.filter((name) => name.startsWith(`${key}-${pid}`) && name.endsWith(".json"));
  return mine
    .map((name) => ({ file: path.join(claimsDir(opts), name), claim: readJson(path.join(claimsDir(opts), name)) }))
    .filter((row) => row.claim)
    .sort((a, b) => Date.parse(b.claim.updatedAt ?? 0) - Date.parse(a.claim.updatedAt ?? 0));
}

/**
 * 读 claim。给了实例就精确读那一个；没给实例（CLI / 状态命令）时先读旧名，再退回「本 pid 下心跳最新的那份」
 * —— 否则 0.8 之后守卫写的是 `key-pid-instance.json`，状态面板会显示「未登记」。
 */
export function readClaim(file, opts = {}) {
  const sessionFile = canonicalSessionPath(file);
  const direct = readJson(claimPath(sessionFile, opts));
  if (direct || claimInstance(opts)) return direct;
  const [newest] = selfClaimFiles(sessionFile, opts);
  return newest?.claim ?? null;
}

/**
 * 只删「token 对得上」的那份登记；别人的 claim 一律不动。
 *
 * 0.8.1：无 token 且未给实例时，若本 pid 下有多于一份 claim 候选（同 pid 多实例）⇒ 返回 false
 * （不删、不猜：老的「删本 pid 心跳最新那份」可能删到别的实例）。单候选保持旧行为。
 */
export function clearClaim(file, opts = {}) {
  const sessionFile = canonicalSessionPath(file);
  const selfPid = opts.pid ?? process.pid;
  const hasInstance = Boolean(claimInstance(opts));
  const candidates = [claimPath(sessionFile, opts)];
  if (!hasInstance) candidates.push(...selfClaimFiles(sessionFile, opts).map((row) => row.file));
  const targets = [...new Set(candidates)];
  if (!opts.token && !hasInstance) {
    const mine = targets.filter((target) => {
      const claim = readJson(target);
      return claim && claim.pid === selfPid;
    });
    if (mine.length > 1) return false;
  }
  for (const target of targets) {
    const claim = readJson(target);
    if (!claim) continue;
    if (opts.token ? claim.token !== opts.token : claim.pid !== selfPid) continue;
    try {
      fs.unlinkSync(target);
    } catch {
      continue;
    }
    return true;
  }
  return false;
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
    out.push({ file, key: name.slice(0, -5).replace(/-\d+(-[0-9A-Za-z_.-]+)?$/, ""), claim, alive: claimAlive(claim, opts) });
  }
  return out;
}

/**
 * claim 是否属于一个还活着的进程（pid 在 + starttime 对得上 + 心跳没过期）。
 *
 * 0.8.0：同 pid 不再一律当「自己」。给了 `selfInstance` 且 claim 带 `instance` 时，同 pid 的其他实例
 * 按**心跳**判活（它可能真在写同一份文件 ⇒ 必须能被看见）；两个旧口径（调用方没给实例 / claim 没 instance）
 * 退回旧语义：同 pid = 自己 = 不算别人。
 */
export function claimAlive(claim, opts = {}) {
  if (!claim || typeof claim.pid !== "number") return false;
  const selfPid = opts.selfPid ?? process.pid;
  if (claim.pid === selfPid && sameInstance(claim, opts)) return false;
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
    if (claim.pid === (opts.selfPid ?? process.pid) && sameInstance(claim, opts)) continue;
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
