/**
 * 交接线判据与提醒文案（纯函数，不读文件、不发消息、不认识 pi）。
 *
 * 读数一律由调用方从 `ctx.getContextUsage()` 取（与 footer / context_usage 同一个数），unknown 就什么都不做。
 * 怎么投递归 `kit/wake.ts`，什么时候调用归 `units/session/settle.ts`。
 */

import { notifyTag } from "pi-plugin-kit";
/** 默认第一档阈值（`handoffThreshold()` 的默认值；契约兼容保留）。 */
export const HANDOFF_DEFAULT_AT = 35;
/** 默认三档交接线：35% / 45% / 60%。 */
export const HANDOFF_DEFAULT_THRESHOLDS = [35, 45, 60] as const;
export type HandoffMode = "off" | "remind" | "manual" | "auto";

function customHandoffThreshold(env: NodeJS.ProcessEnv): number | null {
	const raw = Number(env.PI_AUTO_HANDOFF_AT ?? "");
	return Number.isFinite(raw) && raw > 0 && raw < 100 ? raw : null;
}

/**
 * 交接线阈值列表：默认三档 `[35, 45, 60]`；显式 `PI_AUTO_HANDOFF_AT` 时兼容为自定义单阈值。
 */
export function handoffThresholds(env: NodeJS.ProcessEnv = process.env): number[] {
	const custom = customHandoffThreshold(env);
	return custom === null ? [...HANDOFF_DEFAULT_THRESHOLDS] : [custom];
}

/** 单阈值兼容出口：默认返回第一档（35）；`PI_AUTO_HANDOFF_AT` 设置时返回该自定义值。 */
export function handoffThreshold(env: NodeJS.ProcessEnv = process.env): number {
	return handoffThresholds(env)[0] ?? HANDOFF_DEFAULT_AT;
}

/**
 * `off`（默认，最小侵入）/ `remind`（开关开着的会话递一句 wake，开关关着只 notify）
 * / `manual`（开关关着也递 wake，但不排 idle、不改开关）/ `auto`（按仓内事实拼 brief 后派 `/handoff-new`）。
 * 默认关；要开启需显式 `PI_AUTO_HANDOFF=remind|manual|auto`。
 */
export function handoffMode(env: NodeJS.ProcessEnv = process.env): HandoffMode {
	const raw = String(env.PI_AUTO_HANDOFF ?? "").trim().toLowerCase();
	return raw === "auto" || raw === "remind" || raw === "manual" ? (raw as HandoffMode) : "off";
}

/**
 * 交接冷却：10 分钟内不重复交接。防的是「阈值配得比新会话基线还低」时的乒乓
 * （每次交接出来的新会话一 settle 就又超线 ⇒ 无限换会话）。
 */
export const HANDOFF_COOLDOWN_MS = 10 * 60_000;

export function handoffCoolingDown(
	lastHandoffAt: string | null | undefined,
	now = Date.now(),
	cooldownMs = HANDOFF_COOLDOWN_MS,
): boolean {
	if (!lastHandoffAt) return false;
	const at = Date.parse(lastHandoffAt);
	if (!Number.isFinite(at)) return false;
	return now - at < cooldownMs;
}

/**
 * 本轮要不要发交接提醒：0 = 不用，1 = 首次提醒，2 = 提醒过仍未交接（升级）。
 *
 * 保留仅为契约兼容（`contract` 导出了它）；stage 2 保留仅为契约兼容，`evaluateHandoff` 不再产出
 * （每个阈值只提醒一次，见 `reminder.ts`）。
 */
export function handoffStage(percent: number | null, threshold: number, reminded: number): 0 | 1 | 2 {
	if (percent === null || !Number.isFinite(percent)) return 0;
	if (percent < threshold) return 0;
	return reminded >= 1 ? 2 : 1;
}

/** 交接提醒正文：stage 2 = 提醒过还没交接，口径升级（保留仅为契约兼容，`evaluateHandoff` 不再产出 stage 2）。 */
export function handoffNudgeText(percent: number, threshold: number, stage: number): string {
	const head =
		stage >= 2
			? `${notifyTag("auto", "handoff-escalate")} 交接线·升级：上下文 ${percent.toFixed(1)}% ≥ ${threshold}%（上次已提醒过，仍未交接）。`
			: `${notifyTag("auto", "handoff")} 交接线：上下文 ${percent.toFixed(1)}% ≥ ${threshold}%。`;
	return `${head}现在写 brief 并调 \`session_handoff({brief, goal})\`；只剩人工门才 \`auto_switch({action:"off"})\`。`;
}

/**
 * 交接通道不可用时的一句话（判据/原因来自 provider 的 capability）：只报 reason 与两条收口出口，
 * brief 怎么写、归档到哪由交接实现自己的失败文案负责，这条不假装知道路径。
 */
export function handoffUnavailableText(capability: { mode?: string; reason?: string; message?: string }): string {
	const reason = capability.reason ?? "unknown";
	// 版本失配 ≠ 没装：把「装了但不是这个版本」说清楚，否则人会去查 `settings.packages` 里有没有装（错方向）。
	const mismatch = /^version-mismatch:([^:]+):([^:]+)/.exec(reason);
	// 只在版本失配时加一句定向提示（否则预算用例与「一个下一步」口径都不答应）：正文长度受
	// `test/inject-budget.test.mjs` 的 `auto.handoff-unavailable ≤ 135` 约束。
	const hint = mismatch ? `provider v${mismatch[1]}≠本包认的 v${mismatch[2]}，升级两侧其一、别当成没装；` : "";
	return (
		`${notifyTag("auto", "handoff-unavailable")} 交接不可用（reason=${reason}，mode=${capability.mode ?? "unknown"}），交棒发不出去：${hint}` +
		`再试一次 session_handoff；不行就写 brief 存项目 + auto_switch({action:"off"})。`
	);
}

/** 手开会话（开关关着）到线时的一句话提醒：只提示，不注入消息、不起新一轮。 */
export function handoffNotifyText(percent: number, threshold: number): string {
	return `上下文 ${percent.toFixed(1)}% ≥ ${threshold}%：该准备/执行交接（session_handoff），或把这一轮收口到可交接状态`;
}
