/**
 * pi-bash-timeout 纯策略：输入 `{command, timeout, env, config}` → 有效超时 + 动作 + 审计事件。
 *
 * 规则（与 README 真源一致）：
 *   - `timeout` 未设 / 0 / -1 / NaN / 非数字 ⇒ 注入默认档 `defaultSec`（坏值必红，绝不变成无上限）。
 *   - 显式有效且 ≤ `maxSec` ⇒ `keep`（不改不提示）。
 *   - 显式有效 > `maxSec` ⇒ `cap` 到 `maxSec`。
 *   - `#pi:long`（仅命令首部、引号/heredoc 内不算）或 env `PI_BASH_LONG=1` ⇒ `long` 档；
 *     显式 timeout 仍优先，且受 `maxSec` 上限约束。
 *   - `off`（`PI_BASH_TIMEOUT_OFF=1`）是显式关闭默认注入：未设 timeout 即不注入（无上限，
 *     `effectiveTimeoutSec: undefined`）；显式 timeout 仍会被 cap，哨兵仍给 long 档。
 */
import { maskQuoted } from "pi-bash-guard";
import { isLongFlagOn, parseSeconds } from "./config.ts";
import type { BashTimeoutConfig, Env } from "./config.ts";

export type PolicyAction = "inject" | "keep" | "cap" | "long";
export type LongMarker = "cli" | "env";

export interface PolicyAuditEvent {
	kind: string;
	[key: string]: unknown;
}

export interface PolicyInput {
	command: string;
	timeout?: unknown;
	env?: Env;
	config: BashTimeoutConfig;
}

export interface PolicyVerdict {
	effectiveTimeoutSec?: number;
	action: PolicyAction;
	reason: string;
	auditEvents: PolicyAuditEvent[];
	marker?: LongMarker;
	/** 仅在显式 timeout 非法时存在（原值，供提示/审计展示）。 */
	invalidInput?: unknown;
	/** cap 时的原始显式值。 */
	requestedTimeoutSec?: number;
}

const SHORT_COMMAND_LIMIT = 120;

export function shortCommand(command: unknown): string {
	return typeof command === "string" ? command.replace(/\s+/g, " ").trim().slice(0, SHORT_COMMAND_LIMIT) : "";
}

function describeValue(value: unknown): string {
	if (typeof value === "string") return JSON.stringify(value.slice(0, 40));
	if (typeof value === "number") return String(value);
	try {
		return JSON.stringify(value)?.slice(0, 40) ?? String(value);
	} catch {
		return String(value).slice(0, 40);
	}
}

/**
 * 只认命令位置（首个非空白 token）的 `#pi:long`：主判据是 `^` 首 token 锚点（已排除
 * `echo "#pi:long"`、`echo hi #pi:long`、`cat <<EOF\n#pi:long\nEOF` 等负例）；
 * 再复用 pi-bash-guard#maskQuoted 抹掉引号/heredoc 正文作双保险。
 */
export function detectLongMarker(command: unknown): boolean {
	if (typeof command !== "string") return false;
	const masked = maskQuoted(command);
	const trimmed = masked.replace(/^\s+/, "");
	return /^#pi:long(?=$|\s)/.test(trimmed);
}

/** 显式 timeout 合法性：有限正数才有效（字符串 "300" 按坏值处理，与宿主 schema 一致）。 */
export function parseExplicitTimeout(timeout: unknown): number | undefined {
	if (typeof timeout !== "number") return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) return undefined;
	return timeout;
}

