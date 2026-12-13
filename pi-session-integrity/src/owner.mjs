/**
 * src/owner.mjs —— 主人指针（0.5.0）+ 基于「指针 / 心跳 / 写 fd」的多写检测。
 *
 * 「一个会话一个写者」的权威指针：`<stateRoot>/owners/<key>.owner.json`，用 O_CREAT|O_EXCL 建。
 *
 * 0.6.0 起指针自身带 `mode`：`"owner"`（真写者）| `"viewer"`（打开会话但还没写）。
 * 打开会话（`session_start`）先以 `mode:"viewer"` 占位并刷心跳（外部 hub 靠它看见「有人在看」而
 * **不** spawn 第二个 pi），首次真的要写（`agent_start` / 显式写命令 / 修尾）才把**同一份文件**
 * 升级成 `mode:"owner"`（token 校验 + 原子写）。只有一个进程能持有指针 ⇒ 「同时最多 1 个真写者」不变。
 *
 * **两个例外**：① 同一 token ⇒ 自己从 viewer 升 owner；② 指针是**别的活进程的 viewer**（它只是打开看了一眼）
 * ⇒ 允许首写者接管（换新 token + `mode:"owner"`），原 viewer 下一拍刷不上心跳就降成 follower。
 * 活着的 `mode:"owner"` 永不被抢（只能当 follower）——写者之间仍只有一个，escape 语义不变。
 *
 * 为什么不是「从 claim 里挑最早的那个」：claim 是**一进程一文件**（后来的进程不能覆盖前一个），
 * 天然排不出「谁是第一个」；同一毫秒双启只能靠 pid 兜底，而且依赖「双方都已写下 claim」的时间窗。
 * 指针是原子的：两个进程同时抢，只有一家建得出来，另一家读到同一份。
 *
 * per-pid claim 仍然保留（心跳/展示/pid 复用校验）；follower 与 viewer 也写 claim
 * （`mode:"follower"` / `mode:"viewer"`），让指针持有者看得见「谁在看」，但都不被算成写者
 * （`claimIsWriter` 只认 `session` / `follower-writing`；写者判据以指针 `mode` 为准）。
 *
 * 检测（`detectConflicts`）放在这里是因为它的判据就是「主人是谁 + 还有谁在写」，与指针同一权威面。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { claimIsWriter, claimTtlMs, listClaims, readClaim } from "./claim.mjs";
import { legacyShadowActivity } from "./inspect.mjs";
import { canonicalSessionPath, nowIso, readJson, sessionKey, stateRoot, writeJson } from "./paths.mjs";
import { openWriters, pidAlive, procCmdline, procStartTime } from "./proc.mjs";

export const OWNER_VERSION = 1;

export function ownersDir(opts = {}) {
  return path.join(stateRoot(opts), "owners");
}

export function ownerPath(file, opts = {}) {
  return path.join(ownersDir(opts), `${sessionKey(file)}.owner.json`);
}

/**
 * 指针记录是不是本版认识的那一份。`OWNER_VERSION` 写进记录却没人读，升级后旧版指针就会被
 * 当成「活主人」永远挡着新主 —— 读侧必须认版本：不认识的 `v` 一律等于「没有主人」（可接管）。
 */
function ownerVersionOk(owner) {
  return Boolean(owner) && owner.v === OWNER_VERSION;
}

export function readOwner(file, opts = {}) {
  const owner = readJson(ownerPath(file, opts));
  return ownerVersionOk(owner) ? owner : null;
}

/**
 * 指针的 `mode`，值域固定小写 `owner` | `viewer`；没有指针返回 `null`。
 * 0.5.x 写下的指针没有 `mode` 字段（那时只有写者） —— 按 `owner` 读，向后兼容。
 */
export function readOwnerMode(file, opts = {}) {
  const owner = readOwner(file, opts);
  if (!owner) return null;
  return owner.mode === "viewer" ? "viewer" : "owner";
}

/** 指针是否属于一个还活着的进程（自己的指针当然算活；版本不符 / 心跳过期 / starttime 不符 = 死主可接管）。 */
export function ownerAlive(owner, opts = {}) {
  if (!ownerVersionOk(owner) || typeof owner.pid !== "number") return false;
  if (owner.pid === (opts.selfPid ?? process.pid)) return true;
  if (!pidAlive(owner.pid, owner.startTime)) return false;
  const age = Date.now() - Date.parse(owner.updatedAt ?? "");
  return Number.isFinite(age) && age <= claimTtlMs(opts);
}

