/**
 * 只读「判活」契约（`pi-auto-core/contract`）出口：
 * （旧转发出口 `pi-auto-unattended/contract` 已退役删除；判活契约只保留本包这一发布出口。）
 * 给**进程外**消费方（`pi-hub` server 的空闲回收判定 / 活跃工作区徽标）判断一个 pi 会话是不是
 * **parked**——「还有活要干 / 会自己醒」，因此不该被当 dead-idle 回收。
 *
 * 口径与落点真源都在本包（与 `pi-mailbox/contract`、`pi-session-integrity/core` 同一先例）：
 * 消费方 import 本模块，**不要**自己拼 `<agentDir>/state/auto/...` 的路径或按私有字段判活——形状一变两边就漂。
 *
 * 本文件是纯 Node 叶子（只 import `node:` 内置与零依赖的 `pi-plugin-kit`）：零副作用（从不写盘）、
 * 无顶层 await、可被 CJS `require()` 直接加载。读不到 / 坏 JSON / 身份对不上 ⇒ 一律 **fail-open**
 * 成 `found:false, parked:false`（不误判成「有活」，回到消费方现状）。
 *
 * 状态落点（与 src/kit/paths.ts、units/timer/store.ts、units/bg/store.ts 同式）：
 *   autoRoot  = env.PI_AUTO_AGENT_STATE || <agentDir>/state/auto
 *   agentDir  = env.PI_CODING_AGENT_DIR  || $HOME/.pi/agent
 *   session-<pid>.json / timers/<pid>.json / bg/<pid>.json（都按 pi 进程 pid 一份，身份在内容里）
 *   等待箱（Q1 双轨 additive）：waiting/<pid>.json（在线投影，身份 pid+procStart+sessionId）+ waiting/by-session/<sessionId>.json（离线真源）；
 *   读路径合并两者并按 (source,ref) 去重（更晚 deadline 胜），读时剪掉过期条目（`deadline=null` 按 `since + WAITING_GRACE_MS` 判失效）。
 */
import path from "node:path";
import { agentDir, readJson } from "pi-plugin-kit";
import { autoRoot as autoRootOf } from "./src/paths.mjs";
import {
	WAITING_GRACE_MS,
	holderMatches,
	isOwnWaitingEntry,
	readWaitingEntriesForSession,
	validExpectWake,
	waitingPath as waitingFilePath,
} from "./src/waiting.mjs";

/**
 * 判活契约的版本：消费方必须校验；不匹配 = 当拿不到（fail-open）。规范名 `AUTO_API_VERSION`。
 * v3 = additive：增 waiting / expectWake；reasons 增 waiting；parked/inactive 纳入 waiting；
 * nextWakeAt 追加 expectWake[].deadline（v1/v2 字段全保留、语义不变）。
 * v4 = additive：把 hub 侧冻结的判活/回收派生层并入插件侧契约（常量 PARKED_GRACE_MS / WAITING_GRACE_MS /
 * OFF_IDLE_MS + 函数 normalizeAutoDetail / activeExpectWakeOf / isStaleWaiting / parkedStateOf /
 * isStaleParked / parkedExemptOf / wakeTimesOf）；v1/v2/v3 字段与导出全保留、语义不变。
 */
export const AUTO_API_VERSION = 4;
/** 旧名 alias（同值），与 mailbox 的 `MAILBOX_API_VERSION`/`CONTRACT_VERSION` 同例。 */
export const CONTRACT_VERSION = AUTO_API_VERSION;

/** timer/bg 档 grace（5min）：已逾期的 timer/bg 唤醒时刻超过它且无未来唤醒 ⇒ stale parked。 */
export const PARKED_GRACE_MS = 5 * 60 * 1000;
/** 显式 off 的空闲回收阈值（30s）：keepAlive=false 且无等待件时使用。 */
export const OFF_IDLE_MS = 30_000;

/**
 * 归一 `expectWake[]`（v3 additive）：坏条目丢弃，缺字段/坏形状 ⇒ 空表（fail-open）。
 * 条目形状 `{source, since, deadline|null, ref?}`；`source` 缺失的条目无法定身份，丢弃。
 */
