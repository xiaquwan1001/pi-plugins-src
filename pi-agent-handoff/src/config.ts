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

/**
 * Is this process a subagent / async-runner child (⇒ do not register anything)?
 *
 * 名单与 `pi-auto/src/kit/paths.ts:inChildProcess` **逐字一致**（六个 env；`gate.sh` 做两处 env 名单的
 * 文本对拍）。写成一张表是为了那项对拍时名单只有一处可改；补齐 `PI_SUBAGENT_PARENT_SESSION` /
 * `PI_ASYNC_NATIVE_RUNNER` 是有意的行为修正：这两类子进程（pi-subagents 的 async runner、子 agent）
 * 以前仍会注册工具/命令，于是「子 agent 也能换掉父会话」这种做不到的操作会出现在模型面前。
 */
export function inChildProcess(env: NodeJS.ProcessEnv = process.env): boolean {
	const depth = (v: string | undefined) => Number(v ?? "") >= 1;
	const markers: Record<string, (value: string | undefined) => boolean> = {
		PI_SUBAGENT_CHILD: (value) => value === "1",
		PI_SUBAGENT_DEPTH: depth,
		PI_FABRIC_DEPTH: depth,
		PI_FABRIC_AGENT_NAME: (value) => Boolean(value),
		PI_SUBAGENT_PARENT_SESSION: (value) => Boolean(value),
		PI_ASYNC_NATIVE_RUNNER: (value) => value === "1",
	};
	return Object.entries(markers).some(([name, isChild]) => isChild(env[name]));
}

/** `PI_AUTO_HANDOFF=auto` means no human is watching; mirrors pi-auto's `handoffMode()`. */
function inAutoMode(): boolean {
	return (process.env.PI_AUTO_HANDOFF ?? "").trim().toLowerCase() === "auto";
}

/**
 * 无人值守会话的 boot 标记（读侧白名单）。`PI_HUB_BOOT=1` 是唯一有生产者的一个：hub 开机拉起子进程时设它。
 * 其余四个是历史读侧兼容名（无生产者，留给仍在设它们的旧启动器/旧会话）；认它们不会误伤，
 * 因为「被自动化拉起」的结论对这几个变量都成立。任何一个命中 ⇒ 没人坐在 TUI 前，
 * 即使 `PI_AUTO_HANDOFF` 从未设置（`auto_switch handoff` 不设它）。
 */
const BOOT_ENV = ["PI_HUB_BOOT", "PI_AUTO_SESSION_ID", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"] as const;

/** `PI_HUB_BOOT` 是开关位（只认 `"1"`）；其余四个历史名按「非空即真」——它们的值本身就是 id/路径。 */
function isBootMarker(name: (typeof BOOT_ENV)[number], value: string | undefined): boolean {
	const text = value?.trim();
	return name === "PI_HUB_BOOT" ? text === "1" : Boolean(text);
}

export function isBootSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return BOOT_ENV.some((name) => isBootMarker(name, env[name]));
}

/** Nobody is at the TUI: pi-auto's own handoff mode, or a boot-marked (orchestrator-launched) session. */
export function unattended(): boolean {
	return inAutoMode() || isBootSession();
}
