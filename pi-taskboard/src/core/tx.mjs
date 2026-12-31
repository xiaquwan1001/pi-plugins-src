// core/tx.mjs —— 写事务收口：提交后通知旁路与指针刷新。
import { removeWaitingForSession, writeWaitingForSession } from "pi-auto-core/waiting";

import { withTx } from "../db.mjs";
import { syncPointers } from "../pointer.mjs";
import { enqueueCallbackEventsInTx, hasCallbacks, lastEventId, wakeCallbackWorker } from "./callback.mjs";
import { creatorSubscription, flushNotifications } from "./notify.mjs";
import { decorate, hostName, iso, notifyOfTask } from "./state.mjs";

/** Move only this task’s expectWake on the next write; never transfer a worker lease. */
function syncTaskWaiting(env, now, task, db) {
	if (!task || typeof task !== "object") return;
	try {
		const sessionId = "notify_session" in task ? task.notify_session : notifyOfTask(db, task.id).session;
		if (!sessionId) return;
		const route = creatorSubscription(db, task, sessionId, env, now)?.route;
		const entry = { source: "taskboard", ref: task.id };
		for (const { fromSessionId } of route?.departures ?? []) {
			removeWaitingForSession(fromSessionId, entry, { env });
		}
		const recipient = route ? route.sessionId : sessionId;
		if (!recipient) return;
		if (task.state === "doing" && task.lease?.expires_at) {
			writeWaitingForSession(recipient, { ...entry, since: iso(now), deadline: task.lease.expires_at }, { env });
		} else {
			removeWaitingForSession(recipient, entry, { env });
		}
	} catch {
		/* waiting 维护是旁路：失败不影响任务板 */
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

export function runWrite(db, env, time, fn, { draft = false } = {}) {
	let now;
	const pending = [];
	// 回调旁路：写事务内（BEGIN IMMEDIATE 之后）按不可变事件快照落 callback_outbox；
	// 提交后只做短时限唤醒（spawn 脱离 worker），网络/重试/退避不占用写调用返回路径。
	// 未配置回调时零额外查询、零 outbox 写入、零审计/零行为变化。
	const trackingCallbacks = hasCallbacks(env);
	const result = withTx(db, () => {
		now = typeof time === "function" ? time() : time;
		if (!trackingCallbacks) return fn(pending, now);
		const beforeEventId = lastEventId(db);
		const inner = fn(pending, now);
		if (inner && inner.ok !== false) {
			try {
				enqueueCallbackEventsInTx(db, { env, now, afterId: beforeEventId });
			} catch {
				/* 回调是旁路：落 outbox 失败也不阻断写事务 */
			}
		}
		return inner;
	});
	// Registration only: retain the durable task.created snapshot, but do not
	// wake a sender, refresh pointers or sync a replayed task's waiting marker.
	if (draft) return result;
	for (const item of result?.reaped ?? []) {
		if (item.state === "review-required") syncTaskWaiting(env, now, { id: item.task_id, state: item.state }, db);
	}
	if (result && result.ok !== false && pending.length > 0) {
		const outcomes = flushNotifications(db, { env, now }, pending);
		if (outcomes.length > 0) result.notifications = outcomes;
	}
	if (result && result.ok !== false) {
		const task = freshTaskFor(db, result, now);
		if (task) syncTaskWaiting(env, now, task, db);
		// A reap can close several tasks without returning any one of them as result.task.
		for (const item of pending) {
			if (item.task.id !== task?.id) syncTaskWaiting(env, now, item.task, db);
		}
		const board = result?.board ?? result?.task?.board ?? null;
		refreshPointers(db, env, now, board ? { board } : {});
		if (trackingCallbacks) {
			try {
				wakeCallbackWorker(db, { env, now });
			} catch {
				/* 回调是旁路：唤醒失败不影响主流程，待投递记录留待下次唤醒/恢复 */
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
