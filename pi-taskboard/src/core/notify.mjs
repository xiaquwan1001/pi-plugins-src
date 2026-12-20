// core/notify.mjs —— 终态/blocked 旁路通知：失败写持久 outbox，pump 退避重试（15s→1min→5min 至 deadline）。
import { withTx } from "../db.mjs";
import { parseNotifyInput, sendNotificationMessage, sendTaskNotification } from "../mailbox.mjs";
import { appendEvent, iso, notifyOfTask } from "./state.mjs";

/** 失败重试退避（毫秒）：15s → 1min → 5min，之后每 5min 一拍直到 deadline。 */
export const NOTIFY_OUTBOX_BACKOFF_MS = [15_000, 60_000, 300_000];
/** outbox 默认 deadline：30min（与任务默认 lease TTL 同档）；PI_TASKBOARD_NOTIFY_DEADLINE_MS 可覆盖。 */
export const NOTIFY_OUTBOX_DEADLINE_MS = 30 * 60_000;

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

function enqueueOutbox(db, { item, attempt, outcome, now, env }) {
	const deadline = iso(now + outboxDeadlineMs(env));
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
 * 失败写 `notify_outbox`（C1）并记 `notify.failed` + `notify.queued`，由 `pump --once` 重试；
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
		try {
			withTx(db, () => {
				appendEvent(db, {
					now,
					board: item.task.board ?? null,
					taskId: item.task.id,
					attempt,
					event: outcome.ok ? "notify.sent" : "notify.failed",
					actor: "taskboard",
					detail: {
						id: outcome.id,
						event: item.event,
						target: `${outcome.target.kind}:${outcome.target.value}`,
						...(outcome.ok
							? {}
							: { reason: outcome.reason, ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}), message: outcome.message }),
					},
				});
				if (!outcome.ok) {
					const queued = enqueueOutbox(db, { item, attempt, outcome, now, env });
					appendEvent(db, {
						now,
						board: item.task.board ?? null,
						taskId: item.task.id,
						attempt,
						event: "notify.queued",
						actor: "taskboard",
						detail: {
							id: outcome.id,
							event: item.event,
							target: `${outcome.target.kind}:${outcome.target.value}`,
							attempts: queued.attempts,
							nextRetryAt: queued.nextRetryAt,
							deadline: queued.deadline,
						},
					});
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
 * pump 每拍重试到期的 notify_outbox 行（C1）。
 * 成功：删行 + 记 `notify.sent`（retried:true）；失败：按 15s→1min→5min 退避更新 attempts/next_retry_at；
 * 到 deadline（或下一次重试已超过 deadline）删行 + 记 `notify.expired`。
 */
export function retryOutbox(db, { env, now }, opts = {}) {
	const nowIso = iso(now);
	const rows = db.prepare("SELECT * FROM notify_outbox WHERE next_retry_at <= ? ORDER BY id ASC").all(nowIso);
	const result = { processed: 0, sent: 0, expired: 0, retried: 0 };
	for (const row of rows) {
		result.processed += 1;
		if (Date.parse(row.deadline) <= now) {
			withTx(db, () => {
				db.prepare("DELETE FROM notify_outbox WHERE id = ?").run(row.id);
				appendEvent(db, {
					now,
					board: row.board ?? null,
					taskId: row.task_id ?? null,
					attempt: row.attempt ?? null,
					event: "notify.expired",
					actor: "taskboard",
					detail: { id: row.message_id, event: row.event, target: `${row.target_kind}:${row.target_value}`, attempts: row.attempts, reason: "deadline" },
				});
				return { ok: true };
			});
			result.expired += 1;
			continue;
		}
		const outcome = sendNotificationMessage({
			env,
			id: row.message_id,
			targetKind: row.target_kind,
			targetValue: row.target_value,
			text: row.payload,
			runFn: opts.mailboxRunFn,
			timeoutMs: opts.mailboxTimeoutMs,
		});
		if (outcome.ok) {
			withTx(db, () => {
				db.prepare("DELETE FROM notify_outbox WHERE id = ?").run(row.id);
				appendEvent(db, {
					now,
					board: row.board ?? null,
					taskId: row.task_id ?? null,
					attempt: row.attempt ?? null,
					event: "notify.sent",
					actor: "taskboard",
					detail: {
						id: row.message_id,
						event: row.event,
						target: `${row.target_kind}:${row.target_value}`,
						retried: true,
						attempts: row.attempts + 1,
					},
				});
				return { ok: true };
			});
			result.sent += 1;
			continue;
		}
		const attempts = row.attempts + 1;
		const nextMs = now + backoffMs(attempts);
		const deadlineMs = Date.parse(row.deadline);
		if (!Number.isFinite(deadlineMs) || nextMs > deadlineMs) {
			withTx(db, () => {
				db.prepare("DELETE FROM notify_outbox WHERE id = ?").run(row.id);
				appendEvent(db, {
					now,
					board: row.board ?? null,
					taskId: row.task_id ?? null,
					attempt: row.attempt ?? null,
					event: "notify.expired",
					actor: "taskboard",
					detail: {
						id: row.message_id,
						event: row.event,
						target: `${row.target_kind}:${row.target_value}`,
						attempts,
						reason: outcome.reason ?? "retry-exhausted",
					},
				});
				return { ok: true };
			});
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
