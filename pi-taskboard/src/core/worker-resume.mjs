// Explicit resume of a local headless worker session frozen by pid-gone.
// Same logical session, new process generation, new token and worker ref.
// Never replays work, never changes attempt/progress/locks/budget.
import crypto from "node:crypto";
import fs from "node:fs";
import { canonPath, procStart } from "pi-plugin-kit";
import { openWriteDb } from "../db.mjs";
import { inputError, stateError } from "../errors.mjs";
import { appendEvent, boardEnabled, decorate, hasMembers, hostName, iso, latestReview, parseCheckpointsJson, resolveClock } from "./state.mjs";
import { roundStatus } from "./rounds.mjs";
import { runWrite } from "./tx.mjs";
import { localWriterGone } from "./review.mjs";
import { newWorkerRef, sessionFileMatches, workerBriefPath } from "./worker-binding.mjs";
import { buildWorkerBrief, writeBriefFile } from "./dispatch.mjs";

function fdIsWrite(infoPath) {
	try {
		const text = fs.readFileSync(infoPath, "utf8");
		const match = /^flags:\s*([0-7]+)/m.exec(text);
		if (!match) return false;
		return (Number.parseInt(match[1], 8) & 3) !== 0;
	} catch {
		return false;
	}
}

/** Other live local processes with this session file open for writing. */
function otherSessionWriters(sessionFile, selfPid) {
	let target;
	try {
		target = fs.realpathSync(sessionFile);
	} catch {
		return [];
	}
	let entries;
	try {
		entries = fs.readdirSync("/proc");
	} catch {
		return [];
	}
	const writers = [];
	for (const name of entries) {
		if (!/^\d+$/.test(name)) continue;
		const pid = Number(name);
		if (pid === selfPid) continue;
		let fds;
		try {
			fds = fs.readdirSync(`/proc/${pid}/fd`);
		} catch {
			continue;
		}
		for (const fd of fds) {
			let link;
			try {
				link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
			} catch {
				continue;
			}
			const candidate = link.endsWith(" (deleted)") ? link.slice(0, -10) : link;
			if (candidate !== target) continue;
			if (!fdIsWrite(`/proc/${pid}/fdinfo/${fd}`)) continue;
			writers.push(pid);
			break;
		}
	}
	return writers;
}

function validHost(host, env) {
	if (!host || typeof host !== "object") return null;
	const sessionId = typeof host.sessionId === "string" ? host.sessionId.trim() : "";
	const sessionFile = typeof host.sessionFile === "string" ? host.sessionFile.trim() : "";
	const cwd = typeof host.cwd === "string" ? host.cwd.trim() : "";
	const pid = host.pid;
	if (!sessionId || !sessionFile || !cwd || !Number.isSafeInteger(pid) || pid <= 0) return null;
	const start = typeof host.procStart === "string" && host.procStart ? host.procStart : procStart(pid);
	if (!start) return null;
	if (pid === process.pid && start !== procStart(process.pid)) return null;
	return { sessionId, sessionFile, cwd: canonPath(cwd, env), pid, procStart: start };
}

/**
 * Resume a frozen local headless task from the exact original Pi session.
 * host identity comes from the live Pi host, never from title/argv alone.
 */
