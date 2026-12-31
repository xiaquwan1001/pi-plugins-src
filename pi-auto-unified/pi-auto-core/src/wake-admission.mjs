// Only negative decisions need to outlive a process. Keep them independent of
// PID/keepAlive, and never persist model errors, prompts, or message bodies.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "pi-plugin-kit";
import { autoRoot, writeJsonAtomic } from "./paths.mjs";

function marker(sessionId, opts) {
	if (typeof sessionId !== "string" || !sessionId.trim() || sessionId === "unknown") return;
	return join(autoRoot(opts), "wake-admission", sha256Hex(sessionId) + ".json");
}

function stateOf(reason) {
	if (reason === "session-stopped") return "stopped";
	if (reason === "terminal-error" || reason === "aborted") return "paused";
	return "unknown";
}

/** Read-only, including on an unconfigured machine. Missing markers preserve normal delivery. */
export function inspectAutoWakeAdmission({ sessionId }, opts = {}) {
	const file = marker(sessionId, opts);
	if (file) {
		try {
			const data = JSON.parse(readFileSync(file, "utf8"));
			const state = stateOf(data?.reason);
			if (data?.version === 1 && data.sessionId === sessionId && state !== "unknown") {
				return { state, reason: data.reason };
			}
		} catch (error) {
			if (error?.code === "ENOENT") return { state: "allowed" };
		}
	}
	return { state: "unknown" };
}

/** The session owner alone writes. Explicit provider stops cannot be downgraded or cleared. */
export function recordAutoWakeAdmission({ sessionId, reason }, opts = {}) {
	const file = marker(sessionId, opts);
	if (!file || (reason !== "explicit-success" && stateOf(reason) === "unknown")) return false;
	const prior = inspectAutoWakeAdmission({ sessionId }, opts);
	if (prior.state === "stopped" || prior.reason === reason) return true;
	if (reason === "explicit-success") {
		if (prior.state !== "paused") return prior.state === "allowed";
		try { rmSync(file, { force: true }); return true; } catch { return false; }
	}
	return writeJsonAtomic(file, { version: 1, sessionId, reason }, { mode: 0o600 });
}
