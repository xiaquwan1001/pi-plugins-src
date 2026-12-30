/**
 * pi-auto —— 会话内的无人值守助手（拆分后：只留 session / night；开机简报已拆到 pi-auto-boot）。
 *
 * **不拉起会话、不用 tmux、没有守护进程。** 会话由你自己开（终端 / 任何启动器），
 * 这个包只驱动**它所在的那个会话**：最简 loop 续轮草稿（`agent_before_settle` 返回 `custom_message` +
 * `continue:true`，不唤醒新会话）、上下文到线提醒交接、夜间收盘提醒、
 * 干完播报、等待件心跳。需要主动唤醒时走 pi 自己的 `pi.sendUserMessage`（loop 不走 wake，走边界返回）。
 *
 * 计时器（`auto_timer` / `/timer`）、后台命令（`auto_bg`）、等待件心跳（hub lease）与开机简报（boot-brief）已拆成独立 L2 包：
 * `pi-auto-timer` / `pi-auto-bg` / `pi-auto-lease` / `pi-auto-boot`；共享运行时与只读判活契约在 `pi-auto-core`。
 * 各包在同一宿主进程里经 `pi-auto-core` 的进程内共享槽协作（共享 waker + waiting port + 变化监听多播）。
 *
 * 唯一装配点：kit（pi-auto-core）+ 单元，交叉需求由这里注入 port。
 *   policy/           交接线判据 / brief / 错误分类 / 提醒判据（纯函数，无状态）
 *   units/session     开关 / 错误轻推 / settle 编排（唯一写 session-<pid>.json）/ 干完播报（boot-done）
 *   units/night       夜间提醒（读状态文件判开关）
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { injectUserMessage } from "pi-session-inject";
import {
	addWaitingChangeListener,
	audit,
	cancel,
	claimSessionStartOwner,
	clearAutoControl,
	clearSharedWaker,
	createWaker,
	getSharedWaker,
	getWaitingUnit,
	inChildProcess,
	notifyWaitingChange,
	offerAutoControl,
	offerSharedWaker,
	pruneDeadSessionStates,
	readState,
	reconcileWaitingUnits,
	releaseSessionStartOwner,
	removeState,
	sessionStartAudit,
	sessionStartPolicy,
	statePruneAudit,
} from "pi-auto-core";
import type { Waker, WaitScope } from "pi-auto-core";

import { installModelPolicy } from "../src/units/session/model-policy.ts";
import { handoffProvider } from "../src/units/session/handoff-bridge.ts";
import { lastAssistantTurn } from "../src/policy/error-class.ts";
import { createBootDoneUnit } from "../src/units/session/boot-done.ts";
import { createNightUnit } from "../src/units/night.ts";
import { createSessionRuntime } from "../src/units/session/runtime.ts";
import type { SessionRuntime } from "../src/units/session/runtime.ts";
import { afterSettled, beforeSettle } from "../src/units/session/settle.ts";
import { clearNextMarker, listNextMarkers, touchTakeoverTrigger } from "../src/units/session/marker.ts";
import { rearmAfterStart } from "../src/units/session/start.ts";
import { registerSwitch } from "../src/units/session/switch.ts";

/** 等待件端口的最小结构面（由 pi-auto-timer / pi-auto-bg 在各自扩展里注册到 core 的 waiting port）。 */
interface TimerPortLike {
	statusSegments(): string[];
	count(): number;
	nextDue(): number | null;
	dropWaiting(scope: WaitScope & { cwd: string }): { removed: number; keptShared: number };
	adoptWaiting(by: string): number;
	reconcile(): void;
	prune(): number;
	dispose(event: { reason?: string }): void;
}

interface BgPortLike {
	statusSegments(): string[];
	count(): number;
	adoptWaiting(by: string): number;
	refresh(): void;
	dropWaiting(): { stopped: boolean; jobs: number };
	prune(): { jobs: number; dirs: number };
	dispose(): void;
}