export function resolvePolicy(input: PolicyInput): PolicyVerdict {
	const config = input.config;
	const command = typeof input.command === "string" ? input.command : "";
	const env = input.env ?? process.env;
	const marker: LongMarker | undefined = detectLongMarker(command) ? "cli" : isLongFlagOn(env) ? "env" : undefined;

	const explicit = parseExplicitTimeout(input.timeout);
	if (explicit !== undefined) {
		if (explicit > config.maxSec) {
			return {
				effectiveTimeoutSec: config.maxSec,
				action: "cap",
				reason: "explicit-above-max",
				marker,
				requestedTimeoutSec: explicit,
				auditEvents: [
					{
						kind: "bash-timeout-cap",
						requested: explicit,
						effective: config.maxSec,
						maxSec: config.maxSec,
						command: shortCommand(command),
					},
				],
			};
		}
		return {
			effectiveTimeoutSec: explicit,
			action: "keep",
			reason: "explicit-within-max",
			marker,
			requestedTimeoutSec: explicit,
			auditEvents: [],
		};
	}

	const invalid = input.timeout !== undefined;
	const auditEvents: PolicyAuditEvent[] = [];
	let fallback: number | null;
	if (marker) fallback = config.longSec;
	else if (config.off) fallback = null;
	else fallback = config.defaultSec;
	if (invalid) {
		auditEvents.push({
			kind: "bash-timeout-invalid",
			source: "input",
			value: describeValue(input.timeout),
			fallback,
			command: shortCommand(command),
		});
	}

	if (marker) {
		auditEvents.push({
			kind: "bash-timeout-long",
			marker,
			longSec: config.longSec,
			maxSec: config.maxSec,
			command: shortCommand(command),
		});
		return {
			effectiveTimeoutSec: config.longSec,
			action: "long",
			reason: `long-marker-${marker}`,
			marker,
			auditEvents,
			...(invalid ? { invalidInput: input.timeout } : {}),
		};
	}

	if (config.off) {
		return {
			effectiveTimeoutSec: undefined,
			action: "keep",
			reason: "off-explicit-exemption",
			auditEvents,
			...(invalid ? { invalidInput: input.timeout } : {}),
		};
	}

	return {
		effectiveTimeoutSec: config.defaultSec,
		action: "inject",
		reason: invalid ? "invalid-timeout-default" : "unset-default",
		auditEvents,
		...(invalid ? { invalidInput: input.timeout } : {}),
	};
}

/** 默认注入的用户侧一次性提醒（只经 ctx.ui.notify 给用户，不进模型可见的 tool_result）。 */
export function formatDefaultInjectNotice(config: BashTimeoutConfig): string {
	return (
		`bash-timeout：未指定 timeout 时默认注入 ${config.defaultSec}s 硬上限` +
		`（显式 timeout / #pi:long 可放宽，最大 ${config.maxSec}s；更长后台任务用 auto_bg）。`
	);
}

/** 供扩展在 `tool_result.content` 追加的模型可见一行提示；`keep` 与未设 timeout 的普通 `inject` 不提示。 */
export function formatVerdictNote(verdict: PolicyVerdict, config: BashTimeoutConfig): string | undefined {
	const invalidPrefix =
		verdict.invalidInput !== undefined ? `非法 timeout=${describeValue(verdict.invalidInput)} 已忽略，` : "";
	switch (verdict.action) {
		case "cap":
			return `[bash-timeout] 显式 timeout=${verdict.requestedTimeoutSec}s 超过硬上限 ${config.maxSec}s，已压到 ${config.maxSec}s（进程组仍由原生 killProcessTree 清理）。`;
		case "long":
			return `[bash-timeout] 命中 ${verdict.marker === "env" ? "PI_BASH_LONG=1" : "#pi:long"}，本次使用 long 档 ${verdict.effectiveTimeoutSec}s 上限（硬上限 ${config.maxSec}s）。`;
		case "inject":
			if (verdict.invalidInput === undefined) return undefined;
			return `[bash-timeout] ${invalidPrefix}已注入 ${verdict.effectiveTimeoutSec}s 硬上限（显式 timeout / #pi:long 可放宽，最大 ${config.maxSec}s；更长后台任务用 auto_bg）。`;
		case "keep":
			if (verdict.invalidInput !== undefined && config.off) {
				return `[bash-timeout] ${invalidPrefix}PI_BASH_TIMEOUT_OFF=1 不注入默认上限（显式 timeout 仍受 ${config.maxSec}s 上限约束）。`;
			}
			return undefined;
	}
}

export function formatTimeoutNote(options: {
	effectiveTimeoutSec: number;
	config: BashTimeoutConfig;
	source?: "tool" | "user_bash";
}): string {
	const { effectiveTimeoutSec, config } = options;
	const subject = options.source === "user_bash" ? "用户 ! 命令" : "本次 bash 调用";
	return (
		`[bash-timeout] ${subject}已按 ${effectiveTimeoutSec}s 上限终止（进程组已清理）。` +
		`不要盲目重跑：先看现场/日志；确需更久用显式 timeout（≤${config.maxSec}s）、` +
		`\`#pi:long\`（${config.longSec}s）或 auto_bg({action:"run", command, timeout:"12h"})。`
	);
}

/** 供测试/外部直接判断一个配置值是否合法秒数（转出同一份解析，避免第二套口径）。 */
export { parseSeconds };
