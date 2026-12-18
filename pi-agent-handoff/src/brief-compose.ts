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

export interface TaskboardBriefFacts {
	line: string;
	active: Array<{ id: string; state: string; title: string; level?: string; acceptance?: string }>;
	unaccepted: number;
	nextMarker: { next?: string; todo?: string; human?: string; at?: string } | null;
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
		if (tb.nextMarker?.next) items.push(`pi-auto next marker 仍挂着：${tb.nextMarker.next}`);
	}
	return items;
}

/** 交接 brief 的自动收尾段：验收标准（如有）+ taskboard 快照 + 未收尾项（与手工 brief 一起落盘）。 */
export function closingSection(cwd: string, exec: FactsExec = defaultFactsExec(cwd), acceptance?: string): string {
	const acc = String(acceptance ?? "").trim();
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
		}
		if (tb.nextMarker?.next) {
			const m = tb.nextMarker;
			lines.push(
				`- pi-auto next marker：${m.next}${m.todo ? ` | todo: ${m.todo}` : ""}${m.human ? ` | human: ${m.human}` : ""}`,
			);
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
	if (!acc) lines.push("- 未显式给出 acceptance（新会话不得在无验收判据下宣布完成；或在 taskboard 用 --acceptance 补齐）");
	if (!dirtyLines.length && !missing.length && !(tb?.nextMarker?.next)) {
		lines.push("- （无脏工作区 / 无缺 acceptance 活跃任务 / 无 next marker）");
	}
	if (dirtyLines.length) {
		lines.push(`- 脏工作区（${dirtyLines.length} 项未提交；收尾前 commit 或写明未提交原因）：`);
		for (const line of dirtyLines.slice(0, 10)) lines.push(`  ${line}`);
	}
	for (const t of missing) lines.push(`- 任务 ${t.id} 缺 acceptance：${t.title}`);
	if (tb?.nextMarker?.next) lines.push(`- next marker 仍挂着：${tb.nextMarker.next}（watcher 可能再开一个会话；确认它不是重复接手）`);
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
