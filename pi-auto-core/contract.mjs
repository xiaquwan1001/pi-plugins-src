/**
 * 只读「判活」契约（`pi-auto-unattended/contract`）：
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
 */
import path from "node:path";
import { agentDir, readJson, procStart } from "pi-plugin-kit";
import { readWaitingEntriesForSession, validExpectWake, waitingPath as waitingFilePath } from "./src/waiting.mjs";

/**
 * 判活契约的版本：消费方必须校验；不匹配 = 当拿不到（fail-open）。规范名 `AUTO_API_VERSION`。
 * v3 = additive：增 waiting / expectWake；reasons 增 waiting；parked/inactive 纳入 waiting；
 * nextWakeAt 追加 expectWake[].deadline（v1/v2 字段全保留、语义不变）。消费方接受 {2,3}。
 */
export const AUTO_API_VERSION = 3;
/** 旧名 alias（同值），与 mailbox 的 `MAILBOX_API_VERSION`/`CONTRACT_VERSION` 同例。 */
export const CONTRACT_VERSION = AUTO_API_VERSION;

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
 * @property {string|null} nextWakeAt v2：`idleDueAt` / 最早 pending timer 的 `dueAt` / 最早未结单 bg 的 deadline 三者最早（ISO；无则 null）；v3 追加 `expectWake[].deadline`
 * @property {boolean} waiting v3：有效 expectWake 条数 > 0（未过期/未撤回）
 * @property {Array<{source:string,since:string,deadline:string|null,ref?:string}>} expectWake v3：按 source+ref 稳定排序
 */

/** 委托 pi-plugin-kit `agentDir()`（默认只读 env）。 */
export function agentDirOf(env = process.env) {
	return agentDir(env);
}

/** `PI_AUTO_AGENT_STATE` 优先，否则 `<agentDir>/state/auto`（与 kit 的 `autoRoot()` 同式）。 */
export function autoRoot({ env = process.env, agentDir } = {}) {
	const fromEnv = typeof env?.PI_AUTO_AGENT_STATE === "string" ? env.PI_AUTO_AGENT_STATE.trim() : "";
	if (fromEnv) return fromEnv;
	return path.join(agentDir || agentDirOf(env), "state", "auto");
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
 * 这份状态文件的持有进程是不是 pid 现在这个进程（防 pid 复用）：只比 kit `procStart`。
 * 缺 procStart（旧版写下的文件）⇒ 只按 pid 还在处理，返回 true（不推翻）。
 */
const holderMatches = (pid, recordedProcStart) => {
	const actual = procStart(pid);
	if (actual === undefined) return false; // 进程不在（或没有 /proc）⇒ 不认这份状态
	if (typeof recordedProcStart !== "string" || recordedProcStart === "") return true;
	return recordedProcStart === actual;
};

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

const isOwnTimer = (entry, sessionId) => entry.origin === "shared" || (Boolean(entry.sessionId) && entry.sessionId === sessionId);
const isOwnBg = (job, sessionId) => job.origin === "shared" || (Boolean(job.sessionId) && job.sessionId === sessionId);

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
			if (!isOwnTimer(t, sid)) continue;
			pendingTimers += 1;
			wakeCandidates.push(t.dueAt);
		}
	}
	let pendingBg = 0;
	if (sid) {
		for (const job of readBgEntries(pid, opts)) {
			if (!isOwnBg(job, sid)) continue;
			if (job.settledAt) continue; // 已结单留档（等归属会话回来收货）不算等待
			pendingBg += 1;
			const deadline = bgDeadlineOf(job);
			if (deadline !== undefined) wakeCandidates.push(deadline);
		}
	}

	const idleDueAt = typeof state.idleDueAt === "string" ? state.idleDueAt : null;
	if (idleDueAt) wakeCandidates.push(idleDueAt);

	// v3 waiting：只认同 sessionId 的 waiting/<pid>.json，过滤过期条目（deadline=null 保留给 hub 30min 兜底）
	const rawExpectWake = sid ? readWaitingEntriesForSession(pid, sid, opts) : [];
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
	WAITING_SOURCES,
	WAITING_CONTRACT_VERSION,
	readWaitingEnvelope,
	readWaitingEntries,
	readWaitingEntriesForSession,
	removeWaitingEntries,
	resolveSessionPid,
	sortEntries,
	validExpectWake,
	waitingRoot,
	writeWaitingEntry,
	writeWaitingForSession,
} from "./src/waiting.mjs";
