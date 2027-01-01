// An evidenced unit of progress ends the current lease, not the whole task.
import { inChildProcess } from "pi-plugin-kit";
import { currentReportRef } from "../report.mjs";
import { openWriteDb } from "../../db.mjs";
import { hasMemberInput, inputError, retiredMembers, stateError } from "../../errors.mjs";
import { runLeaseWrite } from "../reap.mjs";
import { INTENTS, parseRounds, roundStatus } from "../rounds.mjs";
import { appendEvent, checkExpectedVersion, decorate, iso, normalizeEvidence, parseCheckpointsInput, requireLease, requireTask } from "../state.mjs";

function roundWrite(id, input, opts, write) {
	if (hasMemberInput(input, opts)) return retiredMembers();
	if (!id || input.force || opts.force) return inputError("invalid-round", "a task id is required; cannot force a round change");
	const env = opts.env ?? process.env;
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	try {
		return runLeaseWrite(db, env, opts, (pending, now) => {
			const { task, error } = requireTask(db, id);
			if (error) return error;
			if (task.archived_at) return stateError("task-archived", `task ${id} is archived`);
			const conflict = checkExpectedVersion(task, input.expectedVersion ?? opts.expectedVersion);
			if (conflict) return conflict;
			const result = write(db, task, now);
			if (!result.ok) return result;
			const fresh = db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
			// With automatic dispatch off the scheduler must know a new round is ready.
			// Do not send an intermediate wake-up during an automatic relay.
			if (result.followup && (fresh.state === "follow-up" ||
				!db.prepare("SELECT auto_dispatch FROM board_config WHERE board=?").get(task.board)?.auto_dispatch)) {
				pending.push({ task: fresh, attempt: task.attempt, event: fresh.state,
					followupEventId: result.followup.eventId, intent: result.followup.intent });
			}
			return { ...result, task: decorate(db, fresh, { now }) };
		});
	} finally {
		if (!opts.db) db.close();
	}
}

export function advanceTask(id, token, input = {}, opts = {}) {
	return roundWrite(id, input, opts, (db, task, now) => {
		const { lease, error } = requireLease(db, task, token);
		if (error) return error;
		if (lease.token !== task.last_token) return stateError("invalid-token", "task and lease no longer match");
		if (input.rounds !== undefined) return inputError("invalid-rounds", "advance cannot grant more rounds");
		const intent = input.intent;
		if (!INTENTS.includes(intent)) return inputError("invalid-intent", `intent must be ${INTENTS.join("|")}`);
		const summary = typeof input.summary === "string" ? input.summary.trim() : "";
		const next = typeof input.next === "string" ? input.next.trim() : "";
		const evidence = normalizeEvidence(input.evidence);
		if (!summary || !next || !evidence.length || summary.length > 1000 || Buffer.byteLength(JSON.stringify({ summary, next, evidence })) > 8192) {
			return inputError("invalid-followup", "advance requires --summary (≤1000 chars), --evidence and --next (≤8 KiB combined)");
		}
		const percent = input.percent === undefined ? task.progress
			: typeof input.percent === "string" && /^\d+$/.test(input.percent) ? Number(input.percent) : input.percent;
		if (!Number.isInteger(percent) || percent < 0 || percent >= 100) return inputError("invalid-percent", "unfinished progress must be 0..99");
		const parsed = input.checkpoints === undefined ? null : parseCheckpointsInput(input.checkpoints);
		if (parsed?.error) return inputError("invalid-checkpoints", parsed.error);
		const { round = 1, roundLimit = 1, roundAttempt = task.attempt } = roundStatus(db, task);
		const state = round < roundLimit ? "todo" : "follow-up";
		const detail = { round, roundLimit, roundAttempt, intent, summary, evidence, next, percent };
		const checkpoints = parsed ? JSON.stringify(parsed.checkpoints) : task.checkpoints_json;
		if (JSON.stringify(detail).includes(lease.token) || checkpoints?.includes(lease.token)) {
			return inputError("invalid-followup", "remove lease credentials from the round handoff");
		}
		db.prepare("DELETE FROM resource_locks WHERE task_id=?").run(id);
		db.prepare("DELETE FROM leases WHERE task_id=?").run(id);
		db.prepare(`UPDATE tasks SET state=?, progress=?, progress_note=?, checkpoints_json=?,
			last_token=NULL, queue_reason=NULL, needs=NULL, last_error=NULL, result_summary=NULL, result_json=NULL,
			finished_at=NULL, updated_at=?, version=version+1 WHERE id=?`)
			.run(state, percent, summary, checkpoints, iso(now), id);
		const eventId = appendEvent(db, { now, board: task.board, taskId: id, attempt: task.attempt,
			event: "advance", actor: lease.owner, detail });
		return { ok: true, followup: { ...detail, eventId, attempt: task.attempt } };
	});
}

// Only a fresh, explicit decision about this exact pause may extend a batch.
export function continueTask(id, input = {}, opts = {}) {
	const rounds = parseRounds(input.rounds);
	if (!rounds) return inputError("invalid-rounds", "rounds must be 1..20");
	if (!Number.isSafeInteger(input.eventId)) return inputError("invalid-event", "continue requires --event from task.followup.eventId");
	const env = opts.env ?? process.env;
	if (env.PI_TASKBOARD_WORKER === "1" || inChildProcess(env) || input.token !== undefined) {
		return stateError("worker-context", "a dispatched worker cannot authorize the next batch");
	}
	return roundWrite(id, input, opts, (db, task, now) => {
		if (task.state !== "follow-up") return stateError("invalid-state", `task ${id} is not waiting for follow-up`);
		const worker = currentReportRef(db, id);
		if (worker && worker.transport !== "claim" && worker.session === (opts.sessionId ?? env.PI_SESSION_ID)) {
			return stateError("worker-context", "a dispatched worker cannot authorize the next batch");
		}
		const { followup } = roundStatus(db, task);
		if (!followup || followup.eventId !== input.eventId) return stateError("stale-followup", "check the current followup.eventId with show");
		db.prepare("UPDATE tasks SET state='todo', updated_at=?, version=version+1 WHERE id=?").run(iso(now), id);
		appendEvent(db, { now, board: task.board, taskId: id, attempt: task.attempt, actor: input.actor,
			event: "continue", detail: { eventId: input.eventId, rounds } });
		return { ok: true };
	});
}
