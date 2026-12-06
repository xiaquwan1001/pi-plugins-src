/**
 * pi-auto —— 无人值守会话的**会话内侧**（唯一自动化插件）。
 *
 * 只做一件事：会话还有活时，在 `agent_before_settle` 排一个 **idle watchdog**，到点（默认 5m、当天有界）
 * 经 **pi-mailbox 文件信箱**轻推一次（注入由 pi-mailbox 插件完成，本插件不自己发消息）。**不做 loop**：
 * settle 不 `continue`（不再「消息刚结束就唤醒」）。上游/工具错误结束这一轮时走 mailbox 轻推（默认最多 3 次）；
 * `aborted`（人按 Esc / 宿主主动 abort）**不推**（`PI_AUTO_NUDGE_ON_ABORT=1` 才恢复旧行为）。
 *
 * 边界：
 *   - 不 import 服务端 bash/CLI；只读写 `state/auto/` 下的文件。
 *   - 不实现夜间收尾、不决定收工：收工信号只有 agent 自己 `auto_switch off`（或 `pi-auto done` 写 retired）；
 *     夜间收盘只是 daemon 发的一条提醒（`pi_night_remind`），不落盘、不关会话。
 *   - 不实现上下文阈值读取（用宿主 `ctx.getContextUsage()`）、不实现投递通道（pi-mailbox）。
 *   - 子代理/async runner 进程直接不参与。
 *
 * 状态（`<agentDir>/state/auto/`，`PI_AUTO_AGENT_STATE` 可覆盖；`PI_AUTO_STATE_DIR` 只管 CLI 运行态/日志，与本层无关）：
 *   session-<pid>.json  { pid,cwd,slug,sessionId,boot,keepAlive,rounds,outcome,phase,updatedAt,... }
 *   retired/<slug>.json { date,reason,scope,sessionId,pid,boot,promptHash }
 *                       本会话已收工 + 哪个工单收的（指纹变了 ⇒ 服务可重新拉起）
 *   audit.log           一行一条 JSON
 */

//
// 语义分层（2026-12-05 审计 + 2026-12-06 拆分）：
//   ../src/state.ts         文件契约与纯函数（barrel → ../src/contract/*）
//   ../src/session/runtime  一次会话进程一份的闭包（状态 + 需要它的动作）
//   ../src/session/*        工具/命令（switch/schedule/today/timer/bg）与 settle 判据（idle/handoff）
// 本文件只剩**装配**：createRuntime + register* + 钩子注册。`export *` 让测试与外部
// 继续从本入口 import 那些纯函数，不会因为拆分出现第二套入口。
import fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	audit,
	inChildProcess,
	pruneDeadTimerFiles,
	readState,
	retire,
	statePath,
	writeTimers,
} from "../src/state.ts";
import { createRuntime } from "../src/session/runtime.ts";
import { afterSettled, beforeSettle } from "../src/session/handoff.ts";
import { registerSwitch } from "../src/session/switch.ts";
import { registerSchedule } from "../src/session/schedule.ts";
import { registerToday } from "../src/session/today.ts";
import { registerTimer } from "../src/session/timer.ts";
import { registerBg } from "../src/session/bg.ts";
export * from "../src/state.ts";

