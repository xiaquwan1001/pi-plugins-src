/**
 * 等待箱读写助手（contract v3 additive）：一个 pi 会话「等别人回调/通知」的声明面。
 *
 * 口径（DECISIONS-R2 Q1/Q4/Q6）：
 *   - 双轨 additive：残留在线投影 `<autoRoot>/waiting/<pid>.json`（身份信封 `{contractVersion:3, pid, procStart, sessionId, entries}`），
 *     并新增离线/跨进程等待真源 `<autoRoot>/waiting/by-session/<sessionId>.json`（`{contractVersion:3, sessionId, entries}`）；
 *   - 条目 `{source:"mailbox"|"taskboard", ref, since:ISO, deadline:ISO|null}`；`since` = 最近一次同 source+ref 登记/刷新时间；
 *   - `writeWaitingForSession` 始终写 by-session，能解析到在线 pid（`resolveSessionPid`）时同时投影写 `waiting/<pid>.json`；
 *     撤销（`removeWaitingForSession`）两处同撤；`writeWaitingEntry`/`removeWaitingEntries`（按 pid）仅动 pid 投影；
 *   - 读（`readWaitingEntriesForSession`）合并 by-session + 在线 pid 文件，按 `(source, ref)` 去重取更晚 deadline，
 *     读时剪掉过期条目（`deadline` 已过，或 `deadline=null` 且 `since + WAITING_GRACE_MS` 已过）；
 *   - 坏 JSON / 缺 source / 缺 ref / 未知 source 一律丢弃（fail-open），不抛；
 *   - `pruneWaiting(root, {now})` 清死信封（坏 JSON / pid 不匹配 / procStart 不匹配）、过期条目与空 by-session 文件。
 */
import fs from "node:fs";
import path from "node:path";

import { procStart, readJson, writeJsonAtomic } from "pi-plugin-kit";

import { autoRoot } from "./paths.mjs";
import { notifyWaitingChange } from "./ports.mjs";
import { reclaimStaleLockFile, withWaitingLock } from "./waiting-lock.mjs";

/** 产品词表：`subagent` 已移除（不再产出，也不再被接受；hub 读侧仍容错旧源输入）。 */
export const WAITING_SOURCES = ["mailbox", "taskboard"];
export const WAITING_CONTRACT_VERSION = 3;
/** `deadline=null` 条目的宽限窗口（与 hub `WAITING_GRACE_MS` 同口径：30min，测试锁定默认）。 */
export const WAITING_GRACE_MS = 30 * 60 * 1000;

/** waiting 根与其它 auto 状态同根：薄委托 `paths.mjs#autoRoot(opts)`（唯一实现）。 */
export function waitingRoot(opts = {}) {
	return autoRoot(opts);
}

/** `<autoRoot>/waiting/<pid>.json` */
export function waitingPath(pid, opts = {}) {
	return path.join(waitingRoot(opts), "waiting", `${pid}.json`);
}

/** `<autoRoot>/waiting/by-session` */
export function waitingBySessionDir(opts = {}) {
	return path.join(waitingRoot(opts), "waiting", "by-session");
}

/** `<autoRoot>/waiting/by-session/<sessionId>.json`（sessionId 非法时返回 undefined：不拼路径）。 */
export function waitingBySessionPath(sessionId, opts = {}) {
	const id = bySessionFileId(sessionId);
	if (!id) return undefined;
	return path.join(waitingBySessionDir(opts), `${id}.json`);
}

