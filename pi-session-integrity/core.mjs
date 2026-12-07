/**
 * pi-session-integrity/core.mjs —— 会话「多进程同时写」风险检测（0.4.0 重定位）。
 *
 * 口径（2026-12-07）：
 *   - **不再给每个会话留影子副本**：0.3.0 那套 `session-history/` 全库镜像（含 `baseline` 铺开）
 *     是「硬件/断电会毁数据」时代的产物；硬件已稳、断电损失由夜间收尾 agent 兜，镜像没有收益只有占用。
 *   - **只在「同一份会话文件可能被两个进程同时追加」时才动**：一条告警 + 一个分歧点快照，
 *     必要时（默认只在新来的进程上）fork 到自己的新会话文件，避免两个 writer 把历史写成双叉。
 *   - 唯一常驻落盘是**claim 心跳**（几行 JSON，不是历史副本）：`<stateRoot>/claims/<key>.json`，
 *     让「另一个 live pi 正拿着这份会话」可被立刻判定（pid 存活 + starttime 校验，pid 复用不算）。
 *
 * 检测三路信号（互相补齐）：
 *   1. claim 心跳：另一个本插件实例拿着同一会话文件（给出 pid/cwd，最快最准）。
 *   2. 外来增长：我们空闲时文件却变长/变短 ⇒ 有不带插件的 writer。
 *   3. /proc fd 扫描：有进程把该文件以写方式打开（抓长持有者；pi 是逐行 append，抓不到瞬时写）。
 *
 * 契约（外部消费者只认下面这些导出；只增不改，删/改名/改语义要 CORE_API_VERSION += 1）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

export const CORE_API_VERSION = 3;
export const STATE_DIRNAME = "session-integrity";
export const LEGACY_HISTORY_DIRNAME = "session-history";
export const CLAIM_VERSION = 1;

/** 心跳间隔（毫秒）。claim 超过 TTL 没刷新即视为「对方可能已经走了」。 */
export const DEFAULT_BEAT_MS = 15_000;
/** 心跳有效期：至少 45 s（= 3 个心跳周期）。 */
export const DEFAULT_TTL_MS = 45_000;
/** 尾行判定读的窗口。 */
const TAIL_WINDOW = 1024 * 1024;
/** inspect 默认扫描上限（超过只扫前段 + 报告未全扫）。 */
export const DEFAULT_SCAN_CAP = 32 * 1024 * 1024;
/** 尾行「新鲜度」阈值：mtime 比这更近 ⇒ 可能有活进程正在写，绝不动它。 */
export const FRESH_TAIL_MS = Number(
  process.env.PI_SESSION_INTEGRITY_FRESH_MS ?? process.env.PI_SESSION_GUARD_FRESH_MS ?? 5000,
);

// ---------------------------------------------------------------- 路径与开关

/** 环境变量取值：`PI_SESSION_INTEGRITY_*` 为准，`PI_SESSION_GUARD_*` 作兼容别名（改名前的旧名）。 */
export function envValue(suffix, fallback, env = process.env) {
  const next = env[`PI_SESSION_INTEGRITY_${suffix}`];
  if (next !== undefined && String(next).trim() !== "") return String(next).trim();
  const legacy = env[`PI_SESSION_GUARD_${suffix}`];
  if (legacy !== undefined && String(legacy).trim() !== "") return String(legacy).trim();
  return fallback;
}

export function enabled(env = process.env) {
  return envValue("OFF", "on", env).toLowerCase() !== "off";
}

/** fork 逃生：`newcomer`（默认，只有「后开同一会话」的进程让位）| `always` | `off`。 */
export function escapeMode(env = process.env) {
  const value = envValue("ESCAPE", "newcomer", env).toLowerCase();
  return ["newcomer", "always", "off"].includes(value) ? value : "newcomer";
}

/** 阻止「切进一个正被别人写的会话」：默认开。 */
export function cancelSwitchEnabled(env = process.env) {
  return envValue("CANCEL_SWITCH", "on", env).toLowerCase() !== "off";
}

