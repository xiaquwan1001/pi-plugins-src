// A handoff is a change of writer, NOT a dispatch, claim, release or retry.
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { inChildProcess, procStart } from "pi-plugin-kit";
import { dbFile } from "../paths.mjs";
import { openWriteDb } from "../db.mjs";
import { appendEvent, hostName, iso, requireLease } from "./state.mjs";
import { roundStatus } from "./rounds.mjs";
import { runWrite } from "./tx.mjs";
import { WorkerBinding, newWorkerRef, workerBriefPath } from "./worker-binding.mjs";
import { buildWorkerBrief, spawnHeadless, writeBriefFile } from "./dispatch.mjs";

// Use the same binding as CLI writes, plus this exact Pi process and workspace.
// Never infer authority from task title, parentSession, audit or a caller-supplied id.
function current(db, source, env, now) {
	const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(env.PI_TASKBOARD_TASK_ID);
	if (!task || task.archived_at || task.cwd !== source.cwd || (task.expires_at && !(Date.parse(task.expires_at) > now))) return;
	const proof = new WorkerBinding(env.PI_TASKBOARD_WORKER_REF, { ...env, PI_SESSION_ID: source.sessionId });
	const { lease } = requireLease(db, task, proof);
	if (lease?.transport !== "headless" || lease.host !== hostName() || lease.pid !== process.pid ||
		(lease.proc_start && lease.proc_start !== procStart()) || !(Date.parse(lease.expires_at) > now)) return;
	return { task, ttlSec: lease.ttl_sec };
}

/** Returns only a session-bound operation on the local event bus, never a transferable credential. */
export function workerHandoff(source, { env = process.env, clock = Date.now } = {}) {
	if (source?.mode !== "print" || env.PI_TASKBOARD_WORKER !== "1" || inChildProcess(env) ||
		!source.sessionId || source.sessionId !== env.PI_TASKBOARD_RUN_ID || !env.PI_TASKBOARD_WORKER_REF || !env.PI_TASKBOARD_TASK_ID) return;
	let db;
	try {
		db = new DatabaseSync(dbFile(env), { readOnly: true });
		if (!current(db, source, env, clock())) return;
	} catch {
		return;
	} finally {
		db?.close();
	}
	return input => transfer(source, input, env, clock);
}

async function transfer(source, { brief, model, signal }, env, clock) {
	const refused = reason => ({ ok: false, reason });
	let db, child, committed = false;
	try {
		const opened = openWriteDb({ env });
		if (opened.error) return opened.error;
		db = opened.db;
		const at = clock();
		const task = current(db, source, env, at)?.task;
		if (!task || signal?.aborted) return refused("worker-stale");
		const { id, attempt, board } = task;
		const workerRef = newWorkerRef(attempt);
		const briefPath = workerBriefPath(env, id, workerRef);
		// Rebuild the assignment from the board, never concatenate the chain of old briefs.
		writeBriefFile(briefPath, buildWorkerBrief({ ...task, ...roundStatus(db, task) }, { attempt, workerRef, transport: "headless", continuation: brief }));
		child = await spawnHeadless({ task, briefPath, attempt, workerRef, env, replacement: { ...model, at } });
		if (child.kind !== "success") return refused(child.reasonCode);
		const { runId, workerPid, workerProcStart, logPath } = child;
		const result = runWrite(db, env, clock(), () => {
			// BEGIN IMMEDIATE acquired: the old process might have lost its lease during spawn.
			const now = clock();
			const live = current(db, source, env, now);
			if (!live || live.task.version !== task.version || signal?.aborted) return refused("worker-stale");
			const expiresAt = iso(now + live.ttlSec * 1000);
			const token = crypto.randomBytes(16).toString("hex");
			db.prepare(`UPDATE leases SET token=?, session_id=?, run_id=?, pid=?, proc_start=?, brief_path=?, log_path=?,
				claimed_at=?, heartbeat_at=?, expires_at=? WHERE task_id=?`)
				.run(token, runId, runId, workerPid, workerProcStart, briefPath, logPath, iso(now), iso(now), expiresAt, id);
			db.prepare("UPDATE tasks SET last_token=?, updated_at=?, version=version+1 WHERE id=?").run(token, iso(now), id);
			db.prepare("UPDATE resource_locks SET token=? WHERE task_id=?").run(token, id);
			appendEvent(db, { now, board, taskId: id, attempt, actor: source.sessionId, event: "dispatch.handoff",
				detail: { transport: "headless", fromSessionId: source.sessionId, runId, pid: workerPid, briefPath, logPath } });
			return { ok: true, id, board };
		});
		if (!result.ok) return result;
		committed = true;
		// Do not undo a committed transfer or try a second launch on ambiguous delivery.
		const delivered = await child.deliver();
		return { ok: true, sessionId: runId, briefFile: briefPath, delivered };
	} catch {
		return committed ? { ok: true, sessionId: child.runId, delivered: false } : refused("worker-handoff-failed");
	} finally {
		if (!committed && child?.kind === "success") child.cancel(); // empty stdin, no model request
		db?.close();
	}
}
