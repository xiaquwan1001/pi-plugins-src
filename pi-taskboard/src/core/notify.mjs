// core/notify.mjs —— 终态/blocked/review-required 旁路通知（单次 best-effort；无 outbox 重试/pump）。
// pending 与对应的 waiting 只由 mailbox 写/撤。恢复原会话时，件可能在 CLI 返回前就已经被认领。
import { createRequire } from "node:module";
import { currentReportRef } from "./report.mjs";
import { withTx } from "../db.mjs";
import { parseNotifyInput, sendTaskNotification } from "../mailbox.mjs";
import { DEFAULT_TTL_SEC, appendEvent, iso, notifyOfTask, safeJson } from "./state.mjs";

// Optional peer. Never read another plugin's private files or import its extension.
const require = createRequire(import.meta.url);
let readHandoffRoute;
try {
	readHandoffRoute = require("pi-agent-handoff/contract").readHandoffRoute;
} catch { /* absent/older peer: no positive handoff evidence */ }

/** Only a creator's own subscription follows its scheduling lifecycle. A claim is worker identity. */
export function creatorSubscription(db, task, session, env, now) {
	if (!session) return null;
	try {
		const row = db.prepare("SELECT detail FROM events WHERE task_id=? AND event='create' ORDER BY id LIMIT 1").get(task.id);
		const creation = safeJson(row?.detail);
		if ((creation?.originSessionId ?? task.created_by) !== session) return null;
		const cwd = creation?.originCwd ?? task.cwd;
		const route = readHandoffRoute?.({ sessionId: session, since: task.created_at, cwd }, { env, now });
		return { route: route ?? null };
	} catch {
		return { route: null };
	}
}

/** 旁路通知 deadline 参考窗（默认与任务 lease TTL 同源；PI_TASKBOARD_NOTIFY_DEADLINE_MS 可覆盖）。 */
export const NOTIFY_OUTBOX_DEADLINE_MS = DEFAULT_TTL_SEC * 1000;
function outboxDeadlineMs(env = process.env) {
	const raw = Number(env?.PI_TASKBOARD_NOTIFY_DEADLINE_MS ?? "");
	return Number.isFinite(raw) && raw > 0 ? raw : NOTIFY_OUTBOX_DEADLINE_MS;
}

function notifyTargetFor(db, task, input = {}) {
	const override = parseNotifyInput(input ?? {});
	if (!override.error) {
		if (override.session) return { session: override.session, label: null };
		if (override.label) return { session: null, label: override.label };
	}
	const stored = notifyOfTask(db, task.id);
	if (stored.session) return { session: stored.session, label: null, stored: true };
	if (stored.label) return { session: null, label: stored.label };
	return null;
}

/** 任务当前 lease 的 expires_at；无活 lease / 已过期 ⇒ null。 */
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

function unboundCauseOf(db, taskId) {
	try {
		const row = db.prepare("SELECT detail FROM events WHERE task_id=? AND event='create' ORDER BY id LIMIT 1").get(taskId);
		const creation = safeJson(row?.detail);
		if (creation?.notify?.delivery === "delivery-unbound") return creation.notify.reason ?? "no-session";
	} catch {
		/* fall through */
	}
	return "no-notify-target";
}

/**
 * 可丢旁路：终态/blocked/review-required 后按任务目标（或本次覆盖）调 mailbox-send。
 * - 创建者自订阅已交出：只发给接手者；成环时记 `notify.skipped`，不发、不排队；
 * - 排队成功（session 目标 `--queue-if-offline` + stdout `queued ...`）：记 `notify.deferred`；
 * - 在线投递成功：记 `notify.sent`；
 * - 失败：只记 `notify.failed`（无 outbox/无重试；离线 session 由 mailbox pending 兜底）。
 * 不阻塞板状态与结果 ok。
 */
export function flushNotifications(db, { env = process.env, now }, notifications = []) {
	const outcomes = [];
	for (const item of notifications) {
		const target = notifyTargetFor(db, item.task, item.input);
		const attempt = item.attempt ?? item.task.attempt;
		if (!target) {
			// Delivery-unbound is a durable, observable degradation: no target is
			// invented, no mailbox-send runs, and the task result is unchanged.
			const cause = unboundCauseOf(db, item.task.id);
			try {
				withTx(db, () => {
					appendEvent(db, {
						now,
						board: item.task.board ?? null,
						taskId: item.task.id,
						attempt,
						event: "notify.unbound",
						actor: "taskboard",
						detail: {
							event: item.event,
							reason: "delivery-unbound",
							cause,
							...(item.reviewEventId ? { reviewEventId: item.reviewEventId } : {}),
						},
					});
					return { ok: true };
				});
			} catch {
				/* 记 event 失败也不能反过来影响板结果 */
			}
			continue;
		}
		const subscription = target.stored ? creatorSubscription(db, item.task, target.session, env, now) : null;
		const route = subscription?.route;
		const report = currentReportRef(db, item.task.id);
		// Offline alone doesn't revoke a subscription. Queue without reviving an
		// absent scheduler unless the operator has explicitly enabled resume.
		const outcome = sendTaskNotification({
			env: subscription && env.PI_MAILBOX_RESUME_IF_OFFLINE == null
				? { ...env, PI_MAILBOX_RESUME_IF_OFFLINE: "0" } : env,
			skipReason: route?.reason,
			taskId: item.task.id,
			attempt,
			event: item.event,
			reviewEventId: item.reviewEventId,
			intent: item.intent,
			version: item.task.version,
			title: item.task.title,
			workerSession: report?.attempt === attempt ? report.session : null,
			session: route?.sessionId ?? target.session,
			label: target.label,
		});
		const baseDetail = {
			id: outcome.id, event: item.event, target: `${outcome.target.kind}:${outcome.target.value}`,
			...(item.reviewEventId ? { reviewEventId: item.reviewEventId } : {}),
			...(item.followupEventId ? { followupEventId: item.followupEventId } : {}),
			...(route ? { handoff: route.departures } : {}),
		};
		try {
			withTx(db, () => {
				if (outcome.skipped) {
					appendEvent(db, {
						now, board: item.task.board ?? null, taskId: item.task.id, attempt,
						event: "notify.skipped", actor: "taskboard",
						detail: { ...baseDetail, reason: outcome.reason },
					});
				} else if (outcome.ok && outcome.queued) {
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
				}
				return { ok: true };
			});
		} catch {
			/* 记 event 失败也不能反过来影响板结果 */
		}
		outcomes.push(outcome);
	}
	return outcomes;
}
