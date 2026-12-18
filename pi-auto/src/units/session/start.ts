/**
 * `session_start` 之后的重新排程（`rearmAfterStart`）。
 *
 * 为什么需要单独一段：`armIdle` 只在 settle 里调，而 `reload_runtime` 是 `terminate: true`
 * （这一轮**到此结束**、不会再有 settle），`auto_switch on` 又只改 keepAlive 不改句柄 ⇒
 * 「on + /reload」在旧实现里等于「许可了但没人叫」（2026-12-08 实测：resumed 之后零事件）。
 * 换实例（`/reload`、`/new`、resume、交棒 fork）后由入口在等待件对齐之后调这里补一次排程。
 * `startup`（人刚开的会话）**故意不排**：新开的空会话里谁也没在等接续，闲置 5 分钟就被投一条
 * steer 消息是惊吓不是帮忙（fixture 也默认 keepAlive=true）——只留 `startup-rearm-skip` 审计。
 *
 * 口径与 settle 完全一致（别在这里另立一套）：
 *   - 开关关着 ⇒ 只留审计（`skip reason=off-after-start`）；
 *   - 还有等待件（计时器 / 后台命令）⇒ 它们到点会叫醒，不叠一次 idle（`timer-wait`）；
 *   - 否则排一次 idle 轻推（`idle-rearm-after-start`；idle 轻推已废弃默认关闭 ⇒ 默认落 `idle-deprecated-off`）。
 * 子代理进程不参与：入口已经在 `inChildProcess()` 早退。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit, formatLocal } from "../../kit/paths.ts";
import type { SessionRuntime } from "./runtime.ts";

/** `session_start` 只用到启动原因（`startup` / `reload` / `new` / `resume` / `fork`）。 */
export interface StartEvent {
	reason: string;
}

/**
 * 换会话时等待件（计时器 / 后台命令）与预算字段怎么处理。
 *
 * 判据全部来自宿主（`session_start.reason` + 新会话头的 `parentSession`），**不靠交接文件猜**：
 *   - `none`  ⇒ 旧会话的条目**休眠**（不删、不 arm），预算从 0 起算；
 *   - `adopt` ⇒ 条目改写成认领（fork / 交棒都是同一段对话的分支，等的是同一件事）；
 *   - `own`   ⇒ sessionId 没变，天然继承（`/reload`、`resume`）。
 *
 * `/handoff-new` 走 `ctx.newSession({parentSession})`，宿主报的是 `reason:"new"` —— 单看 reason 区分不了
 * 人类 `/new` 与交棒，必须看 `parentSession`。未知 reason 一律保守（`none`）。
 */
export type InheritPolicy = "none" | "adopt" | "own";

export function inheritPolicyFor(reason: string, parentSession?: string | null): InheritPolicy {
	if (reason === "startup") return "none";
	if (reason === "reload" || reason === "resume") return "own";
	if (reason === "fork") return "adopt";
	if (reason === "new") return parentSession ? "adopt" : "none";
	return "none";
}

/**
 * 新会话头里的 `parentSession`（交棒/克隆/分支的血缘）。
 * 旧 ctx 在 session replacement 之后一碰就抛（宿主当致命错误）⇒ 与 `runtime.touch()` 同一份 try/catch 兜底。
 */
export function parentSessionOf(ctx: ExtensionContext): string | undefined {
	try {
		const parent = ctx.sessionManager?.getHeader?.()?.parentSession;
		return typeof parent === "string" && parent ? parent : undefined;
	} catch {
		return undefined;
	}
}

/** 只有「换了个实例、上一条线索还在」的启动才重排；`startup` 不在里面（见文件头）。 */
const REARM_REASONS: readonly string[] = ["reload", "new", "resume", "fork"];

export function rearmAfterStart(rt: SessionRuntime, event: StartEvent, ctx: ExtensionContext): void {
	// 先作废旧句柄：换实例后旧 idle 定时器指向的是上一份闭包，重复排会让会话被叫两次
	rt.clearIdle();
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
	rt.armIdle(rt.touch(ctx, { phase: "idle-wait" }));
	if (rt.state?.idleDueAt) {
		// `attempt: 0` 是「这次是启动后的重新武装，不是一次轻推」
		audit({ kind: "idle-rearm-after-start", reason: event.reason, attempt: 0, cwd: now.cwd });
	} else {
		// idle 轻推已废弃且默认关闭：不再假装排上了（显式 PI_AUTO_IDLE_NUDGE 才会走到上面那支）
		audit({ kind: "skip", reason: "idle-deprecated-off", cwd: now.cwd, rounds: now.rounds });
	}
}
