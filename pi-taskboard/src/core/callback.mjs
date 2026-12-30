// core/callback.mjs —— 任务状态变更的回调（webhook）旁路：写事务内落不可变 outbox 正文与快照，
// 事务提交后只唤醒短生命周期的投递 worker；网络超时/重试/退避/子进程都不占用写调用返回路径。
// 契约见 docs/CALLBACK.md。配置入口只有 env：PI_TASKBOARD_CALLBACKS（JSON）或 PI_TASKBOARD_CALLBACK_URL。
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

import { withTx } from "../db.mjs";
import { appendEvent, iso } from "./state.mjs";

export const CALLBACK_SCHEMA = "taskboard.callback.v1";
export const CALLBACK_ENV = "PI_TASKBOARD_CALLBACKS";
export const CALLBACK_URL_ENV = "PI_TASKBOARD_CALLBACK_URL";
export const CALLBACK_SECRET_ENV = "PI_TASKBOARD_CALLBACK_SECRET";
export const CALLBACK_TOKEN_ENV = "PI_TASKBOARD_CALLBACK_TOKEN";
export const CALLBACK_TIMEOUT_ENV = "PI_TASKBOARD_CALLBACK_TIMEOUT_MS";
export const CALLBACK_MAX_ATTEMPTS_ENV = "PI_TASKBOARD_CALLBACK_MAX_ATTEMPTS";
export const CALLBACK_RETRY_BACKOFF_ENV = "PI_TASKBOARD_CALLBACK_RETRY_BACKOFF_MS";
export const CALLBACK_WAKE_ENV = "PI_TASKBOARD_CALLBACK_WAKE";
export const DEFAULT_CALLBACK_TIMEOUT_MS = 5000;
export const DEFAULT_CALLBACK_MAX_ATTEMPTS = 2;
export const DEFAULT_CALLBACK_RETRY_BACKOFF_MS = 100;
export const MAX_CALLBACK_ATTEMPTS = 10;
export const MAX_CALLBACK_TIMEOUT_MS = 60_000;
export const MAX_CALLBACK_RETRY_BACKOFF_MS = 10_000;
const MAX_RESPONSE_SNIPPET = 200;
const WORKER_LEASE_PAD_MS = 10_000;

/** 写盘 event 名 → 回调契约事件名；不在表里的 event（update、rotate、dep、notify.*、callback.* 等）不触发回调。 */
export const CALLBACK_EVENT_MAP = {
	create: "task.created",
	claim: "task.claimed",
	progress: "task.progressed",
	checkpoints: "task.progressed",
	note: "task.progressed",
	done: "task.done",
	failed: "task.failed",
	blocked: "task.blocked",
	release: "task.released",
	unblock: "task.reopened",
	retry: "task.reopened",
	cancelled: "task.cancelled",
	"lease.reaped": "task.released",
	"lease.reaped.blocked": "task.blocked",
	"reservation.expired": "task.released",
	"dispatch.spawned": "task.claimed",
	"dispatch.reservation_expired": "task.released",
	"member.reserved": "task.member.reserved",
	"member.claim": "task.member.claimed",
	"member.progress": "task.member.progressed",
	"member.checkpoints": "task.member.progressed",
	"member.note": "task.member.progressed",
	"member.done": "task.member.done",
	"member.failed": "task.member.failed",
	"member.blocked": "task.member.blocked",
	"member.release": "task.member.released",
	"member.reaped": "task.member.released",
	"member.reaped.blocked": "task.member.blocked",
	"member.reservation.expired": "task.member.released",
	"member.cancelled": "task.member.released",
};

export function mapCallbackEvent(rawEvent) {
	return CALLBACK_EVENT_MAP[String(rawEvent ?? "")] ?? null;
}

