/**
 * 交接 brief 的**合成**（纯函数 + 只读事实采集）：只写仓内可核实的事实（git log/status + 待办文件指针），
 * 不替 agent 判断还剩多少活。
 *
 * 为什么在交接包而不是在触发器（pi-auto）：brief 的格式、上限（32 KiB）与归档目录是一件事 ——
 * 写 brief 的人必须就是验 brief、存 brief 的人，否则「写的人不验证」会出现「派发被拒、brief 只在
 * 会话文本里」的形状（2026-12-10 现场）。`mechanicalBrief`（到线自动交接）与 `renewBrief`
 * （agent 显式交棒）共用一份 `repoFacts()`。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** 待办/口径文件的候选指针（存在哪个列哪个）。 */
export const BRIEF_POINTER_CANDIDATES = ["AGENTS.md", "TODO.md", "PLAN.md", "BACKLOG.md", "ROADMAP.md", ".pi/plans"] as const;

export type FactsExec = (file: string, args: string[]) => string;

export interface RepoFacts {
	commits: string;
	dirty: string;
	pointers: string;
}

export function defaultFactsExec(cwd: string): FactsExec {
	return (file, args) => execFileSync(file, args, { cwd, timeout: 5_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

export function repoFacts(cwd: string, exec: FactsExec = defaultFactsExec(cwd)): RepoFacts {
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
	const found = BRIEF_POINTER_CANDIDATES.filter((f) => {
		try {
			fs.statSync(path.join(cwd, f));
			return true;
		} catch {
			return false;
		}
	});
	const pointers = found.length
		? found.map((f) => path.join(cwd, f)).join("\n  - ")
		: "（仓内没找到 AGENTS/TODO/PLAN，向上游/记忆里找）";
	return { commits, dirty: dirtyLine, pointers };
}

export interface CheckpointFact {
	id?: string;
	title?: string;
	status?: string;
	evidence?: string;
	commit?: string;
	verifiedBy?: string;
	at?: string;
}

export interface TaskProgressFacts {
	progress?: number;
	progress_note?: string;
	attempt?: number;
	last_error?: string;
	needs?: string;
	checkpoints?: CheckpointFact[];
}

export interface TaskboardBriefFacts {
	line: string;
	active: Array<{ id: string; state: string; title: string; level?: string; acceptance?: string } & TaskProgressFacts>;
	unaccepted: number;
	nextMarker: { next?: string; todo?: string; human?: string; at?: string; taskId?: string; attempt?: number; stage?: string; checkpoints?: CheckpointFact[] } | null;
}

/** 检查点摘要的默认行数上限：未验证/进行中优先，超出显式写「另有 N 项」。 */
export const CHECKPOINT_COMPACT_MAX = 4;

const checkpointRank = (status: string): number => {
	switch (status.trim()) {
		case "unverified":
			return 0;
		case "doing":
			return 1;
		case "pending":
			return 2;
		case "failed":
			return 3;
		case "done":
			return 4;
		default:
			return 5;
	}
};

/** 检查点列表归一：接受数组或 JSON 字符串（taskboard 旧/新字段都容错），坏条目丢弃。 */
export function normalizeCheckpoints(raw: unknown): CheckpointFact[] {
	let value = raw;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(value)) return [];
	return value.filter((c): c is CheckpointFact => Boolean(c) && typeof c === "object" && !Array.isArray(c));
}

const compactText = (raw: unknown, max = 80): string => {
	const text = String(raw ?? "").trim().replace(/\s+/g, " ");
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
};

/**
 * 检查点紧凑摘要（每项一行）：未验证/进行中/pending 优先，含 id/title/status 与 evidence/commit 指针；
 * 超过上限显式写出剩余数量，不静默截断。
 */
export function summarizeCheckpoints(raw: CheckpointFact[] | undefined, max = CHECKPOINT_COMPACT_MAX): string[] {
	const checkpoints = normalizeCheckpoints(raw);
	if (!checkpoints.length) return [];
	const ranked = checkpoints
		.map((c, index) => ({ c, index, rank: checkpointRank(String(c.status ?? "")) }))
		.sort((a, b) => a.rank - b.rank || a.index - b.index);
	const shown = ranked.slice(0, max);
	const lines = shown.map(({ c }) => {
		const id = String(c.id ?? "?").trim() || "?";
		const status = String(c.status ?? "?").trim() || "?";
		const title = String(c.title ?? "").trim();
		const pointer = compactText(c.evidence ?? c.commit, 80);
		return `  - ${id} [${status}]${title ? ` ${title}` : ""}${pointer ? ` — 证据: ${pointer}` : ""}`;
	});
	if (ranked.length > shown.length) lines.push(`  - ……另有 ${ranked.length - shown.length} 项检查点未列出`);
	return lines;
}

/** active 任务的一行紧凑进度/状态摘要（没有这些字段时返回空串；progress 为 0 且无备注时不算进度，避免「进度 0%」噪声）。 */
function progressSummary(task: TaskProgressFacts): string {
	const parts: string[] = [];
	if (typeof task.progress === "number" && Number.isFinite(task.progress) && task.progress > 0) parts.push(`进度 ${task.progress}%`);
	const note = compactText(task.progress_note, 120);
	if (note) parts.push(note);
	if (typeof task.attempt === "number" && Number.isFinite(task.attempt) && task.attempt > 0) parts.push(`attempt ${task.attempt}`);
	const needs = compactText(task.needs, 80);
	if (needs) parts.push(`等: ${needs}`);
	const lastError = compactText(task.last_error, 80);
	if (lastError) parts.push(`上次失败: ${lastError}`);
	return parts.join(" · ");
}

/**
 * brief 正文是否已自带验收段：标题行以「验收 / acceptance」开头（`## 验收`、`## 验收标准（acceptance）`、
 * `## acceptance`），或行首写 `验收（` / `验收：`。正文行文里提到的「验收（…）」或 `## 缺 acceptance` 不算。
 */
export function hasAcceptanceSection(text: string): boolean {
	const body = String(text ?? "");
	if (!body.trim()) return false;
	return /^#{1,6}\s*(?:验收|acceptance)/im.test(body) || /^\s*验收[（(：:]/m.test(body);
}

/**
 * 手写 brief 路径的 `human` 参数并入 `## 卡人的项（不要再试，等用户）`：正文已有该节时把新 human 作为
 * `（补充）` 追加到该节内（已包含该文本则不重复）；没有该节时在末尾新建。
 */
export function mergeHumanSection(brief: string, human?: string): string {
	const value = String(human ?? "").trim();
	if (!value) return brief;
	const body = String(brief ?? "");
	if (body.includes(value)) return body;
	const heading = /^(#{1,6})\s*卡人的项.*$/m.exec(body);
	if (!heading) return `${body}\n\n## 卡人的项（不要再试，等用户）\n${value}`;
	const headingEnd = heading.index + heading[0].length;
	const rest = body.slice(headingEnd);
	const nextHeading = /\n#{1,6}\s[^\n]*/.exec(rest);
	const before = (nextHeading ? body.slice(0, headingEnd + nextHeading.index) : body).replace(/\n*$/, "");
	const after = nextHeading ? rest.slice(nextHeading.index).replace(/^\n+/, "") : "";
	const addition = `\n（补充）${value}`;
	return after ? `${before}${addition}\n\n${after}` : `${before}${addition}\n`;
}

/** 只读采集本 cwd 的 taskboard 快照（经公开 CLI `taskboard brief --cwd ... --json`；不可用返回 null）。 */
export function taskboardBriefFacts(cwd: string, exec: FactsExec = defaultFactsExec(cwd)): TaskboardBriefFacts | null {
	try {
		const raw = exec("taskboard", ["brief", "--cwd", cwd, "--json"]).trim();
		if (!raw) return null;
		const parsed = JSON.parse(raw.split("\n").at(-1) ?? raw);
		if (!parsed || parsed.ok !== true) return null;
		return {
			line: String(parsed.line ?? ""),
			active: Array.isArray(parsed.active) ? parsed.active : [],
			unaccepted: Number(parsed.unaccepted ?? 0),
			nextMarker: parsed.nextMarker && typeof parsed.nextMarker === "object" ? parsed.nextMarker : null,
		};
	} catch {
		return null;
	}
}

/** 收尾闸会报出来的未收尾项（脏工作区 / 缺 acceptance 的活跃任务 / 仍挂着的 next marker）。 */
export function unclosedItems(cwd: string, exec: FactsExec = defaultFactsExec(cwd)): string[] {
	const items: string[] = [];
	let dirty = "";
	try {
		dirty = exec("git", ["status", "--short"]).trim();
	} catch {
		/* 非 git / git 不可用 */
	}
	if (dirty) items.push(`脏工作区（${dirty.split("\n").filter(Boolean).length} 项未提交）`);
	const tb = taskboardBriefFacts(cwd, exec);
	if (tb) {
		const missing = tb.active.filter((t) => !String(t.acceptance ?? "").trim());
		if (missing.length) items.push(`${missing.length} 条活跃任务缺 acceptance（${missing.map((t) => t.id).join(",")}）`);
		if (tb.nextMarker?.next) items.push("pi-auto next marker 仍挂着（正文见 taskboard brief 快照；watcher 可能再开一个会话）");
	}
	return items;
}

/**
 * 交接 brief 的自动收尾段：验收标准（如有）+ taskboard 快照 + 未收尾项（与手工 brief 一起落盘）。
 *
 * `briefBody` 是待附加的 brief 正文（手写 brief 或合成 brief）：给了就识别正文里的验收段，
 * 免得正文已写「## 验收」时自动段还报「未显式给出 acceptance」的假阴。
 */
export function closingSection(cwd: string, exec: FactsExec = defaultFactsExec(cwd), acceptance?: string, briefBody?: string): string {
	const acc = String(acceptance ?? "").trim();
	const hasAcceptance = Boolean(acc) || hasAcceptanceSection(String(briefBody ?? ""));
	const lines: string[] = [];
	if (acc) lines.push("## 验收标准（acceptance）", acc, "");
	const tb = taskboardBriefFacts(cwd, exec);
	lines.push(`## 任务板快照（taskboard brief --cwd ${cwd}）`);
	if (!tb) {
		lines.push("（未取到 taskboard brief：确认本 cwd 的工作是否已入板，勿静默丢待办）");
	} else {
		lines.push(tb.line);
		for (const t of tb.active) {
			const taskAcc = String(t.acceptance ?? "").trim() || "【缺 acceptance】";
			lines.push(`- ${t.id} [${t.state}] ${t.title} · 验收: ${taskAcc}`);
			const progress = progressSummary(t);
			if (progress) lines.push(`  · ${progress}`);
			const checkpoints = summarizeCheckpoints(t.checkpoints);
			if (checkpoints.length) lines.push("  · 检查点（未验证优先）：", ...checkpoints);
		}
		if (tb.nextMarker?.next) {
			const m = tb.nextMarker;
			// next marker 全文只在这里出现一次；「未收尾项」只留指针（不再重复抄全文）。
			lines.push(
				`- pi-auto next marker：${m.next}${m.todo ? ` | todo: ${m.todo}` : ""}${m.human ? ` | human: ${m.human}` : ""}`,
			);
			const markerCheckpoints = summarizeCheckpoints(m.checkpoints);
			if (markerCheckpoints.length) lines.push("  · next marker 检查点（未验证优先）：", ...markerCheckpoints);
		}
	}
	lines.push("", "## 未收尾项（自动采集，不许静默丢）");
	let dirty = "";
	try {
		dirty = exec("git", ["status", "--short"]).trim();
	} catch {
		/* ignore */
	}
	const dirtyLines = dirty ? dirty.split("\n").filter(Boolean) : [];
	const missing = tb ? tb.active.filter((t) => !String(t.acceptance ?? "").trim()) : [];
	if (!hasAcceptance) lines.push("- 未显式给出 acceptance（新会话不得在无验收判据下宣布完成；或在 taskboard 用 --acceptance 补齐）");
	if (!dirtyLines.length && !missing.length && !(tb?.nextMarker?.next)) {
		lines.push("- （无脏工作区 / 无缺 acceptance 活跃任务 / 无 next marker）");
	}
	if (dirtyLines.length) {
		lines.push(`- 脏工作区（${dirtyLines.length} 项未提交；可能含历史遗留，先用 git log/status 核实；收尾前 commit 或写明未提交原因）：`);
		for (const line of dirtyLines.slice(0, 10)) lines.push(`  ${line}`);
		if (dirtyLines.length > 10) {
			lines.push(`  ……另有 ${dirtyLines.length - 10} 项未列出（完整清单请跑 git status --short）`);
		}
	}
	for (const t of missing) lines.push(`- 任务 ${t.id} 缺 acceptance：${t.title}`);
	if (tb?.nextMarker?.next) {
		lines.push("- next marker 仍挂着（正文见上方任务板快照；watcher 可能再开一个会话；确认它不是重复接手）");
	}
	return lines.join("\n");
}

export type RenewFacts = {
	/** 本会话这批做完了什么（agent 写的 1-3 行）= 新会话的「不要重做」清单。 */
	done: string;
	/** 项目剩余的不依赖人的待办：指针（文件 + 章节）或一句具体任务。 */
	todo?: string;
	/** 卡人的项（等用户；新会话不要再试）。 */
	human?: string;
};

/** 交棒 brief：本会话按完成语义收工，项目还有不依赖人的待办 ⇒ 换新会话接着做。 */
export function renewBrief(cwd: string, sessionId: string, facts: RenewFacts, exec?: FactsExec): string {
	const { commits, dirty, pointers } = repoFacts(cwd, exec);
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
		dirty,
		"",
		"## 口径",
		"- 你是无人值守会话：不问问题、不等确认；按仓内 AGENTS.md 与项目约定推进，自己只做编排 + 复核。",
		"- **第一件事**：核实上面「项目剩余」是否仍然成立（git log / 文件 / gate.sh）。已无活 ⇒ `auto_switch({action:\"off\", note:\"已无剩余\"})` 收工，**不要**再交棒。",
		"- **结束本轮前先看剩余**：能继续就继续；这一批做完、下一批要立刻接手 → `session_handoff({done:\"…\", todo:\"…\"})`（别让会话空等 idle）；只留接手意图不换会话 → `auto_switch({action:\"off\", next:\"…\", todo:\"…\"})`；只剩人工门就 `off`。",
		"- 要等（批次/CI/长命令）用 `auto_timer` / `auto_bg`，不要轮内 `sleep`。",
	].join("\n");
}

/** 机械 brief（`PI_AUTO_HANDOFF=auto` 用）：只写仓内可核实的事实，不编状态。 */
export function mechanicalBrief(cwd: string, sessionId: string, percent: number, threshold: number, exec?: FactsExec): string {
	const { commits, dirty, pointers } = repoFacts(cwd, exec);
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
		dirty,
		"",
		"## 接下来怎么干",
		"- 这是无人值守会话：不问问题、不等确认；按仓内 AGENTS 与分层约定（谁做什么写清楚）推进，自己只做编排 + 复核。",
		"- 先核现状（git status / 日志 / 子代理 / 待办文件），再决定这条线的下一步；口径不确定先查记忆/技能。",
		"- 要等（批次/CI/长命令）用 `auto_timer` / `auto_bg`，不要轮内 `sleep`；做完或只剩人工门就 `auto_switch({action:\"off\", note:\"…\"})`。",
	].join("\n");
}
