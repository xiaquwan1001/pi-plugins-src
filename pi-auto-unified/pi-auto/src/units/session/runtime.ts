/**
 * 会话单元的运行期闭包：**一次会话进程一份**的可变状态 + 需要它的动作。
 *
 * 边界：
 *   - 磁盘状态（`session-<pid>.json`）是权威，这里只缓存本实例最新快照；
 *   - 不自己发消息（只经注入的 `wake` port），不直接认识 timer/bg（只经 `pending` / `dropWaiting` port）；
 *   - 句柄一律 `unref()`，不拖住进程退出。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit, cancel, procStartTime } from "pi-auto-core";
import type { ErrorClass } from "../../policy/error-class.ts";
import type { Waker } from "pi-auto-core";
import { initialKeepAlive, readState, rehydrateState, writeState } from "pi-auto-core";
import type { AutoState, WaitScope } from "pi-auto-core";
import * as nudge from "./nudge.ts";
import type { NudgeOptions } from "./nudge.ts";
import { clearNextMarker } from "./marker.ts";

export const STATUS_KEY = "pi-auto";

/** 入口注入的 port（units 之间零 import 的桥）。 */
export interface SessionPorts {
	wake: Waker;
	/** 当前有多少等待件（只数本会话会因此被叫醒的）。 */
	pending(): { timers: number; jobs: number; nextDue: number | null };
	/** 收工清场：撤掉本会话的待响计时器（`origin:"shared"` 留在盘上，但本实例的句柄也撤）。 */
	dropWaiting(scope: WaitScope & { cwd: string }): { removed: number; keptShared: number };
	/** 收工清场：撤掉本实例的后台命令轮询（进程/索引/out.log 一概不动，`on`/换会话再装载）。 */
	dropWaitingJobs(): { stopped: boolean; jobs: number };
	/** 重新武装：以盘为准对齐到点句柄（`on` 之后被 off 撤掉的共享计时器要重新挂上）。 */
	reconcileWaiting(): void;
	syncWaiting?(): void;
	/** 底栏附加段（`tm1@15:06 bg1`）。 */
	statusSegments(): string[];
}

/** 显式 off 的清场结果；只撤唤醒，不杀后台命令。 */
export interface ClearedPending {
	timers: number;
	files: number;
	/** 显式共享（`/timer`、`auto_bg({shared:true})`）的等待件：off 不撤，但必须在文案/审计里点名。 */
	keptShared: number;
	/** off 时撤掉轮询的后台命令条数：进程照跑、索引/out.log 照留，on/下一个会话重新装载。 */
	jobs: number;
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
	/** 受控目标只保留错误分类，不能把原文带到通用轻推或审计。 */
	modelErrorClass?: ErrorClass;
	/** 最近一次失败的触发点：普通模型回合 vs 压缩/摘要（`session_compact_failed`）。“摘要断流”不当成“网关断流重发上一步”。 */
	lastErrorSource: "turn" | "summary" | undefined;
	/** 最近一次压缩/分支摘要失败的错误文本（仅用于审计与 trigger 判定）。 */
	lastSummaryError: string | undefined;
	/** 当前错误链已观察到的失败模型调用数（原生 retry + 轻推开启的新 run 共用这一份总预算）。 */
	errorAttempts: number;
	nudgeAttempts: number;
	nudgeTimer: ReturnType<typeof setTimeout> | undefined;
	/** Only explicit model profiles can arm this timer. */
	idleTimer: ReturnType<typeof setTimeout> | undefined;
	settleTimer: ReturnType<typeof setTimeout> | undefined;
	ctxRef: ExtensionContext | undefined;
	/** 已经就「交接不可用」提醒过一次（本包的提醒文案纪律：同一会话不重复刷同一条消息）。 */
	channelWarned: boolean;
	lastCleared: ClearedPending | null;
	contextPercent(ctx: ExtensionContext): number | null;
	scheduleNudge(now: AutoState, reason: string, opts?: NudgeOptions): void;
	cancelNudge(reason: string): boolean;
	cancelIdle(reason: string): boolean;
	/** 成功/人工输入/关闭/回滚等边界统一清错误链计数（nudgeAttempts + errorAttempts + lastError/source）。 */
	resetErrorChain(reason: string): void;
	paintStatus(ctx?: ExtensionContext): void;
	rehydrate(ctx: ExtensionContext, disk: AutoState | null): AutoState | undefined;
	touch(ctx: ExtensionContext, patch?: Partial<AutoState>): AutoState;
	touchActivity(ctx: ExtensionContext): void;
	saveState(next?: AutoState): void;
	clearPendingForOff(cwd: string): ClearedPending;
	setKeepAlive(ctx: ExtensionContext, enabled: boolean, by: "agent" | "command", note?: string): AutoState;
	pending(): { timers: number; jobs: number; nextDue: number | null };
	wake(message: Parameters<Waker["wake"]>[0], immediate?: boolean): void;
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

