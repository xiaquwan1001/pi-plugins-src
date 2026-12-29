// Workspace identity is independent of the directory chosen to execute a task.
// Read only headers from the requested bucket; bucket names alone can collide.
import fs from "node:fs";
import path from "node:path";
import { agentDir, canonPath } from "pi-plugin-kit";
import { discoverHeader, listSessionFiles, sessionBucketName, sessionsRoot } from "pi-session-jsonl";

function sessionHeader(file) {
	try {
		if (!file || !path.isAbsolute(file) || !fs.lstatSync(file).isFile()) return null;
		const { header } = discoverHeader(file);
		return header?.id && typeof header.cwd === "string" && path.isAbsolute(header.cwd) ? header : null;
	} catch {
		return null;
	}
}

/** A bash tool may already have cd'd into the target. Never infer the parent from --cwd. */
export function callerWorkspace(env, fallback) {
	const header = env.PI_SESSION_ID && sessionHeader(env.PI_SESSION_FILE);
	return canonPath(header && header.id === env.PI_SESSION_ID ? header.cwd : fallback, env);
}

export function workspaceSessions(cwd, env) {
	const ids = new Set();
	const bucket = path.join(sessionsRoot(agentDir(env)), sessionBucketName(cwd));
	for (const file of listSessionFiles(bucket, { maxDepth: 0 })) {
		const header = sessionHeader(file);
		if (header && canonPath(header.cwd, env) === cwd) ids.add(header.id);
	}
	return ids;
}
