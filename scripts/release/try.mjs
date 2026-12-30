// B4：从 CLI 显式试用。缓存键只有 (B1 快照 ID, npm 根名)，没有指向“当前版本”的可变指针。
// 保存的是通过 B3 的安装，不是运行中的 agent。重开在一次性副本中复验、加载，
// 避免 B3 的 lease 过滤、Pi 的设置写回或另一个会话改变已验安装。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { baselinePaths, readBaseline } from "./baseline.mjs";
import { buildPending } from "./pending.mjs";
import { buildSnapshot, snapshotPaths, verifySnapshot } from "./snapshot.mjs";
import { installLocalAgent, recheckLocalAgent } from "../check-clean-agent.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { cacheDir, snapshotsDir } = snapshotPaths(root);
const trials = path.join(cacheDir, "trials");
const roots = ["pi-auto-unattended", "pi-mailbox"];
const usage = `用法（仓根，需已准备 B2 材料和隔离运行环境）：
  python3 bin/pi-plugins try <包名> --ref <提交> [--json]
  python3 bin/pi-plugins try [包名] --snapshot <id> [--json | --enter]
支持 ${roots.join("、")}。重开不重装；同快照有两个安装时必须指定根。
--enter 复验后进入一次性 Pi（终端交互，管道为 RPC），不载入生产配置或凭据。`;
const exit = "交互会话用 /quit 或 Ctrl+D 退出；RPC 关闭输入。直接启动普通 pi 或按旧 ID 重开即可回退。";

function check(ok, message) {
	if (!ok) throw new Error(message);
}

function parse() {
	const { values, positionals, tokens } = parseArgs({
		allowPositionals: true, tokens: true,
		options: {
			ref: { type: "string" }, snapshot: { type: "string" }, json: { type: "boolean" },
			enter: { type: "boolean" }, help: { type: "boolean", short: "h" },
		},
	});
	const opts = tokens.filter(t => t.kind === "option");
	check(new Set(opts.map(t => t.name)).size === opts.length, "不可重复指定选项");
	if (values.help) return values;
	const [name] = positionals;
	check(positionals.length <= 1 && (name === undefined || roots.includes(name)), `仅支持单根：${roots.join("、")}`);
	check((values.ref === undefined) !== (values.snapshot === undefined), usage);
	if (values.snapshot !== undefined) {
		check(/^snapshot-[a-f0-9]{64}$/.test(values.snapshot), "无效快照 ID；不接受路径或缩写");
	} else {
		check(name && values.ref && !/^[-\s]|\s/.test(values.ref), usage);
	}
	check(!values.enter || (values.snapshot && !values.json), "--enter 只用于 --snapshot，不能与 --json 同用");
	return { ...values, name };
}

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

// 逐层检查，再建下一层；不能先递归 mkdir 穿过缓存软链。所有参数都来自项目路径或严格枚举。
function directory(dir, create = false) {
	const parent = path.dirname(dir);
	if (dir !== parent) directory(parent, create);
	if (create && !stat(dir)) fs.mkdirSync(dir, { mode: 0o700 });
	check(stat(dir)?.isDirectory(), `需要真实目录（缺失或软链）：${dir}`);
	return dir;
}

async function build(ref, name) {
	directory(snapshotsDir, true);
	const { durableDir, baselineFile } = baselinePaths(root);
	if (stat(durableDir)) directory(durableDir);
	const st = stat(baselineFile);
	check(!st || (st.isFile() && st.nlink === 1), "基线文件不可为链接");
	const baseline = readBaseline(baselineFile, { required: false });
	const { snapshotDir, source, snapshotId } = await buildSnapshot({ root, ref, baselineId: baseline?.baselineId });
	// 以 B1 已解析的 SHA 为准，避免再解析可移动 ref。缺公开基线不影响显式试装。
	const { sets, meta } = buildPending({ root, sourceCommit: source.commit, snapshotDir, baseline, tryEntries: [name] });
	const plan = sets.tryInstall;
	check(!meta.snapshot.error && meta.snapshot.id === snapshotId && plan.entries.length === 1 && plan.entries[0] === name,
		"试装选择与快照不符");
	check(!plan.unavailable.length, `缺试装候选：${plan.unavailable.join(", ")}`);
	return { snapshotId, plan };
}

function selectRoot(dir, requested) {
	const entries = fs.readdirSync(dir);
	check(entries.every(n => roots.includes(n)), "试用目录包含未知根");
	if (requested) return requested;
	check(entries.length, "快照尚无已通过的试用安装");
	check(entries.length === 1, `快照有多个试用根，请指定包名：${entries.join("、")}`);
	return entries[0];
}

function copyInstall(from, dest) {
	directory(from);
	// cp 不跟随链接。只让 npm 的相对 bin 链接进入副本，B3 会逐个对照已验包的 bin 声明。
	fs.cpSync(from, dest, {
		recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false,
		filter(file) {
			const rel = path.relative(from, file);
			if (path.dirname(rel) === "agent") {
				check(["agent/npm", "agent/settings.json"].includes(rel), "安装含额外配置或状态");
			}
			const st = fs.lstatSync(file);
			if (st.isSymbolicLink()) {
				const target = fs.readlinkSync(file);
				check(path.dirname(rel) === "agent/npm/node_modules/.bin" && /^\.\.\/[^./][^/]*\//.test(target) &&
					path.normalize(target) === target, "安装含非预期软链");
			} else {
				check(st.isDirectory() || (st.isFile() && st.nlink === 1), "安装含硬链或特殊文件");
			}
			return true;
		},
	});
}

