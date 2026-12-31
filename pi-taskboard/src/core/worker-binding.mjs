// A dispatch ref identifies a generation, not a bearer credential. The caller
// must also match the local Pi run. As with manual claims, this fences stale
// workers, not a malicious same-uid process with access to the SQLite database.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverHeader } from "pi-session-jsonl";
import { canonPath, procAncestors, procStart } from "pi-plugin-kit";
import { withQueryDb, withRead } from "../db.mjs";
import { inputError } from "../errors.mjs";
import { briefsDir } from "../paths.mjs";

export function newWorkerRef(attempt) {
	// A forced retry can reset attempt, even when a peer session is reused.
	return `a${attempt}-${crypto.randomBytes(12).toString("hex")}`;
}

export function workerBriefPath(env, taskId, ref) {
	return path.join(briefsDir(env), `${taskId}-${ref}.md`);
}

/** Session file header must identify the exact session and its original workspace. */
export function sessionFileMatches(sessionFile, sessionId, cwd, env = process.env) {
	try {
		if (typeof sessionFile !== "string" || !path.isAbsolute(sessionFile) || !sessionId || !cwd) return false;
		if (!fs.lstatSync(sessionFile).isFile()) return false;
		const { header } = discoverHeader(sessionFile);
		if (!header || header.id !== sessionId) return false;
		if (typeof header.cwd !== "string" || !path.isAbsolute(header.cwd)) return false;
		return canonPath(header.cwd, env) === canonPath(cwd, env);
	} catch {
		return false;
	}
}

export class WorkerBinding {
	#ref;
	#env;

	constructor(ref, env) {
		this.#ref = ref;
		this.#env = env;
	}

	// Resolve the address, not permission to write. An existing id always
	// wins, even for another task; requireLease will reject mismatched refs.
	resolveTaskId(suppliedId, now = Date.now()) {
		const unresolved = () => inputError("invalid-worker", "--worker could not resolve a unique active binding; check the current brief");
		return withQueryDb({ env: this.#env }, db => withRead(db, () => {
			if (!db) return unresolved();
			if (suppliedId && db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(suppliedId)) {
				return { ok: true, id: suppliedId };
			}
			const rows = db.prepare(`
				SELECT t.id, t.attempt, t.cwd, l.expires_at, l.run_id, l.session_id,
					l.host, l.pid, l.proc_start, l.transport, l.brief_path, l.dispatch_state
				FROM leases l JOIN tasks t ON t.id = l.task_id
				WHERE l.dispatch_state IN ('spawned', 'resumed') AND t.state = 'doing'
					AND t.attempt = l.attempt AND t.last_token = l.token
			`).iterate();
			const at = typeof now === "function" ? now() : now;
			let id = null;
			for (const row of rows) {
				if (!(Date.parse(row.expires_at) > at) || !this.matches(row, row)) continue;
				if (id !== null) return unresolved();
				id = row.id;
			}
			return id ? { ok: true, id } : unresolved();
		}));
	}

	// Rechecked in the write transaction after reap. Compare brief paths only:
	// never open a caller-supplied brief or use session overrides from argv.
	matches(task, lease) {
		const env = this.#env;
		if (!lease?.run_id || !env.PI_SESSION_ID) return false;
		if (!/^a[1-9]\d*-[a-f0-9]{24}$/.test(this.#ref) || !this.#ref.startsWith(`a${task.attempt}-`)) return false;
		if (lease.brief_path !== workerBriefPath(env, task.id, this.#ref)) return false;
		if (lease.dispatch_state === "resumed") {
			// A resumed session has no launch-only env flags. It proves the same
			// logical Pi session (session file + id) and lives under the exact host
			// process recorded by the atomic resume transaction.
			if (lease.transport !== "headless" || lease.session_id !== lease.run_id || env.PI_SESSION_ID !== lease.run_id) return false;
			if (!sessionFileMatches(env.PI_SESSION_FILE, lease.run_id, task.cwd, env)) return false;
			if (lease.host !== os.hostname()) return false;
			if (!Number.isSafeInteger(lease.pid) || lease.pid <= 0) return false;
			const start = procStart(lease.pid);
			if (!start || (lease.proc_start && lease.proc_start !== start)) return false;
			return procAncestors(process.pid).includes(lease.pid);
		}
		if (lease.dispatch_state !== "spawned") return false;
		if (lease.transport === "subagent") {
			// pi-subagents: fresh single async runs use <runId>/run-0/session.jsonl.
			// run_id is NOT the child Pi session id. Unknown layouts fail closed.
			const file = env.PI_SESSION_FILE;
			return env.PI_SUBAGENT_CHILD === "1" && !!file && path.isAbsolute(file) &&
				path.basename(file) === "session.jsonl" && path.basename(path.dirname(file)) === "run-0" &&
				path.basename(path.dirname(path.dirname(file))) === lease.run_id;
		}
		if (lease.session_id !== lease.run_id || env.PI_SESSION_ID !== lease.run_id) return false;
		if (lease.transport === "peer") return true;
		return lease.transport === "headless" && env.PI_TASKBOARD_WORKER === "1" && env.PI_TASKBOARD_RUN_ID === lease.run_id &&
			env.PI_TASKBOARD_TASK_ID === task.id && env.PI_TASKBOARD_ATTEMPT === String(task.attempt);
	}
}