/** HMAC-SHA256 签名：`sha256=<hex>`，签名串是 `${timestamp}.${body}`（与常见 webhook 口径一致）。 */
export function signPayload(secret, timestamp, body) {
	return crypto.createHmac("sha256", String(secret)).update(`${timestamp}.${body}`).digest("hex");
}

function intEnv(env, name, fallback, min, max) {
	const raw = env?.[name];
	if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
	const n = Number(raw);
	if (!Number.isFinite(n)) return fallback;
	const v = Math.floor(n);
	return Math.max(min, Math.min(max, v));
}

function normalizeEvents(raw) {
	if (raw === undefined || raw === null || raw === "") return { events: ["*"] };
	const list = Array.isArray(raw) ? raw : String(raw).split(",");
	const events = list.map((e) => String(e ?? "").trim()).filter(Boolean);
	if (events.length === 0) return { events: ["*"] };
	return { events };
}

function normalizeTarget(raw, env, index) {
	const errors = [];
	const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
	const url = String(src.url ?? "").trim();
	if (!/^https?:\/\/\S+$/i.test(url)) errors.push(`target[${index}] url must be http(s) URL`);
	const eventsParsed = normalizeEvents(src.events);
	const board = src.board === undefined || src.board === null || String(src.board).trim() === "" ? null : String(src.board).trim();
	const id = src.id === undefined || src.id === null || String(src.id).trim() === "" ? null : String(src.id).trim();
	const secret = src.secret === undefined || src.secret === null || String(src.secret) === "" ? null : String(src.secret);
	const token = src.token === undefined || src.token === null || String(src.token) === "" ? null : String(src.token);
	const timeoutRaw = Number(src.timeoutMs ?? env?.[CALLBACK_TIMEOUT_ENV]);
	const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.min(MAX_CALLBACK_TIMEOUT_MS, Math.floor(timeoutRaw)) : DEFAULT_CALLBACK_TIMEOUT_MS;
	const attemptsRaw = Number(src.maxAttempts ?? env?.[CALLBACK_MAX_ATTEMPTS_ENV]);
	const maxAttempts =
		Number.isFinite(attemptsRaw) && attemptsRaw >= 1
			? Math.min(MAX_CALLBACK_ATTEMPTS, Math.floor(attemptsRaw))
			: DEFAULT_CALLBACK_MAX_ATTEMPTS;
	const backoffRaw = Number(src.retryBackoffMs ?? env?.[CALLBACK_RETRY_BACKOFF_ENV]);
	const retryBackoffMs =
		Number.isFinite(backoffRaw) && backoffRaw >= 0
			? Math.min(MAX_CALLBACK_RETRY_BACKOFF_MS, Math.floor(backoffRaw))
			: DEFAULT_CALLBACK_RETRY_BACKOFF_MS;
	const target = { id, url, events: eventsParsed.events, board, secret, token, timeoutMs, maxAttempts, retryBackoffMs };
	return { target, errors };
}

/**
 * 解析回调配置：优先 `PI_TASKBOARD_CALLBACKS`（JSON 数组或对象；裸 URL 字符串也接受），否则 `PI_TASKBOARD_CALLBACK_URL` 单目标。
 * 非法配置不抛异常：返回 `{targets, errors}`，由调用方按旁路失败审计（不阻断 taskboard 写路径）。
 */