function normalizeExpectWake(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const raw of v) {
    if (!raw || typeof raw !== "object") continue;
    const source = typeof raw.source === "string" ? raw.source : "";
    if (!source) continue;
    const entry = {
      source,
      since: typeof raw.since === "string" ? raw.since : "",
      deadline: typeof raw.deadline === "string" && raw.deadline ? raw.deadline : null,
    };
    if (typeof raw.ref === "string" && raw.ref) entry.ref = raw.ref;
    out.push(entry);
  }
  return out;
}

/** `nextWakeAt` = 旧候选（contract nextWakeAt / idleDueAt）与 `expectWake[].deadline` 里最早的一个。 */
function earliestWakeOf(base, expectWake) {
  let bestMs = base ? Date.parse(base) : NaN;
  let best = base || null;
  for (const entry of expectWake) {
    if (!entry.deadline) continue;
    const ms = Date.parse(entry.deadline);
    if (!Number.isFinite(ms)) continue;
    if (!Number.isFinite(bestMs) || ms < bestMs) {
      bestMs = ms;
      best = entry.deadline;
    }
  }
  return best;
}

/** `reasons[]`：contract 给的原样保留，再补上本归一能证出的原因（`waiting` 是 v3 新增词）。 */
function normalizeReasons(res, { keepAlive, pendingTimers, pendingBg, waiting }) {
  const out = [];
  const push = (v) => {
    if (typeof v === "string" && v && !out.includes(v)) out.push(v);
  };
  if (Array.isArray(res.reasons)) for (const v of res.reasons) push(v);
  if (keepAlive) push("keepAlive");
  if (pendingTimers > 0) push("timer");
  if (pendingBg > 0) push("bg");
  if (waiting) push("waiting");
  return out;
}

/** `expectWake[]` 里所有可解析的 deadline（ms 集合）：H1 用来把 waiting deadline 从 timer/bg 档剔除。 */
function expectDeadlineTimes(detail) {
  const out = new Set();
  const entries = detail && Array.isArray(detail.expectWake) ? detail.expectWake : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.deadline !== "string" || !entry.deadline) continue;
    const ms = Date.parse(entry.deadline);
    if (Number.isFinite(ms)) out.add(ms);
  }
  return out;
}

/**
 * 把 contract 返回的 v1/v2/v3 形状归一成消费方要的派生字段（缺字段按 v1 旧字段派生）。
 * `parked` 以 contract 自己的 `parked===true` 为准，v3 另并入 `waiting`（`parked = keepAlive || pendingWork || waiting`）。
 * v2 及更早没有 `waiting`/`expectWake` ⇒ 归一结果 `waiting:false` / `expectWake:[]`（原未引入前的行为不变）。
 */
