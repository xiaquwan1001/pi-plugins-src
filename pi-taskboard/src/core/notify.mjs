// core/notify.mjs —— 可丢旁路通知：终态/blocked 后调 mailbox-send，失败只记 event，不影响板状态。
import { withTx } from "../db.mjs";
import { parseNotifyInput, sendTaskNotification } from "../mailbox.mjs";
import { appendEvent, notifyOfTask } from "./lifecycle.mjs";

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

/**
 * 可丢旁路：终态/blocked 后按任务目标（或本次覆盖）调 mailbox-send。
 * 在事务提交后执行外部副作用，失败只记 `notify.failed` event（不重试、不影响板状态与结果 ok）。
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
				return { ok: true };
			});
		} catch {
			/* 记 event 失败也不能反过来影响板结果 */
		}
		outcomes.push(outcome);
	}
	return outcomes;
}