export function parseCallbacks(env = process.env) {
	const errors = [];
	const raw = env?.[CALLBACK_ENV];
	if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
		const text = String(raw).trim();
		let parsed;
		if (/^https?:\/\//i.test(text)) {
			parsed = [{ url: text }];
		} else {
			try {
				parsed = JSON.parse(text);
			} catch (error) {
				return { targets: [], errors: [`${CALLBACK_ENV} is not valid JSON: ${String(error?.message ?? error)}`] };
			}
		}
		const list = Array.isArray(parsed) ? parsed : [parsed];
		const targets = [];
		for (let i = 0; i < list.length; i += 1) {
			const { target, errors: errs } = normalizeTarget(list[i], env, i);
			for (const e of errs) errors.push(e);
			targets.push(target);
		}
		return { targets, errors };
	}
	const url = String(env?.[CALLBACK_URL_ENV] ?? "").trim();
	if (!url) return { targets: [], errors: [] };
	const { target, errors: errs } = normalizeTarget(
		{
			url,
			secret: env?.[CALLBACK_SECRET_ENV],
			token: env?.[CALLBACK_TOKEN_ENV],
			timeoutMs: env?.[CALLBACK_TIMEOUT_ENV],
			maxAttempts: env?.[CALLBACK_MAX_ATTEMPTS_ENV],
			retryBackoffMs: env?.[CALLBACK_RETRY_BACKOFF_ENV],
		},
		env,
		0,
	);
	for (const e of errs) errors.push(e);
	return { targets: [target], errors };
}

/** 是否配置了回调入口（空/未设置 ⇒ 写路径零额外查询/零 outbox 写入/零审计事件）。 */
export function hasCallbacks(env = process.env) {
	return Boolean(String(env?.[CALLBACK_ENV] ?? "").trim() || String(env?.[CALLBACK_URL_ENV] ?? "").trim());
}

export function lastEventId(db) {
	try {
		return Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get()?.id ?? 0);
	} catch {
		return 0;
	}
}

function snapshotTask(row) {
	return {
		id: row.id,
		board: row.board,
		cwd: row.cwd,
		title: row.title,
		state: row.state,
		role: row.role,
		level: row.level,
		priority: Number(row.priority ?? 0),
		attempt: Number(row.attempt ?? 0),
		version: Number(row.version ?? 0),
		progress: Number(row.progress ?? 0),
		archived: Boolean(row.archived_at),
		created_by: row.created_by ?? null,
		created_at: row.created_at ?? null,
		updated_at: row.updated_at ?? null,
		finished_at: row.finished_at ?? null,
		result_summary: row.result_summary ?? null,
		last_error: row.last_error ?? null,
		needs: row.needs ?? null,
	};
}

function parseDetail(raw) {
	if (raw === undefined || raw === null) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

/**
 * 投递幂等键：只由不可变事件身份（event id + 写盘事件名 + 任务 attempt 代数）生成；
 * 不读取之后可能被其他连接改写的 tasks.version。同一事件的每次重试/重启投递恒定不变。
 */
export function deliveryIdFor({ taskId, rawEvent, attempt, eventId }) {
	return `tb:${taskId ?? "none"}:${rawEvent}:${attempt ?? 0}:e${eventId}`;
}

function sleepSync(ms) {
	if (!(ms > 0)) return;
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(ms, MAX_CALLBACK_RETRY_BACKOFF_MS));
	} catch {
		/* ignore */
	}
}

const HTTP_CLIENT_SOURCE = `
(async () => {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const req = JSON.parse(raw);
  let out;
  try {
    const res = await fetch(req.url, {
      method: "POST",
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(req.timeoutMs),
    });
    let text = "";
    try { text = await res.text(); } catch {}
    out = { ok: res.status >= 200 && res.status < 300, status: res.status, body: text.slice(0, ${MAX_RESPONSE_SNIPPET}) };
  } catch (error) {
    const name = error?.name;
    out = { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : String(error?.message ?? error) };
  }
  process.stdout.write(JSON.stringify(out));
})();
`;

