/**
 * completion.mjs —— 编排完成通知（opt-in：`notifyOnDone:true`）。
 *
 * 触发面是「被本次 spawn 拉起的那一个平级会话收尾了」：
 *   - `idle`：名册里看见它忙过（`busy:true`）→ 回到空闲（`busy:false`）；
 *   - `exit`：名册里消失，或 hub 给的 pid 已经退出（含 `session_shutdown` / `-p` 跑完退出）；
 *   - `error`：收尾时从会话文件尾读到最后一个 assistant 消息的 `stopReason` 是 `error`/`aborted`。
 *
 * 交付走 `mailbox-send` CLI（与复用投递同一个契约出口），session 目标一律带
 * `--queue-if-offline`，目标离线时落 pending。一次 spawn 至多通知一次：
 * 状态机 `pending → sending → sent|failed`（重启后停在 `sending`/终态都不重发），
 * 投递 id 稳定（`peer-agent:done:<childSessionId>:<targetSession>`），即使手工重放也被读方按 id 去重。
 *
 * 观察者是 spawn 成功后拉起的**脱离进程**（`bin/pi-peer-agent-notify-watch.mjs`）：
 * 它只读名册/会话文件、只写本包自己的 `<stateRoot>/notify/<sessionId>.json` 与 audit，
 * 不碰 mailbox 根、不改子会话。拉起失败/投递失败全部 fail-soft（只落审计，不影响 spawn 结果）。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { dispatchCompletionNotification } from "pi-notify-core";
import { readJson, writeJsonAtomic } from "pi-plugin-kit";
import { pidAlive, readProcStart } from "pi-presence-contract";
import { discoverHeader } from "pi-session-jsonl";

import { appendAudit, mailboxRoot, stateRoot } from "./state.mjs";

// Keep handoff optional. Only the public contract validates outgoing receipts.
let readHandoffRoute;
try {
	readHandoffRoute = createRequire(import.meta.url)("pi-agent-handoff/contract").readHandoffRoute;
} catch { /* no handoff provider */ }

// A Pi bash caller may have changed directory before invoking the CLI.
function callerCwd(env, sessionId) {
	try {
		const file = env.PI_SESSION_FILE;
		if (!sessionId || sessionId !== env.PI_SESSION_ID || !file || !path.isAbsolute(file) || !fs.lstatSync(file).isFile()) return null;
		const { header } = discoverHeader(file);
		return header?.id === sessionId && typeof header.cwd === "string" && path.isAbsolute(header.cwd) ? header.cwd : null;
	} catch { return null; }
}

function completionRoute(record, env, now) {
	if (!record.parentSession || record.parentSession !== record.targetSession) return null;
	try {
		return readHandoffRoute?.({
			sessionId: record.parentSession,
			cwd: record.parentCwd || record.cwd, // legacy watches only have the peer's workspace
			since: new Date(record.spawnedAt ?? record.createdAt).toISOString(),
		}, { env, now }) ?? null;
	} catch { return null; }
}

/** 通知状态目录：`<stateRoot>/notify`。 */
export function notifyDir(env = process.env) {
	return path.join(stateRoot(env), "notify");
}

/** 状态文件名（sessionId 可能带奇怪字符，统一转成安全文件名）。 */
export function notifyRecordKey(sessionId) {
	return encodeURIComponent(String(sessionId ?? "").trim());
}

export function notifyRecordFile(sessionId, env = process.env) {
	return path.join(notifyDir(env), `${notifyRecordKey(sessionId)}.json`);
}

export function readNotifyRecord(sessionId, env = process.env) {
	const record = readJson(notifyRecordFile(sessionId, env));
	return record && typeof record === "object" && !Array.isArray(record) ? record : null;
}

export function writeNotifyRecord(record, env = process.env) {
	const sessionId = typeof record?.sessionId === "string" ? record.sessionId.trim() : "";
	if (!sessionId) return false;
	return writeJsonAtomic(notifyRecordFile(sessionId, env), record, { mode: 0o644 });
}

const POLL_DEFAULT_MS = 2_000;
const POLL_MIN_MS = 20;
const POLL_MAX_MS = 60_000;
const TIMEOUT_DEFAULT_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MIN_MS = 20;
const TIMEOUT_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const IDLE_ONLY_GRACE_DEFAULT_MS = 30_000;
const TARGET_MAX_CHARS = 128;

