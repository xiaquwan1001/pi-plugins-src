/**
 * idle 轻推 + 错误轻推（不做 loop）：settle 时排一个到点的 mailbox 轻推，当天有界。
 *
 * 语义拆分 step 4 从 `extensions/pi-auto.ts` / `src/session/runtime.ts` 原样搬出：状态与句柄都在
 * 传进来的 `runtime` 里（磁盘状态是权威，这里只决定「进程内什么时候把哪句话写进信箱」）。
 */
import {
	audit,
	enqueueMailbox,
	idleNudgeDelay,
	idleNudgeMax,
	idleNudgeMs,
	idleNudgeText,
	localDate,
	NUDGE_DELAYS,
	nudgeMax,
	readJobs,
	readState,
	readTimers,
	retiredToday,
	writeState,
} from "../state.ts";
import type { AutoState } from "../state.ts";
import type { Runtime } from "./runtime.ts";

// ---- idle 轻推（不做 loop）------------------------------------------
export function clearIdle(rt: Runtime): void {
	if (rt.idleTimer) {
		clearTimeout(rt.idleTimer);
		rt.idleTimer = undefined;
	}
	if (rt.state?.idleDueAt) {
		rt.state = { ...rt.state, idleDueAt: null };
		writeState(rt.state);
	}
}

/** 有新证据（计时器到点 / 后台命令结束 / 人重新 on）⇒ 当天的 idle 预算重新起算。 */
export function resetIdleBudget(rt: Runtime, reason: string): void {
	if (!rt.state) return;
	const cur = rt.state;
	rt.state = { ...cur, idleNudges: 0, idleDate: localDate(new Date()), idleDueAt: null };
	writeState(rt.state);
	audit({ kind: "idle-reset", reason, cwd: cur.cwd });
}

export function fireIdle(rt: Runtime): void {
	rt.idleTimer = undefined;
	const cur = rt.state ?? readState(process.pid);
	if (!cur || !cur.keepAlive) return;
	if (cur.idleDueAt) {
		rt.state = { ...cur, idleDueAt: null };
		writeState(rt.state);
	}
	if (retiredToday(cur.cwd)) return;
	let busy = false;
	try {
		busy = rt.ctxRef?.isIdle?.() === false;
	} catch {
		busy = false;
	}
	if (busy) {
		audit({ kind: "idle-skip", reason: "busy", cwd: cur.cwd });
		return;
	}
	if (readTimers().length || readJobs().length) {
		audit({ kind: "idle-skip", reason: "pending", cwd: cur.cwd });
		return;
	}
	const base = idleNudgeMs();
	const max = idleNudgeMax();
	const day = localDate(new Date());
	const used = cur.idleDate === day ? (cur.idleNudges ?? 0) : 0;
	const waited = idleNudgeDelay(used, base, max);
	if (waited === null) {
		audit({ kind: "idle-exhausted", used, max, cwd: cur.cwd });
		return;
	}
	// 次数本身有界（默认 3 次/天），不设 dedupeKey：留痕比省一条消息重要
	enqueueMailbox(idleNudgeText(used + 1, max, Math.max(1, Math.round(waited / 60_000))), { cwd: cur.cwd, kind: "idle" });
	const nextDelay = idleNudgeDelay(used + 1, base, max);
	rt.state = {
		...cur,
		idleDate: day,
		idleNudges: used + 1,
		idleDueAt: nextDelay === null ? null : new Date(Date.now() + nextDelay).toISOString(),
		updatedAt: new Date().toISOString(),
	};
	writeState(rt.state);
	audit({ kind: "idle-nudge", attempt: used + 1, max, cwd: cur.cwd });
	if (nextDelay === null) {
		audit({ kind: "idle-exhausted", used: used + 1, max, cwd: cur.cwd });
		return;
	}
	rt.idleTimer = setTimeout(() => fireIdle(rt), nextDelay);
	(rt.idleTimer as unknown as { unref?: () => void }).unref?.();
}

export function armIdle(rt: Runtime, cur: AutoState): void {
	const base = idleNudgeMs();
	const max = idleNudgeMax();
	const day = localDate(new Date());
	const used = cur.idleDate === day ? (cur.idleNudges ?? 0) : 0;
	const delay = idleNudgeDelay(used, base, max);
	if (delay === null) {
		clearIdle(rt);
		audit({ kind: "idle-off", used, max, cwd: cur.cwd });
		return;
	}
	if (rt.idleTimer) clearTimeout(rt.idleTimer);
	rt.state = { ...cur, idleDate: day, idleDueAt: new Date(Date.now() + delay).toISOString() };
	writeState(rt.state);
	rt.idleTimer = setTimeout(() => fireIdle(rt), delay);
	(rt.idleTimer as unknown as { unref?: () => void }).unref?.();
	audit({ kind: "idle-armed", attempt: used, delayMs: delay, cwd: cur.cwd });
}

// ---- 错误/中断轻推（有界，不 loop）-----------------------------------
export function scheduleNudge(rt: Runtime, now: AutoState, reason: string): void {
	if (rt.nudgeTimer) return;
	const max = nudgeMax();
	// 有界：错误轻推用尽就闭嘴（否则「推一轮→又错→再推」会无限打转）
	if (max <= 0 || rt.nudgeAttempts >= max) {
		audit({ kind: "nudge-exhausted", reason, attempt: rt.nudgeAttempts, max, cwd: now.cwd });
		return;
	}
	const override = Number(process.env.PI_AUTO_NUDGE_DELAY_MS ?? "");
	const delay = Number.isFinite(override) && override >= 0 ? override : NUDGE_DELAYS[Math.min(rt.nudgeAttempts, NUDGE_DELAYS.length - 1)];
	rt.nudgeAttempts += 1;
	audit({ kind: "nudge-scheduled", reason, delayMs: delay, attempt: rt.nudgeAttempts, cwd: now.cwd });
	const text =
		`【pi-auto 轻推】上一轮${reason === "aborted" ? "被中断" : "因上游/工具错误结束"}（第 ${rt.nudgeAttempts} 次）。` +
		"开关仍开：先看现状（git status / 日志 / 子代理），再继续推进；确实收工才 `auto_switch({action:\"off\"})`。";
	rt.nudgeTimer = setTimeout(() => {
		rt.nudgeTimer = undefined;
		// 不设 dedupeKey：错误轻推是有意的递增尝试（第 N 次），重复由 pi-mailbox 投递时合成一条
		enqueueMailbox(text, { cwd: now.cwd, kind: "nudge" });
		audit({ kind: "nudge-enqueued", reason, attempt: rt.nudgeAttempts });
	}, delay);
	(rt.nudgeTimer as unknown as { unref?: () => void }).unref?.();
}
