// Called only after an exact-session message is safely in pending. Resume the
// recipient, never the worker's cwd, and let the ordinary mailbox drain deliver it.
import fs from "node:fs";
import path from "node:path";
import { agentDir } from "pi-plugin-kit";
import { discoverHeader, listSessionFiles, sessionsRoot } from "pi-session-jsonl";
import { HUB_PATHS, hubConfigDir, hubFetchJson, isLocalEndpoint, resolveHubEndpoint } from "pi-hub-client";

function recipientCwd(id, env) {
	// POST /sessions can create a session for an unknown ID. Require an existing,
	// unique top-level session file, not a prefix, a nested agent run or a symlink.
	const root = env.PI_CODING_AGENT_SESSION_DIR || sessionsRoot(agentDir(env));
	if (!path.isAbsolute(root)) return null;
	const matches = listSessionFiles(root, { maxDepth: 1 }).filter(file =>
		path.basename(file) === id + ".jsonl" || file.endsWith("_" + id + ".jsonl"));
	if (matches.length !== 1) return null;
	const { header } = discoverHeader(matches[0]);
	if (header?.id !== id || typeof header.cwd !== "string" || !path.isAbsolute(header.cwd)) return null;
	return fs.statSync(header.cwd).isDirectory() ? header.cwd : null;
}

function localEndpoint(env) {
	const endpoint = resolveHubEndpoint(env);
	if (!endpoint || !isLocalEndpoint(endpoint.url) || !/^https?:\/\//i.test(endpoint.url)) return null;
	// Preserve the client's credential precedence. A standalone CLI must never
	// forward local configuration credentials to a different override listener.
	if (env.PI_HUB_URL && endpoint.tokenSource === "config-file") {
		if (!fs.existsSync(path.join(hubConfigDir(env), "listen.json"))) return null;
		if (resolveHubEndpoint({ ...env, PI_HUB_URL: undefined })?.url !== endpoint.url) return null;
	}
	return endpoint;
}

/** Best effort only: the queue receipt never implies a successful injection. */
export async function resumeRecipient(id, env = process.env) {
	try {
		const cwd = recipientCwd(id, env);
		if (!cwd) return "unresolved";
		const endpoint = localEndpoint(env);
		if (!endpoint) return "no-local-hub";
		const res = await hubFetchJson(endpoint, {
			method: "POST", apiPath: HUB_PATHS.sessions, body: { id, cwd }, timeoutMs: 5000,
			fetchImpl: (url, init) => fetch(url, { ...init, redirect: "error" }),
		});
		if (!res.ok) return `http-${res.status}`;
		return res.body?.session?.id === id ? "resumed" : "unconfirmed";
	} catch {
		return "unavailable";
	}
}