export function normalizeAutoDetail(res) {
  if (!res || typeof res !== "object") {
    return {
      available: false,
      parked: false,
      keepAlive: false,
      pendingTimers: 0,
      pendingBg: 0,
      pendingWork: false,
      waiting: false,
      inactive: true,
      idleDueAt: null,
      nextWakeAt: null,
      baseNextWakeAt: null,
      expectWake: [],
      reasons: [],
      timerDueAts: [],
      bgDeadlines: [],
    };
  }
  const keepAlive = res.keepAlive === true;
  const pendingTimers = Number.isFinite(res.pendingTimers) ? res.pendingTimers : 0;
  const pendingBg = Number.isFinite(res.pendingBg) ? res.pendingBg : 0;
  const pendingWork = typeof res.pendingWork === "boolean" ? res.pendingWork : pendingTimers > 0 || pendingBg > 0;
  const expectWake = normalizeExpectWake(res.expectWake);
  // H3：坏输入 `waiting:true + expectWake:[]` —— `waiting` 只做原字段回显，不参与判活；
  // 展示/回收一律看 `expectWake` 条目（activeExpectWakeOf / parkedStateOf）。
  const waiting = res.waiting === true;
  const waitingEntries = expectWake.length > 0;
  const parked = res.parked === true || waitingEntries;
  const inactive = typeof res.inactive === "boolean" ? res.inactive : !keepAlive && !pendingWork && !waitingEntries;
  const idleDueAt = typeof res.idleDueAt === "string" && res.idleDueAt ? res.idleDueAt : null;
  const rawNextWakeAt = typeof res.nextWakeAt === "string" && res.nextWakeAt ? res.nextWakeAt : null;
  // H1：contract 的 nextWakeAt 可能把 expectWake[].deadline 并进最早候选（plugin describeSession 即如此）；
  // 命中任一 expectWake deadline 时剔除，回退 idleDueAt（timer/bg 另行由 timerDueAts/bgDeadlines 进入 wakeTimesOf），
  // 绝不把 waiting deadline 混入 timer/bg 的 5min stale 档。
  const expectDeadlineMs = expectDeadlineTimes({ expectWake });
  const rawNextMs = rawNextWakeAt !== null ? Date.parse(rawNextWakeAt) : NaN;
  const baseNextWakeAt = rawNextWakeAt !== null && !(Number.isFinite(rawNextMs) && expectDeadlineMs.has(rawNextMs)) ? rawNextWakeAt : idleDueAt;
  const nextWakeAt = earliestWakeOf(baseNextWakeAt, expectWake);
  const problem = typeof res.problem === "string" ? res.problem : "";
  // contract 不可用/身份不符（found:false 或 problem 非空）≠「用户显式 off」：回收按普通 IDLE_MS fail-open。
  const available = res.found !== false && !problem;
  const times = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" || typeof x === "number") : []);
  return {
    available,
    parked,
    keepAlive,
    pendingTimers,
    pendingBg,
    pendingWork,
    waiting,
    inactive,
    idleDueAt,
    nextWakeAt,
    baseNextWakeAt,
    expectWake,
    reasons: normalizeReasons(res, { keepAlive, pendingTimers, pendingBg, waiting: waitingEntries }),
    timerDueAts: times(res.timerDueAts),
    bgDeadlines: times(res.bgDeadlines),
  };
}

/**
 * 有效 `expectWake` 条目（Q4/Q7）：`deadline` 未到算有效；`deadline=null` 时从 `since` 起
 * 未超 `waitingGraceMs`（默认 `WAITING_GRACE_MS=30min`，**不复用** timer/bg 的 `PARKED_GRACE_MS=5min`）。
 * `deadline`/`since` 都解析不出 ⇒ 证不出有效（fail-open：按逾期处理，允许回收）。
 */
export function activeExpectWakeOf(detail, now = Date.now(), waitingGraceMs = WAITING_GRACE_MS) {
  if (!detail || typeof detail !== "object") return [];
  const entries = Array.isArray(detail.expectWake) ? detail.expectWake : [];
  const alive = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const hasDeadline = typeof entry.deadline === "string" && entry.deadline !== "";
    if (hasDeadline) {
      const deadlineMs = Date.parse(entry.deadline);
      if (Number.isFinite(deadlineMs) && deadlineMs > now) alive.push(entry);
      continue;
    }
    const sinceMs = Date.parse(String(entry.since ?? ""));
    if (Number.isFinite(sinceMs) && now - sinceMs <= waitingGraceMs) alive.push(entry);
  }
  return alive;
}

/**
 * stale waiting（Q4/Q7）：有 `expectWake` 条目但全部逾期（deadline 过期，或 deadline=null 超
 * `WAITING_GRACE_MS`）⇒ 可回收。无条目（v2 / 数据缺）⇒ 证不出 stale，保守返回 false（与 `isStaleParked` 同向）。
 */
export function isStaleWaiting(detail, now = Date.now(), waitingGraceMs = WAITING_GRACE_MS) {
  if (!detail || typeof detail !== "object") return false;
  const entries = Array.isArray(detail.expectWake) ? detail.expectWake : [];
  if (!entries.length) return false;
  return activeExpectWakeOf(detail, now, waitingGraceMs).length === 0;
}