export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;
	// 一次会话进程一份的闭包（状态 + 需要它的动作），工具/钩子只通过它读写。
	const rt = createRuntime(pi);

	registerSwitch(rt);
	registerSchedule(rt);
	registerToday(rt);
	registerTimer(rt);
	registerBg(rt);

	// ---------------------------------------------------------------- 续轮
	pi.on("agent_before_settle", async (event, ctx) => beforeSettle(rt, event, ctx));
	pi.on("agent_settled", async (event, ctx) => afterSettled(rt, event, ctx));

	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome === "completed") rt.nudgeAttempts = 0;
		rt.touch(ctx, { outcome: event.outcome });
	});

	// 一次工具调用开始 = 一次活动刷新。长工具调用（>10 分钟的大构建/长命令）期间没有 turn_end /
	// settle，updatedAt 一直不动，lib.sh 的 stall 判据（`phase=renew` 后 `updatedAt` 停住 ≥
	// PI_AUTO_RENEW_STALL_MIN）会把「正在干活」误判成「交棒没发生」。只刷新 updatedAt（touch 的默认
	// patch 是空对象），keepAlive / rounds / phase / handoffStage 一律不动。
	// 走 `touchActivity`：stall 判据只要分钟级精度，所以不去为每个工具调用读盘+整份写盘+paint
	// （工具密集的会话会把开销放大上千倍）；距上次刷新 < PI_AUTO_ACTIVITY_TOUCH_MS（默认 30 s）整次跳过。
	pi.on("tool_execution_start", async (_event, ctx) => {
		rt.touchActivity(ctx);
	});

	pi.on("session_start", async (_event, ctx) => {
		// 换会话（/new、交接换会话、/reload）只 reload 扩展实例，pid 不变：先按 pid 回灌跨会话字段，
		// 再 touch 写盘。否则 renewDone/renewCount/冷却/idle 当天预算/交接线进度会被写成默认值。
		const resumed = rt.rehydrate(ctx, readState(process.pid));
		const now = rt.touch(ctx, { phase: "start" });
		audit({
			kind: "session-start",
			cwd: now.cwd,
			boot: now.boot,
			keepAlive: now.keepAlive,
			resumed: Boolean(resumed),
			firstInstall: rt.ensureFirstRun().justInstalled,
		});
		// 首装提醒 + 守护进程体检（底栏 svc! 用；提醒只发一次）
		rt.checkDaemonOnce(ctx, now);
		// 恢复磁盘上的计时器（跨 /new、/resume 与崩溃重启）；过期的立即叫一次
		const pruned = pruneDeadTimerFiles();
		if (pruned) audit({ kind: "timer-prune", removed: pruned, cwd: now.cwd });
		// 磁盘是权威：恢复计时器、接管外部请求（`/timer` / `pi-auto timer`）
		rt.reconcileTimers();
		rt.refreshTimerPoller();
		rt.drainTimerRequests();
		// 跨 /new / 交接残留的 idle 句柄一律作废（下一轮 settle 重新排）
		rt.clearIdle();
		rt.refreshBgPoller();
		rt.paintStatus(ctx);
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (rt.idleTimer) {
			clearTimeout(rt.idleTimer);
			rt.idleTimer = undefined;
		}
		if (rt.timerPoller) {
			clearInterval(rt.timerPoller);
			rt.timerPoller = undefined;
		}
		if (rt.nudgeTimer) {
			clearTimeout(rt.nudgeTimer);
			rt.nudgeTimer = undefined;
		}
		for (const h of rt.timerHandles.values()) clearTimeout(h);
		rt.timerHandles.clear();
		if (rt.bgPoller) {
			clearInterval(rt.bgPoller);
			rt.bgPoller = undefined;
		}
		// 进程真退出（quit）才丢计时器；`/reload`、`/new`、交接、resume/fork 都是同一进程换实例，
		// 计时器要留着：新实例的 session_start 从磁盘重新 arm（reload 曾把计时器拆掉）。
		if (event.reason === "quit") writeTimers([]);
		const state = rt.state;
		if (!state) return;
		audit({ kind: "session-end", cwd: state.cwd, rounds: state.rounds, keepAlive: state.keepAlive, reason: event.reason });
		if (!state.keepAlive) {
			if (state.boot) {
				retire(state.cwd, `session_shutdown:${event.reason}`, { sessionId: state.sessionId, pid: state.pid, boot: state.boot });
			}
			try {
				fs.rmSync(statePath(state.pid), { force: true });
			} catch {
				/* ignore */
			}
		}
	});
}
