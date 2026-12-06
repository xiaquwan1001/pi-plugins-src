/**
 * 交接线 / idle 轻推 / 批次交棒的**判据与文案**：阈值、冷却、升级口径、交接 brief 与各条提醒正文。
 *
 * 全部是纯函数 + 模板（读数由调用方从 `ctx.getContextUsage()` 取），不读文件、不发消息：
 * 怎么投递归 mailbox，什么时候调用归 `extensions/pi-auto.ts` 的钩子。
 * `renewBrief` / `mechanicalBrief` 只写仓内**可核实的事实**（git log/status + 待办文件指针）。
 *
 * 本文件只依赖 timers.parseAfter（`PI_AUTO_IDLE_NUDGE` 的时长口径与 auto_timer 同源）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseAfter } from "./timers.ts";

/** 续轮草稿：只提醒「还开着自己 decide」，不判定收工。 */
export function continuationText(round: number): string {
	return (
		`【pi-auto 续轮 #${round}】开关仍开：继续推进手头这单（不问、不等确认）。` +
		"要做完了、或只剩人工/审批/环境门，就调 `auto_switch({action:\"off\"})` 收工；要交接就 `session_handoff`。"
	);
}

// ---------------------------------------------------------------- 交接线（上下文 30–40% 且本轮 idle）
//
// 2026-12-05 用户口径：「全天候 agent 自动化 = 一个 agent 做完本轮把活交给下一轮」。
// 所以交接不能只靠模型自己记得（规则 23 写在文档里，实测会话照样一路干到 80%+）。判据放在
// `agent_before_settle`（本轮真的 idle 了）：
//   - 无人值守会话（keepAlive）：把「续轮草稿」换成「交接草稿」——本会话只写 brief 并
//     `session_handoff`，交接后新会话接着干（上下文回到 ~0）；
//   - 手开会话：只 `ui.notify` 提一句，不注入消息、不触发新一轮；
//   - `PI_AUTO_HANDOFF=auto`：插件按仓内事实自己拼 mechanical brief 并派 `/handoff-new`
//     （默认 `remind`，auto 需要 pi-agent-handoff 已装）。
// 读数一律用 `ctx.getContextUsage()`（与 footer/context_usage 同一个数），unknown 就什么都不做。
export const HANDOFF_DEFAULT_AT = 35;
export type HandoffMode = "off" | "remind" | "auto";

export function handoffThreshold(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.PI_AUTO_HANDOFF_AT ?? "");
	return Number.isFinite(raw) && raw > 0 && raw < 100 ? raw : HANDOFF_DEFAULT_AT;
}

export function handoffMode(env: NodeJS.ProcessEnv = process.env): HandoffMode {
	const raw = String(env.PI_AUTO_HANDOFF ?? "").trim().toLowerCase();
	return raw === "off" || raw === "auto" || raw === "remind" ? (raw as HandoffMode) : "remind";
}

/** 百分比掉回「阈值 − 5」以下才重新武装（压缩后不该一直催交接）。 */
export const HANDOFF_REARM_DROP = 5;
/**
 * 交接冷却：10 分钟内不重复交接。防的是「阈值配得比新会话基线还低」时的乒乓
 * （每次交接出来的新会话一 settle 就又超线 ⇒ 无限换会话）。
 */
export const HANDOFF_COOLDOWN_MS = 10 * 60_000;

export function handoffCoolingDown(lastHandoffAt: string | null | undefined, now = Date.now(), cooldownMs = HANDOFF_COOLDOWN_MS): boolean {
	if (!lastHandoffAt) return false;
	const at = Date.parse(lastHandoffAt);
	if (!Number.isFinite(at)) return false;
	return now - at < cooldownMs;
}

/** 本轮要不要发交接提醒：0 = 不用，1 = 首次提醒，2 = 提醒过仍未交接（升级）。 */
export function handoffStage(percent: number | null, threshold: number, reminded: number): 0 | 1 | 2 {
	if (percent === null || !Number.isFinite(percent)) return 0;
	if (percent < threshold) return 0;
	return reminded >= 1 ? 2 : 1;
}

export function handoffContinuationText(round: number, percent: number, threshold: number, stage: number): string {
	const pct = `${percent.toFixed(1)}%`;
	if (stage >= 2) {
		return (
			`【pi-auto 交接线·升级】上下文 ${pct}（阈值 ${threshold}%），上一轮已经提醒过交接但还没交接。` +
			"本会话**不要再开新活**：把手上状态写成自包含 brief（背景与已定决策、绝对路径、待办、验收判据）" +
			"并立刻 `session_handoff({brief, goal})`。交接失败（brief 写不出来）比上下文耗尽便宜得多；" +
			"确实已经全部收口、只剩人工门，才 `auto_switch({action:\"off\", note:\"…\"})` 收工。"
		);
	}
	return (
		`【pi-auto 续轮 #${round} · 交接线】上下文 ${pct}（阈值 ${threshold}%）。` +
		"先把这单交给新会话再继续：调 `session_handoff({brief, goal})`，brief 必须自包含" +
		"（背景与已定决策、绝对路径、待办、验收判据），因为新会话看不到这段对话；交接后新会话接着推进。" +
		"不要把剩下的活继续压在本会话里。"
	);
}

