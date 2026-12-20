// core/notify.mjs —— 终态/blocked 旁路通知：失败写持久 outbox，pump 退避重试（15s→1min→5min 至 deadline）。
// Q2：session 目标默认 `--queue-if-offline`；queued 回执记冻结事件 `notify.deferred`（不记 notify.sent）并封存
// outbox 行（保留审计，不按 deadline 删行丢件）；`notify.expired` 仅留给 label 等不可排队目标或未 queued 的
// 不可重试失败；`notify.deferred`（消息已落 pending）写 expectWake(source:"mailbox", ref=message id,
// deadline=queuedAt+7d，与 pi-mailbox pending GC 窗口同口径）；`notify.queued`（主路径失败入 outbox，尚未真正入 pending）
// 写 waiting 时保持 outbox.deadline；`notify.sent`/`notify.expired` 撤条目。
import { removeWaitingForSession, writeWaitingForSession } from "pi-auto-core";

import { withTx } from "../db.mjs";
import { parseNotifyInput, sendNotificationMessage, sendTaskNotification } from "../mailbox.mjs";
import { DEFAULT_TTL_SEC, appendEvent, iso, notifyOfTask } from "./state.mjs";

/** 失败重试退避（毫秒）：15s → 1min → 5min，之后每 5min 一拍直到 deadline。 */
export const NOTIFY_OUTBOX_BACKOFF_MS = [15_000, 60_000, 300_000];
/** outbox 默认 deadline：30min（与任务默认 lease TTL 同源：DEFAULT_TTL_SEC）；PI_TASKBOARD_NOTIFY_DEADLINE_MS 可覆盖。 */
export const NOTIFY_OUTBOX_DEADLINE_MS = DEFAULT_TTL_SEC * 1000;
/** Q6：mailbox 排队成功的 waiting deadline 窗口 = pending GC 7 天（与 pi-mailbox `--queue-if-offline` 同口径）。 */
export const MAILBOX_PENDING_GC_MS = 7 * 24 * 60 * 60 * 1000;
/** 封存行的 `next_retry_at` 哨兵：远未来 ⇒ 永不再被 `next_retry_at <= now` 选中（行原样保留审计）。 */
export const NOTIFY_OUTBOX_SEALED_AT = "9999-12-31T23:59:59.999Z";
/** Q6：notify 排队/延后投递写入的 waiting source（与 pi-mailbox 排队写入口同 source/ref 口径）。 */
export const NOTIFY_WAITING_SOURCE = "mailbox";

function outboxDeadlineMs(env = process.env) {
	const raw = Number(env?.PI_TASKBOARD_NOTIFY_DEADLINE_MS ?? "");
	return Number.isFinite(raw) && raw > 0 ? raw : NOTIFY_OUTBOX_DEADLINE_MS;
}

function backoffMs(attempts) {
	const index = Math.min(Math.max(attempts - 1, 0), NOTIFY_OUTBOX_BACKOFF_MS.length - 1);
	return NOTIFY_OUTBOX_BACKOFF_MS[index];
}

function notifyTargetFor(db, task, input = {}) {
	const override = parseNotifyInput(input ?? {});
	if (!override.error) {
		if (override.session) return { session: override.session, label: null };
		if (override.label) return { session: null, label: override.label };
	}
	const stored = notifyOfTask(db, task.id);
	if (stored.session) return { session: stored.session, label: null };
	if (stored.label) return { session: null, label: stored.label };
	return null;
}

/** 写 expectWake(source:"mailbox", ref:message id, deadline=调用方给定的口径)；旁路失败不影响通知/板状态。 */
function writeMailboxWaiting(env, { sessionId, messageId, since, deadline }) {
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	const ref = typeof messageId === "string" ? messageId.trim() : "";
	if (!sid || !ref) return;
	try {
		writeWaitingForSession(sid, { source: NOTIFY_WAITING_SOURCE, ref, since: iso(since), deadline: deadline ?? null }, { env });
	} catch {
		/* waiting 维护是旁路 */
	}
}

/** 撤 expectWake(source:"mailbox", ref:message id)；notify.sent / notify.expired 调用。 */
function removeMailboxWaiting(env, { sessionId, messageId }) {
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	const ref = typeof messageId === "string" ? messageId.trim() : "";
	if (!sid || !ref) return;
	try {
		removeWaitingForSession(sid, { source: NOTIFY_WAITING_SOURCE, ref }, { env });
	} catch {
		/* waiting 维护是旁路 */
	}
}

