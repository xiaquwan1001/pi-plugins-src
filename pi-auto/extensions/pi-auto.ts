/**
 * pi-auto —— 会话内的无人值守助手（2.0 单元化版）。
 *
 * **不做 loop、不拉起会话、不用 tmux、没有守护进程。** 会话由你自己开（终端 / 任何启动器），
 * 这个包只驱动**它所在的那个会话**：idle 到点轻推、上下文到线提醒交接、会话内计时器、
 * 后台命令完成唤醒、夜间收盘提醒。叫醒手段是 pi 自己的 `pi.sendUserMessage`（不绕文件信箱）。
 *
 * 「拉起会话」不归本包（归启动方，例如外部 hub 项目的 `pi-hub boot`）；**拉起之后那一句**归 `units/boot`：
 * 只在子进程带 `PI_HUB_BOOT=1` 且本进程第一次 `session_start` 时投一条开机简报（认领即消费）。
 *
 * 唯一装配点：kit（纯 Node）+ 六个互不 import 的单元，交叉需求由这里注入 port。
 *   units/handoff  交接线判据 + brief（纯函数，无状态）
 *   units/session  开关 / idle 轻推 / 错误轻推 / settle 编排（唯一写 session-<pid>.json）
 *   units/timer    auto_timer + /timer（timers/<pid>.json 唯一写方）
 *   units/bg       auto_bg（bg/<pid>.json + rc 轮询）
 *   units/night    夜间提醒（读状态文件判开关）
 *   units/boot     开机简报（hub 开机会话的首轮消息；rename 认领，只投一次）
 *   units/lease    等待件心跳（hub 会话里周期 `POST /v1/sessions/:id/lease`，免被空闲回收停掉）
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { audit, inChildProcess } from "../src/kit/paths.ts";
import { cancel } from "../src/kit/schedule.ts";
import { pruneDeadSessionStates, readState, removeState } from "../src/kit/state.ts";
import { createWaker } from "../src/kit/wake.ts";
import { lastAssistantError } from "../src/policy/error-class.ts";
import { sleepProbeMode, sleepVerdict } from "../src/policy/wait-discipline.ts";
import { createBgUnit } from "../src/units/bg/index.ts";
import { createBootDoneUnit } from "../src/units/session/boot-done.ts";
import { createBootBriefUnit } from "../src/units/boot/index.ts";
import { createLeaseUnit } from "../src/units/lease/index.ts";
import type { LeaseUnit } from "../src/units/lease/index.ts";
import { createNightUnit } from "../src/units/night.ts";
import { createSessionRuntime } from "../src/units/session/runtime.ts";
import type { SessionRuntime } from "../src/units/session/runtime.ts";
import { afterSettled, beforeSettle } from "../src/units/session/settle.ts";
import { clearNextMarker } from "../src/units/session/marker.ts";
import { inheritPolicyFor, parentSessionOf, rearmAfterStart } from "../src/units/session/start.ts";
import { registerSwitch } from "../src/units/session/switch.ts";
import { createTimerUnit } from "../src/units/timer/index.ts";

export * from "../src/contract.ts";

export default function (pi: ExtensionAPI) {
	// 子代理 / async runner：无人值守语义不归它，直接不参与（也不留状态文件）
	if (inChildProcess()) return;

	const waker = createWaker((text, options) => pi.sendUserMessage(text, { deliverAs: options.deliverAs }));
	// 等待件变化时刷底栏（rt 在本段之后才建好，先留一个引用）
	let rtRef: SessionRuntime | undefined;
	// hub 等待件心跳（suite-triage-r1 D lane）：有等待件时续 hub lease，免得空闲回收把会话停掉（唤醒依附进程）。
	// 非 hub 会话（无 PI_HUB 或环境不全）不建句柄、不发请求 ⇒ 行为零变化。
	let lease: LeaseUnit | undefined;
	const bump = () => {
		rtRef?.paintStatus();
		lease?.refresh();
	};
	// 等待件的归属判据：一律按**运行时状态里的 sessionId** 取（`/new`、`/fork` 换实例后 rt 会重写它），
	// 所以这两个单元不需要自己认识 ctx，也就不会踩到「旧 ctx 一碰就抛」。
	const waitScope = () => ({ sessionId: rtRef?.state?.sessionId ?? "unknown", startedAt: rtRef?.state?.startedAt ?? "" });
	// 收件状态：`off` 之后本会话不再被任何等待件叫醒（timer 靠撤句柄，bg 靠撤轮询）。
	const receiving = () => rtRef?.state?.keepAlive === true;
	const timer = createTimerUnit(pi, waker.wake, bump, waitScope, receiving);
	const bg = createBgUnit(pi, waker.wake, bump, waitScope, receiving);
	// 心跳只看「本会话会不会被等待件叫醒」：off 之后 timer 条目 / bg 索引还留在盘上，但不再叫醒 ⇒ 不续。
	lease = createLeaseUnit({
		sessionId: () => rtRef?.state?.sessionId ?? "unknown",
		hasWaiting: () => rtRef?.state?.keepAlive === true && timer.count() + bg.count() > 0,
	});
	const night = createNightUnit(waker.wake);
	// 开机简报：只在启动方开机拉起（PI_HUB_BOOT=1）且本进程第一次 session_start 时投一条。
	// 注入复用同一个 waker（不另写投递路径）；消费（认领 rename）在单元内，失败只审计不影响会话。
	const bootBrief = createBootBriefUnit({
		inject: (text, options, cwd) => waker.wake({ text, kind: "boot", cwd, deliverAs: options.deliverAs }),
	});

	const rt: SessionRuntime = createSessionRuntime(pi, {
		wake: waker,
		pending: () => ({ timers: timer.count(), jobs: bg.count(), nextDue: timer.nextDue() }),
		dropWaiting: (scope) => {
			const dropped = timer.dropWaiting(scope);
			lease?.refresh();
			return dropped;
		},
		dropWaitingJobs: () => {
			const stopped = bg.dropWaiting();
			lease?.refresh();
			return stopped;
		},
		// 重新 on = 重新授权：计时器重新武装 + 后台命令重新装载（off 期间结束的下一跳就会补发完成通知）。
		reconcileWaiting: () => {
			timer.reconcile();
			bg.refresh();
			lease?.refresh();
		},
		// 交接能力不再由本包探测：`units/session/handoff-bridge.ts` 调交接实现注册的 provider
		// （`globalThis[Symbol.for("pi.handoff.provider")]`），没装就是没能力。
		statusSegments: () => [...timer.statusSegments(), ...bg.statusSegments()],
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

	// 回滚（`/undo`、`/tree` 选回旧点）＝人已经回到键盘前：上一分支排的 idle / 错误轻推是按**旧 settle 时刻**
	// 计的，到点会直接插进回滚后的新对话（2026-12-12 现场：网关错误后回滚，3s 那条轻推照样发出来）。
	// 这里以回滚这一刻为新起点：撤掉待响轻推与 settle 兜底，清零计数，keepAlive 的会话重新起算 idle 倒计时。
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

	// 轮内 `sleep` 探针（2026-12-12 实测：已经用 auto_bg 起了长命令，同轮又 `sleep 240; tail …`）。
	// 本会话已有等待件 ⇒ 直接拒掉这次白等（那条等待件会在结束时叫醒）；没有等待件 ⇒ 只提醒一次。
	pi.on("tool_call", async (event, ctx) => {
		if (event?.toolName !== "bash") return;
		const command = (event.input as { command?: unknown } | undefined)?.command;
		const waiting = { timers: timer.count(), jobs: bg.count() };
		const mode = sleepProbeMode();
		const verdict = sleepVerdict(command, waiting.timers + waiting.jobs > 0, mode);
		if (!verdict) return;
		if (verdict.block) {
			audit({ kind: "wait-discipline", blocked: true, seconds: verdict.seconds, ...waiting, cwd: ctx.cwd });
			return { block: true, reason: verdict.text };
		}
		if (rt.sleepWarned) return;
		rt.sleepWarned = true;
		audit({ kind: "wait-discipline", blocked: false, seconds: verdict.seconds, ...waiting, cwd: ctx.cwd });
		try {
			ctx.ui?.notify?.(verdict.text, "warning");
		} catch {
			// rpc / 子进程里没有 UI：审计已经落了，不额外刷
		}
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
		// 兑现 ⇒ 销 marker，否则进程外 watcher 会给同一目录再开一个（双开）。`startup`/`reload` 不动它：
		// 前者是新进程（marker 正是为它写的，认领归 watcher），后者没换会话实例。
		if ((event.reason === "new" || event.reason === "fork") && now.keepAlive) clearNextMarker(now.cwd);
		// 跨 /new / 交棒残留的 idle 句柄一律作废（下一轮 settle 重新排）
		rt.clearIdle();
		// fork / 交棒（new+parentSession）是同一段对话的分支：等待件改写成认领，才不会被当成「别人的」休眠。
		if (policy === "adopt") {
			const adoptedTimers = timer.adoptWaiting(event.reason);
			const adoptedJobs = bg.adoptWaiting(event.reason);
			if (adoptedTimers || adoptedJobs) {
				audit({ kind: "wait-adopted", by: event.reason, timers: adoptedTimers, jobs: adoptedJobs, cwd: now.cwd });
			}
		}
		// 恢复磁盘上的计时器（跨 /new、/resume 与崩溃重启）；死进程的残留件顺手清掉
		const pruned = timer.prune();
		if (pruned) audit({ kind: "timer-prune", removed: pruned, cwd: ctx.cwd });
		timer.reconcile();
		// 上次会话被 kill / 重启：bg 索引里的死条目与过期的 bg/<id>/ 目录已经没人收货了
		const bgPruned = bg.prune();
		if (bgPruned.jobs || bgPruned.dirs) audit({ kind: "bg-prune", jobs: bgPruned.jobs, dirs: bgPruned.dirs, cwd: ctx.cwd });
		// 死进程留下的 session-<pid>.json 无人回收（实测样本里绝大多数是死件）：起始时扫一次，跳过本进程。
		const statePruned = pruneDeadSessionStates();
		if (statePruned.removed) audit({ kind: "state-prune", removed: statePruned.removed, cwd: ctx.cwd });
		bg.refresh();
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
		bg.dispose();
		timer.dispose(event);
		waker.dispose();
		const state = rt.state;
		if (!state) return;
		audit({ kind: "session-end", cwd: state.cwd, rounds: state.rounds, keepAlive: state.keepAlive, reason: event.reason });
		// 只有进程真退出（quit）才丢状态：`/reload`、`/new`、交棒、resume/fork 都是同一进程换实例，文件要留着
		// 给新实例回灌。以前「off ⇒ 一律 removeState」把 `/reload` 的 off 静默打成 on（文件没了 ⇒ 默认开关）。
		if (event.reason === "quit" && !state.keepAlive) removeState(state.pid);
	});
}
