// reaper.mjs —— 租约过期回收 + deadline 超时判定（幂等；纯文件账本）。
import { appendAudit, listGoals, listTasks, readGoal, readResult, readTask, transitionTask } from "./ledger.mjs";
import { isoNow } from "./protocol.mjs";

export function reapGoal(goalId, { env = process.env, now = Date.now(), actorSessionId } = {}) {
	const goal = readGoal(goalId, { env });
	if (!goal) return { ok: false, reason: "goal-not-found", message: `goal not found: ${goalId}` };
	const tasks = listTasks(goalId, { env });
	const reaped = [];
	const touched = [];
	const ts = isoNow(now);
	for (const task of tasks) {
		if (task.state === "leased" && task.lease?.expiresAt) {
			if (Date.parse(task.lease.expiresAt) <= now) {
				const r = transitionTask(task.taskId, "queued", {
					reason: "lease-expired",
					actorSessionId,
					patch: { queueReason: "retry_backoff" },
					env,
					now,
				});
				if (r.ok) {
					reaped.push({ taskId: task.taskId, from: "leased", to: "queued", reason: "lease-expired" });
					touched.push(task.taskId);
				}
			}
			continue;
		}
		if (task.state === "delivered") {
			const result = readResult(task.taskId, { env });
			if (result && result.attempt === task.dispatch?.attempt) continue; // recover 收口
			const deliveredAt = task.timestamps?.deliveredAt ? Date.parse(task.timestamps.deliveredAt) : NaN;
			const deadlineMs = task.budget?.deadlineMs ?? (task.kind === "peer" ? 3_600_000 : 1_200_000);
			if (!Number.isFinite(deliveredAt) || now <= deliveredAt + deadlineMs) continue;
			const attempt = task.dispatch?.attempt ?? 0;
			const maxAttempts = task.budget?.maxAttempts ?? 1;
			const sideEffects = result?.sideEffects ?? "none";
			const canRetry = task.kind === "subagent" && attempt < maxAttempts && sideEffects !== "applied" && !task.result;
			if (canRetry) {
				const r = transitionTask(task.taskId, "queued", {
					reason: "timeout-retry",
					actorSessionId,
					patch: {
						queueReason: "retry_backoff",
						lastError: { class: "timeout", reason: "deadline-exceeded", retryable: true, at: ts },
					},
					env,
					now,
				});
				if (r.ok) {
					reaped.push({ taskId: task.taskId, from: "delivered", to: "queued", reason: "timeout-retry" });
					touched.push(task.taskId);
					appendAudit({ event: "reap.retry", goalId, taskId: task.taskId, attempt, reason: "timeout" }, { env, now });
				}
			} else {
				const r = transitionTask(task.taskId, "timed_out", {
					reason: "deadline-exceeded",
					actorSessionId,
					patch: { lastError: { class: "timeout", reason: "deadline-exceeded", retryable: false, at: ts } },
					env,
					now,
				});
				if (r.ok) {
					reaped.push({ taskId: task.taskId, from: "delivered", to: "timed_out", reason: "deadline-exceeded" });
					touched.push(task.taskId);
				}
			}
		}
	}
	return { ok: true, reaped, touched };
}

export function expireLeases({ env = process.env, now = Date.now(), actorSessionId } = {}) {
	let count = 0;
	for (const goal of listGoals({ env })) {
		const r = reapGoal(goal.goalId, { env, now, actorSessionId });
		if (r.ok) count += r.reaped.length;
	}
	return count;
}