function intEnv(env, name, fallback, min, max) {
	const raw = typeof env?.[name] === "string" ? env[name].trim() : "";
	if (!raw) return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) return fallback;
	return value;
}

export function notifyPollMs(env = process.env) {
	return intEnv(env, "PI_SESSION_SPAWN_NOTIFY_POLL_MS", POLL_DEFAULT_MS, POLL_MIN_MS, POLL_MAX_MS);
}

export function notifyTimeoutMs(env = process.env) {
	return intEnv(env, "PI_SESSION_SPAWN_NOTIFY_TIMEOUT_MS", TIMEOUT_DEFAULT_MS, TIMEOUT_MIN_MS, TIMEOUT_MAX_MS);
}

export function idleOnlyGraceMs(env = process.env) {
	return intEnv(env, "PI_SESSION_SPAWN_NOTIFY_IDLE_GRACE_MS", IDLE_ONLY_GRACE_DEFAULT_MS, 20, 600_000);
}

/**
 * 校验通知输入（纯函数）。`notifyOnDone` 默认 false；开启时目标必填（扩展面缺省填自己的 sessionId，
 * provider/CLI 缺省回落 `parentSessionId`）。失败返回 `{error}`，调用方按 `invalid_input` 拒收。
 * @param {{notifyOnDone?:unknown, notifySession?:unknown, parentSessionId?:unknown, parentSession?:unknown}} input
 * @returns {{enabled:boolean, targetSession:string} | {error:string}}
 */
export function normalizeNotifyInput(input = {}) {
	if (input.notifyOnDone !== true) return { enabled: false, targetSession: "" };
	const explicit = typeof input.notifySession === "string" ? input.notifySession.trim() : "";
	const fallbackRaw = input.parentSessionId ?? input.parentSession ?? "";
	const fallback = typeof fallbackRaw === "string" ? fallbackRaw.trim() : "";
	const target = explicit || fallback;
	if (!target) {
		return {
			error:
				"notifyOnDone requires a target session (notifySession / --notify-session; " +
				"tool/command default to this session's id, provider/CLI fall back to parentSessionId)",
		};
	}
	if (target.length > TARGET_MAX_CHARS || /[\r\n\t]/.test(target)) {
		return { error: `notifySession must be 1..${TARGET_MAX_CHARS} chars without control characters` };
	}
	return { enabled: true, targetSession: target };
}

/** 稳定的投递幂等 id（≤128 字符；同一子会话永远同一个 id）。 */
export function completionDeliveryId(sessionId, targetSession) {
	const raw = `peer-agent:done:${sessionId}:${targetSession}`;
	return raw.length <= 128 ? raw : raw.slice(0, 128);
}

function readPresenceEntries(env) {
	const dir = path.join(mailboxRoot(env), "presence");
	let names;
	try {
		names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names) {
		try {
			const entry = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
			if (entry && typeof entry === "object" && !Array.isArray(entry)) out.push(entry);
		} catch {
			// 半截/坏件 fail-open
		}
	}
	return out;
}

function entryPidAlive(entry) {
	const pid = Number(entry?.pid);
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (!pidAlive(pid)) return false;
	const recorded = entry?.procStart;
	if (recorded !== undefined && recorded !== null && recorded !== "") {
		const actual = readProcStart(pid);
		if (actual !== undefined && String(recorded) !== String(actual)) return false;
	}
	return true;
}

function findPresence(record, entries) {
	const sid = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
	const pid = Number(record.pid);
	for (const entry of entries) {
		const entrySid = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
		if (sid && entrySid && entrySid === sid) return entry;
		if (sid && !entrySid && Number.isInteger(pid) && pid > 0 && Number(entry.pid) === pid) return entry;
		if (!sid && Number.isInteger(pid) && pid > 0 && Number(entry.pid) === pid) return entry;
	}
	return null;
}

