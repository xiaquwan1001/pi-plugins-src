// core/tasks-write/lifecycle.mjs —— 释放/提升/重开/取消的状态流转。
import { openDb, withTx } from "../../db.mjs";
import { stateError } from "../../errors.mjs";
import { reapInTx } from "../reap.mjs";
import {
	TERMINAL,
	iso,
	hostName,
	appendEvent,
	decorate,
	requireTask,
	requireLease,
	leaseOf,
	validateNotifyOverride,
} from "../state.mjs";
import { runWrite, refreshPointers } from "../tx.mjs";

export function releaseTask(id, token, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host: opts.host ?? hostName(), notifications: pending });
			const found = requireTask(db, id);
			if (found.error) return found.error;
			const leaseAns = requireLease(db, found.task, token);
			if (leaseAns.error) return leaseAns.error;
			db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(id);
			db.prepare("UPDATE tasks SET state = 'todo', updated_at = ?, version = version + 1 WHERE id = ?").run(iso(now), id);
			appendEvent(db, {
				now,
				board: found.task.board,
				taskId: id,
				attempt: found.task.attempt,
				event: "release",
				actor: leaseAns.lease.owner,
				detail: null,
			});
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
	} finally {
		if (own) db.close();
	}
}

export function promoteTask(id, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const result = withTx(db, () => {
			const found = requireTask(db, id);
			if (found.error) return found.error;
			if (found.task.state !== "new") return stateError("invalid-state", `task ${id} is ${found.task.state}, not new`);
			db.prepare("UPDATE tasks SET state = 'todo', updated_at = ?, version = version + 1 WHERE id = ?").run(iso(now), id);
			appendEvent(db, { now, board: found.task.board, taskId: id, event: "promote", actor: opts.actor ?? null });
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
		if (result && result.ok !== false) refreshPointers(db, env, now);
		return result;
	} finally {
		if (own) db.close();
	}
}

export function reopenTask(id, mode, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host: opts.host ?? hostName(), notifications: pending });
			const found = requireTask(db, id);
			if (found.error) return found.error;
			if (found.task.archived_at) return stateError("task-archived", `task ${id} is archived; cannot reopen`);
			const state = found.task.state;
			if (mode === "unblock" && state !== "blocked") return stateError("invalid-state", `task ${id} is ${state}, not blocked`);
			if (mode === "retry" && !(state === "failed" || state === "blocked" || state === "cancelled")) {
				return stateError("invalid-state", `task ${id} is ${state}, not retryable`);
			}
			db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM reservations WHERE task_id = ?").run(id);
			const resetAttempt = mode === "retry" || String(found.task.needs ?? "").startsWith("max-attempts:");
			db.prepare(
				resetAttempt
					? "UPDATE tasks SET state = 'todo', attempt = 0, last_token = NULL, needs = NULL, last_error = NULL, finished_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?"
					: "UPDATE tasks SET state = 'todo', needs = NULL, last_error = NULL, finished_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?",
			).run(iso(now), id);
			appendEvent(db, { now, board: found.task.board, taskId: id, event: mode, actor: opts.actor ?? null });
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
	} finally {
		if (own) db.close();
	}
}

export function cancelTask(id, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const invalidNotify = validateNotifyOverride(input);
	if (invalidNotify) return invalidNotify;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host: opts.host ?? hostName(), notifications: pending });
			const found = requireTask(db, id);
			if (found.error) return found.error;
			const task = found.task;
			if (TERMINAL.has(task.state)) return stateError("invalid-state", `task ${id} is already ${task.state}`);
			const lease = leaseOf(db, id);
			const tokenOk = Boolean(input.token && task.last_token === input.token && lease?.token === input.token);
			const ownerOk = Boolean(input.owner && task.created_by && input.owner === task.created_by);
			if (!tokenOk && !ownerOk && input.force !== true) {
				return stateError("invalid-token", "cancel requires a matching token, the creator owner, or --force");
			}
			db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM reservations WHERE task_id = ?").run(id);
			db.prepare("UPDATE tasks SET state = 'cancelled', finished_at = ?, updated_at = ?, version = version + 1 WHERE id = ?").run(
				iso(now),
				iso(now),
				id,
			);
			appendEvent(db, { now, board: task.board, taskId: id, attempt: task.attempt, event: "cancelled", actor: input.owner ?? null });
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			pending.push({ task: fresh, attempt: fresh.attempt, event: "cancelled", summary: "(cancelled)", input });
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
	} finally {
		if (own) db.close();
	}
}

/** 元数据更新（无需 token，recorded as `update` event）：等级/优先级/到期/失效/标题。 */
