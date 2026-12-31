/**
 * 首轮 kickoff 的**文件指针**原语：把 brief 归档成内容寻址的文件，并生成只含路径的 kickoff 正文。
 *
 * 为什么放在 kit（2026-12-26）：`pi-agent-handoff`（换会话交棒）与 `pi-peer-agent`（拉起平级会话）
 * 都要遵循同一条口径 —— 新会话第一轮拿到的是**文件索引**，不是把 brief 正文预注入进去吃首轮 token。
 * 两边共用同一份落盘/指针实现，文件名与指针措辞不会各自漂移。
 *
 * 失败口径：落盘失败返回 `undefined`（不抛），调用方据此退回全文注入 —— 宁可啰嗦，
 * 也不能发一个读不到文件的指针。
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { sha256Hex } from "./helpers.mjs";
import { canonPath } from "./paths.mjs";

/** Exact provider/id, split only once (e.g. router/org/model:free). Never accept a CLI flag or glob. */
export function parseKickoffModel(value) {
	if (typeof value !== "string" || value.length > 512 || /[\s\x00-\x1f\x7f*?\[\]]/u.test(value)) return undefined;
	const slash = value.indexOf("/");
	const provider = value.slice(0, slash);
	const id = value.slice(slash + 1);
	if (slash < 1 || !/^[\w][\w.-]*$/u.test(provider) || !id || id.startsWith("-") || id.split("/").includes("")) return undefined;
	return { provider, id };
}

/** Only compare Pi identities. Do not log or persist the rest of a provider's model object. */
export function matchesKickoffModel(actual, requested) {
	const target = parseKickoffModel(requested);
	return !!target && (actual === requested || (actual?.provider === target.provider && actual?.id === target.id));
}

/** brief 文件名的一部分：操作键前 24 位 + 会话/所有者前 8 位。 */
function safeOwner(value) {
	const raw = typeof value === "string" && value.trim() ? value.trim() : "kickoff";
	const safe = raw.replace(/[^A-Za-z0-9._-]/g, "_");
	return (safe || "kickoff").slice(0, 8);
}

/**
 * 稳定的**操作标识**（W1 协议决策）：`sha256(version + from + canonicalCwd + goal + brief)`。
 * 同一操作重试必须复用同一个键（create `clientRequestId` / prompt `clientMessageId` / 归档寻址）；
 * canonical cwd、goal、brief 或 from 任一改变都必须得到新键。额外字段（如 handoff 的 relation/model）
 * 由调用方通过 `extra` 传入并按固定顺序并入，保证两端使用同一算法。
 *
 * @param {{from?:string|null, cwd?:string|null, goal?:string|null, brief?:string|null, version?:number,
 *   extra?: Record<string, unknown>|null}} [input]
 * @returns {string}
 */
export function kickoffOperationKey(input = {}) {
	const version = Number.isInteger(input?.version) ? input.version : 1;
	const from = typeof input?.from === "string" ? input.from : "";
	const canonicalCwd = canonPath(typeof input?.cwd === "string" ? input.cwd : "");
	const goal = typeof input?.goal === "string" ? input.goal : "";
	const brief = String(input?.brief ?? "");
	let extra = "";
	if (input?.extra && typeof input.extra === "object") {
		const entries = Object.keys(input.extra)
			.sort()
			.filter((key) => input.extra[key] !== undefined)
			.map((key) => [key, input.extra[key]]);
		if (entries.length) extra = JSON.stringify(entries);
	}
	// Goals and briefs can contain newlines. Encode field boundaries unambiguously.
	return sha256Hex(JSON.stringify([version, from, canonicalCwd, goal, brief, extra]));
}

