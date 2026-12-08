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
import { readJson } from "pi-plugin-kit";

const SWITCH_ANSWERS = ["take", "leave", "stay"] as const;
const SWITCH_POLICIES = ["ask", "take", "leave", "stay"] as const;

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
};

const DEFAULTS: HandoffConfig = {
	switchPolicy: "ask",
	switchPromptTimeoutMs: 180_000,
	switchTimeoutAnswer: "take",
	minBriefChars: DEFAULT_MIN_BRIEF,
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
	};
}

export function inChildProcess(): boolean {
	const depth = (v: string | undefined) => Number(v ?? "") >= 1;
	return (
		process.env.PI_SUBAGENT_CHILD === "1" ||
		depth(process.env.PI_SUBAGENT_DEPTH) ||
		depth(process.env.PI_FABRIC_DEPTH) ||
		Boolean(process.env.PI_FABRIC_AGENT_NAME)
	);
}

/** `PI_AUTO_HANDOFF=auto` means no human is watching; mirrors pi-auto's `handoffMode()`. */
function inAutoMode(): boolean {
	return (process.env.PI_AUTO_HANDOFF ?? "").trim().toLowerCase() === "auto";
}

/**
 * The boot markers pi-auto's runner injects; same source as `pi-auto/src/contract/paths.ts:isBootSession`.
 * Any of them means an orchestrator launched this session, so nobody is at the TUI even when
 * `PI_AUTO_HANDOFF` was never set (`auto_switch handoff` does not set it).
 */
const BOOT_ENV = ["PI_AUTO_SESSION_ID", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"] as const;

export function isBootSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return BOOT_ENV.some((name) => Boolean(env[name]?.trim()));
}

/** Nobody is at the TUI: pi-auto's own handoff mode, or a boot-marked (orchestrator-launched) session. */
export function unattended(): boolean {
	return inAutoMode() || isBootSession();
}
