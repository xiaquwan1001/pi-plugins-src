/** 仅在 --peers / /peers 显式查询时读任务，不把会话正文放进名册、账本或通报。 */
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { KICKOFF_POINTER_PREFIX, parseNotifyTag } from "pi-plugin-kit";
import {
	SESSION_FILE_RE, activeBranchEntries, discoverHeader, extractMessageText, ownSessionEntries,
	parseEntries, readRange, readSessionEntries, readTailText,
} from "pi-session-jsonl";

const PREVIEW_CHARS = 64;
const SESSION_WINDOW = 8 * 1024 * 1024;

/** 单行、按 Unicode 码点截取；省略号也算在上限内。 */
export function shortText(value) {
	if (typeof value !== "string") return null;
	const line = stripVTControlCharacters(value).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
	if (!line) return null;
	const chars = Array.from(line.slice(0, PREVIEW_CHARS * 2 + 1));
	return chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS - 1).join("")}…` : line;
}

/** 限制大文件的解析开销；即使只看尾窗，仍用原始会话头核对身份和 fork 边界。 */
function peerBranch(file, sessionId) {
	if (!sessionId || typeof file !== "string" || !SESSION_FILE_RE.test(file)) return [];
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile()) return [];
		let entries;
		if (stat.size <= SESSION_WINDOW) {
			entries = readSessionEntries(file).entries;
		} else {
			if (/\.gz$/i.test(file)) return [];
			const { header } = discoverHeader(file);
			if (header?.id !== sessionId) return [];
			const { text } = readTailText(file, SESSION_WINDOW);
			const nl = text.indexOf("\n"); // 舍弃窗口起点的半行
			if (nl < 0) return [];
			entries = [header, ...parseEntries(text.slice(nl + 1)).entries];
		}
		if (entries[0]?.id !== sessionId) return [];
		return ownSessionEntries(activeBranchEntries(entries), entries[0]);
	} catch {
		return []; // 会话刚切换、文件未落盘或不可读，不影响其他行。
	}
}

/** 不跟随消息中的路径。只认本包账本里的本地归档，按 briefBytes 跳过归档头与末尾换行。 */
function archivedBrief(record, dir) {
	const file = record?.briefFile;
	const bytes = record?.briefBytes;
	if (typeof file !== "string" || path.dirname(file) !== dir || !file.endsWith(".md")) return null;
	if (!Number.isSafeInteger(bytes) || bytes <= 0) return null;
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.size <= bytes) return null;
		const start = stat.size - bytes - 1;
		return readRange(file, start, start + Math.min(bytes, 1024)).toString("utf8");
	} catch {
		return null;
	}
}

/** 首轮通常是交接标题 + 文件指针，显示目标而不是路径。后续用户输入优先于旧的 spawn 目标。 */
export function peerTask(file, sessionId, record, dir) {
	const branch = peerBranch(file, sessionId);
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message" || entry.message?.role !== "user") continue;
		let text = extractMessageText(entry.message).trim();
		if (!text || text.startsWith("<project_instructions")) continue;
		const tag = parseNotifyTag(text);
		if (tag) {
			text = text.slice(tag.tag.length).trim();
			if (tag.source === "handoff" && tag.kind === "kickoff") {
				const goal = shortText(text.match(/^# ([^\r\n]+)/)?.[1]);
				if (goal && goal !== "（未指定目标）") return { taskPreview: goal, taskSource: "goal" };
				text = text.split(/\r?\n\r?\n/).slice(1).join("\n\n").trim();
			} else if (tag.source !== "mailbox" && tag.kind !== "in") {
				continue; // 定时器、完成通知等也可能是 role=user，不覆盖任务。
			}
		}
		if (text.startsWith(KICKOFF_POINTER_PREFIX)) {
			// reuseLive 的新指针不一定属于最初的 spawn，不能拿旧任务冒充。
			if (record?.briefFile && !text.split(/\r?\n/).some((line) => line.trim() === record.briefFile)) {
				return { taskPreview: null, taskSource: null };
			}
			break;
		}
		const taskPreview = shortText(text);
		if (taskPreview) return { taskPreview, taskSource: "user" };
	}
	const goal = shortText(record?.goal);
	if (goal) return { taskPreview: goal, taskSource: "goal" };
	const brief = shortText(archivedBrief(record, dir));
	return { taskPreview: brief, taskSource: brief ? "brief" : null };
}

/** 只给 last_report 的调用提示；不导入插件、不代读汇报。 */
export function formatPeers(cwd, rows) {
	const heading = `peers in ${cwd}: ${rows.length}`;
	if (!rows.length) return `${heading} (no live peer session in this cwd)`;
	return [heading, ...rows.map((row) => {
		const report = row.sessionId ? `tools.last_report({session:${JSON.stringify(row.sessionId)}})` : "-";
		const spawned = row.spawned ? `  spawned ${row.spawned.source ?? "?"} ${row.spawned.at}` : "";
		const task = row.taskPreview ? `任务 ${row.taskSource}=${row.taskPreview}` : "任务 -";
		return `  pid ${row.pid}  ${row.busy ? "忙" : "闲"}  ${task}  started ${row.startedAt ?? "?"}${spawned}  ${report}`;
	})].join("\n");
}