function sendHttp({ url, headers, body, timeoutMs, env, spawnFn }) {
	const payload = JSON.stringify({ url, headers, body, timeoutMs });
	const spawn = spawnFn ?? spawnSync;
	let r;
	try {
		r = spawn(process.execPath, ["--input-type=module", "-e", HTTP_CLIENT_SOURCE], {
			input: payload,
			encoding: "utf8",
			env,
			timeout: timeoutMs + 1000,
			killSignal: "SIGTERM",
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch (error) {
		return { ok: false, reason: "network", retryable: true, message: String(error?.message ?? error) };
	}
	if (r?.error?.code === "ETIMEDOUT" || r?.signal === "SIGTERM") {
		return { ok: false, reason: "timeout", retryable: true, message: "callback request timed out" };
	}
	if (r?.error) {
		return { ok: false, reason: "network", retryable: true, message: String(r.error.message ?? r.error) };
	}
	let parsed = null;
	try {
		parsed = JSON.parse(String(r.stdout ?? "").trim() || "null");
	} catch {
		/* fallthrough */
	}
	if (!parsed || typeof parsed !== "object") {
		const stderr = String(r.stderr ?? "").trim().split("\n")[0]?.slice(0, MAX_RESPONSE_SNIPPET) ?? "";
		return { ok: false, reason: "transport", retryable: true, message: stderr || `callback transport exited ${r.status ?? "error"}` };
	}
	if (parsed.ok) return { ok: true, status: parsed.status ?? 200 };
	if (parsed.status !== undefined) {
		const status = Number(parsed.status);
		const retryable = status === 408 || status === 429 || status >= 500;
		return { ok: false, reason: "http-status", status, retryable, message: `callback endpoint returned ${status}` };
	}
	if (parsed.error === "timeout") return { ok: false, reason: "timeout", retryable: true, message: "callback request timed out" };
	return { ok: false, reason: "network", retryable: true, message: String(parsed.error ?? "callback request failed") };
}

function auditInTx(db, { now, row, event, detail }) {
	appendEvent(db, {
		now,
		board: row.board ?? null,
		taskId: row.task_id ?? null,
		attempt: row.attempt ?? null,
		event,
		actor: "taskboard",
		detail,
	});
}

/**
 * 写事务内调用：为 `afterId` 之后新增的契约 event 落不可变 outbox（正文、任务快照、目标与上限）。
 * 事务回滚会连同 outbox 一起回滚；未配置回调返回 0（零额外写入）。
 */
export function enqueueCallbackEventsInTx(db, { env = process.env, now = Date.now(), afterId = 0 } = {}) {
	if (!hasCallbacks(env)) return 0;
	let config;
	try {
		config = parseCallbacks(env);
	} catch (error) {
		config = { targets: [], errors: [`callback config parse failed: ${String(error?.message ?? error)}`] };
	}
	if (config.targets.length === 0 && config.errors.length === 0) return 0;
	const rows = db.prepare("SELECT * FROM events WHERE id > ? ORDER BY id ASC").all(afterId);
	let enqueued = 0;
	const insert = db.prepare(
		`INSERT OR IGNORE INTO callback_outbox(
			delivery_id, event_id, board, task_id, attempt, raw_event, callback_event,
			target_index, target_id, target_label, target_url, timeout_ms, max_attempts, retry_backoff_ms,
			body, state, attempt_count, next_attempt_at, created_at, updated_at
		) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,?,?,?)`,
	);
	for (const row of rows) {
		const callbackEvent = mapCallbackEvent(row.event);
		if (!callbackEvent) continue;
		const taskRow = row.task_id ? db.prepare("SELECT * FROM tasks WHERE id = ?").get(row.task_id) : null;
		const board = row.board ?? taskRow?.board ?? null;
		const deliveryId = deliveryIdFor({
			taskId: row.task_id,
			rawEvent: row.event,
			attempt: row.attempt,
			eventId: row.id,
		});
		const body = JSON.stringify({
			schema: CALLBACK_SCHEMA,
			id: deliveryId,
			event: callbackEvent,
			rawEvent: row.event,
			emittedAt: row.ts,
			board,
			task: taskRow ? snapshotTask(taskRow) : null,
			actor: row.actor ?? null,
			...(row.member_id ? { memberId: row.member_id } : {}),
			detail: parseDetail(row.detail),
		});
		if (config.errors.length > 0) {
			auditInTx(db, {
				now,
				row,
				event: "callback.failed",
				detail: { id: deliveryId, event: callbackEvent, attempts: 0, reason: "invalid-config", message: config.errors.join("; ") },
			});
		}
		const matched = config.targets
			.map((target, index) => ({ target, index }))
			.filter(({ target }) => (!target.board || target.board === board) && (target.events.includes("*") || target.events.includes(callbackEvent)));
		for (const { target, index } of matched) {
			const result = insert.run(
				deliveryId,
				row.id,
				board,
				row.task_id ?? null,
				row.attempt ?? null,
				row.event,
				callbackEvent,
				index,
				target.id,
				target.id ?? target.url,
				target.url,
				target.timeoutMs,
				target.maxAttempts,
				target.retryBackoffMs,
				body,
				Number(now),
				iso(now),
				iso(now),
			);
			enqueued += Number(result?.changes ?? 0);
		}
	}
	return enqueued;
}

function parseStoredError(raw) {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

function claimNextOutboxRow(db, { now, timeoutMs = 0 }) {
	return withTx(db, () => {
		const row = db
			.prepare(
				`SELECT * FROM callback_outbox
				 WHERE (state = 'pending' AND next_attempt_at <= ?)
				    OR (state = 'sending' AND lease_until IS NOT NULL AND lease_until <= ?)
				 ORDER BY id ASC LIMIT 1`,
			)
			.get(now, now);
		if (!row) return { ok: true, row: null, terminal: false };
		if (Number(row.attempt_count) >= Number(row.max_attempts)) {
			const last = parseStoredError(row.last_error);
			db.prepare("UPDATE callback_outbox SET state = 'failed', lease_until = NULL, updated_at = ? WHERE id = ?").run(iso(now), row.id);
			auditInTx(db, {
				now,
				row,
				event: "callback.failed",
				detail: {
					id: row.delivery_id,
					event: row.callback_event,
					target: row.target_id ?? row.target_label ?? row.target_url,
					attempts: Number(row.attempt_count),
					reason: last?.reason ?? "unknown",
					...(last?.status !== undefined ? { status: last.status } : {}),
					message: last?.message ?? "callback attempts exhausted",
				},
			});
			return { ok: true, row: null, terminal: true };
		}
		const attempt = Number(row.attempt_count) + 1;
		const leaseUntil = Number(now) + Math.max(Math.floor(timeoutMs), Number(row.timeout_ms ?? 0)) + WORKER_LEASE_PAD_MS;
		db.prepare("UPDATE callback_outbox SET state = 'sending', attempt_count = ?, lease_until = ?, updated_at = ? WHERE id = ?").run(
			attempt,
			leaseUntil,
			iso(now),
			row.id,
		);
		return { ok: true, row: { ...row, state: "sending", attempt_count: attempt, lease_until: leaseUntil }, terminal: false };
	});
}

function resolveTargetConfig(env, row) {
	try {
		const config = parseCallbacks(env);
		const atIndex = config.targets[row.target_index];
		if (atIndex && atIndex.url === row.target_url && (row.target_id === null || atIndex.id === row.target_id)) return atIndex;
		return (
			config.targets.find((t) => (row.target_id && t.id === row.target_id) || t.url === row.target_url) ?? null
		);
	} catch {
		return null;
	}
}

function deliverOutboxRow(db, { row, env, spawnFn }) {
	const target = resolveTargetConfig(env, row);
	if (!target) {
		return { ok: false, reason: "config-missing", retryable: false, message: "callback target is no longer configured" };
	}
	const timestamp = String(Date.now());
	const headers = {
		"content-type": "application/json",
		"user-agent": "taskboard-callback/1",
		"x-taskboard-event": row.callback_event,
		"x-taskboard-delivery": row.delivery_id,
		"x-taskboard-timestamp": timestamp,
	};
	if (target.token) headers["x-taskboard-token"] = target.token;
	if (target.secret) headers["x-taskboard-signature"] = `sha256=${signPayload(target.secret, timestamp, row.body)}`;
	return sendHttp({
		url: row.target_url,
		headers,
		body: row.body,
		timeoutMs: Number(row.timeout_ms),
		env,
		spawnFn,
	});
}

function finalizeAttempt(db, { row, outcome, now }) {
	withTx(db, () => {
		const current = db.prepare("SELECT * FROM callback_outbox WHERE id = ?").get(row.id);
		if (!current || current.state !== "sending" || Number(current.attempt_count) !== Number(row.attempt_count)) return { ok: true };
		const targetLabel = row.target_id ?? row.target_label ?? row.target_url;
		const base = { id: row.delivery_id, event: row.callback_event, target: targetLabel };
		if (outcome.ok) {
			db.prepare("UPDATE callback_outbox SET state = 'sent', lease_until = NULL, last_error = NULL, updated_at = ? WHERE id = ?").run(
				iso(now),
				row.id,
			);
			auditInTx(db, {
				now,
				row,
				event: "callback.sent",
				detail: { ...base, attempts: Number(row.attempt_count), status: outcome.status },
			});
			return { ok: true };
		}
		const detail = {
			...base,
			reason: outcome.reason,
			...(outcome.status !== undefined ? { status: outcome.status } : {}),
			message: outcome.message,
		};
		const canRetry = outcome.retryable && Number(row.attempt_count) < Number(row.max_attempts);
		const stored = JSON.stringify({
			reason: outcome.reason,
			...(outcome.status !== undefined ? { status: outcome.status } : {}),
			message: outcome.message,
		});
		if (canRetry) {
			const nextAttemptAt = Number(now) + Math.max(0, Number(row.retry_backoff_ms ?? 0));
			db.prepare(
				"UPDATE callback_outbox SET state = 'pending', next_attempt_at = ?, lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?",
			).run(nextAttemptAt, stored, iso(now), row.id);
			auditInTx(db, {
				now,
				row,
				event: "callback.retry",
				detail: { ...detail, attempt: Number(row.attempt_count) },
			});
			return { ok: true };
		}
		db.prepare("UPDATE callback_outbox SET state = 'failed', lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?").run(
			stored,
			iso(now),
			row.id,
		);
		auditInTx(db, {
			now,
			row,
			event: "callback.failed",
			detail: { ...detail, attempts: Number(row.attempt_count) },
		});
		return { ok: true };
	});
}

function nextOutboxWakeAt(db, now) {
	try {
		const row = db
			.prepare(
				`SELECT MIN(CASE WHEN state = 'pending' THEN next_attempt_at ELSE lease_until END) AS at
				 FROM callback_outbox
				 WHERE state = 'pending' OR (state = 'sending' AND lease_until IS NOT NULL)
				 LIMIT 1`,
			)
			.get();
		const at = row?.at;
		return at === undefined || at === null ? null : Number(at);
	} catch {
		return null;
	}
}

/**
 * 有界抢占的 outbox 投递循环（同步实现，通常由脱离的短生命周期 worker 进程调用；测试可注入假 spawnFn）。
 * `wait:true` 会在有退避等待的待投递记录时等待到下个到期点，直到队列清空或被终结；单目标超时/总尝试/退避均有上限。
 */
export function drainCallbackOutbox(db, { env = process.env, now, spawnFn, wait = false, maxIterations = 2000 } = {}) {
	const fixedNow = typeof now === "number" && Number.isFinite(now);
	const clock = typeof now === "function" ? () => Number(now()) : fixedNow ? () => Number(now) : () => Date.now();
	let processed = 0;
	let finalized = 0;
	for (let i = 0; i < maxIterations; i += 1) {
		const claim = claimNextOutboxRow(db, { now: clock() });
		if (!claim.row) {
			if (claim.terminal) {
				finalized += 1;
				continue;
			}
			if (!wait || fixedNow) break;
			const nextAt = nextOutboxWakeAt(db);
			if (nextAt === null) break;
			const untilDue = nextAt - Date.now();
			if (untilDue > MAX_CALLBACK_RETRY_BACKOFF_MS + 1000) break;
			const delay = Math.min(Math.max(0, untilDue), MAX_CALLBACK_RETRY_BACKOFF_MS);
			if (delay > 0) sleepSync(delay);
			continue;
		}
		processed += 1;
		let outcome;
		try {
			outcome = deliverOutboxRow(db, { row: claim.row, env, spawnFn });
		} catch (error) {
			outcome = { ok: false, reason: "internal-error", retryable: true, message: String(error?.message ?? error) };
		}
		try {
			finalizeAttempt(db, { row: claim.row, outcome, now: clock() });
		} catch {
			/* 审计/回写失败也按旁路处理：记录留在 sending，租约到期后可被恢复 worker 抢占 */
		}
	}
	return { processed, finalized };
}

function databaseFilePath(db) {
	try {
		const row = db.prepare("PRAGMA database_list").all().find((r) => r.name === "main");
		return row?.file ? String(row.file) : null;
	} catch {
		return null;
	}
}

function spawnDetachedWorker(dbPath, env) {
	const dbUrl = new URL("../db.mjs", import.meta.url).href;
	const cbUrl = new URL("./callback.mjs", import.meta.url).href;
	const source = `
import { openDb } from ${JSON.stringify(dbUrl)};
import { drainCallbackOutbox } from ${JSON.stringify(cbUrl)};
const db = openDb({ dbPath: ${JSON.stringify(dbPath)} });
try { drainCallbackOutbox(db, { env: process.env, wait: true }); } catch {}
try { db.close(); } catch {}
`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
		detached: true,
		stdio: "ignore",
		env: { ...env, PI_TASKBOARD_CALLBACK_WORKER: "1" },
	});
	child.on("error", () => {});
	child.unref();
}

/**
 * 写事务提交后的短时限唤醒：只检查是否有待投递并 spawn 一个脱离的短生命周期 worker（不等待网络）。
 * 未配置回调或关闭唤醒（PI_TASKBOARD_CALLBACK_WAKE=0，测试/调用方自行 drain）时零动作。
 */
export function wakeCallbackWorker(db, { env = process.env, now = Date.now() } = {}) {
	try {
		if (!hasCallbacks(env)) return { woken: false };
		if (String(env?.[CALLBACK_WAKE_ENV] ?? "").trim() === "0") return { woken: false };
		const pending = db
			.prepare("SELECT COUNT(*) AS c FROM callback_outbox WHERE state = 'pending' OR (state = 'sending' AND lease_until IS NOT NULL AND lease_until <= ?)")
			.get(now);
		if (!Number(pending?.c ?? 0)) return { woken: false };
		const active = db.prepare("SELECT 1 FROM callback_outbox WHERE state = 'sending' AND lease_until > ? LIMIT 1").get(now);
		if (active) return { woken: false };
		const file = databaseFilePath(db);
		if (!file) return { woken: false };
		spawnDetachedWorker(file, env);
		return { woken: true };
	} catch {
		return { woken: false };
	}
}

/** 兼容旧导出：已有 outbox 记录的旧调用方改为触发一次投递（不再按 afterId 读取可变 tasks）。 */
export function dispatchEventsSince(db, { env = process.env, now, spawnFn } = {}) {
	try {
		const result = drainCallbackOutbox(db, { env, now, spawnFn, wait: false });
		return { dispatched: result.processed };
	} catch {
		return { dispatched: 0 };
	}
}

export function dispatchCreateEvent(db, { env = process.env, now, spawnFn } = {}) {
	try {
		const result = drainCallbackOutbox(db, { env, now, spawnFn, wait: false });
		return { dispatched: result.processed };
	} catch {
		return { dispatched: 0 };
	}
}
