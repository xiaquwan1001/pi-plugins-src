/**
 * `pi-subagents` 换会话能力的**只读**建议文案（纯函数 + 一条 best-effort 日志）。
 *
 * 为什么从入口搬出来：入口已经只剩装配与命令正文，而这段是「探测别人安装 → 说三选一的话」的纯文案层，
 * 与交接状态机无关；留在这里还能单独测（`test/switch-regression.test.mjs` 一直这么用）。
 *
 * 这里的每个分支都只**说**，不写别人的安装：pi-subagents 的换会话 select 由它自己的
 * `sessionSwitch.promptTimeoutMs` / `timeoutAnswer` 决定，本包不补丁、不写 env。
 */
import fs from "node:fs";
import path from "node:path";

import type { HandoffConfig } from "./config.ts";

/** 与 `extensions/pi-subagents-support.ts` 的 `SubagentsSupport` 同形（结构性兼容，不反向依赖扩展层）。 */
export type SupportFacts = {
	found: boolean;
	version?: string;
	supportsSessionSwitch: boolean;
	configPath?: string;
	configuredPolicy?: string;
};

/**
 * 三种状态只有一种会说话：能自己答 select（`promptTimeoutMs` > 0）⇒ `undefined`，`session_start` 不刷屏；
 * 支持选项但配置没答 ⇒ 给要粘的 snippet；版本早于 #3383 ⇒ 指路。任何情况下都不阻塞交接。
 */
export function switchBridgeHint(support: SupportFacts, config: HandoffConfig): string | undefined {
	if (!support.found) {
		return (
			"pi-subagents is not installed, so nothing bounds its session-switch prompt. If you switch sessions unattended " +
			"with background subagents running, install it (`pi install npm:pi-subagents`) and set `sessionSwitch` " +
			"(`promptTimeoutMs` + `timeoutAnswer`) in its config."
		);
	}
	if (!support.supportsSessionSwitch) {
		return (
			`The installed pi-subagents ${support.version ?? "(unknown version)"} predates the \`sessionSwitch\` config option ` +
			"(nicobailon/pi-subagents#3383, shipped upstream in 7db673d4). That copy always shows the switch select and the " +
			"select has no timeout, so an unattended handoff with background subagents waits until someone answers it. Fix: " +
			"pin a checkout of 7db673d4 or newer in `settings.json` `packages` instead of `npm:pi-subagents` (on this machine " +
			"the source worktree is `~/work/pi-subagents-7db673d4`, installed with `npm install --omit=dev`), then set " +
			"`promptTimeoutMs` in its config. pi-agent-handoff no longer patches that install."
		);
	}
	if (support.configuredPolicy && support.configuredPolicy !== "ask") return undefined;
	// Upstream 7db673d4 validates `sessionSwitch` key by key and rejects anything but these two: writing the
	// `policy` key from #3383's first revision makes pi-subagents refuse the whole config file, not just that key.
	const snippet = JSON.stringify(
		{
			sessionSwitch: {
				promptTimeoutMs: config.switchPromptTimeoutMs,
				timeoutAnswer: config.switchTimeoutAnswer,
			},
		},
		null,
		2,
	);
	return (
		`pi-subagents ${support.version ?? ""} supports \`sessionSwitch\`, but ${support.configPath} does not answer the ` +
		"select yet, so an unattended handoff waits on it until someone replies. Merge this into that file:\n" +
		`${snippet}\n` +
		`After \`promptTimeoutMs\` a prompt nobody answers is answered \`timeoutAnswer\`: "take" carries the running ` +
		'subagents into the replacement session, "leave" keeps them in this one, "stay" cancels the switch. Only these two ' +
		"keys are supported — `policy` was dropped before #3383 merged and is rejected, so do not add it."
	);
}

export type NotifyBridgeDeps = {
	/** `<agentDir>/state/agent-handoff`：建议也追加到这里，TUI 滚掉后还能查。 */
	stateDir: string;
	support: SupportFacts;
	config: HandoffConfig;
	/** 本次 session_start 是否算「无人值守」，或本项目上次已经交接（`last-handoff.json` 有记录）。 */
	speak: boolean;
};

/** 把建议投给 UI（best-effort）并落一行日志；返回用过的文案（测试与 bridge log 用）。 */
export function notifySwitchBridge(
	ctx: { cwd: string; ui: { notify: (message: string, kind?: "warning" | "info" | "error") => void } },
	deps: NotifyBridgeDeps,
): string | undefined {
	if (!deps.speak) return undefined;
	const hint = switchBridgeHint(deps.support, deps.config);
	if (!hint) return undefined;
	try {
		fs.mkdirSync(deps.stateDir, { recursive: true });
		fs.appendFileSync(
			path.join(deps.stateDir, "pi-subagents-bridge.log"),
			`${new Date().toISOString()} ${hint.replace(/\s+/g, " ")}\n`,
		);
	} catch {
		/* logging is best-effort */
	}
	try {
		ctx.ui.notify(hint, "warning");
	} catch {
		/* no UI: the log line is all we can do */
	}
	return hint;
}