/**
 * 不可变操作身份寻址的 brief 落盘路径：同一操作（同 canonical cwd + from + goal + brief）重试
 * ⇒ 同一个文件（指针正文稳定 ⇒ hub 幂等命中）；同文不同目录必须落到不同文件，互不覆盖。
 * `sessionIdOrMeta` 兼容旧的字符串（仅 owner）与完整 meta 对象。
 * @param {string} briefDir
 * @param {string} brief
 * @param {string | {sessionId?:string, from?:string, cwd?:string, goal?:string, operationKey?:string}} [sessionIdOrMeta]
 * @returns {string}
 */
export function kickoffBriefPath(briefDir, brief, sessionIdOrMeta) {
	const meta =
		typeof sessionIdOrMeta === "string"
			? { sessionId: sessionIdOrMeta }
			: sessionIdOrMeta && typeof sessionIdOrMeta === "object"
				? sessionIdOrMeta
				: {};
	const owner = typeof meta.from === "string" && meta.from ? meta.from : meta.sessionId;
	const key =
		typeof meta.operationKey === "string" && /^[a-f0-9]{64}$/.test(meta.operationKey)
			? meta.operationKey
			: kickoffOperationKey({
					from: typeof meta.from === "string" ? meta.from : typeof meta.sessionId === "string" ? meta.sessionId : "",
					cwd: meta.cwd,
					goal: meta.goal,
					brief: String(brief ?? ""),
				});
	return path.join(briefDir, `${key.slice(0, 24)}-${safeOwner(owner)}.md`);
}

/**
 * 把 brief 全文归档到 `<briefDir>/<operationKey[0:24]>-<sessionId[0:8]>.md`。
 * 文件头记录来源与时刻（审计/复现用；指针正文只引用路径）。
 *
 * @param {string} briefDir
 * @param {string} brief
 * @param {{sessionId?: string, from?: string, sessionFile?: string, cwd?: string, goal?: string, source?: string, operationKey?: string}} [meta]
 * @param {Date} [now]
 * @returns {string | undefined} 文件路径；写失败返回 `undefined`
 */
export function saveKickoffBrief(briefDir, brief, meta = {}, now = new Date()) {
	return archiveBrief(briefDir, brief, meta, now)?.file;
}

function archiveBrief(briefDir, brief, meta = {}, now = new Date()) {
	try {
		fs.mkdirSync(briefDir, { recursive: true, mode: 0o700 });
		const text = String(brief ?? "");
		const file = kickoffBriefPath(briefDir, text, meta);
		const header = [
			`<!-- handoff ${now.toISOString()} -->`,
			`from-session: ${meta.sessionId ?? "-"}`,
			`from-file: ${meta.sessionFile ?? "-"}`,
			`cwd: ${meta.cwd ?? "-"}`,
			`operation-key: ${path.basename(file).slice(0, 24)}`,
			meta.goal ? `goal: ${meta.goal}` : "",
			meta.source ? `source: ${meta.source}` : "",
			"",
			"",
		].join("\n");
		// Publish only a complete file. linkSync never replaces a concurrent winner;
		// only the creator may roll back a failed delivery.
		const tmp = file + "." + randomUUID() + ".tmp";
		try {
			fs.writeFileSync(tmp, header + text + "\n", { flag: "wx", mode: 0o600 });
			try {
				fs.linkSync(tmp, file);
				return { file, created: true };
			} catch (error) {
				if (error.code !== "EEXIST" || !fs.lstatSync(file).isFile()) return undefined;
				return { file, created: false };
			}
		} finally {
			try { fs.unlinkSync(tmp); } catch { /* best effort */ }
		}
	} catch {
		return undefined;
	}
}

/**
 * 删除本次刚归档的 brief，并尽量收掉因此新建的空目录（`briefs/` 与其上一层状态根）。
 * 只用于「还没发出任何会话/kickoff」的失败回滚（复用投递失败等）；已经投出指针后不能删。
 * @param {string | undefined} file
 * @param {number} [levels] 向上尝试 rmdir 的层数（默认 2）
 * @returns {void}
 */
