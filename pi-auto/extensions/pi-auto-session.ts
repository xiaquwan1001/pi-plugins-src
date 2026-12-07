/**
 * pi-auto-session —— 会话开关 + 交接提醒 + 夜间提醒（**不**做 loop、**不**拉起会话）。
 *
 * 只做四件事，全部挂在会话生命周期上：
 *   1. `auto_switch on|off|status` / `/auto`：本会话是否允许 idle 轻推；收工即清场（撤计时器、扣未投递件）。
 *   2. `agent_before_settle`：idle 到点（默认 5m、当天有界）经 **pi-mailbox** 轻推一次；上下文到线提醒交接。
 *   3. `aborted` 不推、上游错误有界重推（15s→30s→1m→2m→5m，默认最多 3 次）。
 *   4. 夜间提醒（默认 23:30，`PI_AUTO_NIGHT_REMIND`）：只对本会话发一条「该收盘了」。
 *
 * 边界：
 *   - 不实现进程托管/拉起/收工标记 —— 会话由你（或别的启动器）开，收工只关本会话。
 *   - 不实现上下文阈值读取（用宿主 `ctx.getContextUsage()`）、不实现投递通道（pi-mailbox）。
 *   - 子代理/async runner 进程直接不参与。
 *
 * 状态（`<agentDir>/state/auto/`，`PI_AUTO_AGENT_STATE` 可覆盖）：
 *   session-<pid>.json  本会话开关/轮次/交接线进度
 *   audit.log           一行一条 JSON
 * 计时器/后台命令的状态在作业侧（`extensions/pi-auto-jobs.ts`）。
 */
import fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { audit, inChildProcess, readState, statePath } from "../src/state.ts";
import { afterSettled, beforeSettle } from "../src/session/handoff.ts";
import { armNight } from "../src/session/night.ts";
import { createRuntime } from "../src/session/runtime.ts";
import { registerSwitch } from "../src/session/switch.ts";

export * from "../src/state.ts";

export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;
	const rt = createRuntime(pi);

	registerSwitch(rt);

	pi.on("agent_before_settle", async (event, ctx) => beforeSettle(rt, event, ctx));
	pi.on("agent_settled", async (event, ctx) => afterSettled(rt, event, ctx));

	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome === "completed") rt.nudgeAttempts = 0;
		rt.touch(ctx, { outcome: event.outcome });
	});

	// 一次工具调用开始 = 一次活动刷新（节流；长命令期间也留「会话还活着」的时间戳）。
	pi.on("tool_execution_start", async (_event, ctx) => {
		rt.touchActivity(ctx);
	});

	pi.on("session_start", async (_event, ctx) => {
		// 换会话（/new、交棒、/reload）只 reload 扩展实例，pid 不变：先按 pid 回灌跨会话字段再写盘。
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
		// 跨 /new / 交棒残留的 idle 句柄一律作废（下一轮 settle 重新排）
		rt.clearIdle();
		armNight(rt);
		rt.paintStatus(ctx);
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (rt.idleTimer) {
			clearTimeout(rt.idleTimer);
			rt.idleTimer = undefined;
		}
		if (rt.nightTimer) {
			clearTimeout(rt.nightTimer);
			rt.nightTimer = undefined;
		}
		if (rt.nudgeTimer) {
			clearTimeout(rt.nudgeTimer);
			rt.nudgeTimer = undefined;
		}
		const state = rt.state;
		if (!state) return;
		audit({ kind: "session-end", cwd: state.cwd, rounds: state.rounds, keepAlive: state.keepAlive, reason: event.reason });
		if (!state.keepAlive) {
			try {
				fs.rmSync(statePath(state.pid), { force: true });
			} catch {
				/* ignore */
			}
		}
		// `/reload`、`/new`、交棒、resume/fork 都是同一进程换实例：状态文件要留着给新实例回灌。
	});
}