/**
 * 展示与回收共用的唯一判据（Q4/Q5/D1/D2/H1/H3）：`parked`（待唤醒展示）、`exempt`（免回收）、
 * `thresholdOverride`（回收阈值覆盖：0=立刻可回收，offIdleMs=显式 off，null=用原阈值）、
 * `staleWaiting`、`staleParked`。
 *
 * 优先级（冻结 Q5/§2-4）：
 *   1. contract 不可用/身份不符（available=false）⇒ failOpen（调用方走旧布尔口径 / 原阈值）；
 *   2. `keepAlive===true` 永久豁免（stale waiting / stale parked 都不覆盖）；
 *   3. 未来到期 timer/bg（含未到期唤醒时刻，且确有等待件/等待条目）⇒ 豁免，不被 stale 档回收；
 *   4. 有效 waiting ⇒ 豁免（parked）；
 *   5. `keepAlive=false` 且无未来 timer/bg、全部等待/唤醒已逾期 ⇒ stale waiting / stale parked：
 *      `parked=false`、`exempt=false`、`thresholdOverride=0`（展示与回收同口径）；
 *   6. 仍有 pendingWork（宽限内/无时间信息）⇒ 豁免（保守）；
 *   7. 显式 off（`keepAlive=false` 且无等待件）⇒ `parked=false`、`thresholdOverride=offIdleMs`。
 * H3：坏输入 `waiting:true + expectWake:[]` 只看条目 ⇒ 无条目 ⇒ 走 off（fail-open 可回收，parked=false）。
 */
export function parkedStateOf(detail, now = Date.now(), { parkedGraceMs = PARKED_GRACE_MS, waitingGraceMs = WAITING_GRACE_MS, offIdleMs = OFF_IDLE_MS } = {}) {
  if (!detail || typeof detail !== "object" || detail.available === false) {
    return { parked: false, exempt: false, thresholdOverride: null, staleWaiting: false, staleParked: false, failOpen: true };
  }
  const keepAlive = detail.keepAlive === true;
  const pendingTimers = Number.isFinite(detail.pendingTimers) ? detail.pendingTimers : 0;
  const pendingBg = Number.isFinite(detail.pendingBg) ? detail.pendingBg : 0;
  const pendingWork = detail.pendingWork === true || pendingTimers > 0 || pendingBg > 0;
  const entries = Array.isArray(detail.expectWake) ? detail.expectWake : [];
  const activeWaiting = activeExpectWakeOf(detail, now, waitingGraceMs);
  const staleWaiting = entries.length > 0 && activeWaiting.length === 0;
  const times = wakeTimesOf(detail);
  const futureWake = times.some((t) => t > now);
  // D1：stale parked（timer/bg 档 grace）仅在 keepAlive=false 时生效；无时间信息保守 false（继续豁免）。
  const staleParked =
    !keepAlive &&
    pendingWork &&
    activeWaiting.length === 0 &&
    times.length > 0 &&
    !futureWake &&
    times.every((t) => now - t > parkedGraceMs);
  const base = { staleWaiting, staleParked, failOpen: false };
  if (keepAlive) return { ...base, parked: true, exempt: true, thresholdOverride: null };
  if (futureWake && (pendingWork || entries.length > 0)) return { ...base, parked: true, exempt: true, thresholdOverride: null };
  if (activeWaiting.length > 0) return { ...base, parked: true, exempt: true, thresholdOverride: null };
  if (staleWaiting || staleParked) {
    // D1/H1：有 pendingWork 但没有任何可用的 timer/bg 时间信息（例如 contract nextWakeAt 混入 waiting
    // deadline 后被剔除、idleDueAt 为空）⇒ 证不出 timer/bg 已逾期，保守豁免（不按 stale waiting 回收）。
    if (pendingWork && times.length === 0) return { ...base, parked: true, exempt: true, thresholdOverride: null };
    return { ...base, parked: false, exempt: false, thresholdOverride: 0 };
  }
  if (pendingWork) return { ...base, parked: true, exempt: true, thresholdOverride: null };
  return { ...base, parked: false, exempt: false, thresholdOverride: offIdleMs };
}