/** 任务当前 lease 的 expires_at（与 outbox.deadline 同源）；无活 lease / 已过期 ⇒ null。 */
function leaseDeadlineOf(db, taskId, now) {
	if (!taskId) return null;
	try {
		const row = db.prepare("SELECT expires_at FROM leases WHERE task_id = ?").get(taskId);
		const ms = row?.expires_at ? Date.parse(row.expires_at) : Number.NaN;
		return Number.isFinite(ms) && ms > now ? new Date(ms).toISOString() : null;
	} catch {
		return null;
	}
}

function outboxDeadlineIso(db, env, now, taskId) {
	return leaseDeadlineOf(db, taskId, now) ?? iso(now + outboxDeadlineMs(env));
}

function enqueueOutbox(db, { item, attempt, outcome, now, env }) {
	const deadline = outboxDeadlineIso(db, env, now, item.task.id);
	const nextRetryAt = iso(now + NOTIFY_OUTBOX_BACKOFF_MS[0]);
	db.prepare(
		`INSERT INTO notify_outbox(message_id, task_id, board, attempt, event, target_kind, target_value, payload, attempts, next_retry_at, deadline, created_at, last_error)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(message_id) DO UPDATE SET
		   attempts = excluded.attempts,
		   next_retry_at = excluded.next_retry_at,
		   deadline = excluded.deadline,
		   last_error = excluded.last_error`,
	).run(
		outcome.id,
		item.task.id,
		item.task.board ?? null,
		attempt,
		item.event,
		outcome.target.kind,
		outcome.target.value,
		outcome.text,
		1,
		nextRetryAt,
		deadline,
		iso(now),
		outcome.message ?? outcome.reason ?? null,
	);
	return { attempts: 1, nextRetryAt, deadline };
}

/**
 * 可丢旁路：终态/blocked 后按任务目标（或本次覆盖）调 mailbox-send。
 * - 排队成功（session 目标 `--queue-if-offline` + stdout `queued ...`）：记 `notify.deferred` 并写 waiting；
 * - 在线投递成功：记 `notify.sent` 并撤 waiting；
 * - 失败：写 `notify_outbox`（C1）并记 `notify.failed` + `notify.queued`（+ 写 waiting），由 `pump --once` 重试；
 * 主路径不立即重试、不影响板状态与结果 ok。
 */
export function flushNotifications(db, { env, now }, notifications = []) {
	const outcomes = [];
	for (const item of notifications) {
		const target = notifyTargetFor(db, item.task, item.input);
		if (!target) continue;
		const attempt = item.attempt ?? item.task.attempt;
		const outcome = sendTaskNotification({
			env,
			taskId: item.task.id,
			attempt,
			event: item.event,
			version: item.task.version,
			summary: item.summary,
			session: target.session,
			label: target.label,
		});
		const sessionId = outcome.target.kind === "session" ? outcome.target.value : null;
		const baseDetail = { id: outcome.id, event: item.event, target: `${outcome.target.kind}:${outcome.target.value}` };
		try {
			withTx(db, () => {
				if (outcome.ok && outcome.queued) {
					const deadline = outboxDeadlineIso(db, env, now, item.task.id);
					appendEvent(db, {
						now,
						board: item.task.board ?? null,
						taskId: item.task.id,
						attempt,
						event: "notify.deferred",
						actor: "taskboard",
						detail: {
							...baseDetail,
							queued: true,
							offline: true,
							deadline,
							...(outcome.queuedFile ? { file: outcome.queuedFile } : {}),
						},
					});
					// 消息已落 pending ⇒ waiting deadline 用 pending GC 窗口（7d）；事件 detail 仍记 outbox.deadline
					writeMailboxWaiting(env, { sessionId, messageId: outcome.id, since: now, deadline: iso(now + MAILBOX_PENDING_GC_MS) });
				} else if (outcome.ok) {
					appendEvent(db, {
						now,
						board: item.task.board ?? null,
						taskId: item.task.id,
						attempt,
						event: "notify.sent",
						actor: "taskboard",
						detail: baseDetail,
					});
					removeMailboxWaiting(env, { sessionId, messageId: outcome.id });
				} else {
					appendEvent(db, {
						now,
						board: item.task.board ?? null,
						taskId: item.task.id,
						attempt,
						event: "notify.failed",
						actor: "taskboard",
						detail: {
							...baseDetail,
							reason: outcome.reason,
							...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
							message: outcome.message,
						},
					});
					const queued = enqueueOutbox(db, { item, attempt, outcome, now, env });
					appendEvent(db, {
						now,
						board: item.task.board ?? null,
						taskId: item.task.id,
						attempt,
						event: "notify.queued",
						actor: "taskboard",
						detail: {
							...baseDetail,
							attempts: queued.attempts,
							nextRetryAt: queued.nextRetryAt,
							deadline: queued.deadline,
						},
					});
					writeMailboxWaiting(env, { sessionId, messageId: outcome.id, since: now, deadline: queued.deadline });
				}
				return { ok: true };
			});
		} catch {
			/* 记 event / 写 outbox 失败也不能反过来影响板结果 */
		}
		outcomes.push(outcome);
	}
	return outcomes;
}

