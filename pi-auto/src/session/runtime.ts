/**
 * 会话侧的运行期闭包：**一次会话进程一份**的可变状态 + 需要它的动作。
 *
 * 只属于会话：开关（keepAlive）、轮次、idle 预算、交接线、夜间提醒。计时器/后台命令的句柄在
 * `src/jobs/runtime.ts`（另一个扩展入口），两半只共享 `src/core` 与磁盘契约。
 *
 * 约束：
 *   - 磁盘状态（`session-<pid>.json`）是权威，这里只缓存本次会话的最新快照。
 *   - 不发消息：投递通道只有 pi-mailbox 的文件信箱（`enqueueMailbox`）。
 *   - 句柄一律 `unref()`，不拖住进程退出。
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	agentDir,
	audit,
	isBootSession,
	procStartTime,
	readState,
	slugFor,
	STATUS_KEY,
	writeState,
} from "../core/paths.ts";
import { envDefaultOn, initialKeepAlive, readConfig, writeConfig } from "../core/config.ts";
import { mailboxRoot, purgeAutoMailbox } from "../core/mailbox.ts";
import type { AutoState } from "../core/paths.ts";
import type { AutoConfig } from "../core/config.ts";
import { readTimers, writeTimers } from "../jobs/timers.ts";
import {
	armIdle as idleArm,
	clearIdle as idleClear,
	fireIdle as idleFire,
	resetIdleBudget as idleReset,
	scheduleNudge as idleNudge,
} from "./idle.ts";

/** 待派的交接 brief（auto = 上下文到线自动交接；renew = 批次完成交棒）。 */
export interface PendingHandoff {
	text: string;
	kind: "auto" | "renew";
}

/** 上一次 off 清场的结果，供工具/命令回报（不影响状态文件）。 */
export interface ClearedPending {
	timers: number;
	files: number;
}

/** 首装配置（惰性读）。 */
export interface FirstRun {
	justInstalled: boolean;
	cfg: AutoConfig;
}

/**
 * 回灌的兜底新鲜度闸：只在状态文件没写 `procStart`（旧版扩展写下的）时生效。
 * 有 `procStart` 时按进程身份判（pid 相同但启动时刻不同 = 别人的状态）。
 */
export const REHYDRATE_MAX_AGE_MS = 10 * 60_000;

/** 「活动时间刷新」（`tool_execution_start`）的最小间隔，`PI_AUTO_ACTIVITY_TOUCH_MS` 可覆盖。 */
const DEFAULT_ACTIVITY_TOUCH_MS = 30_000;

function activityTouchMs(): number {
	const raw = (process.env.PI_AUTO_ACTIVITY_TOUCH_MS ?? "").trim();
	if (!raw) return DEFAULT_ACTIVITY_TOUCH_MS;
	const ms = Number(raw);
	return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_ACTIVITY_TOUCH_MS;
}

export interface Runtime {
	pi: ExtensionAPI;
	state: AutoState | undefined;
	inflight: boolean;
	lastOutcome: string;
	nudgeAttempts: number;
	nudgeTimer: ReturnType<typeof setTimeout> | undefined;
	idleTimer: ReturnType<typeof setTimeout> | undefined;
	nightTimer: ReturnType<typeof setTimeout> | undefined;
	ctxRef: ExtensionContext | undefined;
	pendingHandoff: PendingHandoff | undefined;
	firstRun: FirstRun | undefined;
	lastCleared: ClearedPending | null;
	ensureFirstRun(): FirstRun;
	contextPercent(ctx: ExtensionContext): number | null;
	handoffExtensionInstalled(): boolean;
	clearIdle(): void;
	resetIdleBudget(reason: string): void;
	fireIdle(): void;
	armIdle(cur: AutoState): void;
	paintStatus(ctx?: ExtensionContext): void;
	rehydrate(ctx: ExtensionContext, disk: AutoState | null): AutoState | undefined;
	touch(ctx: ExtensionContext, patch?: Partial<AutoState>): AutoState;
	touchActivity(ctx: ExtensionContext): void;
	saveState(next?: AutoState): void;
	clearPendingForOff(cwd: string): ClearedPending;
	setKeepAlive(ctx: ExtensionContext, enabled: boolean, by: "agent" | "command", note?: string): AutoState;
	scheduleNudge(now: AutoState, reason: string): void;
}