/**
 * 回收豁免判据（dispatch-r12 §1.2b/§1.2c；P4 #6 裁定修订；Q7 v3 增 waiting）：只要**真的还有等待件/用户要求保活**就免回收：
 * `pendingTimers > 0 || pendingBg > 0 || 有效 waiting || keepAlive`。
 * `keepAlive=true` 即豁免，不再要求 `idleDueAt != null`：pi-auto 6.0.0 起 idle 轻推默认关，`idleDueAt`
 * 通常为空，旧条件会把 keepAlive 且无 timer/bg 的会话按 dead-idle 在 `IDLE_MS` 后回收（违背保活语义）。
 * 显式 off（`keepAlive=false` 且无等待件）仍不豁免。
 * `detail` 为空（contract 不可用/无身份）返回 null，让调用方走 fail-open 的旧布尔口径。
 */
export function parkedExemptOf(detail, now = Date.now(), waitingGraceMs = WAITING_GRACE_MS) {
  if (!detail || typeof detail !== "object") return null;
  const state = parkedStateOf(detail, now, { waitingGraceMs });
  return state.failOpen ? null : state.exempt;
}

/** detail 里所有已知唤醒时刻（ms）：idleDueAt / nextWakeAt / 可选 timerDueAts / bgDeadlines。
 *
 * 用 `baseNextWakeAt`（不含 `expectWake[].deadline`）而不是展示用的 `nextWakeAt`：
 * timer/bg 的 5min stale 判定与 waiting 的 `WAITING_GRACE_MS` 分档，不能把 waiting deadline 混算进来。
 * 手搭的 detail 没有 `baseNextWakeAt` 时退回 `nextWakeAt`（v2 归一结果两者恒等）。
 */
export function wakeTimesOf(detail) {
  const out = [];
  if (!detail || typeof detail !== "object") return out;
  const expectMs = expectDeadlineTimes(detail);
  const push = (v, { skipExpectDeadline = false } = {}) => {
    if (v === null || v === undefined || v === "") return;
    const ms = typeof v === "number" ? v : Date.parse(String(v));
    if (!Number.isFinite(ms)) return;
    if (skipExpectDeadline && expectMs.has(ms)) return;
    out.push(ms);
  };
  push(detail.idleDueAt);
  // H1：手搭 detail 没有 baseNextWakeAt 时退回 nextWakeAt，但命中 expectWake deadline 就剔除。
  push(detail.baseNextWakeAt !== undefined ? detail.baseNextWakeAt : detail.nextWakeAt, { skipExpectDeadline: true });
  if (Array.isArray(detail.timerDueAts)) for (const v of detail.timerDueAts) push(v);
  if (Array.isArray(detail.bgDeadlines)) for (const v of detail.bgDeadlines) push(v);
  return out;
}

/**
 * stale parked（dispatch-r12 §1.2c）：本应被豁免，但所有已知唤醒时刻都已逾期超过 `graceMs`
 * 且没有任何未来唤醒 ⇒ 视为死等（timer/bg 丢了），允许回收。
 * 没有任何时间信息（旧 v1 contract 只有计数）⇒ 证不出 stale，保守返回 false（继续豁免）。
 * 有效 waiting（有 future deadline / 未超 WAITING_GRACE_MS）也算「有未来唤醒」⇒ 不算 stale
 * （stale waiting 走 isStaleWaiting，两档宽限不混用）。
 */
export function isStaleParked(detail, now = Date.now(), graceMs = PARKED_GRACE_MS, waitingGraceMs = WAITING_GRACE_MS) {
  return parkedStateOf(detail, now, { parkedGraceMs: graceMs, waitingGraceMs }).staleParked === true;
}




