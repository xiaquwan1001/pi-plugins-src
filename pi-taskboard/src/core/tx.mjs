// core/tx.mjs —— 写事务收口：提交后通知旁路与指针刷新。
import { removeWaitingForSession, writeWaitingForSession } from "pi-auto-core";

import { withTx } from "../db.mjs";
import { syncPointers } from "../pointer.mjs";
import { flushNotifications } from "./notify.mjs";
import { hostName, iso } from "./state.mjs";

/** Q4/C1 联动：按任务租约维护 notify_session 的 expectWake（claim/heartbeat 写/续，release/done/dead 撤）。 */
export function syncTaskWaiting(env, now, task) {
	if (!task || typeof task !== "object") return;
	const sessionId = typeof task.notify_session === "string" ? task.notify_session.trim() : "";
	if (!sessionId) return;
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

export function defaults({ env, now = Date.now() } = {}) {
	return { env, now, host: hostName(), actor: null };
}

export function runWrite(db, env, now, fn) {
	const pending = [];
	const result = withTx(db, () => fn(pending));
	if (result && result.ok !== false && pending.length > 0) {
		const outcomes = flushNotifications(db, { env, now }, pending);
		if (outcomes.length > 0) result.notifications = outcomes;
	}
	if (result && result.ok !== false) {
		syncTaskWaiting(env, now, result.task);
		refreshPointers(db, env, now);
	}
	return result;
}

/** 写路径收口后的指针自动刷新（旁路：失败不影响板结果）。 */
export function refreshPointers(db, env, now) {
	try {
		syncPointers(db, { env, now });
	} catch {
		/* ignore */
	}
}
