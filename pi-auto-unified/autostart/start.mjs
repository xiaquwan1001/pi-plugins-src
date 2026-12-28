// Standalone systemd user launcher. Only the new Pi processes get the loop flags.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } });
const file = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pi-auto", "workspaces");
const workspaces = new Set();

function piExecutable() {
	for (const dir of (process.env.PATH || "").split(delimiter)) {
		if (!isAbsolute(dir)) continue;
		const file = join(dir, "pi");
		try {
			accessSync(file, constants.X_OK);
			if (statSync(file).isFile()) return file;
		} catch { /* next PATH entry */ }
	}
	throw new Error("pi executable not found on PATH");
}

function tmux(args, cwd) {
	const result = spawnSync("tmux", ["-L", "pi-auto-start", "-f", "/dev/null", ...args], {
		cwd, encoding: "utf8", timeout: 10000,
	});
	if (result.error) throw result.error;
	return result;
}

function start(cwd, pi) {
	const name = "pi-" + createHash("sha256").update(cwd).digest("hex").slice(0, 16);
	if (!["INBOX.md", "pointers"].some((f) => existsSync(join(cwd, ".pi/boot", f)))) {
		console.warn(`no boot brief; will open idle: ${cwd}`);
	}
	if (values["dry-run"]) return console.log(`plan ${name} ${cwd}`);
	if (tmux(["has-session", "-t", `=${name}`], cwd).status === 0) return console.log(`running ${name} ${cwd}`);
	// Use client cwd, not a tmux format string or a shell command. Pass multiple argv
	// so tmux execs env directly. A private socket keeps other terminals untouched.
	const result = tmux([
		"new-session", "-d", "-s", name, "-x", "140", "-y", "40",
		"/usr/bin/env", "PI_BOOT=1", "PI_AUTO_DEFAULT_ON=1", "PI_AUTO_LOOP=on", "PI_AUTO_HANDOFF=auto",
		"PI_AUTO_WECHAT_CLI=/dev/null", pi,
	], cwd);
	if (result.status !== 0) throw new Error(result.stderr.trim() || "tmux new-session failed");
	console.log(`started ${name} ${cwd}`);
}

let config;
try {
	config = readFileSync(file, "utf8");
} catch (error) {
	if (error.code !== "ENOENT") throw error;
	console.log(`no config: ${file}`);
	process.exit(0);
}

for (const [index, line] of config.split("\n").entries()) {
	const dir = line.trim();
	if (!dir || dir.startsWith("#")) continue;
	try {
		const path = dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir;
		if (!isAbsolute(path)) throw new Error("expected /absolute/path or ~/path");
		const cwd = realpathSync(path);
		if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
		accessSync(cwd, constants.X_OK);
		workspaces.add(cwd);
	} catch (error) {
		console.error(`${file}:${index + 1}: ${error.message}`);
		process.exitCode = 1;
	}
}

// Validate the whole list before launching: a failed oneshot can tear down its children.
if (workspaces.size && (!process.exitCode || values["dry-run"])) {
	const pi = values["dry-run"] ? undefined : piExecutable();
	for (const cwd of workspaces) start(cwd, pi);
}
