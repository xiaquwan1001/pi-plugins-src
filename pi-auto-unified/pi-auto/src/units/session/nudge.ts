/**
 * 错误/中断轻推（有界，不 loop）：上游/工具错误结束后的有限次唤醒。
 * 通用 Auto 和显式模型策略共用错误链预算；不负责空闲排程。
 */
import { audit, guard, once } from "pi-auto-core";
import { notifyTag } from "pi-plugin-kit";
import { gatewayNudgeDelayMs } from "../../policy/error-class.ts";
import type { ErrorClass } from "../../policy/error-class.ts";
import type { AutoState, WakeMessage } from "pi-auto-core";
import type { ErrorNudgePolicy } from "pi-auto-core/model-policy";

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

/** nudge 只需要 runtime 的这几个面（结构化注入，不 import runtime 以免循环）。 */
export interface NudgeHost {
	state: AutoState | undefined;
	nudgeAttempts: number;
	/** 本轮错误链已观察到的失败模型调用数（`agent_end` 每条 error 回合 +1；成功/人工输入/off 等边界清零）。 */
	errorAttempts: number;
	nudgeTimer: ReturnType<typeof setTimeout> | undefined;
	saveState(): void;
	wake(message: WakeMessage, immediate?: boolean): void;
}

// ---- 错误/中断轻推（有界，不 loop）-----------------------------------
export interface NudgeOptions {
	/** 错误分类（`classifyError`）：只有 `gateway` 会排（`quota`/`generic` 由调用方记 `nudge-skip`）；首推走 3s 快档。 */
	kind?: ErrorClass;
	/** 原始错误文本：只用于给轻推文案补一句「哪条错误」（截断 200 字）。 */
	errorText?: string;
	/** Model-specific bounded budget. When present it is not read from PI_AUTO_* env. */
	budget?: ErrorNudgePolicy;
	canWake?: () => boolean;
}

export function nudgeDelay(attempt: number, kind: ErrorClass, env: NodeJS.ProcessEnv = process.env): number {
	// 空串不是零延迟。
	const raw = String(env.PI_AUTO_NUDGE_DELAY_MS ?? "").trim();
	const override = raw === "" ? Number.NaN : Number(raw);
	if (Number.isFinite(override) && override >= 0) return override;
	// 连接类：第一次就快（默认 3s，pi 自己的 agent 级重试可能刚失败完），之后回到普通退避表
	if (kind === "gateway" && attempt === 1) return gatewayNudgeDelayMs(env);
	return NUDGE_DELAYS[Math.min(attempt - 1, NUDGE_DELAYS.length - 1)];
}

export function scheduleNudge(host: NudgeHost, now: AutoState, reason: string, opts: NudgeOptions = {}): void {
	if (host.nudgeTimer) return;
	const max = opts.budget?.maxAttempts ?? nudgeMax();
	// 有界：错误轻推用尽就闭嘴（否则「推一轮→又错→再推」会无限打转）
	if (max <= 0 || host.nudgeAttempts >= max) {
		audit({ kind: "nudge-exhausted", reason, attempt: host.nudgeAttempts, max, cwd: now.cwd });
		return;
	}
	// 总预算：原生 retry 在轻推开启的新 run 里会重新计数，这里按整条错误链的失败调用总量封顶。
	const attemptBudget = opts.budget?.attemptBudget ?? errorAttemptBudget();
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
	const delay = opts.budget?.delayMs ?? nudgeDelay(attempt, kind);
	audit({ kind: "nudge-scheduled", reason, delayMs: delay, attempt, errorClass: kind, cwd: now.cwd });
	host.nudgeTimer = once(delay, () =>
		guard(() => {
			host.nudgeTimer = undefined;
			if (opts.canWake && !opts.canWake()) {
				audit({ kind: "nudge-cancelled", reason: "invalidated", cwd: now.cwd });
				return;
			}
			host.wake({ text: opts.budget?.text ?? errorNudgeText(reason, attempt, kind, opts.errorText), cwd: now.cwd, kind: "nudge" }, !!opts.budget);
			audit({ kind: "nudge-enqueued", reason, attempt, errorClass: kind });
		}));
}

/** 人按 Esc / 宿主 abort ⇒ 已排的错误轻推作废（人已经回来接手了）。 */
export function cancelNudge(host: NudgeHost, reason: string): boolean {
	if (!host.nudgeTimer) return false;
	clearTimeout(host.nudgeTimer);
	host.nudgeTimer = undefined;
	audit({ kind: "nudge-cancelled", reason, cwd: host.state?.cwd ?? null });
	return true;
}