/**
 * 尝试成为这份会话的主人。
 *
 * 三条出口：抢到（wx 建出）/ 同 token 升级自己的 viewer 指针 / 接管**活 viewer** 指针
 * （`tookOverViewer:true`，Q2「发送即接管」）。活 owner 一律 `owned-by-live-process`。
 * @returns {{ok:true, owner:object, adopted:boolean, upgraded?:boolean, tookOverViewer?:boolean}|
 *           {ok:false, owner:object|null, reason:string}}
 */
export function tryClaimOwner(file, info = {}, opts = {}) {
  const target = canonicalSessionPath(file);
  const pid = info.pid ?? process.pid;
  const record = {
    v: OWNER_VERSION,
    token: info.token ?? crypto.randomBytes(8).toString("hex"),
    pid,
    startTime: procStartTime(pid),
    sessionFile: target,
    cwd: info.cwd ?? process.cwd(),
    mode: "owner",
    claimedAt: nowIso(),
    updatedAt: nowIso(),
  };
  fs.mkdirSync(ownersDir(opts), { recursive: true });
  const target_file = ownerPath(target, opts);
  const attempts = opts.attempts ?? 3;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.writeFileSync(target_file, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      return { ok: true, owner: record, adopted: i > 0 };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const current = readJson(target_file);
      // 自己的指针（token 对得上）= viewer → owner 的升级：原子重写同一份文件，不换路径、不留空窗
      if (ownerVersionOk(current) && info.token && current.token === info.token) {
        const upgraded = { ...record, token: current.token, claimedAt: current.claimedAt ?? record.claimedAt };
        writeJson(target_file, upgraded);
        return { ok: true, owner: upgraded, adopted: false, upgraded: current.mode !== "owner" };
      }
      // 另一活进程只是以一个 viewer 指针占位（打开会话、还没写）：允许本进程首写接管。
      // 为什么必须可抢：它没在写；本进程若退成 follower 仍会写同一份 jsonl ⇒ 双写（D2 要防的正是这个）。
      // 抢完换新 token ⇒ 原 viewer 下次 refreshOwner 失败，按「已不是持针者」降 follower。
      if (ownerVersionOk(current) && current.mode === "viewer" && ownerAlive(current, opts)) {
        writeJson(target_file, record);
        // 两个写者同时接管同一个 viewer 时，rename 只留最后一份：回读确认自己是不是那份，不是就下一轮读成
        // 活 owner ⇒ follower。这不能把 read→write 变成 CAS（极小窗口仍在，见 README 诚实边界），只是不自欺。
        const landed = readJson(target_file);
        if (ownerVersionOk(landed) && landed.token === record.token) {
          return { ok: true, owner: record, adopted: true, tookOverViewer: true };
        }
        continue; // 被同时接管者盖掉了：下一轮读到的就是活 owner ⇒ follower
      }
      // 活 owner：仍不许接管（两个写者只能一个真写 + 一个 follower，escape 语义不变）
      if (ownerAlive(current, opts)) return { ok: false, owner: current, reason: "owned-by-live-process" };
      // 死主：先摘掉指针再抢；抢输的一方下一轮 EEXIST → 读到新主人。
      try {
        fs.unlinkSync(target_file);
      } catch {
        /* 别人已经摘了 */
      }
    }
  }
  return { ok: false, owner: readJson(target_file), reason: "claim-race-retried-out" };
}

/**
 * 打开会话（0.6.0）：以 `mode:"viewer"` 建或刷新主人指针 —— 占位但不当写者。
 *
 * 为什么 viewer 也要写指针：外部 hub 读 `owners/<key>` 判断「有没有活会话」。只写 claim 的话
 * hub 看到 no-pointer 会再 spawn 一个 pi 写同一份 jsonl（双写）。viewer 指针让 hub 看得见人、
 * 且新版 hub 知道它不是写者（mode=viewer ⇒ 走 peek，不 spawn）。
 *
 * 指针已存在且是**别的活进程** ⇒ 不覆盖，只读回它（调用方登记 follower claim）。
 * 指针是自己的（pid 相同，例如本进程另一次 session_start）⇒ 刷新心跳，**角色照旧**：
 * 已经是 `mode:"owner"` 的不许降成 viewer（同一进程对同一文件再 `session_start` 时，本进程仍然在写它；
 * 把「正在写的 owner」写成 viewer 会让 hub 改走 peek 或再 spawn 一个 pi —— D2 要防的正是这个）。
 * token 也沿用原值：同一进程对同一文件的持针身份不因「又打开一次」而变。
 * @returns {{ok:true, owner:object, refreshed:boolean}|{ok:false, owner:object|null, reason:string}}
 */
