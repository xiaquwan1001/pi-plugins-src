// wake-offline.mjs —— Q3 opt-in 离线唤醒（默认关，仅 `PI_TASKBOARD_WAKE_OFFLINE=1` 开启）。
//
// 目标：taskboard 受管 session 目标（任务通知/派发记录）离线且 mailbox 离线队列有 pending 时，
// 由 pump 每拍用主令牌调 hub `POST /v1/sessions {id, cwd}` resume（同 sessionId，不传 `boot`、不注 prompt），
// 让新进程 `session_start` drain pending（pi-mailbox 原子认领，无「prompt 先到、pending 后到」竞态）。
//
// 硬约束（DECISIONS-R2 Q3）：
//   - 只认 taskboard 受管 session 目标（`notify_session`/`task_notify`/`notify_outbox`/`leases`/`reservations`），
//     不按 label 唤醒，不唤醒普通 mailbox 会话；cwd 需过 allow/source-gate 白名单；
//   - 调前先 `GET /v1/sessions` 预检：目标存在、非 `inactive:true`、`handedOffTo` 为空、非子会话、非已 live；
//     hub 对未知 id 的 resume 会新建会话 ⇒ 列表查不到时硬拒（绝不自动创建未知会话）；
//   - 鉴权只用主令牌（读 `<hubConfigDir>/token`，同 uid 可读）；`PI_HUB_TOKEN` 是 hub spawn 注入的会话窄令牌，
//     调 `/v1/sessions` 会 403 `session_token_forbidden` ⇒ 绝不回退到它；
//   - 429/409 退避（响应带 `retryAfterMs` 则尊重）+ 每会话冷却 + 每小时上限（spawn 预算 `countSpawnsThisHour` +
//     唤醒次数上限）+ 重试上限；成功/已 live 后停；
//   - 审计写 taskboard `events`（`pump.wake_resumed`/`pump.wake_deferred`/`pump.wake_failed`/`pump.wake_rejected`），
//     事件表同时充当跨拍状态（pump 自身无状态）：冷却/退避/重试上限/每小时上限都由近期事件推导。
import fs from "node:fs";
import path from "node:path";

import { readWaitingEntriesForSession } from "pi-auto-core";
import { hubConfigDir, hubErrorOf, hubFetchJson, resolveHubEndpoint } from "pi-hub-client";
import { sha256Hex } from "pi-plugin-kit";

export const WAKE_OFFLINE_ENV = "PI_TASKBOARD_WAKE_OFFLINE";
export const DEFAULT_WAKE_COOLDOWN_MS = 60_000;
export const DEFAULT_WAKE_BACKOFF_MS = 60_000;
export const DEFAULT_WAKE_MAX_ATTEMPTS = 3;
export const DEFAULT_WAKE_MAX_PER_HOUR = 6;
export const DEFAULT_WAKE_MAX_STALE_RESUMES = 2;
export const DEFAULT_WAKE_TIMEOUT_MS = 10_000;

export const WAKE_EVENT_RESUMED = "pump.wake_resumed";
export const WAKE_EVENT_DEFERRED = "pump.wake_deferred";
export const WAKE_EVENT_FAILED = "pump.wake_failed";
export const WAKE_EVENT_REJECTED = "pump.wake_rejected";
const WAKE_ATTEMPT_EVENTS = [WAKE_EVENT_RESUMED, WAKE_EVENT_DEFERRED, WAKE_EVENT_FAILED];
const WAKE_EVENT_NAMES = [...WAKE_ATTEMPT_EVENTS, WAKE_EVENT_REJECTED];
const REJECT_DEDUPE_MS = 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

/** opt-in 门：未显式设 `1` 一律关闭（默认关 ⇒ 0 网络调用）。 */
export function wakeOfflineEnabled(env = process.env) {
	return String(env?.[WAKE_OFFLINE_ENV] ?? "").trim() === "1";
}

