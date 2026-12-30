// core/reap.mjs —— 租约/预留回收：TTL 到期、本机 pid 已死（宽限 5s，pidAlive 核 procStart）、跨 host 只按 TTL。
import { pidAlive } from "pi-plugin-kit";

import { openDb } from "../db.mjs";
import { appendEvent, hostName, iso, spawnCooldownMs, resolveClock } from "./state.mjs";
import { reapMembersInTx } from "./tasks-write/member-run.mjs";
import { runWrite } from "./tx.mjs";

const DEAD_PID_GRACE_MS = 5000;

/** 租约/预留回收：TTL 到期 / 本机 pid 已死（超 5s 宽限，pidAlive 核 procStart）/ 跨 host 只按 TTL；reserved 只按 TTL。 */
export function reapInTx(db, { now, host, actor = "reap", notifications, cooldownMs, force = false }) {
	const reaped = [];
	const leaseCooldownMs = Number.isFinite(cooldownMs) ? Math.max(0, cooldownMs) : spawnCooldownMs(process.env);
	const leases = db.prepare("SELECT * FROM leases").all();
	for (const lease of leases) {
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(lease.task_id);
		if (!task) {
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(lease.task_id);
			continue;
		}
		const expired = Date.parse(lease.expires_at) <= now;
		const forceReserved = force === true && task.state === "reserved" && lease.dispatch_state === "unknown";
		const age = now - Date.parse(lease.claimed_at);
		let gone = false;
		if (!expired && !forceReserved && task.state !== "reserved" && lease.host === host && lease.pid && age > DEAD_PID_GRACE_MS) {
			try {
				gone = !pidAlive(Number(lease.pid), lease.proc_start || undefined);
			} catch {
				gone = false;
			}
		}
		if (!expired && !gone && !forceReserved) continue;
		const reason = expired ? "expired" : forceReserved ? "force" : "pid-gone";
		const priorDetail = {
			reason,
			attempt: lease.attempt,
			owner: lease.owner ?? null,
			sessionId: lease.session_id ?? null,
			runId: lease.run_id ?? null,
			transport: lease.transport ?? null,
			briefPath: lease.brief_path ?? null,
		};
		if (task.state === "reserved") {
			// 预留/未知态：只按 TTL 回收；未知态同样处理并审计（绝不自动重复 spawn）。
			const dispatchState = lease.dispatch_state ?? "reserved";
			db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(task.id);
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(task.id);
			const exhausted = Number(task.attempt) >= Number(task.max_attempts);
			if (exhausted) {
				const lastError = "reservation-expired";
				db.prepare(
					"UPDATE tasks SET state = 'failed', last_error = ?, needs = NULL, finished_at = ?, queue_reason = NULL, version = version + 1, updated_at = ? WHERE id = ?",
				).run(lastError, iso(now), iso(now), task.id);
				appendEvent(db, {
					now,
					board: task.board,
					taskId: task.id,
					attempt: lease.attempt,
					event: "dispatch.reservation_expired",
					actor,
					detail: { ...priorDetail, dispatchState, terminal: true, maxAttempts: task.max_attempts },
				});
				appendEvent(db, {
					now,
					board: task.board,
					taskId: task.id,
					attempt: lease.attempt,
					event: "failed",
					actor,
					detail: { gate: "spawn", summary: lastError, dispatchState, reason: "reservation-expired" },
				});
				if (Array.isArray(notifications)) {
					const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
					notifications.push({
						task: fresh ?? { ...task, state: "failed", version: task.version + 1 },
						attempt: lease.attempt,
						event: "failed",
						summary: lastError,
						input: null,
					});
				}
				reaped.push({ task_id: task.id, reason: dispatchState === "unknown" ? "spawn-unknown-expired" : "reservation-expired", state: "failed" });
				continue;
			}
			const queueReason = `spawn:reservation-expired@${now + leaseCooldownMs}`;
			db.prepare(
				"UPDATE tasks SET state = 'todo', needs = NULL, queue_reason = ?, version = version + 1, updated_at = ? WHERE id = ?",
			).run(queueReason, iso(now), task.id);
			appendEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: lease.attempt,
				event: "dispatch.reservation_expired",
				actor,
				detail: { ...priorDetail, dispatchState, terminal: false, queueReason },
			});
			reaped.push({
				task_id: task.id,
				reason: dispatchState === "unknown" ? "spawn-unknown-expired" : "reservation-expired",
				state: "todo",
			});
			continue;
		}
		db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(task.id);
		db.prepare("DELETE FROM leases WHERE task_id = ?").run(task.id);
		const exhausted = Number(task.attempt) >= Number(task.max_attempts);
		const dispatchedLease = Boolean(lease.dispatch_state);
		let nextState;
		let queueReason = null;
		if (exhausted) {
			// 旧手动 claim 保持 legacy：blocked + needs=max-attempts；派发租约按设计终态 failed。
			nextState = dispatchedLease ? "failed" : "blocked";
			if (dispatchedLease) {
				db.prepare(
					"UPDATE tasks SET state = 'failed', needs = NULL, last_error = ?, queue_reason = NULL, finished_at = ?, version = version + 1, updated_at = ? WHERE id = ?",
				).run("lease-expired", iso(now), iso(now), task.id);
			} else {
				db.prepare("UPDATE tasks SET state = ?, needs = ?, version = version + 1, updated_at = ? WHERE id = ?").run(
					nextState,
					`max-attempts:${task.attempt}`,
					iso(now),
					task.id,
				);
			}
		} else {
			nextState = "todo";
			queueReason = "lease-expired";
			db.prepare(
				"UPDATE tasks SET state = 'todo', needs = NULL, queue_reason = ?, last_error = NULL, version = version + 1, updated_at = ? WHERE id = ?",
			).run(queueReason, iso(now), task.id);
		}
		appendEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt: lease.attempt,
			event: nextState === "blocked" ? "lease.reaped.blocked" : "lease.reaped",
			actor,
			detail: { ...priorDetail, dispatchState: lease.dispatch_state ?? null, exhausted, queueReason },
		});
		if (dispatchedLease && exhausted) {
			appendEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: lease.attempt,
				event: "failed",
				actor,
				detail: { gate: "lease", summary: "lease-expired" },
			});
		}
		if (exhausted && Array.isArray(notifications)) {
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
			notifications.push({
				task: fresh ?? { ...task, state: nextState, version: task.version + 1 },
				attempt: lease.attempt,
				event: dispatchedLease ? "failed" : "blocked",
				summary: dispatchedLease ? "lease-expired" : `max-attempts:${task.attempt}`,
				input: null,
			});
		}
		reaped.push({ task_id: task.id, reason, state: nextState });
	}
	reaped.push(...reapMembersInTx(db, { now, host, actor, notifications }));
	return reaped;
}

export function reapExpired(opts = {}) {
	const env = opts.env ?? process.env;
	const clock = resolveClock(opts);
	const now = clock();
	const host = opts.host ?? hostName();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			const reaped = reapInTx(db, { now, host, notifications: pending, cooldownMs: spawnCooldownMs(env), force: opts.force === true });
			return { ok: true, reaped };
		});
	} finally {
		if (own) db.close();
	}
}
