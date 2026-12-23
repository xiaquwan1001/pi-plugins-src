/**
 * `session_start` 之后的相位对齐（`rearmAfterStart`）。
 *
 * 换实例（`/reload`、`/new`、resume、交棒 fork）后由入口在等待件对齐之后调这里补一次状态对齐：
 *   - `startup`（人刚开的会话）只留 `startup-rearm-skip` 审计；
 *   - 开关关着 ⇒ 只留审计（`skip reason=off-after-start`）；
 *   - 还有等待件（计时器 / 后台命令）⇒ 它们到点会叫醒（`timer-wait`）；
 *   - 否则停在 `phase=idle-wait` 等待下一轮（旧 idle 轻推已移除 ⇒ 审计 `skip reason=idle-retired`）。
 * 子代理进程不参与：入口已经在 `inChildProcess()` 早退。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit, formatLocal, inheritPolicyFor, parentSessionOf } from "pi-auto-core";
import type { SessionRuntime } from "./runtime.ts";

// 换会话策略（inheritPolicyFor / parentSessionOf）已迁到 pi-auto-core（timer/bg 扩展共享同一份判据）；
// 这里保留原出口给本包调用点与测试。
export { inheritPolicyFor, parentSessionOf };
export type { InheritPolicy } from "pi-auto-core";

/** `session_start` 只用到启动原因（`startup` / `reload` / `new` / `resume` / `fork`）。 */
export interface StartEvent {
	reason: string;
}

/** 只有「换了个实例、上一条线索还在」的启动才重排；`startup` 不在里面（见文件头）。 */
const REARM_REASONS: readonly string[] = ["reload", "new", "resume", "fork"];

export function rearmAfterStart(rt: SessionRuntime, event: StartEvent, ctx: ExtensionContext): void {
	const now = rt.state;
	if (!now) return;
	if (!REARM_REASONS.includes(event.reason)) {
		audit({ kind: "skip", reason: "startup-rearm-skip", startReason: event.reason, cwd: now.cwd, rounds: now.rounds });
		return;
	}
	if (!now.keepAlive) {
		audit({ kind: "skip", reason: "off-after-start", cwd: now.cwd, rounds: now.rounds });
		return;
	}
	const waiting = rt.pending();
	if (waiting.timers || waiting.jobs) {
		audit({
			kind: "timer-wait",
			cwd: now.cwd,
			timers: waiting.timers,
			jobs: waiting.jobs,
			next: waiting.nextDue ? formatLocal(new Date(waiting.nextDue)) : null,
		});
		return;
	}
	rt.touch(ctx, { phase: "idle-wait" });
	audit({ kind: "skip", reason: "idle-retired", startReason: event.reason, cwd: now.cwd, rounds: now.rounds });
}
