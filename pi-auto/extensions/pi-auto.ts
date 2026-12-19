/**
 * pi-auto —— 会话内的无人值守助手（拆分后：只留 session / night / boot / lease）。
 *
 * **不拉起会话、不用 tmux、没有守护进程。** 会话由你自己开（终端 / 任何启动器），
 * 这个包只驱动**它所在的那个会话**：最简 loop 续轮草稿（`agent_before_settle` 返回 `custom_message` +
 * `continue:true`，不唤醒新会话）、idle 到点轻推（已废弃默认关）、上下文到线提醒交接、夜间收盘提醒、
 * 开机简报、等待件心跳。需要主动唤醒时走 pi 自己的 `pi.sendUserMessage`（loop 不走 wake，走边界返回）。
 *
 * 计时器（`auto_timer` / `/timer`）与后台命令（`auto_bg`）已拆成两个独立 L2 包：
 * `pi-auto-timer` / `pi-auto-bg`；共享运行时与只读判活契约在 `pi-auto-core`。
 * 三个包在同一宿主进程里经 `pi-auto-core` 的进程内共享槽协作（共享 waker + waiting port + 变化回调）。
 *
 * 唯一装配点：kit（pi-auto-core）+ 单元，交叉需求由这里注入 port。
 *   policy/           交接线判据 / brief / 错误分类 / 提醒判据（纯函数，无状态）
 *   units/session     开关 / idle 轻推 / 错误轻推 / settle 编排（唯一写 session-<pid>.json）
 *   units/boot        开机简报（hub 开机会话的首轮消息；rename 认领，只投一次）
 *   units/lease       等待件心跳（hub 会话里周期 `POST /v1/sessions/:id/lease`，免被空闲回收停掉）
 *   units/night       夜间提醒（读状态文件判开关）
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { injectUserMessage } from "pi-session-inject";
import {
	audit,
	cancel,
	clearSharedWaker,
	clearWaitingChangeHandler,
	createWaker,
	getSharedWaker,
	getWaitingUnit,
	inChildProcess,
	offerSharedWaker,
	pruneDeadSessionStates,
	readState,
	removeState,
	setWaitingChangeHandler,
} from "pi-auto-core";
import type { Waker, WaitScope } from "pi-auto-core";

import { lastAssistantError } from "../src/policy/error-class.ts";
import { createBootDoneUnit } from "../src/units/session/boot-done.ts";
import { createBootBriefUnit } from "../src/units/boot/index.ts";
import { createLeaseUnit } from "../src/units/lease/index.ts";
import type { LeaseUnit } from "../src/units/lease/index.ts";
import { createNightUnit } from "../src/units/night.ts";
import { createSessionRuntime } from "../src/units/session/runtime.ts";
import type { SessionRuntime } from "../src/units/session/runtime.ts";
import { afterSettled, beforeSettle } from "../src/units/session/settle.ts";
import { clearNextMarker, listNextMarkers, touchTakeoverTrigger } from "../src/units/session/marker.ts";
import { inheritPolicyFor, parentSessionOf, rearmAfterStart } from "../src/units/session/start.ts";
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
	// 子代理 / async runner：无人值守语义不归它，直接不参与（也不留状态文件）
	if (inChildProcess()) return;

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
	// hub 等待件心跳（suite-triage-r1 D lane）：有等待件时续 hub lease，免得空闲回收把会话停掉（唤醒依附进程）。
	// 非 hub 会话（无 PI_HUB 或环境不全）不建句柄、不发请求 ⇒ 行为零变化。
	let lease: LeaseUnit | undefined;
	const bump = () => {
		rtRef?.paintStatus();
		lease?.refresh();
	};
	setWaitingChangeHandler(bump);
	// 等待件的归属判据：一律按**运行时状态里的 sessionId** 取（`/new`、`/fork` 换实例后 rt 会重写它）。
	const waitScope = (): WaitScope => ({
		sessionId: rtRef?.state?.sessionId ?? "unknown",
		startedAt: rtRef?.state?.startedAt ?? "",
	});
	const timerCount = () => timerPort()?.count() ?? 0;
	const bgCount = () => bgPort()?.count() ?? 0;
	// 心跳只看「本会话会不会被等待件叫醒」：off 之后 timer 条目 / bg 索引还留在盘上，但不再叫醒 ⇒ 不续。
	lease = createLeaseUnit({
		sessionId: () => rtRef?.state?.sessionId ?? "unknown",
		hasWaiting: () => rtRef?.state?.keepAlive === true && timerCount() + bgCount() > 0,
	});
	const night = createNightUnit(waker.wake);
	// 开机简报：只在启动方开机拉起（PI_HUB_BOOT=1）且本进程第一次 session_start 时投一条。
	// 注入复用同一个 waker（不另写投递路径）；消费（认领 rename）在单元内，失败只审计不影响会话。
	const bootBrief = createBootBriefUnit({
		inject: (text, options, cwd) => waker.wake({ text, kind: "boot", cwd, deliverAs: options.deliverAs }),
	});

	const rt: SessionRuntime = createSessionRuntime(pi, {
		wake: waker,
		pending: () => ({ timers: timerCount(), jobs: bgCount(), nextDue: timerPort()?.nextDue() ?? null }),
		dropWaiting: (scope) => {
			const dropped = timerPort()?.dropWaiting(scope) ?? { removed: 0, keptShared: 0 };
			lease?.refresh();
			return dropped;
		},
		dropWaitingJobs: () => {
			const stopped = bgPort()?.dropWaiting() ?? { stopped: false, jobs: 0 };
			lease?.refresh();
			return stopped;
		},
		// 重新 on = 重新授权：计时器重新武装 + 后台命令重新装载（off 期间结束的下一跳就会补发完成通知）。
		reconcileWaiting: () => {
			timerPort()?.reconcile();
			bgPort()?.refresh();
			lease?.refresh();
		},
		// 交接能力不再由本包探测：`units/session/handoff-bridge.ts` 调交接实现注册的 provider
		// （`globalThis[Symbol.for("pi.handoff.provider")]`），没装就是没能力。
		statusSegments: () => [...(timerPort()?.statusSegments() ?? []), ...(bgPort()?.statusSegments() ?? [])],
	});
	rtRef = rt;

	// 干完播报（`PI_HUB_BOOT=1` 的会话在 auto_switch off 时发一条微信）：网关 CLI 只当发送口，
	// 不可用/超时/失败都不改 off 语义，只落审计（单元内部判位与幂等）。
	const bootDone = createBootDoneUnit();

	registerSwitch(rt, bootDone);

	pi.on("agent_before_settle", async (event, ctx) => beforeSettle(rt, event, ctx));
	pi.on("agent_settled", async (event, ctx) => afterSettled(rt, event, ctx));

	// 错误轻推要分类（连接断流 vs 预算耗尽 vs 其它）：错误文本只在 agent_end 的 messages 里
	pi.on("agent_end", async (event) => {
		rt.lastError = lastAssistantError(event.messages);
	});

	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome === "completed") {
			rt.nudgeAttempts = 0;
			rt.lastError = undefined;
		}
		rt.touch(ctx, { outcome: event.outcome });
	});

	// 回滚（`/undo`、`/tree` 选回旧点）＝人已经回到键盘前：以回滚这一刻为新起点。
	pi.on("session_tree", async (event, ctx) => {
		const cancelled = rt.cancelNudge("session-tree");
		cancel(rt.settleTimer);
		rt.settleTimer = undefined;
		rt.nudgeAttempts = 0;
		rt.lastError = undefined;
		rt.clearIdle();
		rt.resetIdleBudget("session-tree");
		const now = rt.touch(ctx, { phase: "idle-wait" });
		if (now.keepAlive && !rt.inflight) rt.armIdle(now);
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
		const parentSession = parentSessionOf(ctx);
		const policy = inheritPolicyFor(event.reason, parentSession);
		// 换会话（/new、交棒、/reload）只 reload 扩展实例，pid 不变：先按 pid 回灌跨会话字段再写盘。
		const resumed = rt.rehydrate(ctx, readState(process.pid));
		const now = rt.touch(ctx, { phase: "start" });
		audit({
			kind: "session-start",
			cwd: now.cwd,
			resumed: Boolean(resumed),
			sessionId: now.sessionId,
			policy,
			parentSession: parentSession ?? null,
		});
		// 同 cwd 换上了新会话（`/new`、`/fork`、交棒）且开关还开着 = 盘上那个「下一批」意图已经由这个会话
		// 兑现 ⇒ 销 marker，否则进程外 watcher 会给同一目录再开一个（双开）。`startup`/`reload` 不动它。
		if ((event.reason === "new" || event.reason === "fork") && now.keepAlive) clearNextMarker(now.cwd);
		// 跨 /new / 交棒残留的 idle 句柄一律作废（下一轮 settle 重新排）
		rt.clearIdle();
		// fork / 交棒（new+parentSession）是同一段对话的分支：等待件改写成认领，才不会被当成「别人的」休眠。
		if (policy === "adopt") {
			const adoptedTimers = timerPort()?.adoptWaiting(event.reason) ?? 0;
			const adoptedJobs = bgPort()?.adoptWaiting(event.reason) ?? 0;
			if (adoptedTimers || adoptedJobs) {
				audit({ kind: "wait-adopted", by: event.reason, timers: adoptedTimers, jobs: adoptedJobs, cwd: now.cwd });
			}
		}
		// 恢复磁盘上的计时器（跨 /new、/resume 与崩溃重启）；死进程的残留件顺手清掉
		const pruned = timerPort()?.prune() ?? 0;
		if (pruned) audit({ kind: "timer-prune", removed: pruned, cwd: ctx.cwd });
		timerPort()?.reconcile();
		// 上次会话被 kill / 重启：bg 索引里的死条目与过期的 bg/<id>/ 目录已经没人收货了
		const bgPruned = bgPort()?.prune() ?? { jobs: 0, dirs: 0 };
		if (bgPruned.jobs || bgPruned.dirs) audit({ kind: "bg-prune", jobs: bgPruned.jobs, dirs: bgPruned.dirs, cwd: ctx.cwd });
		// 死进程留下的 session-<pid>.json 无人回收（实测样本里绝大多数是死件）：起始时扫一次，跳过本进程。
		const statePruned = pruneDeadSessionStates();
		if (statePruned.removed) audit({ kind: "state-prune", removed: statePruned.removed, cwd: ctx.cwd });
		bgPort()?.refresh();
		// 等待件与开关已对齐：是 hub 会话且还有等待件就把心跳挂上（否则不建句柄）。
		lease?.refresh();
		// 到这里等待件与句柄都和磁盘对齐了（reload_runtime 是 terminate:true ⇒ 这一轮不会有 settle），
		// 由 rearmAfterStart 补一次「开关还开着就重新排程」，否则 on + /reload 之后会话再也不会被叫醒。
		rearmAfterStart(rt, event, ctx);
		// 放在 rearm 之后：先按开关重排 idle，再投开机简报（钩子内不 await，绝不卡 session_start）。
		try {
			bootBrief.onSessionStart(event, ctx.cwd);
		} catch (error) {
			audit({ kind: "boot-brief error", error: String(error) });
		}
		night.arm();
		rt.paintStatus(ctx);
	});

	pi.on("session_shutdown", async (event) => {
		rt.clearIdle();
		rt.cancelNudge("shutdown");
		// 交接状态机（pending/换手确认）已移出，本包只剩 settle 兜底句柄要撤。
		cancel(rt.settleTimer);
		rt.settleTimer = undefined;
		lease?.dispose();
		lease = undefined;
		night.dispose();
		bgPort()?.dispose();
		timerPort()?.dispose(event);
		clearWaitingChangeHandler(bump);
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
