/**
 * idle 轻推（**已废弃** 6.0.0，默认关闭：`IDLE_NUDGE_DEFAULT_MS = 0`）+ 错误轻推（保留）。
 * 不设 `PI_AUTO_IDLE_NUDGE` 时 settle 只落 `idle-wait` 相位、不排唤醒；且只有最简 loop 开着
 * （`PI_AUTO_LOOP` 显式 on/1/true/yes）时才允许旧 idle 路径 —— loop 关时即使显式设了
 * `PI_AUTO_IDLE_NUDGE` 也不排程。显式启用属 deprecated opt-in，下个 major 移除（理由见 CHANGELOG 6.0.0 / README）。
 * 启用时：首推默认 5m 起、×3 退避，默认不限次数，设 `PI_AUTO_IDLE_NUDGE_MAX` 才有每日上限（0 = 关）。
 */
import { audit, localDate } from "pi-auto-core";
import { notifyTag } from "pi-plugin-kit";
import { guard } from "pi-auto-core";
import { once } from "pi-auto-core";
import { parseAfter } from "pi-auto-core";
import { gatewayNudgeDelayMs } from "../../policy/error-class.ts";
import type { ErrorClass } from "../../policy/error-class.ts";
import { loopEnabled } from "../../policy/loop.ts";
import type { WakeMessage } from "pi-auto-core";
import type { AutoState } from "pi-auto-core";

/** @deprecated idle 轻推已废弃（6.0.0）：默认 0 = 不排程。显式 `PI_AUTO_IDLE_NUDGE=<时长>` 才启用旧路径。 */
export const IDLE_NUDGE_DEFAULT_MS = 0;
/** 旧版 idle 轻推默认首推间隔（5m），仅作文档/legacy 参考，不再作为默认值。 */
export const IDLE_NUDGE_LEGACY_DEFAULT_MS = 5 * 60_000;
export const IDLE_NUDGE_MAX_DEFAULT = Number.POSITIVE_INFINITY;
export const IDLE_NUDGE_BACKOFF = 3;

/** 上游/工具错误结束后的唤醒间隔（ms）：15s → 30s → 1m → 2m → 5m，之后固定 5m。 */
export const NUDGE_DELAYS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
const NUDGE_MAX_DEFAULT = 1;
/** pi 原生 agent 级重试的默认预算（`settings.retry.maxRetries` 默认 3）；用于估算整条错误链的默认上限。 */
const NATIVE_RETRY_MAX_DEFAULT = 3;
/**
 * 整条错误链（连续未成功的模型回合）允许的模型调用上限默认值：(1 + 原生重试 3) × (1 + 默认轻推 1) = 8。
 * 轻推会开启新 run，而新 run 的原生 retry 计数会重新从 0 开始 ⇒ 没有总量约束时
 * `PI_AUTO_NUDGE_MAX` 调大后次数会按 (1+maxRetries) 逐轮放大；这里给整条链一个总预算。
 */
export const ERROR_ATTEMPT_BUDGET_DEFAULT = (NATIVE_RETRY_MAX_DEFAULT + 1) * (NUDGE_MAX_DEFAULT + 1);

/**
 * `PI_AUTO_IDLE_NUDGE`：首次 idle 等待（90s / 5m / 25m）。**已废弃，默认 0（关）**；
 * 只有最简 loop 开着（`loopEnabled(env)`）且显式设了正时长才启用旧 idle 轻推路径。
 * loop 关时一律返回 0（即使 `PI_AUTO_IDLE_NUDGE` 被显式设置）—— `armIdle` / `fireIdle` 同走这里。
 */
export function idleNudgeMs(env: NodeJS.ProcessEnv = process.env): number {
	if (!loopEnabled(env)) return 0;
	const raw = String(env.PI_AUTO_IDLE_NUDGE ?? "").trim().toLowerCase();
	if (!raw) return IDLE_NUDGE_DEFAULT_MS;
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no") return 0;
	try {
		return parseAfter(raw, new Date(0)).getTime();
	} catch {
		return IDLE_NUDGE_DEFAULT_MS;
	}
}

/** `PI_AUTO_IDLE_NUDGE_MAX`：每个会话每天最多推几次（0 = 关；未设 = 不限制）。 */
export function idleNudgeMax(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_IDLE_NUDGE_MAX ?? "").trim();
	if (raw === "") return IDLE_NUDGE_MAX_DEFAULT;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < 0) return IDLE_NUDGE_MAX_DEFAULT;
	return Math.floor(n);
}

