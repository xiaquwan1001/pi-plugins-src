// A dispatch ref identifies a generation, not a bearer credential. The caller
// must also match the local Pi run. As with manual claims, this fences stale
// workers, not a malicious same-uid process with access to the SQLite database.
import crypto from "node:crypto";
import path from "node:path";
import { briefsDir } from "../paths.mjs";

export function newWorkerRef(attempt) {
	// A forced retry can reset attempt, even when a peer session is reused.
	return `a${attempt}-${crypto.randomBytes(12).toString("hex")}`;
}

export function workerBriefPath(env, taskId, ref) {
	return path.join(briefsDir(env), `${taskId}-${ref}.md`);
}

export class WorkerBinding {
	#ref;
	#env;

	constructor(ref, env) {
		this.#ref = ref;
		this.#env = env;
	}

	// Called inside the write transaction, after reap. Compare paths only:
	// never open a caller-supplied file or use session overrides from argv.
	matches(task, lease) {
		const env = this.#env;
		if (lease?.dispatch_state !== "spawned" || !lease.run_id || !env.PI_SESSION_ID) return false;
		if (!/^a[1-9]\d*-[a-f0-9]{24}$/.test(this.#ref) || !this.#ref.startsWith(`a${task.attempt}-`)) return false;
		if (lease.brief_path !== workerBriefPath(env, task.id, this.#ref)) return false;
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
