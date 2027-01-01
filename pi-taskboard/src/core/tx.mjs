// core/tx.mjs —— 写事务收口：提交后通知旁路与指针刷新。
import { removeWaitingForSession, writeWaitingForSession } from "pi-auto-core/waiting";

import { withTx } from "../db.mjs";
import { syncPointers } from "../pointer.mjs";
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

export function defaults({ env, now = Date.now(), expectedVersion } = {}) {
	return { env, now, host: hostName(), actor: null, expectedVersion };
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
	const result = withTx(db, () => {
		now = typeof time === "function" ? time() : time;
		return fn(pending, now);
	});
	// A draft never refreshes pointers or waiting markers.
	if (draft) return result;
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
