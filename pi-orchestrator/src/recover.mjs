// recover.mjs —— 新编排 peer 的现场重建（只读扫盘 + 收口已有 result；不重投、不抢未过期租约）。
import { appendAudit, listTasks, readGoal, readResult, sha256, transitionTask } from "./ledger.mjs";
import * as P from "./paths.mjs";
import { ORCH_PROTOCOL_VERSION } from "./protocol.mjs";

function finalStatusOf(result) {
	if (result.status === "failed" || result.checks?.gate === "fail") return "failed";
	if (result.status === "blocked") return "blocked";
	return "done";
}

export function recoverGoal(goalId, { env = process.env, now = Date.now(), actorSessionId } = {}) {
	const goal = readGoal(goalId, { env });
	if (!goal) return { ok: false, reason: "goal-not-found", message: `goal not found: ${goalId}` };
	const tasks = listTasks(goalId, { env });
	const fixed = [];
	const untouched = [];
	const unverified = [];
	for (const task of tasks) {
		if (task.state === "leased") {
			if (task.lease?.expiresAt && Date.parse(task.lease.expiresAt) <= now) {
				const r = transitionTask(task.taskId, "queued", {
					reason: "recover-lease-expired",
					actorSessionId,
					patch: { queueReason: "retry_backoff" },
					env,
					now,
				});
				if (r.ok) fixed.push({ taskId: task.taskId, from: "leased", to: "queued", reason: "lease-expired" });
			} else {
				untouched.push(task.taskId);
			}
			continue;
		}
		if (task.state === "delivered" || task.state === "submitted") {
			const result = readResult(task.taskId, { env });
			const expectedAttempt = task.dispatch?.attempt;
			if (!result) {
				untouched.push(task.taskId);
				continue;
			}
			if (result.attempt !== expectedAttempt) {
				appendAudit({ event: "result.mismatch", goalId, taskId: task.taskId, expectedAttempt, gotAttempt: result.attempt }, { env, now });
				untouched.push(task.taskId);
				continue;
			}
			if (result.verification === "auto-captured") unverified.push(task.taskId);
			const resultSummary = {
				path: P.resultFile(task.taskId, env),
				status: finalStatusOf(result),
				summary: result.summary,
				sha256: sha256(JSON.stringify(result)),
				verification: result.verification,
				checks: result.checks,
				evidence: result.evidence,
				artifacts: result.artifacts,
			};
			let current = task;
			if (current.state === "delivered") {
				const r1 = transitionTask(task.taskId, "submitted", {
					reason: "recover",
					actorSessionId,
					patch: { result: resultSummary },
					env,
					now,
				});
				if (!r1.ok) {
					untouched.push(task.taskId);
					continue;
				}
				current = r1.task;
				fixed.push({ taskId: task.taskId, from: "delivered", to: "submitted", reason: "result-found" });
			}
			const next = finalStatusOf(result);
			const r2 = transitionTask(task.taskId, next, {
				reason: "recover",
				actorSessionId,
				patch: { result: resultSummary },
				env,
				now,
			});
			if (r2.ok) fixed.push({ taskId: task.taskId, from: "submitted", to: next, reason: "result-status" });
			else untouched.push(task.taskId);
		}
	}
	return { ok: true, fixed, untouched, unverified };
}

export function reconstructKickoff(goalId, { env = process.env } = {}) {
	const goal = readGoal(goalId, { env });
	if (!goal) return "";
	return [
		`【pi:orch:orchestrator】 goal=${goalId}`,
		`You are the orchestrator peer for goal ${goalId} (protocolVersion ${ORCH_PROTOCOL_VERSION}).`,
		`ledger: ${goalId}`,
		`cwd: ${goal.main.cwd}`,
		"第一步：调用 orch_status / `pi-orch recover --goal " + goalId + "` 重建现场，不要重投已 delivered 的任务。",
		"随后用 orch_tick 做一次调度（它负责预算/派发/digest）；需要定时唤醒用 auto_timer 5m。",
		"结果 summary 只写 ≤600 字符/≤6 行事实；回传主会话由 orch_tick 的 digest 自动完成。",
		"目标：" + goal.objective.slice(0, 1200),
	].join("\n");
}
