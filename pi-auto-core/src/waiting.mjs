/**
 * `waiting/<pid>.json` 的读写助手（contract v3 additive）：一个 pi 会话「等别人回调/通知」的声明面。
 *
 * 口径（CONTRACT-v3.md）：
 *   - 落盘 `<autoRoot>/waiting/<pid>.json`，身份信封 `{contractVersion:3, pid, procStart, sessionId, entries}`；
 *   - 条目 `{source:"mailbox"|"taskboard"|"subagent", since:ISO, deadline:ISO|null, ref?}`；
 *   - 写方只经本文件（按 sessionId/pid 增删条目，不直拼路径）；读方 `contract.mjs#describeSession` 只读。
 *   - 坏件/身份不符/缺文件一律 fail-open（空条目），不抛。
 */
import fs from "node:fs";
import path from "node:path";

import { procStart, readJson, writeJsonAtomic } from "pi-plugin-kit";

import { autoRoot } from "./paths.mjs";
import { notifyWaitingChange } from "./ports.mjs";

export const WAITING_SOURCES = ["mailbox", "taskboard", "subagent"];
export const WAITING_CONTRACT_VERSION = 3;

/** waiting 根与其它 auto 状态同根：薄委托 `paths.mjs#autoRoot(opts)`（唯一实现）。 */
export function waitingRoot(opts = {}) {
	return autoRoot(opts);
}

/** `<autoRoot>/waiting/<pid>.json` */
export function waitingPath(pid, opts = {}) {
	return path.join(waitingRoot(opts), "waiting", `${pid}.json`);
}

/** 状态文件身份核对（pid + procStart 防 pid 复用）：waiting / contract 共用这一份。 */
export const holderMatches = (pid, recordedProcStart) => {
	const actual = procStart(pid);
	if (actual === undefined) return false;
	if (typeof recordedProcStart !== "string" || recordedProcStart === "") return true;
	return recordedProcStart === actual;
};

/**
 * 等待件条目会不会叫醒/归属这个会话：自己的会话条目 + 显式 `origin:"shared"`；
 * 缺/空 `sessionId` 的 v1 老条目一律不算（避免 `undefined === undefined` / `"" === ""` 误认）。
 * @param {{origin?: string, sessionId?: string} | null | undefined} entry
 * @param {string} sessionId
 * @returns {boolean}
 */
export function isOwnWaitingEntry(entry, sessionId) {
	if (entry?.origin === "shared") return true;
	return Boolean(entry?.sessionId) && entry.sessionId === sessionId;
}

function normalizeEntry(entry) {
	if (!entry || typeof entry !== "object") return undefined;
	const source = typeof entry.source === "string" ? entry.source.trim() : "";
	if (!WAITING_SOURCES.includes(source)) return undefined;
	const since = typeof entry.since === "string" && Number.isFinite(Date.parse(entry.since)) ? new Date(Date.parse(entry.since)).toISOString() : undefined;
	if (!since) return undefined;
	let deadline = null;
	if (entry.deadline !== null && entry.deadline !== undefined && entry.deadline !== "") {
		const ms = typeof entry.deadline === "string" ? Date.parse(entry.deadline) : Number.NaN;
		if (!Number.isFinite(ms)) return undefined;
		deadline = new Date(ms).toISOString();
	}
	const ref = typeof entry.ref === "string" && entry.ref.trim() ? entry.ref.trim() : undefined;
	return { source, since, deadline, ...(ref ? { ref } : {}) };
}

/** 读整份 waiting 信封（身份 pid+procStart 核对；坏件/不匹配返回 null）。 */
export function readWaitingEnvelope(pid, opts = {}) {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	const disk = readJson(waitingPath(pid, opts));
	if (!disk || typeof disk !== "object" || Array.isArray(disk)) return null;
	if (Number(disk.pid) !== pid) return null;
	if (!holderMatches(pid, disk.procStart)) return null;
	const entries = Array.isArray(disk.entries) ? disk.entries : [];
	const valid = entries.map(normalizeEntry).filter(Boolean);
	return {
		contractVersion: Number(disk.contractVersion) || WAITING_CONTRACT_VERSION,
		pid,
		procStart: typeof disk.procStart === "string" ? disk.procStart : undefined,
		sessionId: typeof disk.sessionId === "string" ? disk.sessionId : "",
		entries: sortEntries(valid),
	};
}

/** 稳定排序：source → ref → since（CONTRACT-v3 口径）。 */
export function sortEntries(entries) {
	return [...entries].sort((a, b) => {
		const bySource = a.source.localeCompare(b.source);
		if (bySource !== 0) return bySource;
		const byRef = String(a.ref ?? "").localeCompare(String(b.ref ?? ""));
		if (byRef !== 0) return byRef;
		return String(a.since).localeCompare(String(b.since));
	});
}

/**
 * 读结构有效的 waiting 条目（pid/procStart 身份核对通过；未做 sessionId 与过期过滤，由调用方按需做）。
 * 坏件/缺文件 ⇒ []。
 */
export function readWaitingEntries(pid, opts = {}) {
	const env = readWaitingEnvelope(pid, opts);
	return env ? env.entries : [];
}

