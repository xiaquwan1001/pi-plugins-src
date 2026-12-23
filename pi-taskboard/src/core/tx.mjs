// core/tx.mjs —— 写事务收口：提交后通知旁路与指针刷新。
import { removeWaitingForSession, writeWaitingForSession } from "pi-auto-core";

import { withTx } from "../db.mjs";
import { syncPointers } from "../pointer.mjs";
import { dispatchEventsSince, hasCallbacks, lastEventId } from "./callback.mjs";
import { flushNotifications, syncOutboxDeadline } from "./notify.mjs";
import { decorate, hostName, iso } from "./state.mjs";

/**
 * Q4/C1/Q2 联动：
 * - 按任务租约维护 notify_session 的 expectWake（source:"taskboard"：claim/heartbeat 写/续，release/done/dead 撤）；
 * - heartbeat/claim 续 lease 时同步续该任务未结 notify_outbox 行的 deadline（与 lease 同源）；不动已存在的 mailbox waiting
 *   （已入 pending 的 waiting deadline 是 queuedAt+7d，不得被 lease deadline 重写/缩短，见 notify.mjs#syncOutboxDeadline）。
 * `db` 可选：不传只维护 taskboard waiting（旧调用签名兼容）。
 */
export function syncTaskWaiting(env, now, task, db) {
	if (!task || typeof task !== "object") return;
	const sessionId = typeof task.notify_session === "string" ? task.notify_session.trim() : "";
	if (sessionId) {
		try {
			if (task.state === "doing" && task.lease?.expires_at) {
				writeWaitingForSession(
					sessionId,
					{ source: "taskboard", since: iso(now), deadline: task.lease.expires_at, ref: task.id },
					{ env },
				);
			} else {
				removeWaitingForSession(sessionId, { source: "taskboard", ref: task.id }, { env });
			}
		} catch {
			/* waiting 维护是旁路：失败不影响任务板 */
		}
	}
	if (db) {
		try {
			syncOutboxDeadline(db, { env, now }, task);
		} catch {
			/* outbox deadline 续期是旁路：失败不影响任务板 */
		}
	}
}

export function defaults({ env, now = Date.now() } = {}) {
	return { env, now, host: hostName(), actor: null };
}

/** 写收口后从 db 取最新任务（含 lease 装饰）；heartbeat 等返回体不带 task 时补上。 */
function freshTaskFor(db, result, now) {
	if (result?.task) return result.task;
	if (!result?.id) return null;
	try {
		const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(result.id);
		return row ? decorate(db, row, { now }) : null;
	} catch {
		return null;
	}
}

export function runWrite(db, env, now, fn) {
	const pending = [];
	// 回调旁路：写事务内（BEGIN IMMEDIATE 之后）记水位，提交后只投递本次事务新增的契约 event；
	// 未配置回调时零额外查询/零审计/零行为变化。
	const trackingCallbacks = hasCallbacks(env);
	let beforeEventId = 0;
	const result = withTx(db, () => {
		if (trackingCallbacks) beforeEventId = lastEventId(db);
		return fn(pending);
	});
	if (result && result.ok !== false && pending.length > 0) {
		const outcomes = flushNotifications(db, { env, now }, pending);
		if (outcomes.length > 0) result.notifications = outcomes;
	}
	if (result && result.ok !== false) {
		const task = freshTaskFor(db, result, now);
		if (task) syncTaskWaiting(env, now, task, db);
		const board = result?.board ?? result?.task?.board ?? null;
		refreshPointers(db, env, now, board ? { board } : {});
		if (trackingCallbacks) {
			try {
				dispatchEventsSince(db, { env, now, afterId: beforeEventId });
			} catch {
				/* 回调是旁路：失败不影响主流程 */
			}
		}
	}
	return result;
}

/** 写路径收口后的指针自动刷新（旁路：失败不影响板结果）。 */
export function refreshPointers(db, env, now, opts = {}) {
	try {
		syncPointers(db, { env, now, ...opts });
	} catch {
		/* ignore */
	}
}