/** 轻量读会话文件尾：只为了把最后一个 assistant 的 `error/aborted` 映射成结束原因 `error`。 */
export function inspectSessionTail(sessionFile) {
	if (typeof sessionFile !== "string" || !sessionFile) return { stopReason: null };
	let text;
	try {
		const stat = fs.statSync(sessionFile);
		const maxBytes = 256 * 1024;
		const start = Math.max(0, stat.size - maxBytes);
		const fd = fs.openSync(sessionFile, "r");
		try {
			const buf = Buffer.alloc(stat.size - start);
			fs.readSync(fd, buf, 0, buf.length, start);
			text = buf.toString("utf8");
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return { stopReason: null };
	}
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const line = lines[i].trim();
		if (!line) continue;
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (parsed?.type !== "message" || parsed?.message?.role !== "assistant") continue;
		return { stopReason: typeof parsed.message.stopReason === "string" ? parsed.message.stopReason : null };
	}
	return { stopReason: null };
}

/**
 * 判定一拍：读名册 + 读记录里的观察状态，返回更新后的部分观察字段与可能触发的终态。
 * 纯只读（不改 record、不写盘、不发消息），watcher 与单测共用。
 *
 * @param {Record<string, any>} record
 * @param {{env?:Record<string,string|undefined>, now?:number, presence?:Array<Record<string,any>>}} [deps]
 * @returns {{
 *   patch: Record<string, any>,
 *   completion: null | {endReason:"idle"|"exit"|"error", startedAt:number, endedAt:number, sessionFile?:string},
 *   expired: boolean,
 * }}
 */
export function pollCompletion(record, deps = {}) {
	const env = deps.env ?? process.env;
	const now = typeof deps.now === "number" ? deps.now : Date.now();
	const entries = Array.isArray(deps.presence) ? deps.presence : readPresenceEntries(env);
	const patch = {};
	const seen = record.seen === true;
	const sawBusy = record.sawBusy === true;
	const startedAt = Number(record.spawnedAt ?? record.createdAt ?? now);
	const matched = findPresence(record, entries);
	const pid = Number(record.pid);
	const hasPid = Number.isInteger(pid) && pid > 0;

	const finish = (endReason, sessionFile) => ({
		patch: { ...patch, seen: true },
		completion: {
			endReason,
			startedAt,
			endedAt: now,
			...(sessionFile ? { sessionFile } : {}),
		},
		expired: false,
	});

	const classifyEnd = (sessionFile) => {
		const tail = inspectSessionTail(sessionFile);
		const reason = tail.stopReason === "error" || tail.stopReason === "aborted" ? "error" : "exit";
		return reason;
	};

	if (matched) {
		if (!entryPidAlive(matched)) {
			// 名册文件还在但进程已死：按退出处理（下一拍 GC 就会删件）。
			if (seen || sawBusy || hasPid) {
				const file = typeof matched.sessionFile === "string" ? matched.sessionFile : record.sessionFile;
				patch.seen = true;
				const tail = inspectSessionTail(file);
				const reason = tail.stopReason === "error" || tail.stopReason === "aborted" ? "error" : "exit";
				return finish(reason, file);
			}
		} else {
			if (!seen) patch.seen = true;
			const file = typeof matched.sessionFile === "string" && matched.sessionFile ? matched.sessionFile : record.sessionFile;
			if (file) patch.sessionFile = file;
			const busy = matched.busy === true;
			if (busy) {
				if (!sawBusy) patch.sawBusy = true;
				patch.idleSince = null;
				if (now - startedAt > notifyTimeoutMs(env)) return { patch, completion: null, expired: true };
				return { patch, completion: null, expired: false };
			}
			// 空闲：忙过 → 收尾；从没见过忙态的会话给一个启动宽限，避免刚启动还没开始干活就误报。
			if (sawBusy) {
				const tail = inspectSessionTail(file);
				const reason = tail.stopReason === "error" || tail.stopReason === "aborted" ? "error" : "idle";
				return finish(reason, file);
			}
			const idleSince = Number(record.idleSince);
			const since = Number.isFinite(idleSince) && idleSince > 0 ? idleSince : now;
			patch.idleSince = since;
			if (now - since >= idleOnlyGraceMs(env)) {
				const tail = inspectSessionTail(file);
				const reason = tail.stopReason === "error" || tail.stopReason === "aborted" ? "error" : "idle";
				return finish(reason, file);
			}
			if (now - startedAt > notifyTimeoutMs(env)) return { patch, completion: null, expired: true };
			return { patch, completion: null, expired: false };
		}
	}

	// 没匹配到名册条目：seen 过（名册消失 = shutdown/换会话）或 pid 已死 ⇒ exit；否则等超时。
	if (seen || sawBusy) {
		return finish(classifyEnd(record.sessionFile), record.sessionFile);
	}
	if (hasPid && !pidAlive(pid)) {
		return finish(classifyEnd(record.sessionFile), record.sessionFile);
	}
	if (now - startedAt > notifyTimeoutMs(env)) {
		return { patch, completion: null, expired: true };
	}
	return { patch, completion: null, expired: false };
}