/**
 * 一个 pi 会话的「判活」结果。
 * v3：`parked = keepAlive || pendingWork || waiting`；`inactive = !keepAlive && !pendingWork && !waiting`
 * （`pendingWork = pendingTimers>0 || pendingBg>0`；`waiting = expectWake.length > 0`）。
 * @typedef {object} SessionLiveness
 * @property {boolean} found 状态文件存在且身份核对通过
 * @property {boolean} parked 还有活要干 / 会自己醒（消费方据此免回收）
 * @property {boolean} keepAlive `auto_switch on`
 * @property {string|null} phase
 * @property {string|null} idleDueAt 下次 idle 轻推时刻（ISO）
 * @property {number} pendingTimers 本会话未触发的计时器条数（含已 overdue 但还挂着的）
 * @property {number} pendingBg 本会话未结单的后台命令条数（deadline 过了也算）
 * @property {string[]} reasons `["keepAlive"|"timer"|"bg"]`
 * @property {string} problem 非空 = 为什么 fail-open（诊断用；`no-pid`/`no-state`/`session-mismatch`/`cwd-mismatch`）
 * @property {boolean} pendingWork v2：`pendingTimers>0 || pendingBg>0`（有等待件，不管 keepAlive）
 * @property {boolean} inactive v2：`!keepAlive && !pendingWork`（auto 侧已收工且无待办）
 * @property {string|null} nextWakeAt v2：`idleDueAt` / 最早 pending timer 的 `dueAt` / 最早未结单 bg 的 deadline 三者最早（ISO；无则 null）；v3 追加 `expectWake[].deadline`（仅非 null deadline 进候选）
 * @property {boolean} waiting v3：有效 expectWake 条数 > 0（未过期/未撤回；`deadline=null` 条目按 `since + WAITING_GRACE_MS` 判过期）
 * @property {Array<{source:"mailbox"|"taskboard",since:string,deadline:string|null,ref:string}>} expectWake v3：按 source+ref 稳定排序；
 *   `since` = 最近一次同 source+ref 登记/刷新时间（等待窗口从它起算）；`ref` 必填（缺 source/ref 的条目丢弃）
 */

/** 委托 pi-plugin-kit `agentDir()`（默认只读 env）。 */
export function agentDirOf(env = process.env) {
	return agentDir(env);
}

/** `PI_AUTO_AGENT_STATE` 优先，否则 `<agentDir>/state/auto`；薄委托 `src/paths.mjs#autoRoot(opts)`（唯一实现）。 */
export function autoRoot(opts = {}) {
	return autoRootOf(opts);
}

/** `<autoRoot>/session-<pid>.json` */
export function statePath(pid, opts = {}) {
	return path.join(autoRoot(opts), `session-${pid}.json`);
}

/** `<autoRoot>/timers/<pid>.json` */
export function timersPath(pid, opts = {}) {
	return path.join(autoRoot(opts), "timers", `${pid}.json`);
}

/** `<autoRoot>/bg/<pid>.json` */
export function bgIndexPath(pid, opts = {}) {
	return path.join(autoRoot(opts), "bg", `${pid}.json`);
}

/** `<autoRoot>/waiting/<pid>.json`（v3 additive） */
export function waitingPath(pid, opts = {}) {
	return waitingFilePath(pid, opts);
}

/**
 * `session-<pid>.json`（AutoState 形状，原样返回盘上内容）；身份不符/坏件返 null。
 * @param {number} pid
 * @param {{env?:NodeJS.ProcessEnv, agentDir?:string}} [opts]
 */
export function readAutoState(pid, opts = {}) {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	const disk = readJson(statePath(pid, opts));
	if (!disk || typeof disk !== "object") return null;
	if (Number(disk.pid) !== pid) return null;
	if (!holderMatches(pid, disk.procStart)) return null;
	return disk;
}

