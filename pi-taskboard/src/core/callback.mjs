// core/callback.mjs —— 任务状态变更的回调（webhook）旁路：事务提交后按新增 event 投递，失败只审计不阻断主流程。
// 契约见 docs/CALLBACK.md。配置入口只有 env（不新增 SQLite schema/列）：PI_TASKBOARD_CALLBACKS（JSON）或
// PI_TASKBOARD_CALLBACK_URL（单目标快捷方式）。投递是同步可丢旁路：单次 HTTP 超时 + 有界重试 + 同一 delivery id
// 供接收方幂等去重；不实现任何第三方集成。
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

import { withTx } from "../db.mjs";
import { appendEvent } from "./state.mjs";

export const CALLBACK_SCHEMA = "taskboard.callback.v1";
export const CALLBACK_ENV = "PI_TASKBOARD_CALLBACKS";
export const CALLBACK_URL_ENV = "PI_TASKBOARD_CALLBACK_URL";
export const CALLBACK_SECRET_ENV = "PI_TASKBOARD_CALLBACK_SECRET";
export const CALLBACK_TOKEN_ENV = "PI_TASKBOARD_CALLBACK_TOKEN";
export const CALLBACK_TIMEOUT_ENV = "PI_TASKBOARD_CALLBACK_TIMEOUT_MS";
export const CALLBACK_MAX_ATTEMPTS_ENV = "PI_TASKBOARD_CALLBACK_MAX_ATTEMPTS";
export const CALLBACK_RETRY_BACKOFF_ENV = "PI_TASKBOARD_CALLBACK_RETRY_BACKOFF_MS";
export const DEFAULT_CALLBACK_TIMEOUT_MS = 5000;
export const DEFAULT_CALLBACK_MAX_ATTEMPTS = 2;
export const DEFAULT_CALLBACK_RETRY_BACKOFF_MS = 100;
export const MAX_CALLBACK_ATTEMPTS = 10;
export const MAX_CALLBACK_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_SNIPPET = 200;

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
	const retryBackoffMs = Number.isFinite(backoffRaw) && backoffRaw >= 0 ? Math.min(10_000, Math.floor(backoffRaw)) : DEFAULT_CALLBACK_RETRY_BACKOFF_MS;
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

/** 是否配置了回调入口（空/未设置 ⇒ 写路径零额外开销、零审计事件）。 */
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

/** 投递幂等键：同一写盘事件/重试恒定不变；重复事件不会产生新 event 行 ⇒ 不会重复投递。 */
export function deliveryIdFor({ taskId, rawEvent, attempt, version, eventId }) {
	return `tb:${taskId ?? "none"}:${rawEvent}:${attempt ?? 0}:v${version ?? 0}:e${eventId}`;
}

function sleepSync(ms) {
	if (!(ms > 0)) return;
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(ms, 10_000));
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

function audit(db, { now, row, event, detail }) {
	try {
		withTx(db, () => {
			appendEvent(db, {
				now,
				board: row.board ?? null,
				taskId: row.task_id ?? null,
				attempt: row.attempt ?? null,
				event,
				actor: "taskboard",
				detail,
			});
			return { ok: true };
		});
	} catch {
		/* 审计失败也不能反过来影响主流程 */
	}
}

