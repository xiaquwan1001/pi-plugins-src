/**
 * pi-agent-handoff 的只读契约出口（`pi-agent-handoff/contract`）：
 * 「这个会话从哪份 handoff brief 接手了什么任务」——给 pi-mailbox 等外部只读消费方用。
 *
 * 真源仍是本包的交接审计 `<agentDir>/state/agent-handoff/audit.log`：
 *   - hub 路径成功投递写 `event:"dispatch"` + `toSessionId` + `goal`/`briefFile`；
 *   - TUI 换会话写 `event:"swapped"` + `replacementSessionId` + `goal`/`briefFile`。
 * 本模块只读、纯 Node、零宿主 import，任何读失败/并发切换/坏行都返回 `null`（fail-open），
 * 不改任何交接状态，也不解引用审计里任意路径：brief 只允许落在 `<state>/briefs/` 子树内。
 */
import fs from "node:fs";
import path from "node:path";

import { agentDir, expandHome } from "pi-plugin-kit";

export const HANDOFF_CONTRACT_API_VERSION = 1;

const TITLE_MAX_CHARS = 120;

function stateRootFromEnv(env = process.env) {
	const raw = typeof env?.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
	// 与扩展入口 agentDirFromEnv 同口径：`PI_CODING_AGENT_DIR=~` 展开家目录，其余走 kit.agentDir。
	const dir = raw === "~" ? expandHome("~", env) : agentDir(env);
	return path.join(dir, "state", "agent-handoff");
}

/** `<agentDir>/state/agent-handoff`（与交接扩展的 stateDir 同式）。 */
export function handoffStateRoot(env = process.env) {
	return stateRootFromEnv(env);
}

/** `<stateDir>/briefs`：brief 归档目录（安全读取白名单根）。 */
export function handoffBriefsDir(env = process.env) {
	return path.join(stateRootFromEnv(env), "briefs");
}

function clampTitle(value) {
	if (typeof value !== "string") return null;
	const line = value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
	if (!line) return null;
	const chars = Array.from(line);
	return chars.length > TITLE_MAX_CHARS ? `${chars.slice(0, TITLE_MAX_CHARS - 1).join("")}…` : line;
}

/** 只接受 `<briefsDir>` 子树内真实存在的普通文件；越界/符号链接逃逸/不存在 ⇒ null。 */
function safeBriefFile(raw, briefsDir) {
	if (typeof raw !== "string" || !raw.trim()) return null;
	try {
		const base = fs.realpathSync(briefsDir);
		const real = fs.realpathSync(raw);
		if (real !== base && !real.startsWith(`${base}${path.sep}`)) return null;
		if (!fs.statSync(real).isFile()) return null;
		return real;
	} catch {
		return null;
	}
}

function briefFirstLine(file) {
	try {
		const text = fs.readFileSync(file, "utf8");
		for (const line of text.split(/\r?\n/)) {
			const cleaned = line.replace(/^\s{0,3}#{1,6}\s*/, "").trim();
			if (!cleaned) continue;
			if (cleaned.startsWith("```")) continue;
			return clampTitle(cleaned);
		}
	} catch {
		/* 读失败按没有标题处理 */
	}
	return null;
}

function matchesSession(record, sessionId) {
	if (!record || typeof record !== "object") return false;
	if (record.event !== "dispatch" && record.event !== "swapped") return false;
	// 拒收/失败 dispatch 可能也带 toSessionId（建了会话但 prompt 失败），不算任务归属。
	if (record.event === "dispatch" && record.reason) return false;
	const to = typeof record.toSessionId === "string" ? record.toSessionId.trim() : "";
	const replacement = typeof record.replacementSessionId === "string" ? record.replacementSessionId.trim() : "";
	return to === sessionId || replacement === sessionId;
}

/** 审计日志 + 历史轮转文件（新→旧按 mtime 排序；只认 `audit.log` / `audit.log.<数字>`）。 */
function auditFiles(stateDir) {
	const names = ["audit.log"];
	let entries = [];
	try {
		entries = fs.readdirSync(stateDir);
	} catch {
		return [path.join(stateDir, "audit.log")];
	}
	for (const name of entries) {
		if (/^audit\.log\.\d+$/.test(name)) names.push(name);
	}
	const withTime = names.map((name) => {
		const file = path.join(stateDir, name);
		let mtime = -1;
		try {
			mtime = fs.statSync(file).mtimeMs;
		} catch {
			/* 不存在 */
		}
		return { file, mtime };
	});
	return withTime
		.sort((a, b) => b.mtime - a.mtime)
		.map((item) => item.file);
}

/**
 * 读会话的 handoff 任务归属（只读）。命中审计里最新一条带 `goal` 或可读 `briefFile` 的成功记录，
 * 返回统一形状：`{source:"handoff", title, goal, briefFile, sessionId, at, event}`。
 * 找不到/坏数据/越界路径一律返回 `null`（调用方按旧模式 fail-open）。
 *
 * @param {{sessionId?:string}} target
 * @param {{env?:Record<string,string|undefined>, stateDir?:string, now?:number}} [opts]
 */
export function readHandoffClaim(target = {}, opts = {}) {
	const sessionId = typeof target?.sessionId === "string" ? target.sessionId.trim() : "";
	if (!sessionId) return null;
	const env = opts.env ?? process.env;
	const stateDir = typeof opts.stateDir === "string" && opts.stateDir.trim() ? opts.stateDir : stateRootFromEnv(env);
	const briefsDir = path.join(stateDir, "briefs");
	let fallback = null;
	for (const file of auditFiles(stateDir)) {
		let text;
		try {
			text = fs.readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const lines = text.split(/\r?\n/);
		for (let i = lines.length - 1; i >= 0; i -= 1) {
			const line = lines[i].trim();
			if (!line) continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			if (!matchesSession(record, sessionId)) continue;
			const goal = clampTitle(record.goal);
			const briefFile = safeBriefFile(record.briefFile, briefsDir);
			const title = goal ?? (briefFile ? briefFirstLine(briefFile) : null);
			const evidence = {
				source: "handoff",
				title: title ?? null,
				goal,
				briefFile,
				sessionId,
				at: typeof record.ts === "string" ? record.ts : null,
				event: record.event,
			};
			if (title) return evidence;
			if (!fallback) fallback = evidence;
		}
	}
	return fallback?.title ? fallback : null;
}