export function resolveAgentDir(agentDir) {
  const explicit = typeof agentDir === "string" && agentDir.trim() ? agentDir.trim() : "";
  return explicit || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function stateRoot(opts = {}) {
  return path.join(resolveAgentDir(opts.agentDir), STATE_DIRNAME);
}

export function claimsDir(opts = {}) {
  return path.join(stateRoot(opts), "claims");
}

export function conflictRoot(opts = {}) {
  return path.join(stateRoot(opts), "conflicts");
}

export function repairRoot(opts = {}) {
  return path.join(stateRoot(opts), "repairs");
}

/** 0.3.0 及以前的全库影子镜像目录（本版本不再写；`legacyHistory()` 只读盘点）。 */
export function legacyHistoryRoot(opts = {}) {
  return path.join(resolveAgentDir(opts.agentDir), LEGACY_HISTORY_DIRNAME);
}

export function canonicalSessionPath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export function sessionKey(file) {
  return crypto.createHash("sha256").update(canonicalSessionPath(file)).digest("hex").slice(0, 32);
}

export function claimPath(file, opts = {}) {
  const pid = opts.pid ?? process.pid;
  // 一进程一个文件：**不能按会话归一个文件** —— 后来的进程会把前一个的登记覆盖掉，冲突就看不见了。
  return path.join(claimsDir(opts), `${sessionKey(file)}-${pid}.json`);
}

export function conflictDir(file, opts = {}) {
  return path.join(conflictRoot(opts), sessionKey(file));
}

// ---------------------------------------------------------------- 小工具

const nowIso = () => new Date().toISOString();
const stamp = () => nowIso().replace(/[:.]/g, "-");

function readRange(file, start, end) {
  if (end <= start) return Buffer.alloc(0);
  const length = end - start;
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(file, "r");
  try {
    let off = 0;
    while (off < length) {
      const got = fs.readSync(fd, buf, off, length - off, start + off);
      if (got === 0) break;
      off += got;
    }
    return off === length ? buf : buf.subarray(0, off);
  } finally {
    fs.closeSync(fd);
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** 原子写 JSON（tmp + rename）：并发写不会留半个文件。 */
function writeJson(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`,
  );
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
}

/** 文件里最后一个 `\n` 的绝对偏移（从尾部倒着扫窗口）。没有返回 -1。 */
export function lastNewlineOffset(file) {
  const size = fs.statSync(file).size;
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - TAIL_WINDOW);
    const buf = readRange(file, start, end);
    const nl = buf.lastIndexOf(10);
    if (nl >= 0) return start + nl;
    end = start;
  }
  return -1;
}

// ---------------------------------------------------------------- /proc 事实

/** 进程的 starttime（/proc/<pid>/stat 第 22 字段）；进程不在返回 null。用于排除 pid 复用。 */
export function procStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let stat;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  // comm 里可能带空格/括号，按最后一个 ")" 之后再切字段。
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return rest[19] ?? null; // 第 22 字段 = ")" 之后的第 20 个
}

export function procCmdline(pid) {
  try {
    return fs
      .readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\u0000")
      .filter(Boolean)
      .join(" ")
      .slice(0, 300);
  } catch {
    return "";
  }
}

/** 进程是否活着且（可选）starttime 对得上。 */
export function pidAlive(pid, startTime = null) {
  const live = procStartTime(pid);
  if (live === null) return false;
  if (startTime && String(startTime) !== live) return false;
  return true;
}

/** 写方式打开（O_WRONLY / O_RDWR）的 fd 才算 writer；只读者不算风险。 */
function fdIsWrite(fdInfoPath) {
  let info;
  try {
    info = fs.readFileSync(fdInfoPath, "utf8");
  } catch {
    return false;
  }
  const m = /^flags:\s*([0-7]+)/m.exec(info);
  if (!m) return false;
  const access = parseInt(m[1], 8) & 3; // 0 = O_RDONLY, 1 = O_WRONLY, 2 = O_RDWR
  return access === 1 || access === 2;
}

/**
 * 扫 /proc 找「以写方式打开着这个文件的活进程」（不含自己）。
 * pi 是逐行 appendFileSync（写一行就关 fd），所以这里抓的是长持有者；瞬时写靠 claim/增长信号。
 * @returns {Array<{pid:number, fd:number, cmdline:string}>}
 */
export function openWriters(file, opts = {}) {
  const target = canonicalSessionPath(file);
  const self = opts.selfPid ?? process.pid;
  const out = [];
  let pids;
  try {
    pids = fs.readdirSync("/proc");
  } catch {
    return out; // 没有 /proc：诚实返回空，不假装检测过
  }
  const skip = opts.skipPids ?? new Set();
  for (const name of pids) {
    if (name.charCodeAt(0) < 48 || name.charCodeAt(0) > 57) continue;
    const pid = Number(name);
    if (pid === self || skip.has(pid)) continue;
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue; // 别的用户的进程 / 已退出
    }
    for (const fd of fds) {
      let link;
      try {
        link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const candidate = link.endsWith(" (deleted)") ? link.slice(0, -10) : link;
      if (candidate !== target) continue;
      if (!fdIsWrite(`/proc/${pid}/fdinfo/${fd}`)) continue;
      out.push({ pid, fd: Number(fd), cmdline: procCmdline(pid) });
      break;
    }
  }
  return out;
}

// ---------------------------------------------------------------- claim 心跳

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
export function listClaims(opts = {}) {  let names;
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

/** claim 是否属于一个还活着的进程（pid 在 + starttime 对得上 + 心跳没过期）。 */export function claimAlive(claim, opts = {}) {
  if (!claim || typeof claim.pid !== "number") return false;
  if (claim.pid === (opts.selfPid ?? process.pid)) return false;
  if (!pidAlive(claim.pid, claim.startTime)) return false;
  const age = Date.now() - Date.parse(claim.updatedAt ?? "");
  if (!Number.isFinite(age)) return false;
  return age <= claimTtlMs(opts);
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

// ---------------------------------------------------------------- 主人指针（0.5.0）

/**
 * 「一个会话一个写者」的权威指针：`<stateRoot>/owners/<key>.owner.json`，用 O_CREAT|O_EXCL 建。
 *
 * 为什么不是「从 claim 里挑最早的那个」：claim 是**一进程一文件**（后来的进程不能覆盖前一个），
 * 天然排不出「谁是第一个」；同一毫秒双启只能靠 pid 兜底，而且依赖「双方都已写下 claim」的时间窗。
 * 指针是原子的：两个进程同时抢，只有一家建得出来，另一家读到同一份。
 *
 * per-pid claim 仍然保留（心跳/展示/pid 复用校验）；follower 也写 claim，只是 `mode:"follower"`，
 * 让主人看得见「谁在看」，但不被算成写者。
 */
export const OWNER_VERSION = 1;

export function ownersDir(opts = {}) {
  return path.join(stateRoot(opts), "owners");
}

export function ownerPath(file, opts = {}) {
  return path.join(ownersDir(opts), `${sessionKey(file)}.owner.json`);
}

export function readOwner(file, opts = {}) {
  return readJson(ownerPath(file, opts));
}

/** 指针是否属于一个还活着的进程（自己的指针当然算活；心跳过期 / starttime 不符 = 死主可接管）。 */
export function ownerAlive(owner, opts = {}) {
  if (!owner || typeof owner.pid !== "number") return false;
  if (owner.pid === (opts.selfPid ?? process.pid)) return true;
  if (!pidAlive(owner.pid, owner.startTime)) return false;
  const age = Date.now() - Date.parse(owner.updatedAt ?? "");
  return Number.isFinite(age) && age <= claimTtlMs(opts);
}

/** 一条 claim 是不是「写者」：活着且不是 follower。检测只看写者，跟随者不该触发告警。 */
export function claimIsWriter(claim, opts = {}) {
  if (!claim || claim.mode === "follower") return false;
  return claimAlive(claim, opts);
}

/**
 * 尝试成为这份会话的主人。
 * @returns {{ok:true, owner:object, adopted:boolean}|{ok:false, owner:object|null, reason:string}}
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

/** 刷自己那份指针（token 不符不动）。心跳过期 = 别人可以接手，所以主人必须定期刷。 */
export function refreshOwner(file, opts = {}) {
  const target = ownerPath(file, opts);
  const current = readJson(target);
  if (!current || (opts.token && current.token !== opts.token)) return null;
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

// ---------------------------------------------------------------- 分歧点快照

/**
 * 检测到多写风险时，给**这份文件**留一个一次性快照（gzip），同一批 writer 的同一段冲突只留一次。
 * 这不是每会话镜像：只在冲突发生那一刻写、只写一份，事后由 `cleanConflicts` 清理。
 * @returns {{dir:string, path:string|null, created:boolean, episode:string}}
 */
export function checkpointConflict(file, detection, opts = {}) {
  const dir = conflictDir(file, opts);
  const pids = detection.others.map((row) => row.pid).sort((a, b) => a - b);
  const episode = crypto
    .createHash("sha1")
    .update(`${pids.join(",")}|${detection.reasons.slice().sort().join(",")}`)
    .digest("hex")
    .slice(0, 12);
  const marker = path.join(dir, "episode.json");
  const seen = readJson(marker);
  if (seen?.episode === episode) return { dir, path: seen.snapshot ?? null, created: false, episode };

  fs.mkdirSync(dir, { recursive: true });
  let snapshot = null;
  try {
    const data = fs.readFileSync(detection.sessionFile);
    snapshot = path.join(dir, `${stamp()}-divergence.jsonl.gz`);
    fs.writeFileSync(snapshot, zlib.gzipSync(data, { level: 6 }), { mode: 0o600 });
  } catch {
    snapshot = null; // 读不到就只记事件，不假装有快照
  }
  writeJson(marker, {
    v: 1,
    episode,
    at: nowIso(),
    sessionFile: detection.sessionFile,
    reasons: detection.reasons,
    others: detection.others,
    size: detection.size,
    snapshot,
  });
  return { dir, path: snapshot, created: Boolean(snapshot), episode };
}

/** 盘点分歧点快照库（只读）。 */
export function listConflicts(opts = {}) {
  const root = conflictRoot(opts);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return { root, sessions: 0, snapshots: 0, bytes: 0, rows: [] };
  }
  let snapshots = 0;
  let bytes = 0;
  const rows = [];
  for (const entry of entries) {
    const dir = path.join(root, entry.name);
    const marker = readJson(path.join(dir, "episode.json"));
    let files = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    let size = 0;
    let shots = 0;
    for (const name of files) {
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        size += stat.size;
        if (name.endsWith(".jsonl.gz")) shots += 1;
      } catch {
        /* 统计不是关键路径 */
      }
    }
    snapshots += shots;
    bytes += size;
    rows.push({
      dir,
      size,
      snapshots: shots,
      at: marker?.at ?? null,
      sessionFile: marker?.sessionFile ?? null,
      reasons: marker?.reasons ?? [],
      others: marker?.others ?? [],
    });
  }
  rows.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
  return { root, sessions: rows.length, snapshots, bytes, rows };
}

/**
 * 清理分歧点快照：默认只报告；`write:true` 且 `olderThanDays > 0` 才删「事件早于 N 天」的目录。
 */
export function cleanConflicts(opts = {}) {
  const report = listConflicts(opts);
  const days = Number(opts.olderThanDays ?? 14);
  const cut = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  let removedBytes = 0;
  if (opts.write) {
    for (const row of report.rows) {
      const at = Date.parse(row.at ?? "");
      if (!Number.isFinite(at) || at >= cut) continue;
      try {
        fs.rmSync(row.dir, { recursive: true, force: true });
        removed += 1;
        removedBytes += row.size;
      } catch {
        /* 删不掉就留着，下次再报 */
      }
    }
  }
  return { ...report, olderThanDays: days, removed, removedBytes, write: Boolean(opts.write) };
}

// ---------------------------------------------------------------- 会话文件体检

/**
 * 检查一个会话文件：NUL 空洞、不可解析行、尾行是否完整。只读。
 * @returns {{missing:true}|{missing:false,size:number,mtimeMs:number,scanned:number,truncatedScan:boolean,
 *            lines:number,badLines:number,salvageable:number,nulLines:number,nulOffsets:number[],
 *            tailPartial:boolean,tailFresh:boolean,tailBytes:number,lastWriteMs:number}}
 */
export function inspect(file, opts = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { missing: true };
  }
  const scanCap = opts.maxScanBytes ?? DEFAULT_SCAN_CAP;
  const scanned = Math.min(stat.size, Math.max(0, scanCap));
  const head = scanned > 0 ? readRange(file, 0, scanned) : Buffer.alloc(0);

  const nulOffsets = [];
  for (let i = head.indexOf(0); i !== -1; i = head.indexOf(0, i + 1)) {
    if (nulOffsets.length < 10) nulOffsets.push(i);
  }

  const tailStart = Math.max(0, stat.size - TAIL_WINDOW);
  const tail =
    tailStart === 0 ? head.subarray(Math.max(0, head.length - TAIL_WINDOW)) : readRange(file, tailStart, stat.size);
  const lastNl = tail.lastIndexOf(10);
  const tailPartial = tail.length > 0 && lastNl !== tail.length - 1;
  const tailBytes = tailPartial ? tail.length - 1 - lastNl : 0;

  // 行级统计（只统计扫描窗口内；窗口末尾的半行由 tailPartial 单独表达，不重复算坏行）
  let lines = 0;
  let badLines = 0;
  let salvageable = 0;
  let nulLines = 0;
  if (head.length) {
    const parts = head.toString("utf8").split("\n");
    const dropLast = tailPartial || scanned < stat.size;
    for (let i = 0; i < parts.length; i += 1) {
      const line = parts[i];
      if (!line) continue;
      if (i === parts.length - 1 && dropLast) break;
      lines += 1;
      if (line.includes("\u0000")) nulLines += 1;
      else {
        try {
          JSON.parse(line);
        } catch {
          badLines += 1;
          if (salvageLine(line)) salvageable += 1;
        }
      }
    }
  }

  return {
    missing: false,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    scanned,
    truncatedScan: scanned < stat.size,
    lines,
    badLines,
    salvageable,
    nulLines,
    nulOffsets,
    tailPartial,
    tailFresh: tailPartial && Date.now() - stat.mtimeMs < FRESH_TAIL_MS,
    tailBytes,
    lastWriteMs: Date.now() - stat.mtimeMs,
  };
}

/**
 * 粘连行抢救：崩溃留下的半行会被下一次追加粘成一行，例如
 *   `{"type":"message","id":"half","mess{"type":"thinking_level_change",...}`
 * 半行本身永远补不回来，但**被粘在它后面的那条完整条目**是可救的。
 * 返回可救的条目（优先取最靠后、能解析且带 type 的切点），救不了返回 null。
 */
export function salvageLine(line) {
  if (!line || !line.includes('{"type"')) return null;
  let best = null;
  for (let i = line.indexOf('{"type"'); i !== -1; i = line.indexOf('{"type"', i + 1)) {
    if (i === 0) continue;
    const tail = line.slice(i);
    try {
      const entry = JSON.parse(tail);
      if (entry && typeof entry === "object" && typeof entry.type === "string") best = entry;
    } catch {
      /* 这个切点不行，继续往后试 */
    }
  }
  return best;
}

/**
 * 修掉不完整的尾行：先把孤儿字节落证到 `<stateRoot>/repairs/`，再把文件截到最后一个 `\n`。
 * 只动「最后一条没写完的消息」，不碰任何完整行；文件刚被写过（可能是活进程在追加）一律不动。
 * 这是唯一会改会话文件的操作，且只是去掉半行（不让下一次追加把半行粘成垃圾行）。
 */
export function repairTail(file, opts = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { repaired: false, reason: "missing" };
  }
  if (stat.size === 0) return { repaired: false, reason: "empty" };
  if (readRange(file, stat.size - 1, stat.size)[0] === 10) return { repaired: false, reason: "complete" };
  const ageMs = Date.now() - stat.mtimeMs;
  const minAgeMs = opts.minAgeMs ?? FRESH_TAIL_MS;
  if (ageMs < minAgeMs) return { repaired: false, reason: "fresh", ageMs, minAgeMs };
  const nl = lastNewlineOffset(file);
  if (nl < 0) return { repaired: false, reason: "no-newline" };

  const orphan = readRange(file, nl + 1, stat.size);
  const outDir = repairRoot(opts);
  fs.mkdirSync(outDir, { recursive: true });
  const orphanPath = path.join(outDir, `${stamp()}-${sessionKey(file)}-tail-orphan.bin`);
  fs.writeFileSync(orphanPath, orphan, { mode: 0o600 });
  fs.truncateSync(file, nl + 1);
  return { repaired: true, removedBytes: orphan.length, orphanPath };
}

// ---------------------------------------------------------------- 会话库盘点

/** 列出会话根目录下的会话文件（默认 `<agentDir>/sessions`；跳过 subagent-artifacts 里的 transcript）。 */
export function listSessionFiles(root, opts = {}) {
  const maxDepth = opts.maxDepth ?? 4;
  const files = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth && entry.name !== "subagent-artifacts") walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  };
  walk(root, 0);
  if (opts.allJsonl) return files;
  // 只认首行是会话头的文件（转写/导出的 jsonl 不是会话）
  return files.filter((file) => {
    try {
      const head = readRange(file, 0, Math.min(4096, fs.statSync(file).size));
      return head.toString("utf8").slice(0, 200).includes('"type":"session"');
    } catch {
      return false;
    }
  });
}

/**
 * 扫一个会话根目录，出「损坏行」清单（只读、纯信息；不再对应任何恢复副本）。
 * `writing` = 尾半行且刚被写过（可能是活进程正在追加，不算损坏）。
 */
export function auditSessions(opts = {}) {
  const root = opts.root ?? path.join(resolveAgentDir(opts.agentDir), "sessions");
  const candidates = listSessionFiles(root, opts);
  const rows = [];
  let scanned = 0;
  let damaged = 0;
  let writing = 0;
  let bytesScanned = 0;
  for (const file of candidates) {
    scanned += 1;
    const info = inspect(file, { maxScanBytes: opts.maxScanBytes ?? DEFAULT_SCAN_CAP });
    if (info.missing) continue;
    bytesScanned += info.size ?? 0;
    const isWriting = Boolean(info.tailPartial && info.tailFresh);
    const bad = (info.tailPartial && !isWriting) || info.nulLines > 0 || info.badLines > 0;
    if (!bad && !isWriting) continue;
    if (bad) damaged += 1;
    else writing += 1;
    rows.push({
      file,
      size: info.size,
      nulLines: info.nulLines,
      badLines: info.badLines,
      salvageable: info.salvageable,
      tailPartial: info.tailPartial,
      tailFresh: info.tailFresh ?? false,
      writing: isWriting,
      tailBytes: info.tailBytes,
    });
  }
  return { root, scanned, damaged, writing, rows, bytesScanned };
}

// ---------------------------------------------------------------- 旧影子库（只读 / 显式清理）

/**
 * 旧版（0.3.0）实例是不是**刚刚**同步过这份会话。
 *
 * 0.4.x 迁移期桥接：还在跑的 0.3.0 进程没有 claim 心跳，但它们仍在写
 * `<agentDir>/session-history/<key>/meta.json`（每 30 s / 轮次边界一次）。这份 meta 刚刚被更新过，
 * 就等价于「另一个活着的 pi 进程正在写这个会话文件」——用它是为了在迁移窗口里也不漏判。
 * 旧库删干净后这个信号自然消失。
 * @returns {{dir:string, ageMs:number, active:boolean, updatedAt:string|null, sessionFile:string|null}|null}
 */
export function legacyShadowActivity(file, opts = {}) {
  const dir = path.join(legacyHistoryRoot(opts), sessionKey(file));
  const metaFile = path.join(dir, "meta.json");
  const meta = readJson(metaFile);
  if (!meta) return null;
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(metaFile).mtimeMs;
  } catch {
    /* 用 meta.updatedAt 兜底 */
  }
  const parsed = Date.parse(meta.updatedAt ?? "");
  const last = Math.max(Number.isFinite(parsed) ? parsed : 0, mtimeMs);
  const ageMs = Date.now() - last;
  const ttl = Number(opts.legacyTtlMs ?? envValue("LEGACY_TTL_MS", 120_000));
  return {
    dir,
    ageMs,
    active: Number.isFinite(ageMs) && ageMs <= ttl,
    updatedAt: meta.updatedAt ?? null,
    sessionFile: meta.sessionFile ?? null,
  };
}

/**
 * 盘点 0.3.0 及以前留下的 `session-history/` 全库镜像（本版本只读，不再写）。
 * @returns {{root:string, exists:boolean, dirs:number, bytes:number}}
 */
export function legacyHistory(opts = {}) {
  const root = legacyHistoryRoot(opts);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return { root, exists: false, dirs: 0, bytes: 0 };
  }
  let bytes = 0;
  for (const entry of entries) {
    const walk = (dir) => {
      let names;
      try {
        names = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of names) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) walk(full);
        else {
          try {
            bytes += fs.statSync(full).size;
          } catch {
            /* 统计不是关键路径 */
          }
        }
      }
    };
    walk(path.join(root, entry.name));
  }
  return { root, exists: true, dirs: entries.length, bytes };
}

/** 删掉旧影子库。**默认 dry-run**；只有 `write:true` 才真删（删了不可恢复）。 */
export function purgeLegacyHistory(opts = {}) {
  const report = legacyHistory(opts);
  if (!opts.write) return { ...report, write: false, removed: false };
  try {
    fs.rmSync(report.root, { recursive: true, force: true });
    return { ...report, write: true, removed: true };
  } catch (error) {
    return { ...report, write: true, removed: false, error: String(error) };
  }
}