/**
 * pump 每拍重试到期的 notify_outbox 行（C1/Q2）。
 * - 在线投递成功：删行 + 记 `notify.sent`（retried:true）+ 撤 waiting；
 * - 排队成功（session `--queue-if-offline` + `queued ...`）：**封存**行（`next_retry_at` 哨兵，保留审计不删行）+ 记冻结事件
 *   `notify.deferred`（事件 detail deadline 保留 `row.deadline` 原义）+ 写/刷新 waiting（已入 pending ⇒ deadline=queuedAt+7d，
 *   与 pi-mailbox pending GC 窗口同口径；封存 outbox 行 deadline 保持 30min）；
 * - 失败：按 15s→1min→5min 退避更新 attempts/next_retry_at；
 * - 到 deadline（或下一次重试已超过 deadline）：session 目标先做最后一次离线排队尝试（不静默删行丢件），
 *   queued ⇒ deferred+封存，否则 `notify.expired`+封存（未 queued 的不可重试失败，保留行审计）；
 *   label 等不可排队目标维持删行 + `notify.expired`。
 */
export function retryOutbox(db, { env, now }, opts = {}) {
	const nowIso = iso(now);
	const rows = db.prepare("SELECT * FROM notify_outbox WHERE next_retry_at <= ? ORDER BY id ASC").all(nowIso);
	const result = { processed: 0, sent: 0, deferred: 0, expired: 0, retried: 0 };
	const targetLabel = (row) => `${row.target_kind}:${row.target_value}`;
	const isQueueable = (row) => row.target_kind === "session";
	const sendRow = (row) =>
		sendNotificationMessage({
			env,
			id: row.message_id,
			targetKind: row.target_kind,
			targetValue: row.target_value,
			text: row.payload,
			runFn: opts.mailboxRunFn,
			timeoutMs: opts.mailboxTimeoutMs,
		});
	const appendRowEvent = (row, event, detail) => {
		appendEvent(db, {
			now,
			board: row.board ?? null,
			taskId: row.task_id ?? null,
			attempt: row.attempt ?? null,
			event,
			actor: "taskboard",
			detail,
		});
	};
	const sealRow = (row, { attempts, lastError }) => {
		db.prepare("UPDATE notify_outbox SET attempts = ?, next_retry_at = ?, last_error = ? WHERE id = ?").run(
			attempts,
			NOTIFY_OUTBOX_SEALED_AT,
			lastError,
			row.id,
		);
	};
	const recordSent = (row, { attempts }) => {
		withTx(db, () => {
			db.prepare("DELETE FROM notify_outbox WHERE id = ?").run(row.id);
			appendRowEvent(row, "notify.sent", {
				id: row.message_id,
				event: row.event,
				target: targetLabel(row),
				retried: true,
				attempts,
			});
			if (isQueueable(row)) removeMailboxWaiting(env, { sessionId: row.target_value, messageId: row.message_id });
			return { ok: true };
		});
	};
	const recordDeferred = (row, outcome, { attempts }) => {
		withTx(db, () => {
			sealRow(row, { attempts, lastError: "sealed:deferred" });
			appendRowEvent(row, "notify.deferred", {
				id: row.message_id,
				event: row.event,
				target: targetLabel(row),
				queued: true,
				offline: true,
				retried: true,
				attempts,
				deadline: row.deadline,
				...(outcome.queuedFile ? { file: outcome.queuedFile } : {}),
			});
			// 已入 pending：waiting deadline = queuedAt + 7d（outbox 行封存与事件 detail deadline 保留原义）
			writeMailboxWaiting(env, { sessionId: row.target_value, messageId: row.message_id, since: now, deadline: iso(now + MAILBOX_PENDING_GC_MS) });
			return { ok: true };
		});
	};
	const recordExpired = (row, { attempts, reason }) => {
		withTx(db, () => {
			if (isQueueable(row)) {
				// session 目标封存保留审计（不按 deadline 删行丢件；仅未 queued 的不可重试失败才走 expired）
				sealRow(row, { attempts, lastError: `sealed:expired:${reason}` });
			} else {
				db.prepare("DELETE FROM notify_outbox WHERE id = ?").run(row.id);
			}
			appendRowEvent(row, "notify.expired", {
				id: row.message_id,
				event: row.event,
				target: targetLabel(row),
				attempts,
				reason,
			});
			if (isQueueable(row)) removeMailboxWaiting(env, { sessionId: row.target_value, messageId: row.message_id });
			return { ok: true };
		});
	};
	for (const row of rows) {
		result.processed += 1;
		const deadlineMs = Date.parse(row.deadline);
		if (Number.isFinite(deadlineMs) && deadlineMs <= now) {
			if (isQueueable(row)) {
				// 到期：session 目标先做最后一次离线排队尝试（成功即封存 deferred，不删行丢件）
				const outcome = sendRow(row);
				const attempts = row.attempts + 1;
				if (outcome.ok && outcome.queued) {
					recordDeferred(row, outcome, { attempts });
					result.deferred += 1;
				} else if (outcome.ok) {
					recordSent(row, { attempts });
					result.sent += 1;
				} else {
					recordExpired(row, { attempts, reason: outcome.reason ?? "deadline" });
					result.expired += 1;
				}
			} else {
				recordExpired(row, { attempts: row.attempts, reason: "deadline" });
				result.expired += 1;
			}
			continue;
		}
		const outcome = sendRow(row);
		if (outcome.ok && outcome.queued) {
			recordDeferred(row, outcome, { attempts: row.attempts + 1 });
			result.deferred += 1;
			continue;
		}
		if (outcome.ok) {
			recordSent(row, { attempts: row.attempts + 1 });
			result.sent += 1;
			continue;
		}
		const attempts = row.attempts + 1;
		const nextMs = now + backoffMs(attempts);
		if (!Number.isFinite(deadlineMs) || nextMs > deadlineMs) {
			recordExpired(row, { attempts, reason: outcome.reason ?? "retry-exhausted" });
			result.expired += 1;
		} else {
			withTx(db, () => {
				db.prepare("UPDATE notify_outbox SET attempts = ?, next_retry_at = ?, last_error = ? WHERE id = ?").run(
					attempts,
					iso(nextMs),
					outcome.message ?? outcome.reason ?? null,
					row.id,
				);
				return { ok: true };
			});
			result.retried += 1;
		}
	}
	return result;
}