/**
 * 独立 peer 的 done 表示观察到收尾，不代替任务板验收。
 * @param {Record<string, any>} record
 * @param {{endReason:string, startedAt:number, endedAt:number, sessionFile?:string}} completion
 * @param {{env?:Record<string,string|undefined>, bin?:string, timeoutMs?:number, runFn?:Function}} [opts]
 */
export function sendCompletionNotification(record, completion, opts = {}) {
	const env = opts.env ?? process.env;
	const bin = typeof opts.bin === "string" && opts.bin ? opts.bin : (env.PI_SESSION_SPAWN_MAILBOX_BIN ?? "").trim() || "mailbox-send";
	const timeoutRaw = Number(opts.timeoutMs ?? env.PI_SESSION_SPAWN_MAILBOX_TIMEOUT_MS);
	const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 20_000;
	// The id belongs to the original subscription, not its current delivery address.
	const id = completionDeliveryId(record.sessionId, record.originalTargetSession ?? record.targetSession);
	const result = dispatchCompletionNotification({
		id, source: "pi-peer-agent", target: { sessionId: record.targetSession },
		goal: record.goal, sessionId: record.sessionId,
		status: completion.endReason === "error" ? "failed" : "done",
	}, { env, bin, timeoutMs, runFn: opts.runFn });
	const text = result.text;
	if (result.ok) {
		return {
			ok: true,
			id,
			text,
			...(result.queued ? { queued: true, ...(result.queuedFile ? { queuedFile: result.queuedFile } : {}) } : {}),
		};
	}
	const knownReason = result.reason === "timeout" || result.reason === "mailbox_missing" || result.reason === "mailbox_failed";
	return {
		ok: false,
		reason: knownReason ? result.reason : "mailbox_failed",
		id,
		text,
		...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
		message: result.message ?? result.error ?? `mailbox-send failed (${result.reason ?? result.status ?? "error"})`,
	};
}

/**
 * 终态一次性投递：先原子落 `status:"sending"`（崩溃/重放不重发），再调 mailbox-send，
 * 最后落 `sent`/`failed` 并写审计。已经是终态或已被另一个 watcher 认领 ⇒ 直接跳过。
 *
 * @param {{recordFile:string, env?:Record<string,string|undefined>, now?:number, runFn?:Function}} input
 * @returns {{sent:boolean, status:string, record?:Record<string,any>, delivery?:Record<string,any>}}
 */
export function notifyOnceOnCompletion(input) {
	const env = input.env ?? process.env;
	const now = typeof input.now === "number" ? input.now : Date.now();
	let record = readJson(input.recordFile);
	if (!record || typeof record !== "object" || Array.isArray(record)) return { sent: false, status: "missing" };
	if (record.status !== "pending") return { sent: false, status: String(record.status ?? "unknown"), record };

	const completion = record.completion;
	if (!completion || typeof completion !== "object") return { sent: false, status: "no-completion", record };

	// 认领：pending → sending（同步写；同一时刻只有一个 watcher 持锁，这里再守一次）。
	const route = completionRoute(record, env, now);
	const recipient = {
		targetSession: route ? route.sessionId : record.targetSession,
		...(route ? { originalTargetSession: record.targetSession, handoff: route.departures } : {}),
	};
	const sending = { ...record, ...recipient, status: "sending", updatedAt: now };
	if (!writeNotifyRecord(sending, env)) {
		appendAudit(
			{ kind: "notify", sessionId: record.sessionId, ...recipient, event: "notify_failed", reason: "state_write_failed" },
			{ env, now },
		);
		return { sent: false, status: "state_write_failed", record };
	}

	const delivery = route?.reason
		? { ok: false, id: completionDeliveryId(record.sessionId, record.targetSession), reason: route.reason, message: "No unique handoff recipient" }
		: sendCompletionNotification(sending, completion, { env, runFn: input.runFn });
	const finalStatus = delivery.ok ? "sent" : "failed";
	const next = {
		...sending,
		status: finalStatus,
		notifiedAt: now,
		updatedAt: now,
		delivery: {
			id: delivery.id,
			ok: delivery.ok,
			...(delivery.queued ? { queued: true, offline: true } : {}),
			...(delivery.ok ? {} : { reason: delivery.reason, message: delivery.message }),
		},
		...(delivery.ok ? {} : { error: delivery.message }),
	};
	writeNotifyRecord(next, env);
	appendAudit(
		{
			kind: "notify",
			event: delivery.ok ? (delivery.queued ? "notify_deferred" : "notify_sent") : "notify_failed",
			sessionId: record.sessionId,
			...recipient,
			goal: record.goal ?? null,
			cwd: record.cwd ?? null,
			endReason: completion.endReason ?? null,
			deliveryId: delivery.id,
			...(delivery.ok ? {} : { reason: delivery.reason, error: delivery.message }),
		},
		{ env, now },
	);
	return { sent: delivery.ok, status: finalStatus, record: next, delivery };
}

