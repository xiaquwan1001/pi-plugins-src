// A lease is permission to report, not proof that a writer has stopped.
// The v10 event id is the review generation (attempt may be reset by retry).
import { pidAlive } from "pi-plugin-kit";
import { openDb } from "../db.mjs";
import { inputError, stateError } from "../errors.mjs";
import { appendEvent, decorate, hostName, iso, latestReview, resolveClock } from "./state.mjs";
import { runWrite } from "./tx.mjs";

export function localWriterGone(row, host) {
	if (row.host !== host || !Number.isSafeInteger(row.pid) || row.pid <= 0) return false;
	try {
		return !pidAlive(row.pid, row.proc_start || undefined);
	} catch {
		return false;
	}
}

function writerIdentity(row) {
	// A reservation records the dispatcher, not the worker. Never infer exit
	// of a remote process from the dispatcher's PID or the presence registry.
	const local = !row.transport || (row.transport === "headless" && ["spawned", "resumed"].includes(row.dispatch_state));
	return {
		memberId: row.member_id ?? null, attempt: row.attempt, owner: row.owner,
		sessionId: row.session_id, runId: row.run_id ?? null, transport: row.transport ?? null,
		dispatchState: row.dispatch_state ?? null, expiresAt: row.expires_at,
		briefPath: row.brief_path ?? null, logPath: row.log_path ?? null, ttlSec: row.ttl_sec ?? null,
		...(local ? { host: row.host, pid: row.pid, proc_start: row.proc_start } : {}),
	};
}

export function freezeWriters(db, task, rows, { now, reason, actor, notifications }) {
	const locks = db.prepare("SELECT resource, amount FROM resource_locks WHERE task_id=? ORDER BY resource").all(task.id);
	const eventId = appendEvent(db, {
		now, board: task.board, taskId: task.id, attempt: task.attempt, event: "lease.review_required", actor,
		detail: { reason, locks, writers: rows.map(writerIdentity) },
	});
	db.prepare("DELETE FROM leases WHERE task_id=?").run(task.id);
	db.prepare(`UPDATE task_members SET state='review-required', token=NULL, reserve_token=NULL,
		updated_at=?, version=version+1 WHERE task_id=? AND state IN ('doing','reserved')`).run(iso(now), task.id);
	const frozen = db.prepare(`UPDATE tasks SET state='review-required', last_token=NULL, needs=?, queue_reason=NULL,
		updated_at=?, version=version+1 WHERE id=? RETURNING *`).get(`review event ${eventId}: ${reason}`, iso(now), task.id);
	// One notification per hold, not per writer. Only runWrite flushes it after commit.
	notifications?.push({ task: frozen, event: frozen.state, reviewEventId: eventId });
	return { task_id: task.id, reason, state: "review-required", eventId };
}

/** Operator attestation, not a retry. Only an explicit subsequent action can requeue work. */
export function reviewTask(id, { eventId, actor, evidence } = {}, opts = {}) {
	const env = opts.env ?? process.env;
	if (env.PI_TASKBOARD_WORKER === "1") return stateError("worker-review", "a worker cannot release a review hold");
	if (!Number.isSafeInteger(eventId) || eventId <= 0 || typeof actor !== "string" || !actor.trim() ||
		typeof evidence !== "string" || !evidence.trim()) {
		return inputError("invalid-review", "review requires an event id, reviewer and evidence that all writers have exited");
	}
	const db = opts.db ?? openDb({ env });
	try {
		return runWrite(db, env, resolveClock(opts), (_, now) => {
			const task = db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
			const review = task?.state === "review-required" && latestReview(db, id);
			if (!review || eventId !== review.eventId || task.attempt !== review.attempt) {
				return stateError("stale-review", "review no longer current; inspect taskboard show --json");
			}
			const host = opts.host ?? hostName();
			if (review.writers.some(w => w.host === host && w.pid && !localWriterGone(w, host))) {
				return stateError("writer-live", "a recorded writer is still running; retain locks");
			}
			db.prepare("DELETE FROM resource_locks WHERE task_id=?").run(id);
			db.prepare(`UPDATE task_members SET state='blocked', updated_at=?, version=version+1
				WHERE task_id=? AND state='review-required'`).run(iso(now), id);
			db.prepare(`UPDATE tasks SET state='blocked', needs='reviewed: verify results before retry',
				updated_at=?, version=version+1 WHERE id=?`).run(iso(now), id);
			appendEvent(db, { now, board: task.board, taskId: id, attempt: task.attempt, actor: actor.trim(),
				event: "lease.reviewed", detail: { eventId, evidence: evidence.trim().slice(0, 2000) } });
			return { ok: true, task: decorate(db, db.prepare("SELECT * FROM tasks WHERE id=?").get(id), { now }) };
		});
	} finally {
		if (!opts.db) db.close();
	}
}