function deliverTarget(db, { env, row, target, callbackEvent, deliveryId, body, now, spawnFn }) {
	let last = null;
	for (let attempt = 1; attempt <= target.maxAttempts; attempt += 1) {
		const timestamp = String(Date.now());
		const headers = {
			"content-type": "application/json",
			"user-agent": "taskboard-callback/1",
			"x-taskboard-event": callbackEvent,
			"x-taskboard-delivery": deliveryId,
			"x-taskboard-timestamp": timestamp,
		};
		if (target.token) headers["x-taskboard-token"] = target.token;
		if (target.secret) headers["x-taskboard-signature"] = `sha256=${signPayload(target.secret, timestamp, body)}`;
		const outcome = sendHttp({ url: target.url, headers, body, timeoutMs: target.timeoutMs, env, spawnFn });
		const targetLabel = target.id ?? target.url;
		if (outcome.ok) {
			audit(db, {
				now,
				row,
				event: "callback.sent",
				detail: { id: deliveryId, event: callbackEvent, target: targetLabel, attempts: attempt, status: outcome.status },
			});
			return { ok: true, attempts: attempt };
		}
		last = { ...outcome, attempts: attempt };
		if (attempt < target.maxAttempts && outcome.retryable) {
			audit(db, {
				now,
				row,
				event: "callback.retry",
				detail: {
					id: deliveryId,
					event: callbackEvent,
					target: targetLabel,
					attempt,
					reason: outcome.reason,
					...(outcome.status !== undefined ? { status: outcome.status } : {}),
					message: outcome.message,
				},
			});
			sleepSync(target.retryBackoffMs);
			continue;
		}
		break;
	}
	audit(db, {
		now,
		row,
		event: "callback.failed",
		detail: {
			id: deliveryId,
			event: callbackEvent,
			target: target.id ?? target.url,
			attempts: last?.attempts ?? 1,
			reason: last?.reason ?? "unknown",
			...(last?.status !== undefined ? { status: last.status } : {}),
			message: last?.message ?? "callback delivery failed",
		},
	});
	return { ok: false, attempts: last?.attempts ?? 1 };
}

function dispatchRow(db, { env, row, config, now, spawnFn }) {
	const callbackEvent = mapCallbackEvent(row.event);
	if (!callbackEvent) return;
	const taskRow = row.task_id ? db.prepare("SELECT * FROM tasks WHERE id = ?").get(row.task_id) : null;
	const board = row.board ?? taskRow?.board ?? null;
	const deliveryId = deliveryIdFor({
		taskId: row.task_id,
		rawEvent: row.event,
		attempt: row.attempt,
		version: taskRow?.version,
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
		audit(db, {
			now,
			row,
			event: "callback.failed",
			detail: { id: deliveryId, event: callbackEvent, attempts: 0, reason: "invalid-config", message: config.errors.join("; ") },
		});
	}
	const matched = config.targets.filter(
		(t) => (!t.board || t.board === board) && (t.events.includes("*") || t.events.includes(callbackEvent)),
	);
	for (const target of matched) {
		try {
			deliverTarget(db, { env, row, target, callbackEvent, deliveryId, body, now, spawnFn });
		} catch (error) {
			audit(db, {
				now,
				row,
				event: "callback.failed",
				detail: {
					id: deliveryId,
					event: callbackEvent,
					target: target.id ?? target.url,
					attempts: 0,
					reason: "internal-error",
					message: String(error?.message ?? error),
				},
			});
		}
	}
}

/**
 * 投递 `afterId` 之后新写入的、属于回调契约的 event 行；任何异常都被吞掉（旁路不阻断主流程）。
 * `db` 必须已完成对应写事务（本函数自己开审计小事务）。
 */
export function dispatchEventsSince(db, { env = process.env, now = Date.now(), afterId = 0, spawnFn } = {}) {
	try {
		const config = parseCallbacks(env);
		if (config.targets.length === 0 && config.errors.length === 0) return { dispatched: 0 };
		const rows = db.prepare("SELECT * FROM events WHERE id > ? ORDER BY id ASC").all(afterId);
		let dispatched = 0;
		for (const row of rows) {
			if (!mapCallbackEvent(row.event)) continue;
			try {
				dispatchRow(db, { env, row, config, now, spawnFn });
				dispatched += 1;
			} catch {
				/* 单条事件失败不影响其余事件/主流程 */
			}
		}
		return { dispatched };
	} catch {
		return { dispatched: 0 };
	}
}

/** createTask 走独立事务（未经过 runWrite）：按新创建任务的最新 `create` event 投递一次；幂等重放不投递。 */
export function dispatchCreateEvent(db, { env = process.env, now = Date.now(), taskId, spawnFn } = {}) {
	try {
		if (!taskId) return { dispatched: 0 };
		const config = parseCallbacks(env);
		if (config.targets.length === 0 && config.errors.length === 0) return { dispatched: 0 };
		const row = db.prepare("SELECT * FROM events WHERE task_id = ? AND event = 'create' ORDER BY id DESC LIMIT 1").get(taskId);
		if (!row) return { dispatched: 0 };
		dispatchRow(db, { env, row, config, now, spawnFn });
		return { dispatched: 1 };
	} catch {
		return { dispatched: 0 };
	}
}
