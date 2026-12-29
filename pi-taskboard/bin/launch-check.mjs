#!/usr/bin/env node
// taskboard-launch-check —— 安全的 headless 启动检查：
// 只验证 `pi -p` 非交互启动链路可用，不写会话文件，也不走被录制的训练 key/模型。
// 背景：用默认模型（gpt-6.3-astra / gpt-6.2-sol）跑临时探测会被上游录成 0 轮卡片。
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const DEFAULT_MODEL = "custom.ustc-pool/deepseek-flash";
const RECORDED_MODEL = /gpt-6\.(?:2|3)-(?:astra|sol)/i;
const PROBE_TEXT =
	"这是一次命令行启动检查。仅回复 TB_PROBE_OK，不使用工具，不读图，不压缩，不改文件，不派发任何任务。";

function usage() {
	return [
		"用法: taskboard-launch-check [--model <provider/model>] [--pi <binary>] [--timeout <ms>]",
		"",
		`默认模型: ${DEFAULT_MODEL}（非录制模型）`,
		"安全检查固定带 --no-session，不落会话文件；默认拒绝 gpt-6.3-astra / gpt-6.2-sol 等录制模型。",
		"",
	].join("\n");
}

function parseArgs(argv) {
	const opts = {
		model: process.env.PI_LAUNCH_CHECK_MODEL || DEFAULT_MODEL,
		pi: process.env.PI_TASKBOARD_PI_BIN || process.env.PI_PI_BIN || "pi",
		timeoutMs: Number(process.env.PI_LAUNCH_CHECK_TIMEOUT_MS || 60000),
		help: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--help" || a === "-h") opts.help = true;
		else if (a === "--model") opts.model = argv[++i];
		else if (a === "--pi") opts.pi = argv[++i];
		else if (a === "--timeout") opts.timeoutMs = Number(argv[++i]);
		else return { error: `unknown argument: ${a}` };
	}
	return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.error) {
	process.stderr.write(`${opts.error}\n${usage()}`);
	process.exit(2);
}
if (opts.help) {
	process.stdout.write(usage());
	process.exit(0);
}
if (!opts.model || typeof opts.model !== "string") {
	process.stderr.write(`missing --model\n${usage()}`);
	process.exit(2);
}
if (RECORDED_MODEL.test(opts.model)) {
	process.stderr.write(
		`refusing recorded model "${opts.model}" for launch check; use ${DEFAULT_MODEL} or another non-recorded model\n`,
	);
	process.exit(2);
}
if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) {
	process.stderr.write("--timeout must be a positive number of milliseconds\n");
	process.exit(2);
}

const dir = await mkdtemp(path.join(tmpdir(), "tb-launch-check-"));
const env = { ...process.env };
// 不继承任何会话壳变量，避免检查被误关联到当前录制会话。
delete env.PI_SESSION_ID;
delete env.PI_SESSION_FILE;
delete env.PI_TASKBOARD_WORKER;
delete env.PI_TASKBOARD_TASK_ID;
delete env.PI_TASKBOARD_ATTEMPT;
delete env.PI_TASKBOARD_TOKEN;
delete env.PI_TASKBOARD_RUN_ID;

let failed = false;
try {
	const ping = path.join(dir, "ping.md");
	await writeFile(ping, `${PROBE_TEXT}\n`, { mode: 0o600 });
	const args = ["-p", "--no-session", "--thinking", "off", "--model", opts.model, `@${ping}`];
	const result = await new Promise((resolve) => {
		const child = spawn(opts.pi, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			resolve({ code: null, timeout: true, stdout, stderr });
		}, opts.timeoutMs);
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", (error) => {
			clearTimeout(timer);
			resolve({ code: null, error, stdout, stderr });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, timeout: false, stdout, stderr });
		});
	});
	if (result.error) {
		process.stderr.write(`launch check failed to spawn ${opts.pi}: ${result.error.message}\n`);
		failed = true;
	} else if (result.timeout) {
		process.stderr.write(`launch check timed out after ${opts.timeoutMs}ms\n`);
		failed = true;
	} else if (result.code !== 0) {
		process.stderr.write(`launch check exited ${result.code}\n${result.stderr.slice(0, 400)}\n`);
		failed = true;
	} else if (!result.stdout.includes("TB_PROBE_OK")) {
		process.stderr.write(`launch check missing TB_PROBE_OK\n${result.stdout.slice(0, 400)}\n`);
		failed = true;
	} else {
		process.stdout.write(`TB_PROBE_OK model=${opts.model} no-session\n`);
	}
} finally {
	await rm(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