export function resumeTask(id, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const clock = resolveClock(opts);
	const eventId = Number(input.eventId);
	if (!id || !Number.isSafeInteger(eventId) || eventId <= 0) {
		return inputError("invalid-resume", "resume requires a task id and the freeze event id (--event N)");
	}
	const host = validHost(input.host, env);
	if (!host) {
		return stateError("host-required", "resume requires the live Pi host identity from the same session (/board resume <id> --event N)");
	}
	const hostname = opts.host ?? hostName();
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	let briefPath = null;
	try {
		const result = runWrite(db, env, clock, (_, now) => {
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			if (!task) return stateError("task-not-found", `task not found: ${id}`);
			if (hasMembers(db, id)) return stateError("members-retired", "Legacy member sessions are read-only");
			if (task.archived_at) return stateError("not-frozen", `task ${id} is archived`);
			if (task.state !== "review-required") {
				return stateError("not-frozen", `task ${id} is ${task.state}, not review-required`);
			}
			const review = latestReview(db, id);
			if (!review || review.eventId !== eventId || task.attempt !== review.attempt) {
				return stateError("stale-review", `review event ${eventId} is not current; inspect taskboard show --json`);
			}
			if (review.reason !== "pid-gone") {
				return stateError("resume-reason", `review reason is ${review.reason}, not pid-gone`);
			}
			const later = db.prepare(`SELECT 1 AS x FROM events WHERE task_id = ? AND id > ? AND event NOT LIKE 'notify.%' LIMIT 1`).get(id, eventId);
			if (later) {
				return stateError("stale-review", "a newer taskboard event exists after the freeze; refusing to resume");
			}
			const writers = Array.isArray(review.writers) ? review.writers : [];
			if (writers.length !== 1) return stateError("resume-unsupported", "resume supports a single local writer only");
			const writer = writers[0];
			if (writer.transport !== "headless" || !["spawned", "resumed"].includes(writer.dispatchState)) {
				return stateError("resume-unsupported", "only local headless worker sessions can resume");
			}
			if (!writer.sessionId || writer.runId !== writer.sessionId) {
				return stateError("resume-unsupported", "writer has no exact Pi session identity");
			}
			if (writer.sessionId !== host.sessionId) {
				return stateError("session-mismatch", `resume requires the original session ${writer.sessionId}`);
			}
			if (!sessionFileMatches(host.sessionFile, writer.sessionId, task.cwd, env)) {
				return stateError("session-mismatch", "session file does not match the original session and workspace");
			}
			if (host.cwd !== canonPath(task.cwd, env)) {
				return stateError("cwd-mismatch", `resume requires the original workspace ${task.cwd}`);
			}
			if (!boardEnabled(db, task.board)) return stateError("board-disabled", `board ${task.board} is disabled`);
			if (task.expires_at && Date.parse(task.expires_at) <= now) {
				return stateError("task-stale", `task ${id} expired at ${task.expires_at}`);
			}
			const expiresAtOld = Date.parse(writer.expiresAt);
			if (!(expiresAtOld > now)) {
				return stateError("resume-expired", "the original lease has already expired; use review instead");
			}
			if (writer.host !== hostname || !Number.isSafeInteger(writer.pid) || writer.pid <= 0 || !localWriterGone(writer, hostname)) {
				return stateError("writer-live", "the original writer is still running or not confirmed local; retain the hold");
			}
			if (db.prepare("SELECT 1 AS x FROM leases WHERE task_id = ? LIMIT 1").get(id)) {
				return stateError("writer-live", "a live lease already exists for this task");
			}
			if (otherSessionWriters(host.sessionFile, process.pid).length > 0) {
				return stateError("writer-live", "another local process has the session file open for writing");
			}
			const ttlSec = Math.max(1, Math.min(86400,
				Number.isInteger(writer.ttlSec) && writer.ttlSec > 0 ? writer.ttlSec : Math.ceil((expiresAtOld - now) / 1000)));
			const expiresAt = iso(now + ttlSec * 1000);
			const attempt = Number(task.attempt);
			const token = crypto.randomBytes(16).toString("hex");
			const workerRef = newWorkerRef(attempt);
			briefPath = workerBriefPath(env, id, workerRef);
			const checkpoints = parseCheckpointsJson(task.checkpoints_json);
			const checkpointText = checkpoints.length ? `；检查点：${checkpoints.map(c => `${c.id}=${c.status}`).join(", ")}` : "";
			const continuation = `原会话因 pid-gone 冻结后显式续接（事件 ${eventId}）。当前进度 ${task.progress}%${checkpointText}。先核对断流前的工具调用与落盘副作用，不要重放未确认的操作。`;
			const brief = buildWorkerBrief({ ...task, ...roundStatus(db, task) }, { attempt, workerRef, transport: "headless", continuation });
			try {
				writeBriefFile(briefPath, brief);
			} catch (error) {
				return stateError("brief-write-failed", String(error?.message ?? error));
			}
			db.prepare(`INSERT INTO leases(task_id, attempt, token, owner, session_id, pid, proc_start, host,
				claimed_at, heartbeat_at, expires_at, ttl_sec, transport, run_id, agent, brief_path, dispatch_state, spawn_error, log_path)
				VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
				id, attempt, token, writer.owner ?? host.sessionId, host.sessionId, host.pid, host.procStart, hostname,
				iso(now), iso(now), expiresAt, ttlSec, "headless", host.sessionId, null,
				briefPath, "resumed", null, writer.logPath ?? null,
			);
			db.prepare("UPDATE resource_locks SET token = ? WHERE task_id = ?").run(token, id);
			const changed = db.prepare(`UPDATE tasks SET state = 'doing', needs = NULL, queue_reason = NULL, last_token = ?,
				updated_at = ?, version = version + 1 WHERE id = ? AND state = 'review-required' AND version = ?`)
				.run(token, iso(now), id, task.version);
			if (changed.changes !== 1) return stateError("stale-review", "task changed while resuming");
			appendEvent(db, {
				now, board: task.board, taskId: id, attempt, actor: host.sessionId, event: "dispatch.resumed",
				detail: {
					transport: "headless", eventId, runId: host.sessionId, sessionId: host.sessionId,
					pid: host.pid, procStart: host.procStart, briefPath, logPath: writer.logPath ?? null,
					previousPid: writer.pid, previousProcStart: writer.proc_start ?? null,
					ttlSec, reason: "pid-gone",
				},
			});
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return {
				ok: true, board: task.board, task: decorate(db, fresh, { now }),
				token, workerRef, briefFile: briefPath, attempt, ttlSec, expiresAt,
			};
		});
		if (result?.ok === false && briefPath) {
			try { fs.unlinkSync(briefPath); } catch { /* ignore */ }
		}
		return result;
	} catch (error) {
		if (briefPath) {
			try { fs.unlinkSync(briefPath); } catch { /* ignore */ }
		}
		return stateError("resume-failed", String(error?.message ?? error));
	} finally {
		if (own) db.close();
	}
}