export function ensureViewerPointer(file, info = {}, opts = {}) {
  const target = canonicalSessionPath(file);
  const pid = info.pid ?? process.pid;
  const selfPid = opts.selfPid ?? process.pid;
  const record = {
    v: OWNER_VERSION,
    token: info.token ?? crypto.randomBytes(8).toString("hex"),
    pid,
    startTime: procStartTime(pid),
    sessionFile: target,
    cwd: info.cwd ?? process.cwd(),
    mode: "viewer",
    claimedAt: info.claimedAt ?? nowIso(),
    updatedAt: nowIso(),
  };
  fs.mkdirSync(ownersDir(opts), { recursive: true });
  const target_file = ownerPath(target, opts);
  const attempts = opts.attempts ?? 3;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.writeFileSync(target_file, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      return { ok: true, owner: record, refreshed: false };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const current = readJson(target_file);
      if (ownerVersionOk(current) && current.pid === selfPid) {
        // 自己的指针（本进程另一次 session_start 留下的）：刷新心跳，mode/token 保持不变
        const mine = {
          ...record,
          token: current.token,
          mode: current.mode === "owner" ? "owner" : "viewer",
          claimedAt: current.claimedAt ?? record.claimedAt,
        };
        writeJson(target_file, mine);
        return { ok: true, owner: mine, refreshed: true };
      }
      if (ownerAlive(current, opts)) return { ok: false, owner: current, reason: "owned-by-live-process" };
      // 死主 / 不认识的旧指针：摘掉再占位（viewer 也允许接管死指针，不必等人工删文件）
      try {
        fs.unlinkSync(target_file);
      } catch {
        /* 别人已经摘了 */
      }
    }
  }
  return { ok: false, owner: readJson(target_file), reason: "claim-race-retried-out" };
}

/** 刷自己那份指针（token 不符不动）。心跳过期 = 别人可以接手，所以指针持有者必须定期刷（viewer 也刷）。 */
export function refreshOwner(file, opts = {}) {
  const target = ownerPath(file, opts);
  const current = readJson(target);
  if (!ownerVersionOk(current) || (opts.token && current.token !== opts.token)) return null;
  const next = { ...current, updatedAt: nowIso() };
  writeJson(target, next);
  return next;
}

