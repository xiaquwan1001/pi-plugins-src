/**
 * idle 轻推 + 错误轻推（**不做 loop**）：settle 时排一个到点的唤醒，当天有界。
 *
 * 口径（2026-12-05）：`auto_switch on` 只表示「允许本会话被 idle 超时轻推叫醒」，settle 时不再 continue；
 * idle 到点才递一条消息。当天有界（默认 5 分钟起、×3 退避、最多 3 次），所以「一直 on」不会变成无限续轮。
 */
import { audit, localDate } from "../../kit/paths.ts";
import { notifyTag } from "pi-plugin-kit";
import { guard } from "../../kit/schedule.ts";
import { once } from "../../kit/schedule.ts";
import { parseAfter } from "../../kit/duration.ts";
import { gatewayNudgeDelayMs } from "../../policy/error-class.ts";
import type { ErrorClass } from "../../policy/error-class.ts";
import type { WakeMessage } from "../../kit/wake.ts";
import type { AutoState } from "../../kit/state.ts";

export const IDLE_NUDGE_DEFAULT_MS = 5 * 60_000;
export const IDLE_NUDGE_MAX_DEFAULT = 3;
export const IDLE_NUDGE_BACKOFF = 3;

/** 上游/工具错误结束后的唤醒间隔（ms）：15s → 30s → 1m → 2m → 5m，之后固定 5m。 */
export const NUDGE_DELAYS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
const NUDGE_MAX_DEFAULT = 3;

/** `PI_AUTO_IDLE_NUDGE`：首次 idle 等待（5m / 90s / 25m；0/off = 关）。 */
export function idleNudgeMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_IDLE_NUDGE ?? "").trim().toLowerCase();
	if (!raw) return IDLE_NUDGE_DEFAULT_MS;
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no") return 0;
	try {
		return parseAfter(raw, new Date(0)).getTime();
	} catch {
		return IDLE_NUDGE_DEFAULT_MS;
	}
}

/** `PI_AUTO_IDLE_NUDGE_MAX`：每个会话每天最多推几次（0 = 关）。 */
export function idleNudgeMax(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_IDLE_NUDGE_MAX ?? "").trim();
	if (raw === "") return IDLE_NUDGE_MAX_DEFAULT;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : IDLE_NUDGE_MAX_DEFAULT;
}

/** 第 attempt 次（0 起）要等多久；null = 当天用尽/关闭（不再推）。 */
export function idleNudgeDelay(attempt: number, baseMs: number, max: number): number | null {
	if (baseMs <= 0 || max <= 0 || attempt < 0 || attempt >= max) return null;
	return baseMs * IDLE_NUDGE_BACKOFF ** attempt;
}

export function idleNudgeText(attempt: number, max: number, waitedMin: number): string {
	return (
		`${notifyTag("auto", "idle")} idle 轻推 ${attempt}/${max}：本会话已经 idle ${waitedMin} 分钟，开关仍开。` +
		"还有自己能推进的活就接着做（不问、不等确认）；要等批次/CI 用 `auto_timer` / `auto_bg`，不要轮内 `sleep`；" +
		'确实做完或只剩人工/审批/环境门就 `auto_switch({action:"off", note:"…"})` 收工。'
	);
}