/** watcher 锁：同一条通知同时只允许一个 watcher 进程（活 pid 才拦，死锁可回收）。 */
function acquireWatcherLock(lockFile) {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const fd = fs.openSync(lockFile, "wx", 0o644);
			fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
			fs.closeSync(fd);
			return true;
		} catch (error) {
			if (/** @type {any} */ (error)?.code !== "EEXIST") return false;
			let existing = null;
			try {
				existing = JSON.parse(fs.readFileSync(lockFile, "utf8"));
			} catch {
				existing = null;
			}
			const pid = Number(existing?.pid);
			if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return false;
			try {
				fs.rmSync(lockFile, { force: true });
			} catch {
				return false;
			}
		}
	}
	return false;
}

function releaseWatcherLock(lockFile) {
	try {
		const existing = JSON.parse(fs.readFileSync(lockFile, "utf8"));
		if (Number(existing?.pid) === process.pid) fs.rmSync(lockFile, { force: true });
	} catch {
		/* ignore */
	}
}

/** watcher 进程入口（`bin/pi-peer-agent-notify-watch.mjs` 调这里）。 */
export async function runNotifyWatcher(recordFile, deps = {}) {
	const env = deps.env ?? process.env;
	const nowFn = typeof deps.now === "function" ? deps.now : () => Date.now();
	const sleep = typeof deps.sleep === "function" ? deps.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	fs.mkdirSync(path.dirname(recordFile), { recursive: true });
	const lockFile = `${recordFile}.lock`;
	if (!acquireWatcherLock(lockFile)) return { ok: false, reason: "locked" };
	try {
		for (;;) {
			const now = nowFn();
			const record = readJson(recordFile);
			if (!record || typeof record !== "object" || Array.isArray(record)) return { ok: false, reason: "missing" };
			if (record.status !== "pending" && record.status !== "watching") return { ok: true, status: record.status };
			if (record.watcherPid !== process.pid || record.status !== "watching") {
				writeNotifyRecord({ ...record, status: "watching", watcherPid: process.pid, updatedAt: now }, env);
			}
			const poll = pollCompletion(record, { env, now, presence: deps.presence });
			const patch = poll.patch && Object.keys(poll.patch).length ? poll.patch : {};
			if (poll.completion) {
				const latest = readJson(recordFile) ?? record;
				if (latest.status !== "pending" && latest.status !== "watching") return { ok: true, status: latest.status };
				const withCompletion = {
					...latest,
					...patch,
					completion: poll.completion,
					endedAt: poll.completion.endedAt,
					endReason: poll.completion.endReason,
					status: "pending",
					updatedAt: now,
				};
				writeNotifyRecord(withCompletion, env);
				return notifyOnceOnCompletion({ recordFile, env, now, runFn: deps.runFn });
			}
			if (poll.expired) {
				const latest = readJson(recordFile) ?? record;
				writeNotifyRecord({ ...latest, ...patch, status: "expired", updatedAt: now }, env);
				appendAudit(
					{ kind: "notify", event: "notify_expired", sessionId: latest.sessionId, targetSession: latest.targetSession },
					{ env, now },
				);
				return { ok: true, status: "expired" };
			}
			if (Object.keys(patch).length) {
				const latest = readJson(recordFile) ?? record;
				if (latest.status === "pending" || latest.status === "watching") {
					writeNotifyRecord({ ...latest, ...patch, updatedAt: now }, env);
				}
			}
			await sleep(notifyPollMs(env));
		}
	} finally {
		releaseWatcherLock(lockFile);
	}
}

