/**
 * 会话单元的运行期闭包：**一次会话进程一份**的可变状态 + 需要它的动作。
 *
 * 边界：
 *   - 磁盘状态（`session-<pid>.json`）是权威，这里只缓存本实例最新快照；
 *   - 不自己发消息（只经注入的 `wake` port），不直接认识 timer/bg（只经 `pending` / `dropWaiting` port）；
 *   - 句柄一律 `unref()`，不拖住进程退出。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit, procStartTime } from "../../kit/paths.ts";
import { cancel, guard, once } from "../../kit/schedule.ts";
import type { Waker } from "../../kit/wake.ts";
import { initialKeepAlive, readState, rehydrateState, writeState } from "../../kit/state.ts";
import type { AutoState } from "../../kit/state.ts";
import * as idle from "./idle.ts";
import type { NudgeOptions } from "./idle.ts";
import { clearNextMarker } from "./marker.ts";

export const STATUS_KEY = "pi-auto";

/** 入口注入的 port（units 之间零 import 的桥）。 */
export interface SessionPorts {
	wake: Waker;
	/** 当前有多少等待件（有就不排 idle 轻推）。 */
	pending(): { timers: number; jobs: number; nextDue: number | null };
	/** 收工清场：撤掉这个 cwd 的待响计时器，返回撤掉的条数。 */
	dropWaiting(cwd: string): number;
	/** 底栏附加段（`tm1@15:06 bg1`）。 */
	statusSegments(): string[];
}

/**
 * 待派的交接 brief（auto = 上下文到线自动交接；renew = 批次完成交棒）。
 *
 * `seq` 是兜底句柄的代际号：每次挂兜底抬一格，回调只处理「自己那一代」的 pending ——
 * 早先挂的兜底不许动之后才置位的 pending（否则显式交棒会被静默吞掉）。
 */
export interface ClearedPending {
	timers: number;
	files: number;
}

/** 「活动时间刷新」（`tool_execution_start`）的最小间隔。 */
const DEFAULT_ACTIVITY_TOUCH_MS = 30_000;

function activityTouchMs(): number {
	const raw = (process.env.PI_AUTO_ACTIVITY_TOUCH_MS ?? "").trim();
	if (!raw) return DEFAULT_ACTIVITY_TOUCH_MS;
	const ms = Number(raw);
	return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_ACTIVITY_TOUCH_MS;
}

export interface SessionRuntime {
	pi: ExtensionAPI;
	ports: SessionPorts;
	state: AutoState | undefined;
	inflight: boolean;
	lastOutcome: string;
	/** 本轮结局的原始错误文本（`agent_end` 里从 assistant.stopReason==="error" 抓）；只用于错误分类与轻推话术。 */
	lastError: string | undefined;
	nudgeAttempts: number;
	nudgeTimer: ReturnType<typeof setTimeout> | undefined;
	idleTimer: ReturnType<typeof setTimeout> | undefined;
	/** settle 兜底句柄（`armSettleFallback`）：同样必须随 `session_shutdown` 撤掉。 */
	settleTimer: ReturnType<typeof setTimeout> | undefined;
	ctxRef: ExtensionContext | undefined;
	/** 已经就「交接不可用」提醒过一次（本包的提醒文案纪律：同一会话不重复刷同一条消息）。 */
	channelWarned: boolean;
	lastCleared: ClearedPending | null;
	contextPercent(ctx: ExtensionContext): number | null;
	clearIdle(): void;
	resetIdleBudget(reason: string): void;
	fireIdle(): void;
	armIdle(cur: AutoState): void;
	scheduleNudge(now: AutoState, reason: string, opts?: NudgeOptions): void;
	cancelNudge(reason: string): boolean;
	paintStatus(ctx?: ExtensionContext): void;
	rehydrate(ctx: ExtensionContext, disk: AutoState | null): AutoState | undefined;
	touch(ctx: ExtensionContext, patch?: Partial<AutoState>): AutoState;
	touchActivity(ctx: ExtensionContext): void;
	saveState(next?: AutoState): void;
	clearPendingForOff(cwd: string): ClearedPending;
	setKeepAlive(ctx: ExtensionContext, enabled: boolean, by: "agent" | "command", note?: string): AutoState;
	pending(): { timers: number; jobs: number; nextDue: number | null };
	wake(message: Parameters<Waker["wake"]>[0]): void;
}