async function storeInstall(snapshot, name, plan, dest) {
	const result = await installLocalAgent({ name, snapshotDir: snapshot.snapshotDir, parentDir: trials, keep: true });
	try {
		const expected = [...plan.localCandidates, ...plan.externalRequirements].sort();
		const actual = result.installed.map(p => p.name).sort();
		check(result.snapshotId === snapshot.snapshotId && result.name === name &&
			JSON.stringify(actual) === JSON.stringify(expected), "实际安装与试装选择不符");
		// 不持久化 Pi 在本轮新建的空凭据、模型配置及会话状态。
		for (const item of ["auth.json", "models-store.json", "state"]) {
			fs.rmSync(path.join(result.agentDir, item), { recursive: true, force: true });
		}
		check(!stat(dest), "安装已存在，请按 ID 重开");
		fs.renameSync(result.installDir, dest);
		return result;
	} catch (err) {
		fs.rmSync(result.installDir, { recursive: true, force: true });
		throw err;
	}
}

async function enter(agentDir, fd) {
	// 不透传用户的 Pi 参数、工作目录、Hub、模型、npm 配置或状态路径。
	const sub = n => directory(path.join(os.tmpdir(), n), true);
	const env = {
		PATH: process.env.PATH, LANG: "C.UTF-8", TERM: "xterm-256color", HOME: sub("home"), TMPDIR: sub("tmp"),
		PI_CODING_AGENT_DIR: agentDir, PI_MAILBOX_DIR: sub("mailbox"), PI_AUTO_AGENT_STATE: sub("auto-state"),
		npm_config_cache: sub("npm-cache"), npm_config_offline: "true", npm_config_ignore_scripts: "true",
		npm_config_registry: "http://127.0.0.1:9/", npm_config_update_notifier: "false",
		npm_config_userconfig: path.join(os.tmpdir(), "npmrc"), npm_config_globalconfig: path.join(os.tmpdir(), "global-npmrc"),
	};
	const args = ["--agent-dir", agentDir, "--offline", "--no-session", "--no-approve", "--no-mcp",
		"--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files"];
	if (!process.stdin.isTTY) args.push("--mode", "rpc");
	const child = spawn("pi", args, { cwd: sub("cwd"), env, stdio: [0, fd, 2] });
	const [code] = await once(child, "close");
	check(code === 0, "隔离会话未正常退出");
}

async function main() {
	const fd = Number(process.env.PI_TRY_FD);
	check(Number.isInteger(fd) && fd > 2, "请通过 python3 bin/pi-plugins try 调用");
	const print = text => fs.writeFileSync(fd, text + "\n");
	const args = parse();
	if (args.help) return print(usage);
	const { snapshotId, plan } = args.snapshot ? { snapshotId: args.snapshot } : await build(args.ref, args.name);
	const snapshotDir = path.join(snapshotsDir, snapshotId);
	const snapshot = verifySnapshot(snapshotDir, { formal: true });
	check(snapshot.snapshotId === snapshotId, "快照 ID 不符");
	const dir = directory(path.join(trials, snapshotId), Boolean(plan));
	const name = selectRoot(dir, args.name);
	const dest = path.join(dir, name);
	const reused = Boolean(stat(dest));
	let result;
	if (reused) {
		const installDir = path.join(os.tmpdir(), "consumer");
		copyInstall(dest, installDir);
		result = await recheckLocalAgent({ snapshotDir, name, installDir });
	} else {
		check(plan, "该快照与根没有已通过的试用安装；--snapshot 不会重装");
		result = await storeInstall(snapshot, name, plan, dest);
	}
	if (args.enter) return enter(result.agentDir, fd);
	const { version, sri } = snapshot.manifest.packages[name];
	const reopen = `python3 bin/pi-plugins try ${name} --snapshot ${snapshotId}`;
	const report = {
		snapshotId, sourceCommit: snapshot.manifest.source.commit, name, version, sri, reused,
		installDir: dest, registry: result.registry, installed: result.installed, load: result.load,
		reopen, enter: `${reopen} --enter`, exit,
	};
	print(args.json ? JSON.stringify(report) : [
		`快照: ${snapshotId}`, `提交: ${report.sourceCommit}`, `${name}@${version} ${sri}`,
		`${reused ? "离线复验" : "隔离试装"}通过（registry 已关闭）: ${dest}`,
		`加载: ${JSON.stringify(report.load)}`, `复验: ${reopen}`, `进入: ${report.enter}`, `退出: ${exit}`,
	].join("\n"));
}

main().catch(err => {
	console.error(`try: ${err.message}`);
	process.exitCode = err.exitCode === 77 ? 77 : 1;
});
