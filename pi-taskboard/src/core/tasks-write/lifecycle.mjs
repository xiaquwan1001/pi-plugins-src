// core/tasks-write/lifecycle.mjs —— 释放/提升/重开/取消的状态流转。
import { openDb, withTx } from "../../db.mjs";
import { inputError, stateError } from "../../errors.mjs";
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
	hasMembers,
	memberRows,
	parseMemberResult,
	validateNotifyOverride,
} from "../state.mjs";
import { releaseTaskLocksAndLeases } from "../members.mjs";
import { releaseMemberInTx } from "./member-run.mjs";
import { runWrite, refreshPointers } from "../tx.mjs";

function reopenMultiInTx(db, task, mode, { now, actor, force = false }) {
	const rows = memberRows(db, task.id);
	if (mode === "unblock") {
		for (const row of rows) {
			if (row.state !== "blocked") continue;
			db.prepare(
				`UPDATE task_members SET state = 'todo', needs = NULL, last_token = COALESCE(token, last_token), token = NULL,
				 reserve_token = NULL, reserve_expires_at = NULL, updated_at = ?, version = version + 1
				 WHERE task_id = ? AND member_id = ?`,
			).run(iso(now), task.id, row.member_id);
			appendEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: row.attempt,
				event: "member.unblock",
				actor,
				memberId: row.member_id,
				detail: null,
			});
		}
		releaseTaskLocksAndLeases(db, task.id);
		db.prepare(
			"UPDATE tasks SET state = 'todo', needs = NULL, last_error = NULL, finished_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?",
		).run(iso(now), task.id);
		appendEvent(db, { now, board: task.board, taskId: task.id, event: "unblock", actor });
	} else {
		const archivedResults = rows
			.filter((row) => row.result_json)
			.map((row) => ({ member_id: row.member_id, state: row.state, result: parseMemberResult(row) }));
		for (const row of rows) {
			db.prepare(
				`UPDATE task_members SET state = 'todo', attempt = 0, token = NULL, last_token = NULL, reserve_token = NULL,
				 reserve_expires_at = NULL, result_json = NULL, progress = 0, progress_note = NULL, checkpoints_json = '[]',
				 needs = NULL, owner = NULL, session_id = NULL, pid = NULL, proc_start = NULL, host = NULL, claimed_at = NULL,
				 heartbeat_at = NULL, expires_at = NULL, ttl_sec = NULL, finished_at = NULL, updated_at = ?, version = version + 1
				 WHERE task_id = ? AND member_id = ?`,
			).run(iso(now), task.id, row.member_id);
			appendEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: null,
				event: "member.reset",
				actor,
				memberId: row.member_id,
				detail: null,
			});
		}
		releaseTaskLocksAndLeases(db, task.id);
		db.prepare(
			`UPDATE tasks SET state = 'todo', attempt = 0, last_token = NULL, needs = NULL, last_error = NULL, finished_at = NULL,
			 result_summary = NULL, result_json = NULL, progress = 0, progress_note = NULL, checkpoints_json = '[]',
			 updated_at = ?, version = version + 1 WHERE id = ?`,
		).run(iso(now), task.id);
		appendEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			event: "retry",
			actor,
			detail: {
				...(archivedResults.length ? { archivedResults } : {}),
				...(force === true ? { forced: true, previousState: task.state } : {}),
			},
		});
	}
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
	return { ok: true, task: decorate(db, fresh, { now }) };
}

export function releaseTask(id, token, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const memberId = opts.member;
		const force = opts.force === true;
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host: opts.host ?? hostName(), notifications: pending });
			if (memberId !== undefined && memberId !== null && String(memberId).trim() !== "") {
				return releaseMemberInTx(db, { id, memberId: String(memberId).trim(), token, ctx: { now } });
			}
			const found = requireTask(db, id);
			if (found.error) return found.error;
			if (found.task.archived_at) return stateError("task-archived", `task ${id} is archived; cannot release`);
			const priorLease = leaseOf(db, id);
			let leaseAns = requireLease(db, found.task, token);
			let forced = false;
			if (leaseAns.error) {
				if (!force) return leaseAns.error;
				if (TERMINAL.has(found.task.state) || found.task.state === "new") {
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
		if (result && result.ok !== false) refreshPointers(db, env, now, result.task?.board ? { board: result.task.board } : {});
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
			const force = opts.force === true;
			if (mode === "unblock" && state !== "blocked") return stateError("invalid-state", `task ${id} is ${state}, not blocked`);
			if (mode === "retry" && !force && !(state === "failed" || state === "blocked" || state === "cancelled")) {
				return stateError("invalid-state", `task ${id} is ${state}, not retryable (use --force to reset a non-terminal task)`);
			}
			if (hasMembers(db, id)) return reopenMultiInTx(db, found.task, mode, { now, actor: opts.actor ?? null, force: opts.force });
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
			const multi = hasMembers(db, id);
			if (multi) {
				const rows = memberRows(db, id);
				const memberScope = input.member === undefined || input.member === null || String(input.member).trim() === "" ? null : String(input.member).trim();
				if (memberScope && !rows.some((r) => r.member_id === memberScope)) {
					return inputError("member-unknown", `member ${memberScope} not found on task ${id}`);
				}
				const tokenOk = Boolean(
					input.token &&
						(memberScope
							? rows.some((r) => r.member_id === memberScope && r.state === "doing" && r.token === input.token)
							: rows.some((r) => r.state === "doing" && r.token === input.token)),
				);
				const ownerOk = Boolean(input.owner && task.created_by && input.owner === task.created_by);
				if (!tokenOk && !ownerOk && input.force !== true) {
					return stateError("invalid-token", "cancel requires a matching token, the creator owner, or --force");
				}
				for (const row of rows) {
					if (["done", "failed", "cancelled"].includes(row.state)) continue;
					db.prepare(
						`UPDATE task_members SET state = 'cancelled', last_token = COALESCE(token, last_token), token = NULL,
						 reserve_token = NULL, reserve_expires_at = NULL, finished_at = ?, updated_at = ?, version = version + 1
						 WHERE task_id = ? AND member_id = ?`,
					).run(iso(now), iso(now), id, row.member_id);
					appendEvent(db, {
						now,
						board: task.board,
						taskId: id,
						attempt: row.attempt,
						event: "member.cancelled",
						actor: input.owner ?? null,
						memberId: row.member_id,
						detail: { reason: "task-cancelled" },
					});
				}
				releaseTaskLocksAndLeases(db, id);
				db.prepare("UPDATE tasks SET state = 'cancelled', finished_at = ?, updated_at = ?, version = version + 1 WHERE id = ?").run(
					iso(now),
					iso(now),
					id,
				);
				appendEvent(db, { now, board: task.board, taskId: id, attempt: task.attempt, event: "cancelled", actor: input.owner ?? null, detail: { aggregate: true } });
				const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
				pending.push({ task: fresh, attempt: fresh.attempt, event: "cancelled", summary: "(cancelled)", input });
				return { ok: true, task: decorate(db, fresh, { now }) };
			}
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