// ---------------------------------------------------------------- idle 轻推（不做 loop）
//
// 2026-12-05 用户口径：不要「消息刚结束就把 agent 唤醒」的无节制续轮。`auto_switch on` 现在只表示
// 「允许本会话被 idle 超时轻推叫醒」：settle 时**不再 continue**，idle 到点才经 pi-mailbox 递一条；
// 当天有界（默认 5 分钟起、×3 退避、最多 3 次），投递通道仍归 pi-mailbox。
export const IDLE_NUDGE_DEFAULT_MS = 5 * 60_000;
export const IDLE_NUDGE_MAX_DEFAULT = 3;
export const IDLE_NUDGE_BACKOFF = 3;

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
		`【pi-auto idle 轻推 ${attempt}/${max}】本会话已经 idle ${waitedMin} 分钟，开关仍开。` +
		"还有自己能推进的活就接着做（不问、不等确认）；要等批次/CI 用 `auto_timer` / `auto_bg`，不要轮内 `sleep`；" +
		'确实做完或只剩人工/审批/环境门就 `auto_switch({action:"off", note:"…"})` 收工。'
	);
}

/** 交接提醒也走 mailbox（提醒，不强制续轮）：stage 2 = 提醒过还没交接，口径升级。 */
export function handoffNudgeText(percent: number, threshold: number, stage: number): string {
	const head =
		stage >= 2
			? `【pi-auto 交接线·升级】上下文 ${percent.toFixed(1)}% ≥ ${threshold}%，上一轮提醒过交接但还没交接。`
			: `【pi-auto 交接线】上下文 ${percent.toFixed(1)}% ≥ ${threshold}%。`;
	return (
		`${head}本会话不要再开新活：写自包含 brief（背景与已定决策、绝对路径、待办、验收判据）后调 ` +
		'`session_handoff({brief, goal})`；确实全部收口、只剩人工门才 `auto_switch({action:"off"})`。'
	);
}

// ---------------------------------------------------------------- 批次交接（会话完成 ≠ 项目完成）
//
// 2026-12-05 实测的两难：agent 把「本会话这一批」干完了（预算内能调度的批次做完了，或剩下的都要人），
// 按完成语义它该收工 —— 但它一 `off`，pi-auto 就把目录 retire 掉、当天不再拉起，而项目其实还有不依赖人的待办；
// 反过来逼它「再找点活干」是把一个会话当无限流水线，上下文会烂。正确出口是**交棒**：
// 本会话按完成语义结束，把「已完成（不要重做）」+「项目剩余（先核实）」写成 brief，换一个新会话接着做。

/** 每天最多自动交棒几次：默认 **-1 = 不限制**；0 = 关掉自动交棒；N>0 = 上限（`PI_AUTO_RENEW_MAX`）。 */
export const RENEW_MAX_DEFAULT = -1;
export function renewCap(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_RENEW_MAX ?? "").trim();
	if (raw === "") return RENEW_MAX_DEFAULT;
	const n = Number(raw);
	return Number.isFinite(n) && n >= -1 ? Math.floor(n) : RENEW_MAX_DEFAULT;
}

/** 交棒前的最小间隔（同进程连续交棒防乒乓；`PI_AUTO_RENEW_MIN_GAP_MS`）。 */
export const RENEW_MIN_GAP_MS = 60_000;
export function renewMinGap(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_RENEW_MIN_GAP_MS ?? "").trim();
	const n = Number(raw);
	return raw !== "" && Number.isFinite(n) && n >= 0 ? n : RENEW_MIN_GAP_MS;
}

export type RenewFacts = {
	/** 本会话这批做完了什么（agent 写的 1-3 行）= 新会话的「不要重做」清单。 */
	done: string;
	/** 项目剩余的不依赖人的待办：指针（文件 + 章节）或一句具体任务。 */
	todo?: string;
	/** 卡人的项（等用户；新会话不要再试）。 */
	human?: string;
	/** 今天早先批次已完成（跨会话累计）。 */
	history?: string[];
};