	/** 成功/人工输入/关闭/回滚等边界：错误链计数与错误文本一起作废。 */
	const resetErrorChain = (reason: string): void => {
		const had =
			rt.nudgeAttempts > 0 ||
			rt.errorAttempts > 0 ||
			rt.lastError !== undefined ||
			rt.lastErrorSource !== undefined ||
			rt.lastSummaryError !== undefined;
		rt.nudgeAttempts = 0;
		rt.errorAttempts = 0;
		rt.lastError = undefined;
		rt.modelErrorClass = undefined;
		rt.lastErrorSource = undefined;
		rt.lastSummaryError = undefined;
		if (had) audit({ kind: "error-chain-reset", reason, cwd: rt.state?.cwd ?? null });
	};

	const cancelIdle = (reason: string): boolean => {
		if (!rt.idleTimer && !rt.state?.idleDueAt) return false;
		cancel(rt.idleTimer);
		rt.idleTimer = undefined;
		// Never touch a retired ctx or overwrite a newer session's state on teardown.
		if (rt.state?.idleDueAt) {
			const due = rt.state.idleDueAt;
			rt.state.idleDueAt = null;
			const disk = readState(process.pid);
			if (disk?.sessionId === rt.state.sessionId && disk.cwd === rt.state.cwd && disk.idleDueAt === due) {
				saveState({ ...disk, idleDueAt: null });
			}
			ports.syncWaiting?.();
		}
		audit({ kind: "idle-cancelled", reason, cwd: rt.state?.cwd ?? null });
		return true;
	};

	/** 收工清场：撤掉本会话待响计时器 + 扣下 waker 里未投递的消息。 */
	const clearPendingForOff = (cwd: string): ClearedPending => {
		nudge.cancelNudge(rt, "clear-pending");
		const dropped = ports.dropWaiting({ sessionId: rt.state?.sessionId ?? "unknown", startedAt: rt.state?.startedAt ?? "", cwd });
		// 后台命令与计时器同口径：off 之后本会话不再被叫醒（撤轮询句柄，不动盘上现场）。
		const stoppedJobs = ports.dropWaitingJobs();
		const files = ports.wake.clear(cwd);
		paintStatus();
		return { timers: dropped.removed, files, keptShared: dropped.keptShared, jobs: stoppedJobs.jobs };
	};

	const setKeepAlive = (ctx: ExtensionContext, enabled: boolean, by: "agent" | "command", note?: string): AutoState => {
		rt.cancelIdle(enabled ? "on" : "off");
		const next = touch(ctx, { keepAlive: enabled });
		if (enabled) {
			// 同一 cwd 已经有人开工了 ⇒ 「下一批」的意图已兑现，盘上的 marker 必须销掉，
			// 否则进程外的接手服务会给同一个目录再开一个会话（双开）。
			// 放在这里而不是 switch.ts：`auto_switch on` 与 `/auto on` 是同一件事，不能只钉住其中一条入口。
			clearNextMarker(next.cwd);
			// off 撤掉的共享计时器句柄还在盘上：重新 on = 重新授权，按盘重新武装（否则它会「休眠」到下次换会话）。
			ports.reconcileWaiting();
		} else {
			resetErrorChain("off");
			const cleared = clearPendingForOff(next.cwd);
			rt.lastCleared = cleared;
			if (cleared.timers || cleared.files || cleared.keptShared) audit({ kind: "off-cleared", by, cwd: next.cwd, ...cleared });
		}
		audit({ kind: enabled ? "on" : "off", by, cwd: next.cwd, note: note ?? null, rounds: next.rounds });
		ports.syncWaiting?.();
		return next;
	};

	const rt: SessionRuntime = {
		pi,
		ports,
		state: undefined,
		inflight: false,
		lastOutcome: "completed",
		lastError: undefined,
		lastErrorSource: undefined,
		lastSummaryError: undefined,
		errorAttempts: 0,
		nudgeAttempts: 0,
		nudgeTimer: undefined,
		idleTimer: undefined,
		settleTimer: undefined,
		ctxRef: undefined,
		channelWarned: false,
		lastCleared: null,
		contextPercent,
		scheduleNudge: (now, reason, opts) => nudge.scheduleNudge(rt, now, reason, opts),
		cancelNudge: (reason) => nudge.cancelNudge(rt, reason),
		cancelIdle,
		resetErrorChain,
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
		wake(message, immediate) {
			ports.wake.wake(message);
			// Profile timers have just checked for an empty queue. Don't leave another
			// coalescing window in which a model change or new input could overtake them.
			if (immediate) ports.wake.flush();
		},
	};
	return rt;
}