/**
 * Q2/Q6：任务 lease 续期（claim/heartbeat）时同步续该任务未结 notify_outbox 行的 deadline（与 lease 同源：取
 * `lease.expires_at`，只延长不缩短）。**不动**已存在的 mailbox waiting 条目：已入 pending 的 waiting deadline
 * 是 queuedAt+7d（pending GC 窗口），不得被 lease deadline 重写/缩短；尚未入 pending 的 waiting 沿用写入时口径。
 * 返回被延长的行数（0 = 无需变更）。
 */
export function syncOutboxDeadline(db, { env, now }, task) {
	if (!task || typeof task !== "object") return 0;
	if (task.state !== "doing" || !task.lease?.expires_at || !task.id) return 0;
	const leaseDeadline = task.lease.expires_at;
	const leaseMs = Date.parse(leaseDeadline);
	if (!Number.isFinite(leaseMs)) return 0;
	const rows = db
		.prepare("SELECT id, message_id, target_kind, target_value, deadline FROM notify_outbox WHERE task_id = ?")
		.all(task.id);
	let extended = 0;
	for (const row of rows) {
		const currentMs = Date.parse(row.deadline);
		if (Number.isFinite(currentMs) && currentMs >= leaseMs) continue;
		db.prepare("UPDATE notify_outbox SET deadline = ? WHERE id = ?").run(leaseDeadline, row.id);
		extended += 1;
	}
	return extended;
}
