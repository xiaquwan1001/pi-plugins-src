// core/notify.mjs —— 终态/blocked 旁路通知（单次 best-effort；无 outbox 重试/pump）。
// Q2：session 目标默认 `--queue-if-offline`；queued 回执记冻结事件 `notify.deferred`（不记 notify.sent）并写
// expectWake(source:"mailbox", ref=message id, deadline=queuedAt+7d，与 pi-mailbox pending GC 窗口同口径）；
// `notify.deferred` 写 waiting；`notify.sent` 撤 waiting；失败只记 `notify.failed`（旁路不阻塞任务结果）。
import { removeWaitingForSession, writeWaitingForSession } from "pi-auto-core";

import { withTx } from "../db.mjs";
import { parseNotifyInput, sendTaskNotification } from "../mailbox.mjs";
import { DEFAULT_TTL_SEC, appendEvent, iso, notifyOfTask } from "./state.mjs";

/** 旁路通知 deadline 参考窗（默认与任务 lease TTL 同源；PI_TASKBOARD_NOTIFY_DEADLINE_MS 可覆盖）。 */
export const NOTIFY_OUTBOX_DEADLINE_MS = DEFAULT_TTL_SEC * 1000;
/** Q6：mailbox 排队成功的 waiting deadline 窗口 = pending GC 7 天（与 pi-mailbox `--queue-if-offline` 同口径）。 */
export const MAILBOX_PENDING_GC_MS = 7 * 24 * 60 * 60 * 1000;
/** Q6：notify 排队/延后投递写入的 waiting source（与 pi-mailbox 排队写入口同 source/ref 口径）。 */
export const NOTIFY_WAITING_SOURCE = "mailbox";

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

/** 撤 expectWake(source:"mailbox", ref=message id)。 */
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

/**
 * 可丢旁路：终态/blocked 后按任务目标（或本次覆盖）调 mailbox-send。
 * - 排队成功（session 目标 `--queue-if-offline` + stdout `queued ...`）：记 `notify.deferred` 并写 waiting；
 * - 在线投递成功：记 `notify.sent` 并撤 waiting；
 * - 失败：只记 `notify.failed`（无 outbox/无重试；离线 session 由 mailbox pending 兜底）。
 * 不阻塞板状态与结果 ok。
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
