/**
 * `agent-handoff.json` 的读取面：字段、默认值与校验。
 *
 * 为什么单独成文件：这些字段只被两处用到 —— tool 的「brief 太短」判据、pi-subagents 提示里的建议值 ——
 * 与去抖/同会话窗口的状态机无关。拆出来后入口只剩装配与文案，配置解析也不必先起一个扩展实例才能测。
 *
 * 同一个文件里也放**环境口径**（子进程 / 无人值守）：它们与 `agent-handoff.json` 是同一类东西 ——
 * 只回答「这个进程该不该接管 / 有没有人在看」，不带任何状态。
 *
 * 读失败一律当默认值（缺失/坏 JSON 都不抛）：配置坏了不该让交接工具消失。
 */
import { bootMarker, inChildProcess, readJson } from "pi-plugin-kit";

const SWITCH_ANSWERS = ["take", "leave", "stay"] as const;
const SWITCH_POLICIES = ["ask", "take", "leave", "stay"] as const;
const KICKOFF_MODES = ["pointer", "full"] as const;
const CLOSING_GATES = ["warn", "block"] as const;

/** `minBriefChars` 的默认值（太短的 brief 不可能是自包含的）。 */
const DEFAULT_MIN_BRIEF = 40;

/**
 * `agent-handoff.json`。The three `switch*` fields no longer drive anything (pi-subagents reads its own
 * config now); they are kept as the *suggested* values echoed in the session-start hint, and marked
 * deprecated so nobody expects them to take effect.
 */
export type HandoffConfig = {
	/** @deprecated parsed and dropped: upstream has no `sessionSwitch.policy` (it is rejected, not read). */
	switchPolicy: (typeof SWITCH_POLICIES)[number];
	/** @deprecated suggestion only: `sessionSwitch.promptTimeoutMs`. */
	switchPromptTimeoutMs: number;
	/** @deprecated suggestion only: `sessionSwitch.timeoutAnswer`. */
	switchTimeoutAnswer: (typeof SWITCH_ANSWERS)[number];
	minBriefChars: number;
	/**
	 * 新会话的第一条消息怎么发：
	 *   - `pointer`（默认，简洁模式）：brief 全文落盘，kickoff 只给路径 + 「先自己规划，动手前读一遍」；
	 *   - `full`：brief 全文原样注入 kickoff（0.10.x 及以前的行为）。
	 *
	 * 为什么默认 `pointer`：brief 里写得越具体（待办一条条列出来），新会话越容易把交接当成任务清单直接开工，
	 * 跳过「要不要派子代理 / 分 lane / 核实前提」这一步。指针把「读不读、怎么读」的时机还给新会话，
	 * 而全文仍在盘上（`briefFile`），一份不少。
	 */
	kickoffMode: (typeof KICKOFF_MODES)[number];
	/** 收尾闸：`warn`（默认）= 自动采集的未收尾项写进 brief 不阻断；`block` = 有脏工作区/缺 acceptance 活跃任务/next marker 时拒收交接。 */
	closingGate: (typeof CLOSING_GATES)[number];
};

const DEFAULTS: HandoffConfig = {
	switchPolicy: "ask",
	switchPromptTimeoutMs: 180_000,
	switchTimeoutAnswer: "take",
	minBriefChars: DEFAULT_MIN_BRIEF,
	kickoffMode: "pointer",
	closingGate: "warn",
};

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	const text = typeof value === "string" ? value.trim().toLowerCase() : "";
	return (allowed as readonly string[]).includes(text) ? (text as T) : fallback;
}

/** Reads `agent-handoff.json`; unknown/invalid fields fall back to defaults (never throws). */
export function readConfig(file: string): HandoffConfig {
	const fromDisk = readJson<Record<string, unknown>>(file);
	const raw: Record<string, unknown> = fromDisk && typeof fromDisk === "object" ? fromDisk : {};
	const timeout = Number(raw.switchPromptTimeoutMs ?? DEFAULTS.switchPromptTimeoutMs);
	const minBrief = Number(raw.minBriefChars ?? DEFAULTS.minBriefChars);
	return {
		switchPolicy: pick(raw.switchPolicy, SWITCH_POLICIES, DEFAULTS.switchPolicy),
		switchPromptTimeoutMs: Number.isFinite(timeout) && timeout >= 0 ? timeout : DEFAULTS.switchPromptTimeoutMs,
		switchTimeoutAnswer: pick(raw.switchTimeoutAnswer, SWITCH_ANSWERS, DEFAULTS.switchTimeoutAnswer),
		minBriefChars: Number.isFinite(minBrief) && minBrief > 0 ? minBrief : DEFAULTS.minBriefChars,
		kickoffMode: pick(raw.kickoffMode, KICKOFF_MODES, DEFAULTS.kickoffMode),
		closingGate: pick(raw.closingGate, CLOSING_GATES, DEFAULTS.closingGate),
	};
}

/**
 * Is this process a subagent / async-runner child (⇒ do not register anything)?
 *
 * 判据（六个 env、空白串算非空这类现状细节）只在 `pi-plugin-kit` 的 `inChildProcess()` 一处实现；
 * 这里保留同名导出，入口与用例按老名字调用。
 */
export { inChildProcess };

/** `PI_AUTO_HANDOFF=auto` means no human is watching; mirrors pi-auto's `handoffMode()`. */
function inAutoMode(): boolean {
	return (process.env.PI_AUTO_HANDOFF ?? "").trim().toLowerCase() === "auto";
}

/**
 * 无人值守会话的 boot 标记（读侧白名单）：判据（`PI_BOOT` / 兼容别名 `PI_HUB_BOOT` 只认 `"1"` 的细节）
 * 只在 `pi-plugin-kit` 的 `bootMarker()` 一处实现；这里保留同名导出给入口与用例。
 */
export function isBootSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return bootMarker(env).boot;
}

/** Nobody is at the TUI: pi-auto's own handoff mode, or a boot-marked (orchestrator-launched) session. */
export function unattended(): boolean {
	return inAutoMode() || isBootSession();
}
