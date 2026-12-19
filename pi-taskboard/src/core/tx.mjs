// core/tx.mjs —— 写事务收口：提交后通知旁路与指针刷新。
import { withTx } from "../db.mjs";
import { syncPointers } from "../pointer.mjs";
import { flushNotifications } from "./notify.mjs";
import { hostName } from "./state.mjs";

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
	if (result && result.ok !== false) refreshPointers(db, env, now);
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
