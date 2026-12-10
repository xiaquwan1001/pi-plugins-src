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

export const STATUS_KEY = "pi-auto";

/** 入口注入的 port（units 之间零 import 的桥）。 */
export interface SessionPorts {
	wake: Waker;
	/** 当前有多少等待件（有就不排 idle 轻推）。 */
	pending(): { timers: number; jobs: number; nextDue: number | null };
	/** 收工清场：撤掉这个 cwd 的待响计时器，返回撤掉的条数。 */
	dropWaiting(cwd: string): number;
	/** `pi.getCommands()` 里有没有 `/handoff-new`（`PI_AUTO_HANDOFF=auto` 的前置判据）。 */
	handoffCommandAvailable(): boolean;
	/** 底栏附加段（`tm1@15:06 bg1`）。 */
	statusSegments(): string[];
}

/**
 * 待派的交接 brief（auto = 上下文到线自动交接；renew = 批次完成交棒）。
 *
 * `seq` 是兜底句柄的代际号：每次挂兜底抬一格，回调只处理「自己那一代」的 pending ——
 * 早先挂的兜底不许动之后才置位的 pending（否则显式交棒会被静默吞掉）。
 */
export interface PendingHandoff {
	text: string;
	kind: "auto" | "renew";
	seq: number;
}

export interface ClearedPending {
	timers: number;
	files: number;
}

/**
 * pendingHandoff 悬挂兜底：默认 60s。
 *
 * `pendingHandoff` 的正常生命周期是「beforeSettle / switch 置位 → afterSettled 派发并清掉」，
 * 但 `agent_settled` 不一定到（宿主在流式 / abort / 崩溃路径上可能只走 beforeSettle），此前 pending 一直
 * 挂着 ⇒ beforeSettle 那次 `clearIdle()` 之后谁也不再排程：开关 on 却零事件，静默停住。
 */
const DEFAULT_HANDOFF_PENDING_MS = 60_000;

function pendingTimeoutMs(): number {
	const raw = String(process.env.PI_AUTO_HANDOFF_PENDING_MS ?? "").trim();
	// `Number("") === 0`：未设置必须回落默认窗口，不能静默变成「零窗口」（那会把正常 pending 立刻判成悬挂）
	const n = Number(raw);
	return raw === "" || !Number.isFinite(n) || n <= 0 ? DEFAULT_HANDOFF_PENDING_MS : n;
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
	/** pending 悬挂兜底句柄（唯一挂点见 `armPendingTimeout`；置位/派发/换手都要撤）。 */
	pendingTimer: ReturnType<typeof setTimeout> | undefined;
	/** pending 代际号（单调递增；回调校验 `seq` 才动手）。 */
	pendingSeq: number;
	/** 换手确认的轮询句柄（唯一挂点见 `watchHandoff`）：`session_shutdown` 必须撤，否则会跨会话/跨用例继续跑。 */
	watchTimer: ReturnType<typeof setInterval> | undefined;
	/** settle 兜底句柄（`armSettleFallback`）：同样必须随 `session_shutdown` 撤掉。 */
	settleTimer: ReturnType<typeof setTimeout> | undefined;
	ctxRef: ExtensionContext | undefined;
	pendingHandoff: PendingHandoff | undefined;
	/** 交棒「派发了但没换手」之后已叫醒重试的次数（每个会话最多 1 次，防拒收循环）。 */
	handoffRetries: number;
	/** 已经就「交棒通道不可用（not-tui）」提醒过一次：同一会话不重复刷同一条消息。 */
	channelWarned: boolean;
	lastCleared: ClearedPending | null;
	contextPercent(ctx: ExtensionContext): number | null;
	handoffCommandAvailable(): boolean;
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
	/** 置位 pendingHandoff 并挂兜底（先撤旧句柄、再抬代际号）。 */
	setPendingHandoff(ctx: ExtensionContext, pending: Omit<PendingHandoff, "seq">): PendingHandoff;
	/** 重挂兜底（当前 pending 不变，句柄换新的）。 */
	armPendingTimeout(ctx: ExtensionContext): void;
	/** 清掉 pending 并撤兜底（派发前 / Esc 撤回）。返回被清掉的那一份。 */
	clearPendingHandoff(): PendingHandoff | undefined;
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

	/**
	 * pending 悬挂兜底的唯一挂点：先撤旧句柄，再抬代际号，pending 与句柄共用同一个 `seq`。
	 *
	 * 到点只做四件事：审计（可查）→ 清 pending（别继续压着 settle）→ keepAlive 仍真就
	 * `touch(idle-wait)` + `armIdle`（重新排程）→ 否则什么都不做（收工意图）。
	 */
	const armPendingTimeout = (ctx: ExtensionContext): void => {
		const pending = rt.pendingHandoff;
		if (!pending) return;
		cancel(rt.pendingTimer);
		const seq = (rt.pendingSeq += 1);
		rt.pendingHandoff = { ...pending, seq };
		const ms = pendingTimeoutMs();
		rt.pendingTimer = once(ms, () =>
			guard(() => {
			rt.pendingTimer = undefined;
			const cur = rt.pendingHandoff;
			// 代际号：早先那一代的兜底不许动之后才置位的 pending
			if (!cur || cur.seq !== seq) return;
			const live = rt.ctxRef ?? ctx;
			rt.pendingHandoff = undefined;
			audit({ kind: "handoff-pending-lost", cwd: live.cwd, kindPrev: cur.kind, afterMs: ms });
			const keepAlive = readState(process.pid)?.keepAlive ?? rt.state?.keepAlive ?? false;
			if (keepAlive) rt.armIdle(rt.touch(live, { phase: "idle-wait" }));
			}));
	};

	const setPendingHandoff = (ctx: ExtensionContext, pending: Omit<PendingHandoff, "seq">): PendingHandoff => {
		cancel(rt.pendingTimer);
		rt.pendingTimer = undefined;
		// 这里的 `seq` 只是占位，真正的代际号由 `armPendingTimeout` 抬
		rt.pendingHandoff = { ...pending, seq: rt.pendingSeq };
		armPendingTimeout(ctx);
		return rt.pendingHandoff;
	};

	const clearPendingHandoff = (): PendingHandoff | undefined => {
		const prev = rt.pendingHandoff;
		cancel(rt.pendingTimer);
		rt.pendingTimer = undefined;
		rt.pendingHandoff = undefined;
		return prev;
	};

	const setKeepAlive = (ctx: ExtensionContext, enabled: boolean, by: "agent" | "command", note?: string): AutoState => {
		const next = touch(ctx, { keepAlive: enabled });
		if (enabled) {
			// 人/agent 重新 on = 重新授权：当天 idle 次数重新起算
			rt.clearIdle();
			rt.resetIdleBudget("switch-on");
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
		pendingTimer: undefined,
		pendingSeq: 0,
		watchTimer: undefined,
		settleTimer: undefined,
		ctxRef: undefined,
		pendingHandoff: undefined,
		handoffRetries: 0,
		channelWarned: false,
		lastCleared: null,
		contextPercent,
		handoffCommandAvailable: () => ports.handoffCommandAvailable(),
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
		setPendingHandoff,
		armPendingTimeout,
		clearPendingHandoff,
	};
	return rt;
}
