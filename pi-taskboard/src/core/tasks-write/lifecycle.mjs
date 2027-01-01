// core/tasks-write/lifecycle.mjs —— 释放/提升/重开/取消的状态流转。
import { openWriteDb, withTx } from "../../db.mjs";
import { hasMemberInput, retiredMembers, stateError } from "../../errors.mjs";
import { runLeaseWrite } from "../reap.mjs";
import {
	TERMINAL,
	iso,
	appendEvent,
	decorate,
	requireTask,
	requireLease,
	leaseOf,
	validateNotifyOverride,
	checkExpectedVersion,
} from "../state.mjs";
import { refreshPointers } from "../tx.mjs";

export function releaseTask(id, token, opts = {}) {
	if (hasMemberInput(opts)) return retiredMembers();
	const env = opts.env ?? process.env;
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	try {
		const force = opts.force === true;
		return runLeaseWrite(db, env, opts, (_, now) => {
			const found = requireTask(db, id);
			if (found.error) return found.error;
			const versionErr = checkExpectedVersion(found.task, opts.expectedVersion);
			if (versionErr) return versionErr;
			if (found.task.archived_at) return stateError("task-archived", `task ${id} is archived; cannot release`);
			const priorLease = leaseOf(db, id);
			let leaseAns = requireLease(db, found.task, token);
			let forced = false;
			if (leaseAns.error) {
				if (!force) return leaseAns.error;
				if (TERMINAL.has(found.task.state) || ["new", "follow-up"].includes(found.task.state)) {
					return stateError("invalid-state", `task ${id} is ${found.task.state}, not releasable`);
				}
				forced = true;
				leaseAns = { lease: priorLease ?? null };
			}
			db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(id);
			db.prepare("UPDATE tasks SET state = 'todo', updated_at = ?, version = version + 1 WHERE id = ?").run(iso(now), id);
			appendEvent(db, {
				now,
				board: found.task.board,
				taskId: id,
				attempt: found.task.attempt,
				event: "release",
				actor: leaseAns.lease?.owner ?? opts.actor ?? "force",
				detail: forced
					? {
							forced: true,
							previousOwner: priorLease?.owner ?? null,
							previousSessionId: priorLease?.session_id ?? null,
							previousExpiresAt: priorLease?.expires_at ?? null,
						}
					: null,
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
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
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
		if (result && result.ok !== false) refreshPointers(db, env, now, result.task?.board ? { board: result.task.board } : {});
		return result;
	} finally {
		if (own) db.close();
	}
}

export function reopenTask(id, mode, opts = {}) {
	if (hasMemberInput(opts)) return retiredMembers();
	const env = opts.env ?? process.env;
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	try {
		return runLeaseWrite(db, env, opts, (_, now) => {
			const found = requireTask(db, id);
			if (found.error) return found.error;
			if (found.task.archived_at) return stateError("task-archived", `task ${id} is archived; cannot reopen`);
			const state = found.task.state;
			if (state === "follow-up") return stateError("invalid-state", "use continue with the current follow-up event");
			const force = opts.force === true;
			if (mode === "unblock" && state !== "blocked") return stateError("invalid-state", `task ${id} is ${state}, not blocked`);
			if (mode === "retry" && !force && !(state === "failed" || state === "blocked" || state === "cancelled")) {
				return stateError("invalid-state", `task ${id} is ${state}, not retryable (use --force to reset a non-terminal task)`);
			}
			db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(id);
			const resetAttempt = mode === "retry" || String(found.task.needs ?? "").startsWith("max-attempts:");
			db.prepare(
				resetAttempt
					? "UPDATE tasks SET state = 'todo', attempt = 0, last_token = NULL, needs = NULL, last_error = NULL, finished_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?"
					: "UPDATE tasks SET state = 'todo', needs = NULL, last_error = NULL, finished_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?",
			).run(iso(now), id);
			appendEvent(db, {
				now,
				board: found.task.board,
				taskId: id,
				attempt: resetAttempt ? 0 : found.task.attempt,
				event: mode,
				actor: opts.actor ?? null,
				...(force && mode === "retry" ? { detail: { forced: true, previousState: state } } : {}),
			});
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
	} finally {
		if (own) db.close();
	}
}

export function cancelTask(id, input = {}, opts = {}) {
	if (hasMemberInput(input, opts)) return retiredMembers();
	const env = opts.env ?? process.env;
	const invalidNotify = validateNotifyOverride(input);
	if (invalidNotify) return invalidNotify;
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	try {
		return runLeaseWrite(db, env, opts, (pending, now) => {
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
