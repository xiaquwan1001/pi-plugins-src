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
	delete env.PI_SESSION_FILE;
	delete env.PI_TASKBOARD_RESERVATION;
	for (const key of [
		"PI_TASKBOARD_CALLBACKS",
		"PI_TASKBOARD_CALLBACK_URL",
		"PI_TASKBOARD_WORKER",
		"PI_TASKBOARD_TASK_ID",
		"PI_TASKBOARD_RUN_ID",
		"PI_TASKBOARD_BOARD",
		"PI_TASKBOARD_WORKER_REF",
		"PI_TASKBOARD_ATTEMPT",
		"PI_TASKBOARD_TOKEN",
	]) delete env[key];
	env.PI_TASKBOARD_STATE = path.join(dir, "state");
	env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
	env.PI_TASKBOARD_ALLOW_FILE = path.join(dir, "allow.json");
	env.PI_TASKBOARD_MAX_PARALLEL = "10";
	env.PI_SPAWN_MAX_PER_HOUR = "100";
	// mailbox 根隔离到临时目录：pump 的复用路径会调 mailbox-send --list，不能碰真实名册
	env.PI_MAILBOX_DIR = path.join(dir, "mailbox");
	return { dir, cwd, env, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export function writeFakePi(g, sleepMs = 0) {
	const script = path.join(g.dir, "fake-pi.mjs");
	const out = path.join(g.dir, "fake-pi-out.json");
	const body = `#!/usr/bin/env node
import fs from "node:fs";
const rec = {
	argv: process.argv.slice(2),
	cwd: process.cwd(),
	pid: process.pid,
	env: {
		PI_TASKBOARD_TASK_ID: process.env.PI_TASKBOARD_TASK_ID ?? null,
		PI_TASKBOARD_BOARD: process.env.PI_TASKBOARD_BOARD ?? null,
		PI_TASKBOARD_ATTEMPT: process.env.PI_TASKBOARD_ATTEMPT ?? null,
		PI_TASKBOARD_TOKEN: process.env.PI_TASKBOARD_TOKEN ?? null,
		PI_TASKBOARD_RUN_ID: process.env.PI_TASKBOARD_RUN_ID ?? null,
		PI_TASKBOARD_WORKER: process.env.PI_TASKBOARD_WORKER ?? null,
		PI_SESSION_ID: process.env.PI_SESSION_ID ?? null,
	},
};
fs.writeFileSync(${JSON.stringify(out + ".tmp")}, JSON.stringify(rec));
fs.renameSync(${JSON.stringify(out + ".tmp")}, ${JSON.stringify(out)});
if (${sleepMs} > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${sleepMs});
`;
	fs.writeFileSync(script, body, { mode: 0o755 });
	g.env.PI_TASKBOARD_PI_BIN = script;
	g.env.FAKE_PI_OUT = out;
	return { script, out };
}

export async function waitForFile(file, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fs.existsSync(file)) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`timed out waiting for ${file}`);
}

/**
 * 假 mailbox-send（供通知/pump 复用测试）：把所有调用记录成 JSONL，按 cfg 返回 --list 名册与退出码。
 * 通过 env.PI_TASKBOARD_MAILBOX_BIN 注入；`sendExit` 控制非 --list 调用的退出码，`sleepMs` 模拟超时；
 * `offline:true` 模拟目标离线：带 `--queue-if-offline` + `--session-id` 的调用把件落 `<PI_MAILBOX_DIR>/pending/<sid>/<id>.json`
 * 并打 `queued ...` 回执 exit 0，否则按 sendExit（默认 3）失败；`sendStdout` 是普通成功时的 stdout。
 */
export function writeFakeMailbox(g, cfg = {}) {
	const bin = path.join(g.dir, "fake-mailbox-send.mjs");
	const log = path.join(g.dir, "mailbox-calls.jsonl");
	const cfgFile = path.join(g.dir, "fake-mailbox-cfg.json");
	const state = {
		list: cfg.list ?? [],
		sendExit: cfg.sendExit ?? 0,
		sendStderr: cfg.sendStderr ?? "",
		sendStdout: cfg.sendStdout ?? "",
		sleepMs: cfg.sleepMs ?? 0,
		offline: cfg.offline === true,
	};
	fs.writeFileSync(cfgFile, JSON.stringify(state));
	const script = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const log = process.env.FAKE_MAILBOX_LOG;
if (log) fs.appendFileSync(log, JSON.stringify({ args, resume: process.env.PI_MAILBOX_RESUME_IF_OFFLINE }) + "\\n");
const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_MAILBOX_CFG, "utf8"));
if (args.includes("--list")) {
  process.stdout.write(JSON.stringify(cfg.list ?? []));
  process.exit(0);
}
if (cfg.sleepMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, cfg.sleepMs);
if (cfg.offline) {
  const sid = args.includes("--session-id") ? args[args.indexOf("--session-id") + 1] : null;
  const id = args.includes("--id") ? args[args.indexOf("--id") + 1] : "q-" + Date.now();
  if (args.includes("--queue-if-offline") && sid) {
    const root = process.env.PI_MAILBOX_DIR;
    const dir = root + "/pending/" + sid;
    fs.mkdirSync(dir, { recursive: true });
    const file = dir + "/" + id.replace(/[^A-Za-z0-9._:-]/g, "_") + ".json";
    fs.writeFileSync(file, JSON.stringify({ text: args[args.length - 1] ?? "", from: "taskboard", ts: new Date().toISOString(), id }));
    process.stdout.write("queued id=" + id + " session=" + sid + " file=" + file + "\\n");
    process.exit(0);
  }
  if (cfg.sendStderr) process.stderr.write(cfg.sendStderr);
  process.exit(cfg.sendExit && cfg.sendExit !== 0 ? cfg.sendExit : 3);
}
if (cfg.sendStdout) process.stdout.write(cfg.sendStdout);
if (cfg.sendStderr) process.stderr.write(cfg.sendStderr);
process.exit(cfg.sendExit ?? 0);
`;
	fs.writeFileSync(bin, script, { mode: 0o755 });
	g.env.PI_TASKBOARD_MAILBOX_BIN = bin;
	g.env.FAKE_MAILBOX_LOG = log;
	g.env.FAKE_MAILBOX_CFG = cfgFile;
	const update = (patch) => {
		Object.assign(state, patch);
		fs.writeFileSync(cfgFile, JSON.stringify(state));
	};
	const calls = () => {
		if (!fs.existsSync(log)) return [];
		return fs
			.readFileSync(log, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line).args);
	};
	return {
		bin,
		log,
		cfgFile,
		calls,
		sends: () => calls().filter((args) => !args.includes("--list")),
		lists: () => calls().filter((args) => args.includes("--list")),
		clear: () => fs.rmSync(log, { force: true }),
		setList: (list) => update({ list }),
		setSendExit: (sendExit, sendStderr = "") => update({ sendExit, sendStderr }),
		setSendStdout: (sendStdout) => update({ sendStdout }),
		setOffline: (offline) => update({ offline }),
		setSleepMs: (sleepMs) => update({ sleepMs }),
		pendingFiles: (sessionId) => {
			const dir = path.join(g.env.PI_MAILBOX_DIR, "pending", sessionId);
			try {
				return fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
			} catch {
				return [];
			}
		},
	};
}

export function argValue(args, flag) {
	const i = args.indexOf(flag);
	return i >= 0 ? args[i + 1] : undefined;
}

/** mailbox-send 正文是最后一个位置参数（`--follow-up`/`--pin` 等是布尔旗标）。 */
export function followUpText(args) {
	return args[args.length - 1];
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
