// core/reap.mjs —— 租约/预留回收：TTL 到期、本机 pid 已死（宽限 5s，pidAlive 核 procStart）、跨 host 只按 TTL。
import { pidAlive } from "pi-plugin-kit";

import { openDb } from "../db.mjs";
import { appendEvent, hostName, iso } from "./state.mjs";
import { reapMembersInTx } from "./tasks-write/member-run.mjs";
import { runWrite } from "./tx.mjs";

const DEAD_PID_GRACE_MS = 5000;

/** 租约回收：TTL 到期 / 本机 pid 已死（超 5s 宽限，pidAlive 核 procStart）/ 跨 host 只按 TTL。 */
export function reapInTx(db, { now, host, actor = "reap", notifications }) {
	const reaped = [];
	const leases = db.prepare("SELECT * FROM leases").all();
	for (const lease of leases) {
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(lease.task_id);
		if (!task) {
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(lease.task_id);
			continue;
		}
		const expired = Date.parse(lease.expires_at) <= now;
		const age = now - Date.parse(lease.claimed_at);
		let gone = false;
		if (!expired && lease.host === host && lease.pid && age > DEAD_PID_GRACE_MS) {
			try {
				gone = !pidAlive(Number(lease.pid), lease.proc_start || undefined);
			} catch {
				gone = false;
			}
		}
		if (!expired && !gone) continue;
		const reason = expired ? "expired" : "pid-gone";
		db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(task.id);
		db.prepare("DELETE FROM leases WHERE task_id = ?").run(task.id);
		const exhausted = task.attempt >= task.max_attempts;
		const nextState = exhausted ? "blocked" : "todo";
		db.prepare("UPDATE tasks SET state = ?, needs = ?, version = version + 1, updated_at = ? WHERE id = ?").run(
			nextState,
			exhausted ? `max-attempts:${task.attempt}` : null,
			iso(now),
			task.id,
		);
		appendEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt: lease.attempt,
			event: exhausted ? "lease.reaped.blocked" : "lease.reaped",
			actor,
			detail: { reason, attempt: lease.attempt },
		});
		if (exhausted && Array.isArray(notifications)) {
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
			notifications.push({
				task: fresh ?? { ...task, state: nextState, version: task.version + 1 },
				attempt: lease.attempt,
				event: "blocked",
				summary: `max-attempts:${task.attempt}`,
				input: null,
			});
		}
		reaped.push({ task_id: task.id, reason, state: nextState });
	}
	const reservations = db.prepare("SELECT * FROM reservations").all();
	for (const res of reservations) {
		if (Date.parse(res.expires_at) > now) continue;
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(res.task_id);
		db.prepare("DELETE FROM reservations WHERE task_id = ?").run(res.task_id);
		if (task && task.state === "reserved") {
			db.prepare("UPDATE tasks SET state = 'todo', queue_reason = 'reservation-expired', version = version + 1, updated_at = ? WHERE id = ?").run(
				iso(now),
				task.id,
			);
			appendEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: res.attempt,
				event: "reservation.expired",
				actor,
				detail: { reason: "expired" },
			});
			reaped.push({ task_id: task.id, reason: "reservation-expired", state: "todo" });
		}
	}
	reaped.push(...reapMembersInTx(db, { now, host, actor, notifications }));
	return reaped;
}

export function reapForPump(db, ctx) {
	return reapInTx(db, ctx);
}

export function reapExpired(opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const host = opts.host ?? hostName();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			const reaped = reapInTx(db, { now, host, notifications: pending });
			return { ok: true, reaped };
		});
	} finally {
		if (own) db.close();
	}
}