/** 交棒 brief：只写「可核实的事实 + agent 明确声明」，不替 agent 判断还剩多少活。 */
export function renewBrief(
	cwd: string,
	sessionId: string,
	facts: RenewFacts,
	exec: (file: string, args: string[]) => string = (file, args) =>
		execFileSync(file, args, { cwd, timeout: 5_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
): string {
	const git = (args: string[]): string => {
		try {
			return exec("git", args).trim();
		} catch {
			return "";
		}
	};
	const commits = git(["log", "--oneline", "-5"]) || "（不是 git 仓或没有提交）";
	const dirty = git(["status", "--short"]);
	const dirtyLine = dirty ? dirty.split("\n").slice(0, 20).join("\n") : "（工作树干净）";
	const candidates = ["AGENTS.md", "TODO.md", "PLAN.md", "BACKLOG.md", "ROADMAP.md", ".pi/plans"];
	const found = candidates.filter((f) => {
		try {
			fs.statSync(path.join(cwd, f));
			return true;
		} catch {
			return false;
		}
	});
	const pointers = found.length ? found.map((f) => path.join(cwd, f)).join("\n  - ") : "（仓内没找到 AGENTS/TODO/PLAN，向上游/记忆里找）";
	const history = (facts.history ?? []).filter(Boolean);
	return [
		`# 会话批次交接（pi-auto：上一个会话已完成它这一批）`,
		"",
		`来源会话 ${sessionId}，cwd ${cwd}，交接时刻 ${new Date().toISOString()}。`,
		"",
		"**这不是项目完成**：上一个会话按「本会话完成」语义收工（预算内该调的批次做完了 / 剩下的都要人），",
		"项目仍有不依赖人的待办，所以交棒给新会话，而不是停掉这个目录。",
		"",
		"## 上一个会话已完成（**不要重做**）",
		facts.done.trim(),
		...(history.length ? ["", "## 今天早先批次已完成（同一目录，累计；同样不要重做）", ...history.map((h) => `- ${h}`)] : []),
		"",
		"## 项目剩余（不依赖人）—— 先核实它还在，再动手",
		facts.todo?.trim() || "（上一个会话没写指针：先按下面「单一出处」自己找不依赖人的待办；找不到就按收工处理）",
		"",
		"## 单一出处（先读这些，别凭这段 brief 猜）",
		`  - ${pointers}`,
		"",
		"## 卡人的项（不要再试，等用户）",
		facts.human?.trim() || "（无）",
		"",
		"## 最近提交（git log --oneline -5）",
		commits,
		"",
		"## 工作树（未提交改动，前 20 行）",
		dirtyLine,
		"",
		"## 口径",
		"- 你是无人值守会话：不问问题、不等确认；按仓内 AGENTS.md 与规则推进，自己只做编排 + 复核。",
		"- **第一件事**：核实上面「项目剩余」是否仍然成立（git log / 文件 / gate.sh）。已无活 ⇒ `auto_switch({action:\"off\", note:\"已无剩余\"})` 收工，**不要**再交棒。",
		"- 做完这一批同理：`auto_switch({action:\"handoff\", done:\"…\", todo:\"…\"})` 交棒给下一个会话；只剩人工门就 `off`。",
		"- 要等（批次/CI/长命令）用 `auto_timer` / `auto_bg`，不要轮内 `sleep`。",
	].join("\n");
}

/** 机械 brief（`PI_AUTO_HANDOFF=auto` 用）：只写仓内**可核实的事实**，不编状态。 */
export function mechanicalBrief(
	cwd: string,
	sessionId: string,
	percent: number,
	threshold: number,
	exec: (file: string, args: string[]) => string = (file, args) =>
		execFileSync(file, args, { cwd, timeout: 5_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
): string {
	const git = (args: string[]): string => {
		try {
			return exec("git", args).trim();
		} catch {
			return "";
		}
	};
	const commits = git(["log", "--oneline", "-5"]) || "（不是 git 仓或没有提交）";
	const dirty = git(["status", "--short"]);
	const dirtyLine = dirty ? dirty.split("\n").slice(0, 20).join("\n") : "（工作树干净）";
	const candidates = ["AGENTS.md", "TODO.md", "PLAN.md", "BACKLOG.md", "ROADMAP.md", ".pi/plans"];
	const found = candidates.filter((f) => {
		try {
			fs.statSync(path.join(cwd, f));
			return true;
		} catch {
			return false;
		}
	});
	const pointers = found.length ? found.map((f) => path.join(cwd, f)).join("\n  - ") : "（仓内没找到 AGENTS/TODO/PLAN，向上游/记忆里找）";
	return [
		`# 自动交接（pi-auto：上下文 ${percent.toFixed(1)}% ≥ ${threshold}%）`,
		"",
		`上一个会话已经 idle，上下文到线 ⇒ 由 pi-auto 自动交接。来源会话 ${sessionId}，cwd ${cwd}。`,
		"",
		"## 先读这些（单一出处，别凭这段 brief 猜）",
		`  - ${pointers}`,
		"",
		"## 最近提交（git log --oneline -5）",
		commits,
		"",
		"## 工作树（未提交改动，前 20 行）",
		dirtyLine,
		"",
		"## 接下来怎么干",
		"- 这是无人值守会话：不问问题、不等确认；按仓内 AGENTS/规则 18 分层推进，自己只做编排 + 复核。",
		"- 先核现状（git status / 日志 / 子代理 / 待办文件），再决定这条线的下一步；口径不确定先查记忆/技能。",
		"- 要等（批次/CI/长命令）用 `auto_timer` / `auto_bg`，不要轮内 `sleep`；做完或只剩人工门就 `auto_switch({action:\"off\", note:\"…\"})`。",
	].join("\n");
}

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}