export function createSessionRuntime(pi: ExtensionAPI, ports: SessionPorts): SessionRuntime {
	let lastActivityTouchAt = 0;

	/** 与 footer / context_usage 同一个数；拿不到就是 null（不猜）。 */
	const contextPercent = (ctx: ExtensionContext): number | null => {
		try {
			const pct = ctx.getContextUsage?.()?.percent;
			return typeof pct === "number" && Number.isFinite(pct) ? pct : null;
		} catch {
			return null;
		}
	};

	/** 底栏：`auto on #12 tm1@15:06 bg1`（开关 + 轮次 + 等待件）。 */
	const paintStatus = (ctx?: ExtensionContext): void => {
		const c = ctx ?? rt.ctxRef;
		const state = rt.state;
		if (!c || !state) return;
		const bits = [`auto ${state.keepAlive ? "on" : "off"}`];
		if (state.rounds) bits.push(`#${state.rounds}`);
		bits.push(...ports.statusSegments());
		try {
			c.ui?.setStatus?.(STATUS_KEY, bits.join(" "));
		} catch {
			/* print/json 模式没有状态行 */
		}
	};

	/** 唯一的写盘口径：补上本进程的 `procStart` 后整份写盘。 */
	const saveState = (next?: AutoState): void => {
		if (next) rt.state = next;
		if (!rt.state) return;
		rt.state.procStart = procStartTime();
		writeState(rt.state);
	};

	const touch = (ctx: ExtensionContext, patch: Partial<AutoState> = {}): AutoState => {
		const now = new Date().toISOString();
		// 旧 ctx 在 session replacement / reload 之后一碰就抛（宿主当致命错误）。定时器残留时用状态文件里的
		// cwd/sessionId 继续走完（写盘仍然正确），别把整进程带走、也别把 ctxRef 换成死 ctx。
		let cwd: string;
		let sessionId: string;
		try {
			cwd = ctx.cwd;
			sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
			rt.ctxRef = ctx;
		} catch {
			cwd = rt.state?.cwd ?? process.cwd();
			sessionId = rt.state?.sessionId ?? "unknown";
		}
		rt.state ??= {
			pid: process.pid,
			cwd,
			sessionId,
			keepAlive: initialKeepAlive(),
			rounds: 0,
			outcome: "completed",
			phase: "start",
			startedAt: now,
			updatedAt: now,
		};
		rt.state = { ...rt.state, ...patch, cwd, sessionId, updatedAt: now };
		saveState();
		paintStatus(ctx);
		return rt.state;
	};

	/**
	 * 节流版 `touch`（`tool_execution_start` 用）：距离上次 < `PI_AUTO_ACTIVITY_TOUCH_MS` 就整次跳过。
	 * 用途只是给「会话是否还活着 / 交棒是否停滞」留活动时间，分钟级精度足够，不必每个工具调用都整份写盘。
	 */
	const touchActivity = (ctx: ExtensionContext): void => {
		const nowMs = Date.now();
		if (nowMs - lastActivityTouchAt < activityTouchMs()) return;
		lastActivityTouchAt = nowMs;
		touch(ctx);
	};

	/** 收工清场：撤掉本会话待响计时器 + 扣下 waker 里未投递的消息。 */
	const clearPendingForOff = (cwd: string): ClearedPending => {
		const timers = ports.dropWaiting(cwd);
		const files = ports.wake.clear(cwd);
		paintStatus();
		return { timers, files };
	};

	const setKeepAlive = (ctx: ExtensionContext, enabled: boolean, by: "agent" | "command", note?: string): AutoState => {
		const next = touch(ctx, { keepAlive: enabled });
		if (enabled) {
			// 人/agent 重新 on = 重新授权：当天 idle 次数重新起算
			rt.clearIdle();
			rt.resetIdleBudget("switch-on");
			// 同一 cwd 已经有人开工了 ⇒ 「下一批」的意图已兑现，盘上的 marker 必须销掉，
			// 否则进程外的接手服务会给同一个目录再开一个会话（双开）。
			// 放在这里而不是 switch.ts：`auto_switch on` 与 `/auto on` 是同一件事，不能只钉住其中一条入口。
			clearNextMarker(next.cwd);
		} else {
			rt.clearIdle();
			const cleared = clearPendingForOff(next.cwd);
			rt.lastCleared = cleared;
			if (cleared.timers || cleared.files) audit({ kind: "off-cleared", by, cwd: next.cwd, ...cleared });
		}
		audit({ kind: enabled ? "on" : "off", by, cwd: next.cwd, note: note ?? null, rounds: next.rounds });
		return next;
	};

	const rt: SessionRuntime = {
		pi,
		ports,
		state: undefined,
		inflight: false,
		lastOutcome: "completed",
		lastError: undefined,
		nudgeAttempts: 0,
		nudgeTimer: undefined,
		idleTimer: undefined,
		settleTimer: undefined,
		ctxRef: undefined,
		channelWarned: false,
		lastCleared: null,
		contextPercent,
			clearIdle: () => idle.clearIdle(rt),
		resetIdleBudget: (reason) => idle.resetIdleBudget(rt, reason),
		fireIdle: () => idle.fireIdle(rt),
		armIdle: (cur) => idle.armIdle(rt, cur),
		scheduleNudge: (now, reason, opts) => idle.scheduleNudge(rt, now, reason, opts),
		cancelNudge: (reason) => idle.cancelNudge(rt, reason),
		paintStatus,
		rehydrate(ctx, disk) {
			const rehydrated = rehydrateState(disk, ctx.cwd, ctx.sessionManager?.getSessionId?.() ?? "unknown");
			if (rehydrated) rt.state = rehydrated;
			return rehydrated;
		},
		touch,
		touchActivity,
		saveState,
		clearPendingForOff,
		setKeepAlive,
		pending: () => ports.pending(),
		wake: (message) => ports.wake.wake(message),
	};
	return rt;
}