export function removeKickoffBrief(file, levels = 2) {
	if (!file) return;
	try {
		fs.unlinkSync(file);
	} catch {
		return;
	}
	let dir = path.dirname(file);
	for (let i = 0; i < levels; i += 1) {
		try {
			fs.rmdirSync(dir);
		} catch {
			break;
		}
		dir = path.dirname(dir);
	}
}

/** 标志性前缀（测试/文档/模板共用）：新会话第一轮看到的是交接进度文件的路径。 */
export const KICKOFF_POINTER_PREFIX = "【交接进度文件】";

/**
 * 指针正文（**不带**来源标签、goal 标题或尾巴）：只说文件在哪、有多大。
 * 不抄 brief 里的任何待办/目标 —— 否则新会话仍会把它当任务清单直接开工。
 * @param {string} briefFile
 * @param {number} [briefBytes]
 * @returns {string}
 */
export function kickoffPointerBody(briefFile, briefBytes) {
	const size = briefBytes && briefBytes > 0 ? `（约 ${(briefBytes / 1024).toFixed(1)} KiB）` : "";
	return [
		`${KICKOFF_POINTER_PREFIX}本次任务的背景、已定方案、待办、坑与验收写在这里${size}：`,
		`  ${briefFile}`,
	].join("\n");
}

/**
 * 决定 kickoff **正文**发指针还是全文（统一两处调用点）：
 *   - `mode:"pointer"` 且文件确实在盘上 ⇒ 返回只含路径的指针正文；
 *   - 其余（`mode:"full"` / 没有文件）⇒ 返回 brief 原文。
 *
 * 不写盘、不读盘：文件路径是否真的存在由调用方保证（`prepareKickoff` 落盘后才会带文件）。
 * @param {{mode?: "pointer" | "full", brief: string, briefFile?: string}} input
 * @returns {{mode: "pointer" | "full", body: string, briefBytes: number}}
 */
export function kickoffBodyFor(input) {
	const brief = String(input.brief ?? "");
	const briefBytes = Buffer.byteLength(brief, "utf8");
	if (input.mode !== "full" && typeof input.briefFile === "string" && input.briefFile) {
		return { mode: "pointer", body: kickoffPointerBody(input.briefFile, briefBytes), briefBytes };
	}
	return { mode: "full", body: brief, briefBytes };
}

/**
 * 一次「归档 brief + 生成 kickoff 正文」的统一调用面（handoff / peer-agent 共用）：
 *   - 给了 `briefDir` 就先把 brief 全文落盘（`mode:"full"` 也归档，只用于审计）；
 *   - 落盘成功且模式为 `pointer` ⇒ 正文是指针；写不进去 ⇒ 自动退回全文；
 *   - 返回 `created` 表示这次是否新建了文件（失败回滚时只删自己新建的，不误删既有归档）。
 *
 * @param {{
 *   mode?: "pointer" | "full",
 *   brief: string,
 *   briefDir?: string,
 *   briefFile?: string,
 *   meta?: {sessionId?: string, sessionFile?: string, cwd?: string, goal?: string, source?: string},
 *   now?: Date,
 * }} input
 * @returns {{mode: "pointer" | "full", body: string, briefFile?: string, briefBytes: number, created: boolean}}
 */
export function prepareKickoff(input) {
	const brief = String(input.brief ?? "");
	let briefFile = typeof input.briefFile === "string" && input.briefFile ? input.briefFile : undefined;
	let created = false;
	if (!briefFile && input.briefDir) {
		const saved = archiveBrief(input.briefDir, brief, input.meta ?? {}, input.now);
		if (saved) {
			briefFile = saved.file;
			created = saved.created;
		}
	}
	const planned = kickoffBodyFor({ mode: input.mode, brief, briefFile });
	return {
		mode: planned.mode,
		body: planned.body,
		briefBytes: planned.briefBytes,
		created,
		...(briefFile ? { briefFile } : {}),
	};
}