/** 让位/收工：只删 token 对得上的那份指针。 */
export function releaseOwner(file, opts = {}) {
  const target = ownerPath(file, opts);
  const current = readJson(target);
  if (!current || (opts.token && current.token !== opts.token)) return false;
  try {
    fs.unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 这份会话现在的角色分布（展示 / CLI / hub 用）。
 * `selfPid` 默认 -1 = 把自己也列进去（状态面板要看见「我」）。
 * @returns {{pointer:object|null, owner:object|null, writers:object[], followers:object[]}}
 */
export function electOwner(file, opts = {}) {
  const target = canonicalSessionPath(file);
  const rows = listClaims({ ...opts, selfPid: opts.selfPid ?? -1 }).filter(
    (row) => row.claim.sessionFile === target,
  );
  const alive = rows.filter((row) => row.alive);
  const pointer = readOwner(target, opts);
  return {
    pointer,
    owner: ownerAlive(pointer, opts) ? pointer : null,
    writers: alive.filter((row) => claimIsWriter(row.claim, opts)),
    followers: alive.filter((row) => row.claim.mode === "follower"),
    /** 只看不写（0.6.0：打开会话 ≠ 写者）；既不占 owner 也不算写者 */
    viewers: alive.filter((row) => row.claim.mode === "viewer"),
  };
}

// ---------------------------------------------------------------- 检测

/**
 * 判定一个会话文件当前是否存在「多进程同写」风险。
 * @returns {{sessionFile:string, at:string, risk:boolean, reasons:string[],
 *            others:Array<{pid:number,cmdline:string,ageMs:number|null,source:string,cwd:string|null,startedAt:string|null}>,
 *            claim:object|null, legacy:{dir:string,ageMs:number,active:boolean,updatedAt:string|null,sessionFile:string|null}|null,
 *            size:number|null, foreignGrowth:boolean, truncated:boolean}}
 */
export function detectConflicts(file, opts = {}) {
  const sessionFile = canonicalSessionPath(file);
  const selfPid = opts.selfPid ?? process.pid;
  const reasons = [];
  const others = new Map();

  // 1) claim 心跳：另一个**写者**登记了同一份文件（follower 不算：它只是看，不写会话文件）
  const rows = listClaims(opts).filter((row) => row.claim.sessionFile === sessionFile && row.alive);
  const followerRows = rows.filter((row) => row.claim.mode === "follower");
  const viewerRows = rows.filter((row) => row.claim.mode === "viewer");
  for (const row of rows) {
    if (row.claim.pid === selfPid) continue;
    if (!claimIsWriter(row.claim, opts)) continue;
    const age = Date.now() - Date.parse(row.claim.updatedAt ?? "");
    others.set(row.claim.pid, {
      pid: row.claim.pid,
      cmdline: procCmdline(row.claim.pid),
      ageMs: Number.isFinite(age) ? age : null,
      source: "claim",
      cwd: row.claim.cwd ?? null,
      startedAt: row.claim.startedAt ?? null,
    });
  }
  if (others.size) reasons.push("claim");

  // 2) 迁移期：仍在跑 0.3.0 的进程没有 claim，但它们还会同步旧影子（meta 刚更新过 = 它正写着这份会话）
  let legacy = null;
  if (opts.legacyShadow) {
    legacy = legacyShadowActivity(sessionFile, opts);
    if (legacy?.active) reasons.push("legacy-shadow");
  }

  // 3) /proc：有进程以写方式打开着它（抓长持有者；成本高，只在 scanProc=true 时跑）
  if (opts.scanProc) {
    for (const writer of openWriters(sessionFile, { selfPid, skipPids: new Set(others.keys()) })) {
      others.set(writer.pid, {
        pid: writer.pid,
        cmdline: writer.cmdline,
        ageMs: null,
        source: "fd",
        cwd: null,
        startedAt: null,
      });
      reasons.push("fd");
    }
  }

  // risk 只认「另一个活进程确实拿着这个文件」（claim / 写 fd）；下面的 growth/truncated 是
  // 调用方在空闲期观察到的软信号（可能是 pi 自己写的，误报代价高，只报告不采取行动）。
  let size = null;
  try {
    size = fs.statSync(sessionFile).size;
  } catch {
    /* 文件不在：风险无从谈起 */
  }

  const ownerPointer = readOwner(sessionFile, opts);
  return {
    sessionFile,
    at: nowIso(),
    risk: reasons.length > 0,
    reasons: [...new Set(reasons)],
    hard: reasons.length > 0,
    others: [...others.values()],
    claim: readClaim(sessionFile, opts),
    /** 权威主人指针（0.5.0）；`alive=false` 表示死主，下一个进程可以接管 */
    owner: ownerPointer ? { ...ownerPointer, alive: ownerAlive(ownerPointer, opts) } : null,
    /** 同一会话的 follower（只读跟随者）登记：不算风险，只用于展示 */
    followers: followerRows.map((row) => ({
      pid: row.claim.pid,
      mode: row.claim.mode,
      cwd: row.claim.cwd ?? null,
      startedAt: row.claim.startedAt ?? null,
    })),
    /** 同一会话的 viewer（打开会话、还没写的人）：不算风险，也不算 follower */
    viewers: viewerRows.map((row) => ({
      pid: row.claim.pid,
      mode: row.claim.mode,
      cwd: row.claim.cwd ?? null,
      startedAt: row.claim.startedAt ?? null,
    })),
    legacy,
    size,
    foreignGrowth: Boolean(opts.foreignGrowth),
    truncated: Boolean(opts.truncated),
  };
}

/** 一句话描述其他 writer（告警/状态共用）。 */
export function describeOthers(others) {
  if (!others?.length) return "无";
  return others
    .map((row) => {
      const age = row.ageMs === null ? "" : `，心跳 ${Math.round(row.ageMs / 1000)}s 前`;
      const cmd = row.cmdline ? ` \`${row.cmdline}\`` : "";
      return `pid ${row.pid}${cmd}${age}`;
    })
    .join("；");
}