function envPositiveInt(env, name, fallback) {
	const raw = Number(env?.[name]);
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function retryAfterOf(body) {
	const direct = Number(body?.retryAfterMs);
	if (Number.isFinite(direct) && direct > 0) return Math.floor(direct);
	const nested = Number(body?.error?.retryAfterMs);
	return Number.isFinite(nested) && nested > 0 ? Math.floor(nested) : 0;
}

/**
 * taskboard 受管 session 目标：任务通知目标（`task_notify.session` / `notify_outbox`
 * 的 session 行）与 pump 派发目标（`reservations.worker_session_id` / `leases.session_id`）。label 目标不入表。
 */
function managedSessionTargets(db) {
	const map = new Map();
	const add = (rawSid, cwd, taskId, board) => {
		const sid = typeof rawSid === "string" ? rawSid.trim() : "";
		const dir = typeof cwd === "string" ? cwd.trim() : "";
		if (!sid || !dir || map.has(sid)) return;
		map.set(sid, { sessionId: sid, cwd: dir, taskId: taskId ?? null, board: board ?? null });
	};
	const queries = [
		"SELECT t.id AS task_id, t.board, t.cwd, tn.session AS sid FROM task_notify tn JOIN tasks t ON t.id = tn.task_id WHERE tn.session IS NOT NULL AND TRIM(tn.session) != ''",
		"SELECT o.task_id, o.board, t.cwd, o.target_value AS sid FROM notify_outbox o JOIN tasks t ON t.id = o.task_id WHERE o.target_kind = 'session' AND TRIM(o.target_value) != ''",
		"SELECT r.task_id, t.board, t.cwd, r.worker_session_id AS sid FROM reservations r JOIN tasks t ON t.id = r.task_id WHERE r.worker_session_id IS NOT NULL AND TRIM(r.worker_session_id) != ''",
		"SELECT l.task_id, t.board, t.cwd, l.session_id AS sid FROM leases l JOIN tasks t ON t.id = l.task_id WHERE l.session_id IS NOT NULL AND TRIM(l.session_id) != ''",
	];
	for (const sql of queries) {
		for (const row of db.prepare(sql).all()) add(row.sid, row.cwd, row.task_id, row.board);
	}
	return [...map.values()];
}

/**
 * 目标是否有离线队列落 pending 的等待条目（mailbox waiting 由 P-1/P-2/P-3 写入，读侧已剪过期）。
 * 返回排序后的 `ref` 数组（空数组 = 非候选），同时作为 `no-drain-progress` 的 refs 指纹来源。
 */
function pendingMailboxRefs(sessionId, { env, now }) {
	try {
		const entries = readWaitingEntriesForSession(null, sessionId, { env, now });
		const refs = [];
		for (const entry of entries) {
			if (entry.source !== "mailbox") continue;
			if (typeof entry.ref !== "string" || entry.ref.length === 0) continue;
			refs.push(entry.ref);
		}
		return refs.sort();
	} catch {
		return [];
	}
}

function refsFingerprintOf(refs) {
	return sha256Hex(refs.join("\n")).slice(0, 16);
}

function loadWakeEvents(db) {
	const placeholders = WAKE_EVENT_NAMES.map(() => "?").join(",");
	const rows = db
		.prepare(`SELECT id, ts, board, task_id, event, detail FROM events WHERE event IN (${placeholders}) ORDER BY id DESC LIMIT 500`)
		.all(...WAKE_EVENT_NAMES);
	const events = [];
	for (const row of rows) {
		const ts = Date.parse(row.ts);
		if (!Number.isFinite(ts)) continue;
		let detail = {};
		try {
			const parsed = JSON.parse(row.detail ?? "{}");
			detail = parsed && typeof parsed === "object" ? parsed : {};
		} catch {
			detail = {};
		}
		events.push({ id: Number(row.id), ts, board: row.board, taskId: row.task_id, event: row.event, detail });
	}
	return events;
}

/**
 * hub 端点 + 主令牌：`PI_HUB_URL`/listen.json 解析委托 pi-hub-client；token 只读 `<hubConfigDir>/token`。
 * 显式忽略 `resolveHubEndpoint` 返回的 `PI_HUB_TOKEN`（会话窄令牌），避免调 `/v1/sessions` 撞 403。
 */
function resolveWakeEndpoint(env) {
	const base = resolveHubEndpoint(env);
	if (!base) return null;
	let token = "";
	try {
		token = fs.readFileSync(path.join(hubConfigDir(env), "token"), "utf8").trim();
	} catch {
		token = "";
	}
	return { url: base.url, token };
}

/**
 * 列表查不到时区分「未知 id」与「hub 子会话」：子会话（pi-subagents）不进 `/v1/sessions` 全量扫描，
 * 只有单条 `GET /v1/sessions/:id` 会回 `readOnly:true`；两者都硬拒不 POST。
 * 列表截断（`truncated:true`）时按保守口径不翻页：详情返回 200 但非 `readOnly` 的会话（窗口外）
 * 同样归 `unknown` 硬拒，绝不误 POST。
 */
async function classifyMissingSession(endpoint, sessionId, { fetchImpl, timeoutMs }) {
	try {
		const res = await hubFetchJson(endpoint, {
			method: "GET",
			apiPath: `/v1/sessions/${encodeURIComponent(sessionId)}`,
			timeoutMs,
			fetchImpl,
		});
		if (res.ok && res.body?.readOnly === true) return "child-session";
	} catch {
		/* 详情探测失败按未知处理（同样硬拒） */
	}
	return "unknown";
}

/** 落账闭包：events 既是本拍内存表也是跨拍状态（insert 同步 unshift 让后续目标立即可见）。 */
function createWakeRecorder({ db, now, events, summary }) {
	const insertEvent = ({ board, taskId, event, detail }) => {
		const ts = new Date(now).toISOString();
		db.prepare("INSERT INTO events(ts, board, task_id, attempt, event, actor, detail) VALUES (?,?,?,?,?,?,?)").run(
			ts,
			board ?? null,
			taskId ?? null,
			null,
			event,
			"pump",
			JSON.stringify(detail),
		);
		events.unshift({ id: Number.POSITIVE_INFINITY, ts: now, board, taskId, event, detail });
	};
	const recordRejected = (target, reason, extra = {}) => {
		summary.rejected += 1;
		const taskId = target.taskId ?? null;
		const duplicate = events.some(
			(e) =>
				e.event === WAKE_EVENT_REJECTED &&
				e.detail?.sessionId === target.sessionId &&
				e.detail?.reason === reason &&
				Math.abs(now - e.ts) < REJECT_DEDUPE_MS,
		);
		if (duplicate) return;
		insertEvent({
			board: target.board,
			taskId,
			event: WAKE_EVENT_REJECTED,
			detail: { sessionId: target.sessionId, cwd: target.cwd, reason, ...extra },
		});
	};
	return { insertEvent, recordRejected };
}

/** 段 1：候选收集 + 本地闸门（pending refs / 白名单 / cwd / 令牌 / 冷却/退避/重试/每小时上限）。 */
function collectWakeCandidate({
	target,
	env,
	now,
	allowed,
	events,
	ensureEndpoint,
	recordRejected,
	summary,
	cooldownMs,
	backoffDefaultMs,
	maxAttempts,
	maxStaleResumes,
	maxPerHour,
	spawnLimit,
	spawnsThisHour,
}) {
	const pendingRefs = pendingMailboxRefs(target.sessionId, { env, now });
	if (pendingRefs.length === 0) return null;
	const refsHash = refsFingerprintOf(pendingRefs);
	summary.candidates += 1;
	// 来源闸白名单（allow.json / pi-source-gate）：白名单外不唤醒（且不先发网络请求）。
	if (!allowed(target.cwd)) {
		recordRejected(target, "cwd_not_allowed");
		return null;
	}
	if (!fs.existsSync(target.cwd)) {
		recordRejected(target, "cwd_missing");
		return null;
	}
	const endpoint = ensureEndpoint();
	if (!endpoint || !endpoint.token) {
		recordRejected(target, "no-primary-token");
		return null;
	}
	const sidEvents = events.filter((e) => e.detail?.sessionId === target.sessionId);
	const lastAttempt = sidEvents.find((e) => WAKE_ATTEMPT_EVENTS.includes(e.event));
	if (lastAttempt && now - lastAttempt.ts < cooldownMs) {
		summary.skipped += 1;
		return null;
	}
	const lastFailure = sidEvents.find((e) => e.event === WAKE_EVENT_DEFERRED || e.event === WAKE_EVENT_FAILED);
	if (lastFailure) {
		const retryAfterMs = Number(lastFailure.detail?.retryAfterMs);
		const backoffMs =
			lastFailure.event === WAKE_EVENT_DEFERRED && Number.isFinite(retryAfterMs) && retryAfterMs > 0
				? Math.max(cooldownMs, retryAfterMs)
				: Math.max(cooldownMs, backoffDefaultMs);
		if (now - lastFailure.ts < backoffMs) {
			summary.skipped += 1;
			return null;
		}
	}
	const lastResumedId = sidEvents.find((e) => e.event === WAKE_EVENT_RESUMED)?.id ?? 0;
	const failures = sidEvents.filter(
		(e) => (e.event === WAKE_EVENT_DEFERRED || e.event === WAKE_EVENT_FAILED) && e.id > lastResumedId,
	);
	if (failures.length >= maxAttempts) {
		recordRejected(target, "retry-cap", { attempts: failures.length });
		return null;
	}
	// 防唤醒循环：最近连续 N 次 resumed 的 refs 指纹与当前完全相同 ⇒ 新进程没 drain 成功，停并审计。
	let staleResumes = 0;
	for (const e of sidEvents) {
		if (e.event !== WAKE_EVENT_RESUMED) continue;
		if (e.detail?.refsHash !== refsHash) break;
		staleResumes += 1;
	}
	if (staleResumes >= maxStaleResumes) {
		recordRejected(target, "no-drain-progress", { refsHash, staleResumes });
		return null;
	}
	// 每小时上限：先看 spawn 预算（pi-plugin-kit countSpawnsThisHour 口径），再看唤醒尝试次数。
	if (spawnLimit > 0 && spawnsThisHour >= spawnLimit) {
		recordRejected(target, "spawn-hour-cap");
		return null;
	}
	const hourlyAttempts = events.filter((e) => WAKE_ATTEMPT_EVENTS.includes(e.event) && now - e.ts < ONE_HOUR_MS).length;
	if (hourlyAttempts >= maxPerHour) {
		recordRejected(target, "hourly-cap");
		return null;
	}
	return { target, refsHash, failures, endpoint };
}

/** 段 2：预检 GET /v1/sessions：存在且非 live / inactive / handedOffTo / 子会话，cwd 与 DB 一致。 */
async function preflightWakeCandidate({ candidate, ensureHubList, classifyMissingSession, recordRejected, allowed, fetchImpl, timeoutMs }) {
	const { target, endpoint } = candidate;
	const list = await ensureHubList();
	if (!list.ok) {
		recordRejected(target, list.reason, { status: list.status, ...(list.code ? { code: list.code } : {}) });
		return null;
	}
	const row = list.rowsById.get(target.sessionId);
	if (!row) {
		// 列表截断时窗口外目标不可见：单条探测仅用于识别 child（readOnly），其余（含 200 非 readOnly）
		// 一律按 unknown 硬拒，绝不 POST（Phase 1 保守口径，不翻页）。
		const reason = await classifyMissingSession(endpoint, target.sessionId, { fetchImpl, timeoutMs });
		recordRejected(target, reason, list.truncated ? { truncated: true } : {});
		return null;
	}
	if (row.readOnly === true) {
		recordRejected(target, "child-session");
		return null;
	}
	if (row.inactive === true) {
		recordRejected(target, "inactive");
		return null;
	}
	const handedOff = typeof row.handedOffTo === "string" ? row.handedOffTo.trim() : typeof row.lineage?.handedOffTo === "string" ? row.lineage.handedOffTo.trim() : "";
	if (handedOff) {
		recordRejected(target, "handed-off");
		return null;
	}
	if (row.live === true) {
		// 已 live：不重复 POST（成功/已 live 后停）。
		recordRejected(target, "already-live");
		return null;
	}
	// hub 行 cwd 为真源：必须与 taskboard DB cwd 一致（否则硬拒 cwd_mismatch），
	// 白名单校验与 POST body 都使用 hub 行 cwd。
	const hubCwd = typeof row.cwd === "string" ? row.cwd.trim() : "";
	if (!hubCwd || hubCwd !== target.cwd) {
		recordRejected(target, "cwd_mismatch", { hubCwd: hubCwd || null });
		return null;
	}
	if (!allowed(hubCwd)) {
		recordRejected(target, "cwd_not_allowed");
		return null;
	}
	if (!fs.existsSync(hubCwd)) {
		recordRejected(target, "cwd_missing");
		return null;
	}
	return { hubCwd };
}

/** 段 3：POST /v1/sessions resume（只传 {id, cwd}）并落账 resumed / deferred / failed。 */
async function postWakeResume({ candidate, hubCwd, summary, insertEvent, recordRejected, fetchImpl, timeoutMs }) {
	const { target, endpoint, refsHash, failures } = candidate;
	summary.attempted += 1;
	let res;
	try {
		// resume：只传 {id, cwd}，不传 boot、不注 prompt；cwd 用 hub 行真源。
		res = await hubFetchJson(endpoint, {
			method: "POST",
			apiPath: "/v1/sessions",
			body: { id: target.sessionId, cwd: hubCwd },
			timeoutMs,
			fetchImpl,
		});
	} catch (error) {
		summary.failed += 1;
		insertEvent({
			board: target.board,
			taskId: target.taskId,
			event: WAKE_EVENT_FAILED,
			detail: {
				sessionId: target.sessionId,
				cwd: target.cwd,
				reason: "hub-unreachable",
				message: String(error?.message ?? error).slice(0, 200),
				attempts: failures.length + 1,
			},
		});
		return;
	}
	const { code, message } = hubErrorOf(res.body, res.status);
	if (res.ok) {
		summary.resumed += 1;
		insertEvent({
			board: target.board,
			taskId: target.taskId,
			event: WAKE_EVENT_RESUMED,
			detail: {
				sessionId: target.sessionId,
				cwd: hubCwd,
				status: res.status,
				boot: res.body?.boot === true,
				attempts: failures.length + 1,
				refsHash,
			},
		});
	} else if (res.status === 429 || res.status === 409) {
		if (code === "read_only_session") {
			recordRejected(target, "child-session", { status: 409 });
			return;
		}
		const retryAfterMs = retryAfterOf(res.body);
		summary.deferred += 1;
		insertEvent({
			board: target.board,
			taskId: target.taskId,
			event: WAKE_EVENT_DEFERRED,
			detail: {
				sessionId: target.sessionId,
				cwd: target.cwd,
				status: res.status,
				code,
				message: message.slice(0, 200),
				...(retryAfterMs > 0 ? { retryAfterMs } : {}),
				attempts: failures.length + 1,
			},
		});
	} else {
		summary.failed += 1;
		insertEvent({
			board: target.board,
			taskId: target.taskId,
			event: WAKE_EVENT_FAILED,
			detail: {
				sessionId: target.sessionId,
				cwd: target.cwd,
				status: res.status,
				code,
				message: message.slice(0, 200),
				attempts: failures.length + 1,
			},
		});
	}
}

/**
 * Q3 离线唤醒一拍。未 opt-in 直接返回（0 网络调用）。返回汇总，供 pump 结果/测试断言。
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {{env?: NodeJS.ProcessEnv, now?: number}} clock
 * @param {{allowed?: (cwd: string) => boolean, spawnsThisHour?: number, spawnLimit?: number,
 *   fetchImpl?: Function, timeoutMs?: number}} [opts]
 */
export async function wakeOffline(db, { env = process.env, now = Date.now() } = {}, opts = {}) {
	const summary = { enabled: wakeOfflineEnabled(env), candidates: 0, attempted: 0, resumed: 0, deferred: 0, failed: 0, rejected: 0, skipped: 0 };
	if (!summary.enabled) return summary;
	const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : fetch;
	const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.floor(opts.timeoutMs) : DEFAULT_WAKE_TIMEOUT_MS;
	const cooldownMs = envPositiveInt(env, "PI_TASKBOARD_WAKE_COOLDOWN_MS", DEFAULT_WAKE_COOLDOWN_MS);
	const backoffDefaultMs = envPositiveInt(env, "PI_TASKBOARD_WAKE_BACKOFF_MS", DEFAULT_WAKE_BACKOFF_MS);
	const maxAttempts = envPositiveInt(env, "PI_TASKBOARD_WAKE_MAX_ATTEMPTS", DEFAULT_WAKE_MAX_ATTEMPTS);
	const maxPerHour = envPositiveInt(env, "PI_TASKBOARD_WAKE_MAX_PER_HOUR", DEFAULT_WAKE_MAX_PER_HOUR);
	const maxStaleResumes = envPositiveInt(env, "PI_TASKBOARD_WAKE_MAX_STALE_RESUMES", DEFAULT_WAKE_MAX_STALE_RESUMES);
	const spawnLimit = Number.isFinite(opts.spawnLimit) ? Math.max(0, Math.floor(opts.spawnLimit)) : 0;
	const spawnsThisHour = Number.isFinite(opts.spawnsThisHour) ? Math.max(0, Math.floor(opts.spawnsThisHour)) : 0;
	const allowed = typeof opts.allowed === "function" ? opts.allowed : () => true;

	const events = loadWakeEvents(db);
	const { insertEvent, recordRejected } = createWakeRecorder({ db, now, events, summary });

	let endpoint = null;
	let endpointResolved = false;
	let hubList = null;
	const ensureEndpoint = () => {
		if (!endpointResolved) {
			endpoint = resolveWakeEndpoint(env);
			endpointResolved = true;
		}
		return endpoint;
	};
	const ensureHubList = async () => {
		if (hubList) return hubList;
		const res = await hubFetchJson(endpoint, { method: "GET", apiPath: "/v1/sessions?limit=1000", timeoutMs, fetchImpl }).catch((error) => ({
			ok: false,
			status: 0,
			body: null,
			rawText: String(error?.message ?? error),
		}));
		if (!res.ok) {
			const err = hubErrorOf(res.body, res.status);
			hubList = { ok: false, status: res.status, reason: res.status === 403 && err.code === "session_token_forbidden" ? "token-forbidden" : "preflight-failed", code: err.code };
			return hubList;
		}
		const rowsById = new Map();
		const sessions = Array.isArray(res.body?.sessions) ? res.body.sessions : [];
		for (const row of sessions) {
			if (row && typeof row.id === "string" && row.id) rowsById.set(row.id, row);
		}
		// Phase 1 口径（简化保守）：不翻页；`truncated:true` 仅用于标记「窗口外目标」的审计与硬拒依据。
		const truncated = res.body?.truncated === true;
		hubList = { ok: true, rowsById, truncated };
		return hubList;
	};

	for (const target of managedSessionTargets(db)) {
		const candidate = collectWakeCandidate({
			target,
			env,
			now,
			allowed,
			events,
			ensureEndpoint,
			recordRejected,
			summary,
			cooldownMs,
			backoffDefaultMs,
			maxAttempts,
			maxStaleResumes,
			maxPerHour,
			spawnLimit,
			spawnsThisHour,
		});
		if (!candidate) continue;
		const preflight = await preflightWakeCandidate({
			candidate,
			ensureHubList,
			classifyMissingSession,
			recordRejected,
			allowed,
			fetchImpl,
			timeoutMs,
		});
		if (!preflight) continue;
		await postWakeResume({
			candidate,
			hubCwd: preflight.hubCwd,
			summary,
			insertEvent,
			recordRejected,
			fetchImpl,
			timeoutMs,
		});
	}
	return summary;
}