/** 只取属于指定 sessionId 的条目（身份核对含 sessionId；不匹配 ⇒ []）。 */
export function readWaitingEntriesForSession(pid, sessionId, opts = {}) {
	const env = readWaitingEnvelope(pid, opts);
	if (!env) return [];
	if (!sessionId || env.sessionId !== sessionId) return [];
	return env.entries;
}

/** 过滤掉已过期条目（deadline 已过；deadline=null 保留，交 hub 30min 兜底）。 */
export function validExpectWake(entries, now = Date.now()) {
	const out = [];
	for (const entry of entries ?? []) {
		if (entry.deadline) {
			const deadline = Date.parse(entry.deadline);
			if (Number.isFinite(deadline) && deadline <= now) continue;
		}
		out.push(entry);
	}
	return sortEntries(out);
}

function keyOf(entry) {
	return `${entry.source}\u0000${entry.ref ?? ""}`;
}

function loadOrNew(pid, sessionId, opts) {
	const env = readWaitingEnvelope(pid, opts);
	if (env && env.sessionId === sessionId) {
		return { contractVersion: WAITING_CONTRACT_VERSION, pid, procStart: env.procStart || procStart(pid), sessionId, entries: env.entries };
	}
	return { contractVersion: WAITING_CONTRACT_VERSION, pid, procStart: opts.procStart || procStart(pid), sessionId, entries: [] };
}

function saveEnvelope(envelope, opts) {
	envelope.entries = sortEntries(envelope.entries);
	const ok = writeJsonAtomic(waitingPath(envelope.pid, opts), envelope, { compact: true, mode: 0o600 });
	if (!ok) return false;
	try {
		notifyWaitingChange();
	} catch {
		/* 变化通知失败不影响落盘 */
	}
	return true;
}

/**
 * 按 source+ref upsert 一条 expectWake（同 source/ref 更新 since/deadline；否则追加）。
 * @param {{pid:number, sessionId:string, source:string, since?:string, deadline?:string|null, ref?:string}} entry
 * @param {{env?:NodeJS.ProcessEnv, agentDir?:string, procStart?:string}} [opts]
 */
export function writeWaitingEntry(entry, opts = {}) {
	const pid = Number(entry?.pid);
	const sessionId = typeof entry?.sessionId === "string" ? entry.sessionId.trim() : "";
	if (!Number.isInteger(pid) || pid <= 0 || !sessionId) return false;
	const normalized = normalizeEntry({
		source: entry.source,
		since: entry.since ?? new Date().toISOString(),
		deadline: entry.deadline ?? null,
		ref: entry.ref,
	});
	if (!normalized) return false;
	const envelope = loadOrNew(pid, sessionId, opts);
	const key = keyOf(normalized);
	const index = envelope.entries.findIndex((old) => keyOf(old) === key);
	if (index >= 0) envelope.entries[index] = normalized;
	else envelope.entries.push(normalized);
	return saveEnvelope(envelope, opts);
}

/**
 * 撤条目：按 sessionId + 可选 source/ref 删除（不给 source = 清该会话全部 waiting）。
 * @param {{pid:number, sessionId:string, source?:string, ref?:string}} sel
 */
export function removeWaitingEntries(sel, opts = {}) {
	const pid = Number(sel?.pid);
	const sessionId = typeof sel?.sessionId === "string" ? sel.sessionId.trim() : "";
	if (!Number.isInteger(pid) || pid <= 0 || !sessionId) return false;
	const env = readWaitingEnvelope(pid, opts);
	if (!env || env.sessionId !== sessionId) return false;
	const before = env.entries.length;
	env.entries = env.entries.filter((entry) => {
		if (typeof sel.source === "string" && sel.source && entry.source !== sel.source) return true;
		if (typeof sel.ref === "string" && sel.ref && entry.ref !== sel.ref) return true;
		return false;
	});
	if (env.entries.length === before) return false;
	return saveEnvelope(env, opts);
}

/** 清掉某会话的 waiting 文件条目（不方便给 pid 时先按 session 查在线状态文件解析 pid）。 */
export function resolveSessionPid(sessionId, opts = {}) {
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	if (!sid) return undefined;
	const root = waitingRoot(opts);
	let names = [];
	try {
		names = fs.readdirSync(root).filter((name) => /^session-\d+\.json$/.test(name));
	} catch {
		return undefined;
	}
	for (const name of names) {
		const disk = readJson(path.join(root, name));
		if (!disk || typeof disk !== "object") continue;
		if (disk.sessionId !== sid) continue;
		const pid = Number(disk.pid ?? name.match(/\d+/)?.[0]);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		if (!holderMatches(pid, disk.procStart)) continue;
		return pid;
	}
	return undefined;
}

/** 按 sessionId 写一条（解析不到在线 pid ⇒ false，不猜）。 */
export function writeWaitingForSession(sessionId, entry, opts = {}) {
	const pid = resolveSessionPid(sessionId, opts);
	if (!pid) return false;
	return writeWaitingEntry({ ...entry, pid, sessionId }, opts);
}

/** 按 sessionId 撤条目（解析不到在线 pid ⇒ false）。 */
export function removeWaitingForSession(sessionId, sel = {}, opts = {}) {
	const pid = resolveSessionPid(sessionId, opts);
	if (!pid) return false;
	return removeWaitingEntries({ ...sel, pid, sessionId }, opts);
}