/**
 * spawn 成功后登记并拉起脱离 watcher（fail-soft）。已有同 sessionId 记录 ⇒ 不覆盖、不重拉
 * （幂等/重放不重发）；复用路径显式返回 `reused` 不登记。
 *
 * @param {{sessionId:string, pid?:number, cwd:string, goal?:string|null, targetSession:string,
 *   parentSession?:string|null, parentCwd?:string, spawnedAt:number, sessionFile?:string,
 *   env?:Record<string,string|undefined>, spawnWatcher?:Function, watchScript?:string}} input
 * @returns {{enabled:true, scheduled:boolean, targetSession:string, recordFile?:string, reason?:string}}
 */
export function scheduleCompletionWatch(input) {
	const env = input.env ?? process.env;
	const sessionId = String(input.sessionId ?? "").trim();
	const targetSession = String(input.targetSession ?? "").trim();
	if (!sessionId || !targetSession) return { enabled: true, scheduled: false, targetSession, reason: "missing_identity" };
	const existing = readNotifyRecord(sessionId, env);
	if (existing) {
		const status = String(existing.status ?? "unknown");
		return { enabled: true, scheduled: false, targetSession, reason: `already_${status}` };
	}
	const now = Number(input.spawnedAt) || Date.now();
	const parentCwd = input.parentCwd || callerCwd(env, input.parentSession);
	const record = {
		v: 1,
		sessionId,
		...(Number.isInteger(Number(input.pid)) && Number(input.pid) > 0 ? { pid: Number(input.pid) } : {}),
		cwd: typeof input.cwd === "string" ? input.cwd : "",
		goal: typeof input.goal === "string" ? input.goal : null,
		targetSession,
		...(input.parentSession ? { parentSession: String(input.parentSession) } : {}),
		...(parentCwd ? { parentCwd } : {}),
		spawnedAt: now,
		createdAt: now,
		updatedAt: now,
		status: "pending",
		seen: false,
		sawBusy: false,
		...(input.sessionFile ? { sessionFile: String(input.sessionFile) } : {}),
	};
	const file = notifyRecordFile(sessionId, env);
	if (!writeNotifyRecord(record, env)) {
		appendAudit(
			{ kind: "notify", event: "notify_schedule_failed", sessionId, targetSession, reason: "state_write_failed" },
			{ env, now },
		);
		return { enabled: true, scheduled: false, targetSession, reason: "state_write_failed" };
	}
	const watchScript =
		typeof input.watchScript === "string" && input.watchScript
			? input.watchScript
			: fileURLToPath(new URL("../bin/pi-peer-agent-notify-watch.mjs", import.meta.url));
	const launcher =
		typeof input.spawnWatcher === "function"
			? input.spawnWatcher
			: (script, args, options) => spawn(process.execPath, [script, ...args], options);
	try {
		// A detached watcher is not the Hub-managed session. Its lifetime can exceed
		// the dispatcher's; do not give it the dispatcher's process-scoped identity.
		const watcherEnv = { ...env };
		if (watcherEnv.PI_HUB === "1") {
			delete watcherEnv.PI_HUB;
			delete watcherEnv.PI_HUB_TOKEN;
		}
		const child = launcher(watchScript, [file], { env: watcherEnv, detached: true, stdio: "ignore" });
		child?.unref?.();
	} catch (error) {
		appendAudit(
			{
				kind: "notify",
				event: "notify_schedule_failed",
				sessionId,
				targetSession,
				reason: "watcher_spawn_failed",
				message: String(/** @type {any} */ (error)?.message ?? error).slice(0, 200),
			},
			{ env, now },
		);
		return { enabled: true, scheduled: false, targetSession, recordFile: file, reason: "watcher_spawn_failed" };
	}
	return { enabled: true, scheduled: true, targetSession, recordFile: file };
}