/** `timers/<pid>.json` 的条目（v1 裸数组 / v2 信封都认）；坏件/pid 复用按没有处理。 */
export function readTimerEntries(pid, opts = {}) {
	if (!Number.isInteger(pid) || pid <= 0) return [];
	const disk = readJson(timersPath(pid, opts));
	if (!disk) return [];
	const entries = Array.isArray(disk) ? disk : Array.isArray(disk.entries) ? disk.entries : [];
	if (!Array.isArray(disk) && !holderMatches(pid, disk?.procStart)) return [];
	return entries.filter((t) => t && typeof t.dueAt === "number" && typeof t.id === "string");
}

/** `bg/<pid>.json` 的条目（v1/v2 都认）；坏件/pid 复用按没有处理。 */
export function readBgEntries(pid, opts = {}) {
	if (!Number.isInteger(pid) || pid <= 0) return [];
	const disk = readJson(bgIndexPath(pid, opts));
	if (!disk) return [];
	const entries = Array.isArray(disk) ? disk : Array.isArray(disk.entries) ? disk.entries : [];
	if (!Array.isArray(disk) && !holderMatches(pid, disk?.procStart)) return [];
	return entries.filter((job) => job && typeof job.pid === "number" && job.pid > 1);
}

/** 后台命令的默认超时保底（与 src/units/bg/store.ts `DEFAULT_BG_TIMEOUT_MS` 同值）。 */
export const DEFAULT_BG_TIMEOUT_MS = 6 * 3_600_000;

/**
 * 一条 bg 条目的超时线（毫秒时间戳）——与 `src/units/bg/store.ts` 的 `bgDeadlineAt` 同式：
 * 有 `deadlineAt` 用它；否则 `startedAt + (timeoutMs || 默认)`；都没有返回 undefined（不猜）。
 * @param {Record<string, any>} job
 * @returns {number|undefined}
 */
function bgDeadlineOf(job) {
	const explicit = typeof job.deadlineAt === "string" && job.deadlineAt !== "" ? Date.parse(job.deadlineAt) : Number.NaN;
	if (Number.isFinite(explicit)) return explicit;
	const started = typeof job.startedAt === "string" && job.startedAt !== "" ? Date.parse(job.startedAt) : Number.NaN;
	const timeout = Number(job.timeoutMs);
	const base = timeout > 0 ? timeout : DEFAULT_BG_TIMEOUT_MS;
	return Number.isFinite(started) ? started + base : undefined;
}

/** 把候选时刻（毫秒数字或 ISO 字符串）取最小并转 ISO；无合法候选 ⇒ null。 */
function earliestIso(candidates) {
	let best = Number.POSITIVE_INFINITY;
	for (const raw of candidates) {
		const ms = typeof raw === "number" ? raw : typeof raw === "string" && raw !== "" ? Date.parse(raw) : Number.NaN;
		if (Number.isFinite(ms) && ms < best) best = ms;
	}
	return Number.isFinite(best) ? new Date(best).toISOString() : null;
}

/**
 * 判断这个 pi 会话是不是「parked」。
 *
 * 身份核对：`pid`（+ `procStart` 防 pid 复用）**与 `sessionId`** 都对上才算同一个会话；
 * 同 pid 的 `/new` / `/handoff` 换了会话 ⇒ 旧状态不算到新会话头上（`session-mismatch`）。
 * `cwd` 给了也核对（不一致 = 不是同一会话）。
 * 计时器 / 后台命令的归属按条目自己的 `sessionId` / `origin:"shared"` 口径；v1 老条目（无 sessionId）不算。
 * 已 overdue 但还挂着的 timer、deadline 过了但未结单的 bg 都算 pending（由 pi-auto 自己收）。
 *
 * @param {{pid:number|null|undefined, sessionId?:string|null, cwd?:string|null, now?:number, env?:NodeJS.ProcessEnv, agentDir?:string}} [input]
 * @returns {SessionLiveness}
 */