/** aborted 是否也轻推：默认**不推**（aborted 恒由某方主动 abort 触发，最常见就是人按 Esc）。 */
export function nudgeOnAbort(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_AUTO_NUDGE_ON_ABORT?.trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export function nudgeMax(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.PI_AUTO_NUDGE_MAX?.trim();
	if (raw === undefined || raw === "") return NUDGE_MAX_DEFAULT;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : NUDGE_MAX_DEFAULT;
}

/** 连接类错误：文案要压住「重新规划」的冲动 —— 工具调用没执行过，重发上一步是幂等的。 */
export function errorNudgeText(
	reason: string,
	attempt: number,
	kind: ErrorClass = "generic",
	errorText?: string,
): string {
	if (kind === "gateway") {
		const tail = errorText ? `（${errorText.slice(0, 200)}）` : "";
		return (
			`${notifyTag("auto", "nudge")} 轻推·网关断流（第 ${attempt} 次）：上一轮因连接/网关错误结束${tail}。` +
			"这类失败发生在服务端返回途中，**工具调用尚未执行** ⇒ 直接重发上一步（同一命令/同一次编辑）就是幂等的，不要重新规划、不要改方案。" +
			"若连续两次仍断，先确认模型网关是否整池不可用，再决定等还是收工（`auto_switch({action:\"off\"})`）。"
		);
	}
	return (
		`${notifyTag("auto", "nudge")} 轻推：上一轮${reason === "aborted" ? "被中断" : "因上游/工具错误结束"}（第 ${attempt} 次）。` +
		"开关仍开：先看现状（git status / 日志 / 子代理），再继续推进；确实收工才 `auto_switch({action:\"off\"})`。"
	);
}

/** idle/nudge 只需要 runtime 的这几个面（结构化注入，不 import runtime 以免循环）。 */
export interface IdleHost {
	state: AutoState | undefined;
	nudgeAttempts: number;
	idleTimer: ReturnType<typeof setTimeout> | undefined;
	nudgeTimer: ReturnType<typeof setTimeout> | undefined;
	ctxRef: { isIdle?: () => boolean } | undefined;
	saveState(): void;
	pending(): { timers: number; jobs: number; nextDue: number | null };
	wake(message: WakeMessage): void;
}

// ---- idle 轻推 -------------------------------------------------------
export function clearIdle(host: IdleHost): void {
	if (host.idleTimer) {
		clearTimeout(host.idleTimer);
		host.idleTimer = undefined;
	}
	if (host.state?.idleDueAt) {
		host.state = { ...host.state, idleDueAt: null };
		host.saveState();
	}
}

/** 有新证据（人重新 on / 计时器与后台命令都清空）⇒ 当天的 idle 预算重新起算。 */
export function resetIdleBudget(host: IdleHost, reason: string): void {
	const cur = host.state;
	if (!cur) return;
	host.state = { ...cur, idleNudges: 0, idleDate: localDate(new Date()), idleDueAt: null };
	host.saveState();
	audit({ kind: "idle-reset", reason, cwd: cur.cwd });
}

export function fireIdle(host: IdleHost): void {
	host.idleTimer = undefined;
	const cur = host.state;
	if (!cur || !cur.keepAlive) return;
	if (cur.idleDueAt) {
		host.state = { ...cur, idleDueAt: null };
		host.saveState();
	}
	let busy = false;
	try {
		busy = host.ctxRef?.isIdle?.() === false;
	} catch {
		busy = false;
	}
	if (busy) {
		audit({ kind: "idle-skip", reason: "busy", cwd: cur.cwd });
		return;
	}
	const waiting = host.pending();
	if (waiting.timers || waiting.jobs) {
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
	host.wake({
		text: idleNudgeText(used + 1, max, Math.max(1, Math.round(waited / 60_000))),
		cwd: cur.cwd,
		kind: "idle",
	});
	const nextDelay = idleNudgeDelay(used + 1, base, max);
	host.state = {
		...cur,
		idleDate: day,
		idleNudges: used + 1,
		idleDueAt: nextDelay === null ? null : new Date(Date.now() + nextDelay).toISOString(),
		updatedAt: new Date().toISOString(),
	};
	host.saveState();
	audit({ kind: "idle-nudge", attempt: used + 1, max, cwd: cur.cwd });
	if (nextDelay === null) {
		audit({ kind: "idle-exhausted", used: used + 1, max, cwd: cur.cwd });
		return;
	}
	host.idleTimer = once(nextDelay, () => guard(() => fireIdle(host)));
}

export function armIdle(host: IdleHost, cur: AutoState): void {
	const base = idleNudgeMs();
	const max = idleNudgeMax();
	const day = localDate(new Date());
	const used = cur.idleDate === day ? (cur.idleNudges ?? 0) : 0;
	const delay = idleNudgeDelay(used, base, max);
	if (delay === null) {
		clearIdle(host);
		audit({ kind: "idle-off", used, max, cwd: cur.cwd });
		return;
	}
	if (host.idleTimer) clearTimeout(host.idleTimer);
	host.state = { ...cur, idleDate: day, idleDueAt: new Date(Date.now() + delay).toISOString() };
	host.saveState();
	host.idleTimer = once(delay, () => guard(() => fireIdle(host)));
	audit({ kind: "idle-armed", attempt: used, delayMs: delay, cwd: cur.cwd });
}

// ---- 错误/中断轻推（有界，不 loop）-----------------------------------
export interface NudgeOptions {
	/** 错误分类（`classifyError`）：`gateway` 首推走 3s 快档，`quota` 根本不排（调用方已过滤）。 */
	kind?: ErrorClass;
	/** 原始错误文本：只用于给轻推文案补一句「哪条错误」（截断 200 字）。 */
	errorText?: string;
}

export function nudgeDelay(attempt: number, kind: ErrorClass, env: NodeJS.ProcessEnv = process.env): number {
	// 注意 `Number("") === 0`：未设置环境变量时不能静默变成「立即推」（历史 bug：audit 里一串 delayMs:0）
	const raw = String(env.PI_AUTO_NUDGE_DELAY_MS ?? "").trim();
	const override = raw === "" ? Number.NaN : Number(raw);
	if (Number.isFinite(override) && override >= 0) return override;
	// 连接类：第一次就快（默认 3s，pi 自己的 agent 级重试可能刚失败完），之后回到普通退避表
	if (kind === "gateway" && attempt === 1) return gatewayNudgeDelayMs(env);
	return NUDGE_DELAYS[Math.min(attempt - 1, NUDGE_DELAYS.length - 1)];
}

export function scheduleNudge(host: IdleHost, now: AutoState, reason: string, opts: NudgeOptions = {}): void {
	if (host.nudgeTimer) return;
	const max = nudgeMax();
	// 有界：错误轻推用尽就闭嘴（否则「推一轮→又错→再推」会无限打转）
	if (max <= 0 || host.nudgeAttempts >= max) {
		audit({ kind: "nudge-exhausted", reason, attempt: host.nudgeAttempts, max, cwd: now.cwd });
		return;
	}
	const kind: ErrorClass = opts.kind ?? "generic";
	host.nudgeAttempts += 1;
	const attempt = host.nudgeAttempts;
	const delay = nudgeDelay(attempt, kind);
	audit({ kind: "nudge-scheduled", reason, delayMs: delay, attempt, errorClass: kind, cwd: now.cwd });
	host.nudgeTimer = once(delay, () =>
		guard(() => {
			host.nudgeTimer = undefined;
			host.wake({ text: errorNudgeText(reason, attempt, kind, opts.errorText), cwd: now.cwd, kind: "nudge" });
			audit({ kind: "nudge-enqueued", reason, attempt, errorClass: kind });
		}));
}

/** 人按 Esc / 宿主 abort ⇒ 已排的错误轻推作废（人已经回来接手了）。 */
export function cancelNudge(host: IdleHost, reason: string): boolean {
	if (!host.nudgeTimer) return false;
	clearTimeout(host.nudgeTimer);
	host.nudgeTimer = undefined;
	audit({ kind: "nudge-cancelled", reason, cwd: host.state?.cwd ?? null });
	return true;
}