/** 第 attempt 次（0 起）要等多久；null = 当天用尽/关闭（不再推）。 */
export function idleNudgeDelay(attempt: number, baseMs: number, max: number): number | null {
	if (baseMs <= 0 || max <= 0 || attempt < 0 || attempt >= max) return null;
	return baseMs * IDLE_NUDGE_BACKOFF ** attempt;
}

// 注入正文口径（pi-auto 全体一致）：**标签 + 事实 + 一个下一步**，≤2 行。
// 常驻规矩（不轮内 sleep / 不问不确认 / 收工 off / 交接线）在 AGENTS.md 与技能里，注入里不重复 ——
// 每一条唤醒都把这些抄一遍，等于每轮白烧几百字符的上下文。
export function idleNudgeText(attempt: number, max: number, waitedMin: number): string {
	const cap = Number.isFinite(max) ? String(max) : "∞";
	return `${notifyTag("auto", "idle")} idle 轻推 ${attempt}/${cap}（idle ${waitedMin} 分钟）：接着推进；还有下一批就 session_handoff，只剩人工门才 off。`;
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

/**
 * `PI_AUTO_ERROR_ATTEMPT_MAX`：整条错误链允许的最大失败模型调用次数（原生 retry 次数 + 轻推后新 run 的次数）。
 * 未设/空/非法值回落默认 `ERROR_ATTEMPT_BUDGET_DEFAULT`（8）；`0` = 不再排错误轻推（与 `PI_AUTO_NUDGE_MAX=0` 同口径）。
 */
export function errorAttemptBudget(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_ERROR_ATTEMPT_MAX ?? "").trim();
	if (raw === "") return ERROR_ATTEMPT_BUDGET_DEFAULT;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : ERROR_ATTEMPT_BUDGET_DEFAULT;
}

/** 连接类错误：文案要压住「重新规划」的冲动 —— 工具调用没执行过，重发上一步是幂等的。 */
export function errorNudgeText(
	reason: string,
	attempt: number,
	kind: ErrorClass = "generic",
	errorText?: string,
): string {
	if (kind === "gateway") {
		const tail = errorText ? `，${errorText.slice(0, 120)}` : "";
		return (
			`${notifyTag("auto", "nudge")} 轻推·网关断流（第 ${attempt} 次${tail}）：工具调用没执行 ⇒ 直接重发上一步（幂等），别重新规划。` +
			"连续两次仍断就先查网关整池。"
		);
	}
	return (
		`${notifyTag("auto", "nudge")} 轻推：上一轮${reason === "aborted" ? "被中断" : "因上游/工具错误结束"}（第 ${attempt} 次）。` +
		"先看现状再继续，或 `auto_switch({action:\"off\"})` 收工。"
	);
}

/** idle/nudge 只需要 runtime 的这几个面（结构化注入，不 import runtime 以免循环）。 */
export interface IdleHost {
	state: AutoState | undefined;
	nudgeAttempts: number;
	/** 本轮错误链已观察到的失败模型调用数（`agent_end` 每条 error 回合 +1；成功/人工输入/off 等边界清零）。 */
	errorAttempts: number;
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
		// 默认废弃关闭：只有「从已排程变成不排」才记一条 idle-off，避免每轮 settle 都刷审计。
		const wasArmed = Boolean(host.idleTimer || cur.idleDueAt);
		clearIdle(host);
		if (wasArmed) audit({ kind: "idle-off", used, max, cwd: cur.cwd });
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
	/** 错误分类（`classifyError`）：只有 `gateway` 会排（`quota`/`generic` 由调用方记 `nudge-skip`）；首推走 3s 快档。 */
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
	// 总预算：原生 retry 在轻推开启的新 run 里会重新计数，这里按整条错误链的失败调用总量封顶。
	const attemptBudget = errorAttemptBudget();
	if (attemptBudget <= 0 || host.errorAttempts >= attemptBudget) {
		audit({
			kind: "nudge-exhausted",
			reason: "attempt-budget",
			attempt: host.nudgeAttempts,
			errorAttempts: host.errorAttempts,
			max: attemptBudget,
			cwd: now.cwd,
		});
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