export default function (pi: ExtensionAPI) {
	// Child processes still need request checks and one stage report, never the Auto runtime.
	if (inChildProcess()) {
		installModelPolicy(pi);
		return;
	}

	// 等待件对齐（adopt/prune/reconcile/refresh）的唯一编排者：timer/bg 的 session_start 见到 owner 就让位。
	const sessionStartOwner = { package: "pi-auto" };
	claimSessionStartOwner(sessionStartOwner);

	const ownWaker = createWaker((text, options) => injectUserMessage(pi, text, { deliverAs: options.deliverAs }));
	offerSharedWaker(ownWaker);
	const resolveWaker = (): Waker => getSharedWaker() ?? ownWaker;
	// 共享 waker 门面：等待件扩展可能把同一队列的 waker 换到槽上；`off` 的 clear(cwd) 必须清同一份队列。
	const waker: Waker = {
		wake: (message) => resolveWaker().wake(message),
		flush: () => resolveWaker().flush(),
		clear: (cwd) => resolveWaker().clear(cwd),
		pending: () => resolveWaker().pending(),
		dispose: () => {
			ownWaker.dispose();
			clearSharedWaker(ownWaker);
		},
	};
	// 等待件扩展在各自扩展实例里注册端口；这里按需取（加载顺序无关）。
	const timerPort = (): TimerPortLike | undefined => getWaitingUnit("timer") as TimerPortLike | undefined;
	const bgPort = (): BgPortLike | undefined => getWaitingUnit("bg") as BgPortLike | undefined;

	// 等待件变化时刷底栏（rt 在本段之后才建好，先留一个引用）
	let rtRef: SessionRuntime | undefined;
	const bump = () => {
		rtRef?.paintStatus();
	};
	// 等待件变化监听多播：刷底栏 + pi-auto-lease 续 lease 都挂在同一槽上（旧 changeHandler 字段仍兼容）。
	const unsubscribeWaitingChange = addWaitingChangeListener(bump);
	// 等待件的归属判据：一律按**运行时状态里的 sessionId** 取（`/new`、`/fork` 换实例后 rt 会重写它）。
	const waitScope = (): WaitScope => ({
		sessionId: rtRef?.state?.sessionId ?? "unknown",
		startedAt: rtRef?.state?.startedAt ?? "",
	});
	const timerCount = () => timerPort()?.count() ?? 0;
	const bgCount = () => bgPort()?.count() ?? 0;
	const night = createNightUnit(waker.wake);

	const rt: SessionRuntime = createSessionRuntime(pi, {
		wake: waker,
		pending: () => ({ timers: timerCount(), jobs: bgCount(), nextDue: timerPort()?.nextDue() ?? null }),
		dropWaiting: (scope) => {
			const dropped = timerPort()?.dropWaiting(scope) ?? { removed: 0, keptShared: 0 };
			notifyWaitingChange();
			return dropped;
		},
		dropWaitingJobs: () => {
			const stopped = bgPort()?.dropWaiting() ?? { stopped: false, jobs: 0 };
			notifyWaitingChange();
			return stopped;
		},
		// 重新 on = 重新授权：计时器重新武装 + 后台命令重新装载（off 期间结束的下一跳就会补发完成通知）。
		reconcileWaiting: () => {
			timerPort()?.reconcile();
			bgPort()?.refresh();
			notifyWaitingChange();
		},
		// 交接能力不再由本包探测：`units/session/handoff-bridge.ts` 调交接实现注册的 provider
		// （`globalThis[Symbol.for("pi.handoff.provider")]`），没装就是没能力。
		statusSegments: () => [...(timerPort()?.statusSegments() ?? []), ...(bgPort()?.statusSegments() ?? [])],
	});
	rtRef = rt;
	// Q8：失败/拒收路径的「清 keepAlive」经本控制面走 runtime（更新缓存 + 写盘 + 审计），不直写状态文件。
	const autoControl = {
		clearKeepAlive: (ctx: unknown, note?: string): boolean => {
			const cur = rt.state ?? readState(process.pid);
			if (cur?.keepAlive !== true) return false;
			const target = (ctx as { cwd?: string; sessionManager?: unknown } | undefined)?.cwd ? ctx : rt.ctxRef;
			if (!target) return false;
			rt.setKeepAlive(target as Parameters<SessionRuntime["setKeepAlive"]>[0], false, "agent", note ?? "handoff-refused");
			return true;
		},
	};
	offerAutoControl(autoControl);

	// 干完播报（`PI_BOOT=1` / 兼容 `PI_HUB_BOOT=1` 的会话在 auto_switch off 时发一条微信）：网关 CLI 只当发送口，
	// 不可用/超时/失败都不改 off 语义，只落审计（单元内部判位与幂等）。
	const bootDone = createBootDoneUnit();

	registerSwitch(rt, bootDone);

	const policy = installModelPolicy(pi, {}, ctx => {
		const waiting = rt.pending();
		if (handoffProvider()?.pending?.()?.cwd === ctx.cwd || (!rt.state?.keepAlive && rt.lastCleared)) return "paused";
		if (waiting.jobs || waiting.timers) return "wait";
		return rt.state?.keepAlive ? "active" : "passive";
	});
	pi.on("agent_before_settle", async (event, ctx) => beforeSettle(rt, event, ctx, policy));
	pi.on("agent_settled", async (event, ctx) => afterSettled(rt, event, ctx, policy));

	pi.on("model_select", (event) => {
		if (policy?.controlled(event.model)) {
			rt.cancelNudge("model-policy");
			rt.resetErrorChain("model-policy");
		}
	});

	// 错误轻推要分类（连接断流 vs 预算耗尽 vs 其它）：错误文本只在 agent_end 的 messages 里。
	// 原生 retry 每失败一次也会发 agent_end ⇒ 这里同时累计整条错误链的失败模型调用数（总预算）。
	pi.on("agent_end", async (event, ctx) => {
		if (policy?.ownsBoundary(ctx.model)) return; // Never persist a protected provider error in the nudge audit.
		const last = lastAssistantTurn(event.messages);
		if (!last) return;
		if (last.stopReason === "error") {
			rt.errorAttempts += 1;
			rt.lastError = last.errorMessage?.trim() ? last.errorMessage : undefined;
			rt.lastErrorSource = "turn";
			rt.lastSummaryError = undefined;
			return;
		}
		// 成功的 assistant 回复（含原生 retry 成功）或 aborted：错误链断开（aborted 另由 settle 审计）。
		rt.resetErrorChain(last.stopReason === "aborted" ? "assistant-aborted" : "assistant-completed");
	});

	// 触发点区分：压缩/分支摘要走 `retryAssistantCall`（另一条重试路径，不经模型回合 agent_end）。
	// 摘要失败单独记源，避免在 settle 时被当成「网关断流重发上一步」。
	pi.on("session_compact_failed", async (event, ctx) => {
		if (event.aborted || !event.errorMessage || policy?.ownsBoundary(ctx.model)) return;
		rt.lastSummaryError = event.errorMessage;
		rt.lastErrorSource = "summary";
		audit({ kind: "summary-failure", reason: event.reason, error: event.errorMessage.slice(0, 200), cwd: ctx.cwd });
	});

	pi.on("session_compact", async () => {
		rt.lastSummaryError = undefined;
		if (rt.lastErrorSource === "summary") rt.lastErrorSource = rt.lastError ? "turn" : undefined;
	});

	// 人/外部重新输入 = 回到键盘前：不止重排，还要把 3s 窗口里待响的旧轻推作废。
	// `source === "extension"` 是 pi-auto 自己的唤醒/轻推投递，不算人工输入（不能重置 nudgeAttempts）。
	pi.on("input", async (event) => {
		if (event.source === "extension") return;
		rt.cancelNudge("user-input");
		rt.resetErrorChain("user-input");
	});

	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome === "completed") rt.resetErrorChain("turn-completed");
		rt.touch(ctx, { outcome: event.outcome });
	});

	// 回滚（`/undo`、`/tree` 选回旧点）＝人已经回到键盘前：以回滚这一刻为新起点。
	pi.on("session_tree", async (event, ctx) => {
		const cancelled = rt.cancelNudge("session-tree");
		cancel(rt.settleTimer);
		rt.settleTimer = undefined;
		rt.resetErrorChain("session-tree");
		const now = rt.touch(ctx, { phase: "idle-wait" });
		audit({
			kind: "tree-navigate",
			leaf: event.newLeafId ?? null,
			oldLeaf: event.oldLeafId ?? null,
			cancelled,
			fromExtension: Boolean(event.fromExtension),
			keepAlive: now.keepAlive,
			cwd: now.cwd,
		});
	});

	// 一次工具调用开始 = 一次活动刷新（节流；长命令期间也留「会话还活着」的时间戳）。
	pi.on("tool_execution_start", async (_event, ctx) => {
		rt.touchActivity(ctx);
	});

	pi.on("session_start", async (event, ctx) => {
		// 归谁：宿主给的 reason + 新会话头的 parentSession（`/handoff-new` 也是 reason:"new"）。
		const { reason, parentSession, policy } = sessionStartPolicy(event, ctx);
		// 换会话（/new、交棒、/reload）只 reload 扩展实例，pid 不变：先按 pid 回灌跨会话字段再写盘。
		const resumed = rt.rehydrate(ctx, readState(process.pid));
		const now = rt.touch(ctx, { phase: "start" });
		audit(sessionStartAudit({ cwd: now.cwd, resumed, sessionId: now.sessionId, policy, parentSession }));
		// 同 cwd 换上了新会话（`/new`、`/fork`、交棒）且开关还开着 = 盘上那个「下一批」意图已经由这个会话
		// 兑现 ⇒ 销 marker，否则进程外 watcher 会给同一目录再开一个（双开）。`startup`/`reload` 不动它。
		if ((event.reason === "new" || event.reason === "fork") && now.keepAlive) clearNextMarker(now.cwd);
		// 跨 /new / 交棒残留的待响错误轻推一律作废
		rt.cancelNudge("session-start");
		rt.resetErrorChain("session-start");
		// 等待件对齐走唯一入口（fork / 交棒收养 + 计时器 prune/reconcile + bg prune/refresh + 审计）；
		// timer/bg 自己的 session_start 见到 owner 会直接返回，不重复编排。
		reconcileWaitingUnits({ reason, policy, cwd: now.cwd });
		// 死进程留下的 session-<pid>.json 无人回收（实测样本里绝大多数是死件）：起始时扫一次，跳过本进程。
		const statePruned = pruneDeadSessionStates();
		const statePrune = statePruneAudit(statePruned.removed, ctx.cwd);
		if (statePrune) audit(statePrune);
		// 等待件与开关已对齐：通知共享槽（底栏 / pi-auto-lease 心跳）按最新状态刷新（无等待件不建句柄）。
		notifyWaitingChange();
		// 换实例只对齐等待相位；没有等待件时不会主动触发模型。
		rearmAfterStart(rt, event, ctx);
		// 开机简报已迁到独立 L2 包 pi-auto-boot（自己的 session_start handler；共享 waker / audit 同一口径）。
		night.arm();
		rt.paintStatus(ctx);
	});

	pi.on("session_shutdown", async (event) => {
		rt.cancelNudge("shutdown");
		// 交接状态机（pending/换手确认）已移出，本包只剩 settle 兜底句柄要撤。
		cancel(rt.settleTimer);
		rt.settleTimer = undefined;
		night.dispose();
		bgPort()?.dispose();
		timerPort()?.dispose(event);
		unsubscribeWaitingChange();
		releaseSessionStartOwner(sessionStartOwner);
		clearAutoControl(autoControl);
		waker.dispose();
		const state = rt.state;
		if (!state) return;
		audit({ kind: "session-end", cwd: state.cwd, rounds: state.rounds, keepAlive: state.keepAlive, reason: event.reason });
		// 事件驱动 handoff-watch：存在 next marker 时 touch `<state>/takeover/trigger`（失败静默）。
		// 无 marker 的普通退出不触发，避免 handoff-watch 空跑与审计噪音。
		if (listNextMarkers().length > 0) touchTakeoverTrigger();
		// 只有进程真退出（quit）才丢状态：`/reload`、`/new`、交棒、resume/fork 都是同一进程换实例，文件要留着给新实例回灌。
		if (event.reason === "quit" && !state.keepAlive) removeState(state.pid);
	});
}
