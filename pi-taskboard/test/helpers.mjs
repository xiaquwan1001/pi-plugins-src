import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BIN = path.resolve(HERE, "../bin/taskboard.mjs");

export function tempBoard(prefix = "tb-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	const cwd = path.join(dir, "project");
	fs.mkdirSync(cwd, { recursive: true });
	const env = { ...process.env };
	delete env.PI_SESSION_ID;
	delete env.PI_TASKBOARD_RESERVATION;
	env.PI_TASKBOARD_STATE = path.join(dir, "state");
	env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
	env.PI_TASKBOARD_ALLOW_FILE = path.join(dir, "allow.json");
	env.PI_TASKBOARD_MAX_PARALLEL = "10";
	env.PI_SPAWN_MAX_PER_HOUR = "100";
	return { dir, cwd, env, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export function writeAllow(env, cwd, enabled = true) {
	const file = env.PI_TASKBOARD_ALLOW_FILE;
	let real = cwd;
	try {
		real = fs.realpathSync(cwd);
	} catch {
		/* ignore */
	}
	fs.writeFileSync(file, JSON.stringify({ version: 1, defaultEnabled: false, workspaces: [{ path: real, enabled }] }));
}

export function deadPid() {
	const r = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
	if (!r.pid) throw new Error("failed to spawn short-lived child for dead pid");
	return r.pid;
}

export function cli(env, args, opts = {}) {
	const r = spawnSync(process.execPath, [BIN, ...args], {
		env,
		cwd: opts.cwd,
		encoding: "utf8",
		timeout: 15000,
	});
	let json = null;
	try {
		json = JSON.parse((r.stdout ?? "").trim());
	} catch {
		/* not json */
	}
	return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", json };
}

export function cliAsync(env, args) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("close", (code) => {
			let json = null;
			try {
				json = JSON.parse(stdout.trim());
			} catch {
				/* ignore */
			}
			resolve({ code, stdout, stderr, json });
		});
	});
}