export function describeSession(input = {}) {
	const { pid, sessionId, cwd, env = process.env, agentDir } = input ?? {};
	/** @type {SessionLiveness} */
	const empty = {
		found: false,
		parked: false,
		keepAlive: false,
		phase: null,
		idleDueAt: null,
		pendingTimers: 0,
		pendingBg: 0,
		reasons: [],
		problem: "",
		pendingWork: false,
		inactive: true, // fail-open：keepAlive=false && pendingWork=false ⇒ 消费方按「不活跃（可回收）」处理
		nextWakeAt: null,
		waiting: false,
		expectWake: [],
	};
	if (!Number.isInteger(pid) || pid <= 0) return { ...empty, problem: "no-pid" };
	const opts = { env, agentDir };
	const state = readAutoState(pid, opts);
	if (!state) return { ...empty, problem: "no-state" };
	if (sessionId && state.sessionId !== sessionId) return { ...empty, problem: "session-mismatch" };
	if (cwd && state.cwd && state.cwd !== cwd) return { ...empty, problem: "cwd-mismatch" };

	const keepAlive = state.keepAlive === true;
	const sid = sessionId || state.sessionId || "";
	const now = Number.isFinite(input?.now) ? input.now : Date.now();

	let pendingTimers = 0;
	/** @type {Array<number|string>} */
	const wakeCandidates = [];
	if (sid) {
		for (const t of readTimerEntries(pid, opts)) {
			if (!isOwnWaitingEntry(t, sid)) continue;
			pendingTimers += 1;
			wakeCandidates.push(t.dueAt);
		}
	}
	let pendingBg = 0;
	if (sid) {
		for (const job of readBgEntries(pid, opts)) {
			if (!isOwnWaitingEntry(job, sid)) continue;
			if (job.settledAt) continue; // 已结单留档（等归属会话回来收货）不算等待
			pendingBg += 1;
			const deadline = bgDeadlineOf(job);
			if (deadline !== undefined) wakeCandidates.push(deadline);
		}
	}

	const idleDueAt = typeof state.idleDueAt === "string" ? state.idleDueAt : null;
	if (idleDueAt) wakeCandidates.push(idleDueAt);

	// v3 waiting：合并 by-session 等待箱 + 在线 pid 投影，过滤过期条目（deadline=null 按 since + WAITING_GRACE_MS）
	// 读路径与展示同一观察时刻 `now`（读时剪枝与 validExpectWake 同源，避免两处时钟不一致）。
	const rawExpectWake = sid ? readWaitingEntriesForSession(pid, sid, { ...opts, now }) : [];
	const expectWake = validExpectWake(rawExpectWake, now);
	const waiting = expectWake.length > 0;
	for (const entry of expectWake) {
		if (entry.deadline) wakeCandidates.push(entry.deadline);
	}

	const reasons = [];
	if (keepAlive) reasons.push("keepAlive");
	if (pendingTimers > 0) reasons.push("timer");
	if (pendingBg > 0) reasons.push("bg");
	if (waiting) reasons.push("waiting");

	const pendingWork = pendingTimers > 0 || pendingBg > 0;
	return {
		found: true,
		parked: reasons.length > 0,
		keepAlive,
		phase: typeof state.phase === "string" ? state.phase : null,
		idleDueAt,
		pendingTimers,
		pendingBg,
		reasons,
		problem: "",
		pendingWork,
		inactive: !keepAlive && !pendingWork && !waiting,
		nextWakeAt: earliestIso(wakeCandidates),
		waiting,
		expectWake,
	};
}

/**
 * 只看布尔：`describeSession(input).parked`。
 * @param {Parameters<typeof describeSession>[0]} [input]
 * @returns {boolean}
 */
export function sessionParked(input = {}) {
	return describeSession(input).parked;
}

export {
	WAITING_GRACE_MS,
	WAITING_SOURCES,
	WAITING_CONTRACT_VERSION,
	pruneWaiting,
	readWaitingBySessionEnvelope,
	readWaitingEnvelope,
	readWaitingEntries,
	readWaitingEntriesForSession,
	removeWaitingEntries,
	removeWaitingForSession,
	resolveSessionPid,
	sortEntries,
	validExpectWake,
	waitingBySessionDir,
	waitingBySessionPath,
	waitingRoot,
	writeWaitingEntry,
	writeWaitingForSession,
} from "./src/waiting.mjs";
