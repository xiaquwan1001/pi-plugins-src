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
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { audit, inChildProcess } from "../src/kit/paths.ts";
import { cancel } from "../src/kit/schedule.ts";
import { pruneDeadSessionStates, readState, removeState } from "../src/kit/state.ts";
import { createWaker } from "../src/kit/wake.ts";
import { lastAssistantError } from "../src/policy/error-class.ts";
import { createBgUnit } from "../src/units/bg/index.ts";
import { createBootBriefUnit } from "../src/units/boot/index.ts";
import { createNightUnit } from "../src/units/night.ts";
import { createSessionRuntime } from "../src/units/session/runtime.ts";
import type { SessionRuntime } from "../src/units/session/runtime.ts";
import { afterSettled, beforeSettle } from "../src/units/session/settle.ts";
import { rearmAfterStart } from "../src/units/session/start.ts";
import { registerSwitch } from "../src/units/session/switch.ts";
import { createTimerUnit } from "../src/units/timer/index.ts";

export * from "../src/contract.ts";

export default function (pi: ExtensionAPI) {
	// 子代理 / async runner：无人值守语义不归它，直接不参与（也不留状态文件）
	if (inChildProcess()) return;

	const waker = createWaker((text, options) => pi.sendUserMessage(text, { deliverAs: options.deliverAs }));
	// 等待件变化时刷底栏（rt 在本段之后才建好，先留一个引用）
	let rtRef: SessionRuntime | undefined;
	const bump = () => rtRef?.paintStatus();
	const timer = createTimerUnit(pi, waker.wake, bump);
	const bg = createBgUnit(pi, waker.wake, bump);
	const night = createNightUnit(waker.wake);
	// 开机简报：只在启动方开机拉起（PI_HUB_BOOT=1）且本进程第一次 session_start 时投一条。
	// 注入复用同一个 waker（不另写投递路径）；消费（认领 rename）在单元内，失败只审计不影响会话。
	const bootBrief = createBootBriefUnit({
		inject: (text, options, cwd) => waker.wake({ text, kind: "boot", cwd, deliverAs: options.deliverAs }),
	});

	const rt = createSessionRuntime(pi, {
		wake: waker,
		pending: () => ({ timers: timer.count(), jobs: bg.count(), nextDue: timer.nextDue() }),
		dropWaiting: (cwd) => timer.dropWaiting(cwd),
		// `/handoff-new` 由 pi-agent-handoff 注册（pi 原生命令表就是唯一真源，不再扫 settings.json 文本）
		handoffCommandAvailable: () => {
			try {
				return pi.getCommands().some((c) => c.name === "handoff-new");
			} catch {
				return false;
			}
		},
		statusSegments: () => [...timer.statusSegments(), ...bg.statusSegments()],
	});
	rtRef = rt;

	registerSwitch(rt);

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

	// 一次工具调用开始 = 一次活动刷新（节流；长命令期间也留「会话还活着」的时间戳）。
	pi.on("tool_execution_start", async (_event, ctx) => {
		rt.touchActivity(ctx);
	});

	pi.on("session_start", async (event, ctx) => {
		// 换会话（/new、交棒、/reload）只 reload 扩展实例，pid 不变：先按 pid 回灌跨会话字段再写盘。
		const resumed = rt.rehydrate(ctx, readState(process.pid));
		const now = rt.touch(ctx, { phase: "start" });
		audit({ kind: "session-start", cwd: now.cwd, resumed: Boolean(resumed) });
		// 跨 /new / 交棒残留的 idle 句柄一律作废（下一轮 settle 重新排）
		rt.clearIdle();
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
		// 换手确认的轮询是 setInterval（kit.every 只 unref，不会自己停）：不撤就会在本进程的下一个会话/用例里继续 tick。
		cancel(rt.watchTimer);
		rt.watchTimer = undefined;
		cancel(rt.settleTimer);
		rt.settleTimer = undefined;
		cancel(rt.pendingTimer);
		rt.pendingTimer = undefined;
		night.dispose();
		bg.dispose();
		timer.dispose(event);
		waker.dispose();
		const state = rt.state;
		if (!state) return;
		audit({ kind: "session-end", cwd: state.cwd, rounds: state.rounds, keepAlive: state.keepAlive, reason: event.reason });
		if (!state.keepAlive) {
			// 收工就真收工：下次启动按默认开关重算，不把 off 带过去
			removeState(state.pid);
		}
		// `/reload`、`/new`、交棒、resume/fork 都是同一进程换实例：状态文件要留着给新实例回灌。
	});
}