/** sessionId → 安全的单文件名（拒绝路径分隔符 / `.` / `..`）。 */
function bySessionFileId(sessionId) {
	const id = typeof sessionId === "string" ? sessionId.trim() : "";
	if (!id || id === "." || id === "..") return undefined;
	if (!/^[A-Za-z0-9._-]+$/.test(id)) return undefined;
	return id;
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

/** 条目归一化：未知 source / 缺 ref / since 非法 / deadline 非法 ⇒ undefined（丢弃）。 */
function normalizeEntry(entry) {
	if (!entry || typeof entry !== "object") return undefined;
	const source = typeof entry.source === "string" ? entry.source.trim() : "";
	if (!WAITING_SOURCES.includes(source)) return undefined;
	const ref = typeof entry.ref === "string" ? entry.ref.trim() : "";
	if (!ref) return undefined;
	const sinceMs = typeof entry.since === "string" ? Date.parse(entry.since) : Number.NaN;
	if (!Number.isFinite(sinceMs)) return undefined;
	let deadline = null;
	if (entry.deadline !== null && entry.deadline !== undefined && entry.deadline !== "") {
		const ms = typeof entry.deadline === "string" ? Date.parse(entry.deadline) : Number.NaN;
		if (!Number.isFinite(ms)) return undefined;
		deadline = new Date(ms).toISOString();
	}
	return { source, since: new Date(sinceMs).toISOString(), deadline, ref };
}

/** 条目的有效到期时刻（毫秒）：有 deadline 用它；`deadline=null` 用 `since + WAITING_GRACE_MS`；都无 ⇒ -Infinity。 */
function effectiveDeadlineMs(entry) {
	const deadlineMs = entry.deadline ? Date.parse(entry.deadline) : Number.NaN;
	if (Number.isFinite(deadlineMs)) return deadlineMs;
	const sinceMs = Date.parse(entry.since);
	return Number.isFinite(sinceMs) ? sinceMs + WAITING_GRACE_MS : Number.NEGATIVE_INFINITY;
}

/** 条目在 `now` 是否已失效：deadline 到点，或 `deadline=null` 超出 `since + WAITING_GRACE_MS`。 */
function isExpired(entry, now) {
	return effectiveDeadlineMs(entry) <= now;
}

/** 读整份 `waiting/<pid>.json` 信封（身份 pid+procStart 核对；坏件/不匹配返回 null）。 */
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

/**
 * 读 by-session 等待箱信封（`<autoRoot>/waiting/by-session/<sessionId>.json`）。
 * 坏 JSON / sessionId 不匹配 / 文件缺失 ⇒ null（fail-open）；条目按同一 normalizeEntry 过滤。
 */
export function readWaitingBySessionEnvelope(sessionId, opts = {}) {
	const id = bySessionFileId(sessionId);
	if (!id) return null;
	const disk = readJson(waitingBySessionPath(id, opts));
	if (!disk || typeof disk !== "object" || Array.isArray(disk)) return null;
	if (disk.sessionId !== id) return null;
	const entries = Array.isArray(disk.entries) ? disk.entries : [];
	const valid = entries.map(normalizeEntry).filter(Boolean);
	return {
		contractVersion: Number(disk.contractVersion) || WAITING_CONTRACT_VERSION,
		sessionId: id,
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

/**
 * 多来源条目合并：按 `(source, ref)` 去重，同键取**更晚**的有效 deadline（相等再取更新的 `since`）。
 * @param {Array<{source:string, ref?:string, since:string, deadline:string|null}>} entries
 */
function mergeEntries(entries) {
	const byKey = new Map();
	for (const entry of entries) {
		const key = keyOf(entry);
		const old = byKey.get(key);
		if (!old) {
			byKey.set(key, entry);
			continue;
		}
		const candidate = effectiveDeadlineMs(entry);
		const previous = effectiveDeadlineMs(old);
		if (candidate > previous || (candidate === previous && Date.parse(entry.since) > Date.parse(old.since))) {
			byKey.set(key, entry);
		}
	}
	return sortEntries([...byKey.values()]);
}

/**
 * 读某个会话的有效 waiting 条目：合并 by-session 等待箱 + 在线 pid 文件（离线 / pid 失效时 pid 文件自动被忽略，
 * by-session 条目仍可见），按 `(source, ref)` 去重取更晚 deadline，**读时剪掉过期条目**（`now` 缺省当前时刻）。
 *
 * @param {number|null|undefined} pid 在线 pid（无效/离线 ⇒ 只读 by-session）
 * @param {string} sessionId
 * @param {{env?:NodeJS.ProcessEnv, agentDir?:string, now?:number}} [opts]
 */
export function readWaitingEntriesForSession(pid, sessionId, opts = {}) {
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	if (!sid) return [];
	const bySession = readWaitingBySessionEnvelope(sid, opts)?.entries ?? [];
	const numericPid = Number(pid);
	const pidEnv = Number.isInteger(numericPid) && numericPid > 0 ? readWaitingEnvelope(numericPid, opts) : null;
	const pidEntries = pidEnv && pidEnv.sessionId === sid ? pidEnv.entries : [];
	const now = Number.isFinite(opts?.now) ? opts.now : Date.now();
	return validExpectWake(mergeEntries([...bySession, ...pidEntries]), now);
}

/**
 * 过滤掉已过期条目：`deadline` 已过，或 `deadline=null` 且 `since + WAITING_GRACE_MS <= now`。
 * @param {Array<{source:string, since:string, deadline:string|null, ref?:string}>} entries
 * @param {number} [now]
 */
export function validExpectWake(entries, now = Date.now()) {
	const out = [];
	for (const entry of entries ?? []) {
		if (!entry || isExpired(entry, now)) continue;
		out.push(entry);
	}
	return sortEntries(out);
}

function keyOf(entry) {
	return `${entry.source}\u0000${entry.ref ?? ""}`;
}

function notifyChange() {
	try {
		notifyWaitingChange();
	} catch {
		/* 变化通知失败不影响落盘 */
	}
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
	notifyChange();
	return true;
}

function loadOrNewBySession(id, opts) {
	const env = readWaitingBySessionEnvelope(id, opts);
	if (env) return env;
	return { contractVersion: WAITING_CONTRACT_VERSION, sessionId: id, entries: [] };
}

function saveBySessionEnvelope(envelope, opts) {
	const file = waitingBySessionPath(envelope.sessionId, opts);
	if (!file) return false;
	envelope.entries = sortEntries(envelope.entries);
	const ok = writeJsonAtomic(file, envelope, { compact: true, mode: 0o600 });
	if (!ok) return false;
	notifyChange();
	return true;
}

/**
 * 按 source+ref upsert 一条 expectWake 到在线投影 `waiting/<pid>.json`
 * （同 source/ref 更新 since/deadline；否则追加）。
 * @param {{pid:number, sessionId:string, source:string, since?:string, deadline?:string|null, ref:string}} entry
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
	const result = withWaitingLock(waitingPath(pid, opts), opts, "writeWaitingEntry", () => {
		const envelope = loadOrNew(pid, sessionId, opts);
		const key = keyOf(normalized);
		const index = envelope.entries.findIndex((old) => keyOf(old) === key);
		if (index >= 0) envelope.entries[index] = normalized;
		else envelope.entries.push(normalized);
		return saveEnvelope(envelope, opts);
	});
	return result.locked ? Boolean(result.value) : false;
}

/**
 * 撤 pid 投影里的条目：按 sessionId + 可选 source/ref 删除（不给 source = 清该会话全部 waiting）。
 * @param {{pid:number, sessionId:string, source?:string, ref?:string}} sel
 */
export function removeWaitingEntries(sel, opts = {}) {
	const pid = Number(sel?.pid);
	const sessionId = typeof sel?.sessionId === "string" ? sel.sessionId.trim() : "";
	if (!Number.isInteger(pid) || pid <= 0 || !sessionId) return false;
	const result = withWaitingLock(waitingPath(pid, opts), opts, "removeWaitingEntries", () => {
		const env = readWaitingEnvelope(pid, opts);
		if (!env || env.sessionId !== sessionId) return false;
		const before = env.entries.length;
		env.entries = filterRemoved(env.entries, sel);
		if (env.entries.length === before) return false;
		return saveEnvelope(env, opts);
	});
	return result.locked ? Boolean(result.value) : false;
}

/** 按 sel（可选 source/ref）筛掉命中条目；不给 source/ref = 全清。 */
function filterRemoved(entries, sel) {
	return entries.filter((entry) => {
		if (typeof sel?.source === "string" && sel.source && entry.source !== sel.source) return true;
		if (typeof sel?.ref === "string" && sel.ref && entry.ref !== sel.ref) return true;
		return false;
	});
}

/** 撤 by-session 等待箱里的条目（同 sel 口径；空结果保留信封，由 pruneWaiting 收空文件）。 */
function removeBySessionEntries(sessionId, sel, opts) {
	const id = bySessionFileId(sessionId);
	if (!id) return false;
	const file = waitingBySessionPath(id, opts);
	if (!file) return false;
	const result = withWaitingLock(file, opts, "removeWaitingForSession", () => {
		const envelope = readWaitingBySessionEnvelope(id, opts);
		if (!envelope) return false;
		const before = envelope.entries.length;
		envelope.entries = filterRemoved(envelope.entries, sel);
		if (envelope.entries.length === before) return false;
		return saveBySessionEnvelope(envelope, opts);
	});
	return result.locked ? Boolean(result.value) : false;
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

/**
 * 按 sessionId 写一条 expectWake（Q1 双轨）：**始终**写 `<autoRoot>/waiting/by-session/<sessionId>.json`
 * （离线无在线 pid 也成功）；能解析到在线 pid 时同时投影写 `waiting/<pid>.json`。
 * 条目非法（未知 source——含已移除的 `subagent`——或 sessionId/ref 缺失）⇒ false，不落盘。
 */
export function writeWaitingForSession(sessionId, entry, opts = {}) {
	const id = bySessionFileId(sessionId);
	if (!id) return false;
	const normalized = normalizeEntry({
		source: entry?.source,
		since: entry?.since ?? new Date().toISOString(),
		deadline: entry?.deadline ?? null,
		ref: entry?.ref,
	});
	if (!normalized) return false;
	const bySessionFile = waitingBySessionPath(id, opts);
	if (!bySessionFile) return false;
	// by-session 与 pid 投影各自在锁内完成（先释放 by-session 锁再拿 pid 锁，避免嵌套死锁）。
	const bySessionResult = withWaitingLock(bySessionFile, opts, "writeWaitingForSession", () => {
		const envelope = loadOrNewBySession(id, opts);
		const key = keyOf(normalized);
		const index = envelope.entries.findIndex((old) => keyOf(old) === key);
		if (index >= 0) envelope.entries[index] = normalized;
		else envelope.entries.push(normalized);
		return saveBySessionEnvelope(envelope, opts);
	});
	if (!bySessionResult.locked) return false;
	const bySessionOk = Boolean(bySessionResult.value);
	const pid = resolveSessionPid(id, opts);
	if (!pid) return bySessionOk;
	const pidOk = writeWaitingEntry({ ...normalized, pid, sessionId: id }, opts);
	return bySessionOk && pidOk;
}

/** 按 sessionId 撤条目：by-session 等待箱与在线 pid 投影**两处同撤**；任一命中即 true。 */
export function removeWaitingForSession(sessionId, sel = {}, opts = {}) {
	const id = bySessionFileId(sessionId);
	if (!id) return false;
	const bySessionRemoved = removeBySessionEntries(id, sel, opts);
	const pid = resolveSessionPid(id, opts);
	const pidRemoved = pid ? removeWaitingEntries({ ...sel, pid, sessionId: id }, opts) : false;
	return bySessionRemoved || pidRemoved;
}

function unlinkQuietly(file) {
	try {
		fs.unlinkSync(file);
		return true;
	} catch {
		return false;
	}
}

/** pid 死信封清理：坏 JSON / pid 不匹配 / procStart 不匹配 ⇒ 删文件；否则剪掉过期条目并回写。 */
function prunePidEnvelope(pid, file, now, stats, lockOpts) {
	withWaitingLock(file, lockOpts, "pruneWaiting", () => {
		const disk = readJson(file);
		const dead = !disk || typeof disk !== "object" || Array.isArray(disk) || Number(disk.pid) !== pid || !holderMatches(pid, disk.procStart);
		if (dead) {
			if (unlinkQuietly(file)) stats.removedFiles += 1;
			return;
		}
		const raw = Array.isArray(disk.entries) ? disk.entries : [];
		const kept = validExpectWake(
			raw.map(normalizeEntry).filter(Boolean),
			now,
		);
		const dropped = raw.length - kept.length;
		if (dropped === 0) return;
		stats.prunedEntries += dropped;
		writeJsonAtomic(
			file,
			{
				contractVersion: Number(disk.contractVersion) || WAITING_CONTRACT_VERSION,
				pid,
				...(typeof disk.procStart === "string" ? { procStart: disk.procStart } : {}),
				sessionId: typeof disk.sessionId === "string" ? disk.sessionId : "",
				entries: kept,
			},
			{ compact: true, mode: 0o600 },
		);
	});
}

/** by-session 目录清理：坏 JSON / sessionId 不符 / 空（或剪完为空）⇒ 删文件；否则剪掉过期条目并回写。 */
function pruneBySessionDir(dir, now, stats, lockOpts) {
	let names = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		// `.lock` 不是信封：只回收陈旧锁，别的交给持有者。
		if (name.endsWith(".lock")) {
			reclaimStaleLockFile(path.join(dir, name), lockOpts);
			continue;
		}
		if (!name.endsWith(".json")) continue;
		const sid = name.slice(0, -".json".length);
		const file = path.join(dir, name);
		withWaitingLock(file, lockOpts, "pruneWaiting", () => {
			const disk = readJson(file);
			const live = disk && typeof disk === "object" && !Array.isArray(disk) && disk.sessionId === sid;
			if (!live) {
				if (unlinkQuietly(file)) stats.removedFiles += 1;
				return;
			}
			const raw = Array.isArray(disk.entries) ? disk.entries : [];
			const kept = validExpectWake(
				raw.map(normalizeEntry).filter(Boolean),
				now,
			);
			const dropped = raw.length - kept.length;
			if (kept.length === 0) {
				if (unlinkQuietly(file)) {
					stats.removedFiles += 1;
					stats.prunedEntries += dropped;
				}
				return;
			}
			if (dropped === 0) return;
			stats.prunedEntries += dropped;
			writeJsonAtomic(file, { contractVersion: Number(disk.contractVersion) || WAITING_CONTRACT_VERSION, sessionId: sid, entries: kept }, { compact: true, mode: 0o600 });
		});
	}
}

/**
 * 清等待箱垃圾（写方 / `session_start` / GC 调用）：
 *   - `waiting/<pid>.json`：坏 JSON、pid 不匹配、procStart 不匹配（pid 不在/复用）⇒ 删文件；否则剪掉过期条目；
 *   - `waiting/by-session/*.json`：坏 JSON、sessionId 不符、空文件、条目全部过期 ⇒ 删文件；否则剪掉过期条目；
 *   - 有效/未过期条目一律保留。
 *
 * @param {string} root autoRoot（= `waitingRoot()`；`waiting/` 与 `waiting/by-session/` 都在它下面）
 * @param {{now?: number}} [options]
 * @returns {{removedFiles: number, prunedEntries: number}}
 */
export function pruneWaiting(root, { now = Date.now(), lockStaleMs, lockAttempts, lockRetryDelayMs } = {}) {
	const stats = { removedFiles: 0, prunedEntries: 0 };
	if (typeof root !== "string" || !root) return stats;
	const lockOpts = { lockStaleMs, lockAttempts, lockRetryDelayMs };
	const base = path.join(root, "waiting");
	let names = [];
	try {
		names = fs.readdirSync(base);
	} catch {
		return stats;
	}
	for (const name of names) {
		if (name.endsWith(".lock")) {
			reclaimStaleLockFile(path.join(base, name), lockOpts);
			continue;
		}
		if (/^\d+\.json$/.test(name)) {
			prunePidEnvelope(Number(name.slice(0, -".json".length)), path.join(base, name), now, stats, lockOpts);
			continue;
		}
		if (name === "by-session") pruneBySessionDir(path.join(base, name), now, stats, lockOpts);
	}
	if (stats.removedFiles > 0 || stats.prunedEntries > 0) notifyChange();
	return stats;
}