export function createRuntime(pi: ExtensionAPI): Runtime {
	let state: AutoState | undefined;
	let inflight = false;
	let nudgeTimer: ReturnType<typeof setTimeout> | undefined;
	let nudgeAttempts = 0;
	let lastOutcome = "completed";
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let nightTimer: ReturnType<typeof setTimeout> | undefined;
	let lastCleared: ClearedPending | null = null;
	let ctxRef: ExtensionContext | undefined;
	let pendingHandoff: PendingHandoff | undefined;
	let firstRun: FirstRun | undefined;
	let lastActivityTouchAt = 0;

	/** 首次运行就把配置写盘（= 「安装」时刻），并返回本进程用的那份。 */
	const ensureFirstRun = (): FirstRun => {
		if (firstRun) return firstRun;
		let cfg = readConfig();
		const justInstalled = !cfg;
		if (!cfg) {
			cfg = { version: 1, installedAt: new Date().toISOString(), defaultOn: envDefaultOn() };
			writeConfig(cfg);
		}
		firstRun = { justInstalled, cfg };
		return firstRun;
	};

	/** 与 footer / context_usage 同一个数；拿不到就是 null（不猜）。 */
	const contextPercent = (ctx: ExtensionContext): number | null => {
		try {
			const usage = ctx.getContextUsage?.();
			const pct = usage?.percent;
			return typeof pct === "number" && Number.isFinite(pct) ? pct : null;
		} catch {
			return null;
		}
	};

	/** auto 模式要求 pi-agent-handoff 已装：settings 里没有就当 remind，别派一个不存在的命令。 */
	const handoffExtensionInstalled = (): boolean => {
		try {
			const raw = fs.readFileSync(path.join(agentDir(), "settings.json"), "utf8");
			return /pi-agent-handoff/.test(raw);
		} catch {
			return false;
		}
	};

	/** 底栏：`auto on #12`（开关 + 本轮计数；等待件由作业侧另一段显示）。 */
	const paintStatus = (ctx?: ExtensionContext): void => {
		const c = ctx ?? ctxRef;
		if (!c || !state) return;
		const bits = [`auto ${state.keepAlive ? "on" : "off"}`];
		if (state.rounds) bits.push(`#${state.rounds}`);
		try {
			c.ui?.setStatus?.(STATUS_KEY, bits.join(" "));
		} catch {
			/* print/json 模式没有状态行 */
		}
	};

	/**
	 * 换会话回灌（`/new`、`/reload` 只重建扩展实例，pid 与 cwd 不变）：不回灌就把 idle 预算、
	 * 交接线进度写成默认值。保留跨会话累计的账，重置属于「这一次会话」的字段。
	 */
	const rehydrate = (ctx: ExtensionContext, disk: AutoState | null): AutoState | undefined => {
		if (!disk || disk.pid !== process.pid || disk.cwd !== ctx.cwd) return undefined;
		const ownProcStart = procStartTime();
		if (disk.procStart && ownProcStart) {
			if (disk.procStart !== ownProcStart) return undefined;
		} else {
			const stamp = Date.parse(String(disk.updatedAt ?? ""));
			if (!Number.isFinite(stamp) || Date.now() - stamp > REHYDRATE_MAX_AGE_MS) return undefined;
		}
		state = {
			...disk,
			sessionId: ctx.sessionManager?.getSessionId?.() ?? disk.sessionId,
			boot: isBootSession(),
			rounds: 0,
			outcome: "completed",
			phase: "start",
			lastNudgeAt: null,
			idleDueAt: null,
			contextPercentMax: null,
			startedAt: new Date().toISOString(),
		};
		return state;
	};

	/** 唯一的写盘口径：补上本进程的 `procStart` 后整份写盘。 */
	const saveState = (next?: AutoState): void => {
		state = next ?? state;
		if (!state) return;
		state.procStart = procStartTime();
		writeState(state);
	};

	const touch = (ctx: ExtensionContext, patch: Partial<AutoState> = {}): AutoState => {
		ctxRef = ctx;
		const now = new Date().toISOString();
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
		state ??= {
			pid: process.pid,
			cwd: ctx.cwd,
			slug: slugFor(ctx.cwd),
			sessionId,
			boot: isBootSession(),
			// 首装默认开（配置里的 defaultOn）；自动化会话恒开；`PI_AUTO_DEFAULT_ON=0` 可关
			keepAlive: initialKeepAlive(ensureFirstRun().cfg),
			rounds: 0,
			outcome: "completed",
			phase: "start",
			lastNudgeAt: null,
			startedAt: now,
			updatedAt: now,
		};
		state = { ...state, ...patch, cwd: ctx.cwd, slug: slugFor(ctx.cwd), sessionId, updatedAt: now };
		saveState();
		paintStatus(ctx);
		return state;
	};

	/**
	 * 节流版 `touch`（`tool_execution_start` 用）：距上次 < `PI_AUTO_ACTIVITY_TOUCH_MS` 整次跳过。
	 * 用途只是给「会话是否还活着」留活动时间，分钟级精度足够，不必每个工具调用都整份写盘。
	 */
	const touchActivity = (ctx: ExtensionContext): void => {
		const nowMs = Date.now();
		if (nowMs - lastActivityTouchAt < activityTouchMs()) return;
		lastActivityTouchAt = nowMs;
		touch(ctx);
	};

	/** 收工清场：撤掉本会话待响计时器 + 扣下信箱里未投递的 pi-auto 件。 */
	const clearPendingForOff = (cwd: string): ClearedPending => {
		const before = readTimers();
		const keep = before.filter((t) => t.cwd && t.cwd !== cwd);
		if (keep.length !== before.length) writeTimers(keep);
		const { files } = purgeAutoMailbox(path.join(mailboxRoot(), "inbox", String(process.pid)), cwd);
		paintStatus();
		return { timers: before.length - keep.length, files };
	};

	const setKeepAlive = (ctx: ExtensionContext, enabled: boolean, by: "agent" | "command", note?: string): AutoState => {
		const next = touch(ctx, { keepAlive: enabled });
		if (enabled) {
			// 人/agent 重新 on = 重新授权：当天 idle 次数重新起算
			rt.clearIdle();
			rt.resetIdleBudget("switch-on");
		} else {
			const cleared = clearPendingForOff(next.cwd);
			lastCleared = cleared;
			if (cleared.timers || cleared.files) audit({ kind: "off-cleared", by, cwd: next.cwd, ...cleared });
		}
		audit({ kind: enabled ? "on" : "off", by, cwd: next.cwd, note: note ?? null, rounds: next.rounds });
		return next;
	};

	const rt: Runtime = {
		pi,
		get state() {
			return state;
		},
		set state(next: AutoState | undefined) {
			state = next;
		},
		get inflight() {
			return inflight;
		},
		set inflight(next: boolean) {
			inflight = next;
		},
		get lastOutcome() {
			return lastOutcome;
		},
		set lastOutcome(next: string) {
			lastOutcome = next;
		},
		get nudgeAttempts() {
			return nudgeAttempts;
		},
		set nudgeAttempts(next: number) {
			nudgeAttempts = next;
		},
		get nudgeTimer() {
			return nudgeTimer;
		},
		set nudgeTimer(next: ReturnType<typeof setTimeout> | undefined) {
			nudgeTimer = next;
		},
		get idleTimer() {
			return idleTimer;
		},
		set idleTimer(next: ReturnType<typeof setTimeout> | undefined) {
			idleTimer = next;
		},
		get nightTimer() {
			return nightTimer;
		},
		set nightTimer(next: ReturnType<typeof setTimeout> | undefined) {
			nightTimer = next;
		},
		get ctxRef() {
			return ctxRef;
		},
		set ctxRef(next: ExtensionContext | undefined) {
			ctxRef = next;
		},
		get pendingHandoff() {
			return pendingHandoff;
		},
		set pendingHandoff(next: PendingHandoff | undefined) {
			pendingHandoff = next;
		},
		get firstRun() {
			return firstRun;
		},
		set firstRun(next: FirstRun | undefined) {
			firstRun = next;
		},
		get lastCleared() {
			return lastCleared;
		},
		set lastCleared(next: ClearedPending | null) {
			lastCleared = next;
		},
		ensureFirstRun,
		contextPercent,
		handoffExtensionInstalled,
		clearIdle: () => idleClear(rt),
		resetIdleBudget: (reason: string) => idleReset(rt, reason),
		fireIdle: () => idleFire(rt),
		armIdle: (cur: AutoState) => idleArm(rt, cur),
		paintStatus,
		rehydrate,
		touch,
		touchActivity,
		saveState,
		clearPendingForOff,
		setKeepAlive,
		scheduleNudge: (now: AutoState, reason: string) => idleNudge(rt, now, reason),
	};
	return rt;
}
