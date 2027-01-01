#!/usr/bin/env node
/**
 * check-clean-agent —— 干净 agentDir 安装单个功能包后的「依赖完整性 + 扩展加载 + 资源存在」门。
 *
 * 为什么需要它：pi-mailbox / pi-auto-unattended 把内部库收编成 npm 依赖后，只有从 npm 真装一次
 * 才能证明「用户只配一个功能包」这件事成立；本地路径包不会装依赖（不能当安装源）。
 *
 * 判据（每个包一套临时 agentDir，绝不碰 ~/.pi/agent）：
 *   L 清单：settings 只含该包；pi list 只列该功能包，不出现任何内部库名。
 *   D 依赖：运行时 dependencies 全部能从安装树解析；内部库只在顶层一份（无嵌套旧副本），
 *           且内部库保持非扩展形状（无 pi.extensions / 无 exports["."]）。
 *   M 资源：pi.extensions 声明的每个入口文件都真的在安装目录里。
 *   R 加载：pi --mode rpc 实开会话，无 extension_error；期望命令/行为出现：
 *           pi-mailbox → /mailbox + presence/<pid>.json 单文件；pi-auto-unattended → /auto + /astra-guard + boot 空简报
 *           审计，并检查 /timer 与 /boot-inbox。
 *
 * 退出码：0 全过 / 1 有 FAIL / 77 前置不成立（无 pi/npm、无网，诚实 SKIP）
 * 用法：node scripts/check-clean-agent.mjs [--local-snapshot <目录> [根包]|--selftest|--probe-network <pkg>|--help]
 */
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { isDeepStrictEqual, promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { verifySnapshot } from "./release/snapshot.mjs";
import { hubClientMaterial } from "./release/registry/consumer.mjs";
import {
	assertRegistryToolsReady, importMaterials, inspectMaterial, registryInfo, sha256File, sha512Sri,
	startRegistry, stopRegistry, verifyMaterialsPresent,
} from "./release/registry/index.mjs";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PI_BIN = process.env.PI_BIN || "pi";

/** 覆盖的 feature 包（保持 registry.tsv 的功能语义：用户只配置它们）。 */
const CASES = [
	{
		npm: "pi-mailbox",
		expectedExtensions: ["./index.ts", "./extensions/presence-writer.ts"],
		expectCommands: ["mailbox"],
		internalLibs: ["pi-presence-contract", "pi-session-inject", "pi-auto-core", "pi-plugin-kit"],
	},
	{
		npm: "pi-auto-unattended",
		expectedExtensions: ["./extensions/pi-auto.ts"],
		expectCommands: ["auto", "astra-guard", "timer", "boot-inbox"],
		internalLibs: ["pi-auto-core", "pi-plugin-kit", "pi-session-inject", "pi-session-jsonl"],
	},
];
// 历史快照按包自身的主版本回放；不能让 v9 的多入口错误降级成旧布局通过。
const AUTO_V8 = {
	npm: "pi-auto-unattended",
	expectedExtensions: ["./extensions/pi-auto.ts", "./extensions/pi-auto-boot.ts", "./extensions/pi-auto-lease.ts"],
	expectCommands: ["auto", "astra-guard", "boot-inbox"],
	internalLibs: ["pi-auto-boot", "pi-auto-lease", "pi-auto-core", "pi-plugin-kit", "pi-session-inject", "pi-session-jsonl"],
};
function caseForVersion(spec, version) {
	return spec.npm === AUTO_V8.npm && /^8\./.test(version) ? AUTO_V8 : spec;
}

/** 所有不许单独出现在 pi list 的内部实现库名。 */
const ALL_INTERNAL = [
	"pi-auto-boot",
	"pi-auto-lease",
	"pi-presence-contract",
	"pi-session-jsonl",
	"pi-session-registry",
	"pi-auto-core",
	"pi-plugin-kit",
	"pi-session-inject",
];
/** 按收编口径必须移除根入口的内部库（其余纯库保留 exports["."] 是正常 API）。 */
const CONVERTED_INTERNAL = new Set(["pi-session-registry", "pi-auto-boot", "pi-auto-lease"]);

const short = (s) => String(s ?? "").replace(/\s+/g, " ").slice(0, 180);

function hasBin(cmd, args, env = process.env) {
	try {
		const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 10_000, env });
		return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(), error: r.error };
	} catch (error) {
		return { ok: false, out: "", error };
	}
}

function isNetworkFailure(text) {
	return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_FAIL|getaddrinfo|network|fetch failed|socket hang up|timed out|request to .* failed|registry.*(?:error|unreachable)/i.test(
		String(text ?? ""),
	);
}

/** npm view 探针：0 可达 / 77 网络不可达 / 1 其它错误。 */
function probeNpm(pkg, env = process.env) {
	try {
		const out = execFileSync("npm", ["view", pkg, "version", "--fetch-timeout=8000", "--fetch-retries=0"], {
			encoding: "utf8",
			timeout: 20_000,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { code: 0, version: String(out).trim().split("\n").pop() };
	} catch (error) {
		const text = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error?.message ?? ""}`;
		return { code: isNetworkFailure(text) ? 77 : 1, error: short(text) };
	}
}

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

/** 收集 `<npmRoot>/node_modules` 下所有已安装包（递归进每包的嵌套 node_modules）。 */
function collectInstalled(nodeModulesDir) {
	const out = [];
	const visitNodeModules = (nm, prefix) => {
		let names = [];
		try {
			names = fs.readdirSync(nm);
		} catch {
			return;
		}
		for (const name of names) {
			if (name.startsWith(".")) continue;
			const candidates = name.startsWith("@")
				? (() => {
						try {
							return fs.readdirSync(path.join(nm, name)).map((sub) => `${name}/${sub}`);
						} catch {
							return [];
						}
					})()
				: [name];
			for (const pkgName of candidates) {
				const dir = path.join(nm, pkgName);
				const manifest = readJson(path.join(dir, "package.json"));
				if (!manifest) continue;
				const rel = `${prefix}node_modules/${pkgName}`;
				out.push({ name: manifest.name ?? pkgName, version: manifest.version ?? "?", dir, rel, manifest });
				visitNodeModules(path.join(dir, "node_modules"), `${rel}/`);
			}
		}
	};
	visitNodeModules(nodeModulesDir, "");
	return out;
}

/** 依赖解析（Node 口径：从包目录逐级向上找 node_modules/<dep>）。 */
function resolveInstalledDep(fromDir, depName) {
	let dir = fromDir;
	for (;;) {
		const pkgDir = path.join(dir, "node_modules", depName);
		const manifest = readJson(path.join(pkgDir, "package.json"));
		if (manifest) return { dir: pkgDir, manifest };
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** D+M 判据：检查某个已安装树的依赖完整性、内部库唯一性与入口文件存在性。返回 problems（空 = 通过）。 */
function inspectInstalledTree(agentDir, caseSpec) {
	const npmRoot = path.join(agentDir, "npm");
	const rootDir = path.join(npmRoot, "node_modules", caseSpec.npm);
	const problems = [];
	const rootManifest = readJson(path.join(rootDir, "package.json"));
	if (!rootManifest) return { problems: [`${caseSpec.npm} 未装到 ${path.relative(agentDir, rootDir)}`], installed: [] };

	const installed = collectInstalled(path.join(npmRoot, "node_modules"));
	const allNames = installed.map((p) => p.name);

	// D1 运行时依赖都能解析
	for (const pkg of installed) {
		for (const [dep, range] of Object.entries(pkg.manifest.dependencies ?? {})) {
			if (!resolveInstalledDep(pkg.dir, dep)) problems.push(`缺少依赖 ${pkg.name}@${pkg.version} 需要 ${dep}（${range}）`);
		}
	}
	// D2 内部库只有顶层一份，且保持非扩展形状
	// Pre-consolidation Mailbox snapshots also need the external writer checked.
	const internalLibs = new Set(caseSpec.internalLibs);
	if (caseSpec.npm === "pi-mailbox" && rootManifest.dependencies?.["pi-session-registry"]) internalLibs.add("pi-session-registry");
	for (const lib of internalLibs) {
		const copies = installed.filter((p) => p.name === lib);
		if (copies.length === 0) {
			problems.push(`内部依赖 ${lib} 未安装`);
			continue;
		}
		if (copies.length > 1) problems.push(`内部依赖 ${lib} 出现 ${copies.length} 份：${copies.map((p) => p.rel).join(", ")}`);
		const top = copies.filter((p) => p.rel === `node_modules/${lib}`);
		if (top.length !== 1) problems.push(`内部依赖 ${lib} 未在顶层解析：${copies.map((p) => p.rel).join(", ")}`);
		for (const copy of copies) {
			if (Array.isArray(copy.manifest.pi?.extensions) && copy.manifest.pi.extensions.length > 0)
				problems.push(`内部库 ${copy.rel} 仍声明 pi.extensions（会被单独加载）`);
			if (CONVERTED_INTERNAL.has(lib) && copy.manifest.exports && Object.hasOwn(copy.manifest.exports, "."))
				problems.push(`内部库 ${copy.rel} 仍暴露 exports["."]（可被当成功能包入口）`);
		}
	}

	// M 声明的扩展入口文件真的在安装目录里（且清单与预期一致）
	const declared = Array.isArray(rootManifest.pi?.extensions) ? rootManifest.pi.extensions : [];
	for (const rel of declared) {
		const file = path.join(rootDir, String(rel).replace(/^\.\//, ""));
		if (!fs.existsSync(file)) problems.push(`${caseSpec.npm} 声明的入口 ${rel} 不在安装目录里`);
	}
	const missingDeclared = caseSpec.expectedExtensions.filter((e) => !declared.includes(e));
	if (missingDeclared.length) problems.push(`${caseSpec.npm} pi.extensions 缺声明：${missingDeclared.join(", ")}`);
	return { problems, installed, rootDir };
}

/** L 判据：pi list 输出只列预期功能包。 */
function inspectListOutput(output, caseSpec) {
	const lines = String(output)
		.split("\n")
		.map((l) => l.trim());
	const pkgLines = lines.filter((l) => l.startsWith("npm:"));
	const problems = [];
	if (pkgLines.length !== 1 || pkgLines[0] !== `npm:${caseSpec.npm}`)
		problems.push(`pi list 的 npm 条目不是唯一预期包：${JSON.stringify(pkgLines)}`);
	for (const lib of ALL_INTERNAL) if (String(output).includes(lib)) problems.push(`pi list/路径输出泄漏内部库名 ${lib}`);
	return problems;
}

function rpcArgs(agentDir) {
	return [
		"--agent-dir",
		agentDir,
		"--offline",
		"--mode",
		"rpc",
		"--no-session",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--no-mcp",
	];
}

function cleanRpcEnv(agentDir, mailboxDir, autoStateDir, extra = {}) {
	const env = { ...process.env };
	for (const key of [
		"PI_HUB",
		"PI_HUB_BOOT",
		"PI_HUB_URL",
		"PI_HUB_TOKEN",
		"PI_AUTO_DEFAULT_ON",
		"PI_AUTO_MODEL_POLICY",
		"PI_AUTO_MODEL_GUARDS",
		"PI_AUTO_SUBAGENTS_DIR",
		...Object.keys(env).filter(key => key.startsWith("PI_ASTRA_GUARD_")),
		"PI_AUTO_LEASE_MS",
		"PI_SUBAGENT_CHILD",
		"PI_SUBAGENT_PARENT_SESSION",
		"PI_SUBAGENT_DEPTH",
		"PI_FABRIC_DEPTH",
		"PI_FABRIC_AGENT_NAME",
		"PI_ASYNC_NATIVE_RUNNER",
	]) delete env[key];
	env.PI_CODING_AGENT_DIR = agentDir;
	env.PI_MAILBOX_DIR = mailboxDir;
	env.PI_AUTO_AGENT_STATE = autoStateDir;
	return { ...env, ...extra };
}

// 本地来源已构造白名单，绝不再合并 process.env。
function caseEnv(c, extra = {}) {
	return c.env ? { ...c.env, ...extra } : cleanRpcEnv(c.agentDir, c.mailboxDir, c.autoStateDir, extra);
}

/** 启动 pi RPC 会话，收 JSONL 记录；返回操作句柄。 */
function startRpc({ agentDir, cwd, env, commandLine = null }) {
	const child = spawn(commandLine?.cmd ?? env.PI_BIN ?? PI_BIN, commandLine?.args ?? rpcArgs(agentDir), {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	const state = { child, records: [], stderr: "", exit: null, buffer: "" };
	child.stdout.on("data", (chunk) => {
		state.buffer += chunk.toString("utf8");
		for (;;) {
			const at = state.buffer.indexOf("\n");
			if (at < 0) break;
			const line = state.buffer.slice(0, at).replace(/\r$/, "");
			state.buffer = state.buffer.slice(at + 1);
			if (!line.trim()) continue;
			try {
				state.records.push(JSON.parse(line));
			} catch {
				/* 非 JSON 行不进协议记录 */
			}
		}
	});
	child.stderr.on("data", (chunk) => (state.stderr += chunk.toString("utf8")));
	child.on("error", (error) => (state.exit = { error }));
	child.stdin.on("error", (error) => (state.stderr += error.message));
	child.on("close", (code, signal) => (state.exit = { code, signal }));
	state.send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
	state.waitRecord = (pred, timeoutMs) =>
		new Promise((resolve) => {
			const start = Date.now();
			const timer = setInterval(() => {
				const hit = state.records.find(pred);
				if (hit) {
					clearInterval(timer);
					resolve(hit);
				} else if (Date.now() - start > timeoutMs || state.exit) {
					clearInterval(timer);
					resolve(null);
				}
			}, 25);
		});
	state.close = () =>
		new Promise((resolve) => {
			if (state.exit) return resolve();
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {}
			}, 4_000);
			child.once("close", () => {
				clearTimeout(timer);
				resolve();
			});
			try {
				child.stdin.end();
			} catch {
				clearTimeout(timer);
				resolve();
			}
		});
	state.errors = () =>
		state.records
			.filter((r) => r.type === "extension_error")
			.map((r) => `${r.extensionPath ?? "?"}:${r.event ?? "?"}: ${short(r.error)}`);
	return state;
}

function setupCaseDirs(tmpRoot, index, caseSpec, settings) {
	const base = path.join(tmpRoot, `${index}-${caseSpec.npm}`);
	const agentDir = path.join(base, "agent");
	const cwd = path.join(base, "cwd");
	const mailboxDir = path.join(base, "mailbox");
	const autoStateDir = path.join(base, "auto-state");
	for (const d of [agentDir, cwd, mailboxDir, autoStateDir]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({ packages: settings }, null, 2)}\n`);
	return { base, agentDir, cwd, mailboxDir, autoStateDir };
}

function checkPkgInstalled(agentDir, caseSpec) {
	const problems = [];
	const settings = readJson(path.join(agentDir, "settings.json"));
	const packages = Array.isArray(settings?.packages) ? settings.packages : [];
	if (packages.length !== 1 || packages[0] !== `npm:${caseSpec.npm}`)
		problems.push(`settings.packages 不是唯一 npm:${caseSpec.npm}：${JSON.stringify(packages)}`);
	const list = spawnSync(PI_BIN, ["--agent-dir", agentDir, "list"], {
		encoding: "utf8",
		timeout: 30_000,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
	});
	if (list.status !== 0) problems.push(`pi list 失败（rc=${list.status}）：${short(list.stderr || list.stdout)}`);
	else problems.push(...inspectListOutput(list.stdout, caseSpec));
	return problems;
}

async function rpcCommands(rpc, problems) {
	rpc.send({ id: "get-commands", type: "get_commands" });
	const res = await rpc.waitRecord((r) => r.type === "response" && r.id === "get-commands", 12_000);
	if (!res?.success || !Array.isArray(res.data?.commands)) problems.push("RPC get_commands 无响应/失败");
	return (res?.data?.commands ?? []).map((x) => x.name);
}

async function finishRpc(rpc, problems) {
	await rpc.close();
	const errs = rpc.errors();
	if (errs.length) problems.push(`扩展加载/运行错误：${errs.join(" | ")}`);
	if (/extension error|failed to load extension/i.test(rpc.stderr)) problems.push("宿主报扩展错误");
	if (rpc.exit?.code !== 0) problems.push("RPC 进程未正常退出");
}

async function runMailboxLoad(c, caseSpec, problems) {
	const rpc = startRpc({ agentDir: c.agentDir, cwd: c.cwd, env: caseEnv(c) });
	try {
		const names = await rpcCommands(rpc, problems);
		for (const want of caseSpec.expectCommands) if (!names.includes(want)) problems.push(`期望命令 /${want} 未注册`);
		const presenceDir = path.join(c.mailboxDir, "presence");
		const files = fs.existsSync(presenceDir) ? fs.readdirSync(presenceDir).filter((f) => f.endsWith(".json")) : [];
		if (files.length !== 1) problems.push(`presence 文件应恰好 1 个，实际 ${files.length}（${files.join(",")}）`);
		else {
			const entry = readJson(path.join(presenceDir, files[0]));
			if (!entry) problems.push(`presence/${files[0]} 不是合法 JSON`);
			else {
				if (String(entry.pid) !== String(rpc.child.pid)) problems.push(`presence pid=${entry.pid} 与进程 ${rpc.child.pid} 不一致`);
				if (!entry.token || typeof entry.token !== "string") problems.push("presence 缺 token");
				if (path.resolve(String(entry.cwd ?? "")) !== path.resolve(c.cwd)) problems.push(`presence cwd=${entry.cwd} 不是会话 cwd`);
				if (!Number.isFinite(Date.parse(entry.heartbeatAt ?? ""))) problems.push("presence 缺合法 heartbeatAt");
			}
		}
		return { commands: names.filter((n) => caseSpec.expectCommands.includes(n)), presenceFiles: files.length };
	} finally {
		await finishRpc(rpc, problems);
	}
}

async function runAutoLoad(c, caseSpec, problems) {
	// 空 INBOX ⇒ boot 单元跑一次并落 skip 审计（不触发无模型时的 sendUserMessage）
	const bootDir = path.join(c.cwd, ".pi", "boot");
	fs.mkdirSync(bootDir, { recursive: true });
	fs.writeFileSync(path.join(bootDir, "INBOX.md"), "   \n\n");
	const env = caseEnv(c, { PI_BOOT: "1" });
	const rpc = startRpc({ agentDir: c.agentDir, cwd: c.cwd, env });
	try {
		const names = await rpcCommands(rpc, problems);
		for (const want of caseSpec.expectCommands) if (!names.includes(want)) problems.push(`期望命令 /${want} 未注册`);
		// 给 session_start 审计落盘一点时间
		const auditFile = path.join(c.autoStateDir, "audit.log");
		const deadline = Date.now() + 2000;
		let audit = "";
		while (Date.now() < deadline) {
			try {
				audit = fs.readFileSync(auditFile, "utf8");
			} catch {
				audit = "";
			}
			if (/boot-brief/.test(audit)) break;
			await new Promise((r) => setTimeout(r, 50));
		}
		if (!/boot-brief/.test(audit) || !/no-brief/.test(audit)) problems.push("boot 单元未产生空简报 skip 审计");
		return { commands: names.filter((n) => caseSpec.expectCommands.includes(n)), boot: "no-brief" };
	} finally {
		await finishRpc(rpc, problems);
	}
}

// 只对 v8 的旧入口做回环验证；v9 不应有 lease 扩展或 HTTP 依赖。
async function runLeaseLoad(c, caseSpec, tmpRoot, problems) {
	// 对象过滤只加载 lease 薄入口：证明该入口仍在功能包里且等待件下真的续 lease
	const agentDir = c.agentDir;
	const cwd = path.join(c.base, "lease-cwd");
	const mailboxDir = path.join(c.base, "lease-mailbox");
	const autoStateDir = path.join(c.base, "lease-auto-state");
	const settingsFile = path.join(agentDir, "settings.json");
	const savedSettings = fs.readFileSync(settingsFile, "utf8");
	for (const d of [cwd, mailboxDir, autoStateDir]) fs.mkdirSync(d, { recursive: true });
	const requests = [];
	const sessionId = "clean-agent-lease-sess";
	const token = "clean-agent-token";
	const server = http.createServer((req, res) => {
		req.resume();
		requests.push(req.method === "POST" && req.url === `/v1/sessions/${sessionId}/lease` && req.headers.authorization === `Bearer ${token}`);
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true, live: true, status: "idle" }));
	});
	const helper = path.join(tmpRoot, "write-lease-fixture.mjs");
	fs.writeFileSync(
		helper,
		[
			'import fs from "node:fs";',
			'import path from "node:path";',
			"const [pid, stateRoot, sessionId] = process.argv.slice(2);",
			"const now = Date.now();",
			"fs.mkdirSync(stateRoot, { recursive: true });",
			'fs.writeFileSync(path.join(stateRoot, `session-${pid}.json`), JSON.stringify({ pid: Number(pid), sessionId, keepAlive: true, startedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() }));',
			'const wp = path.join(stateRoot, "waiting", "by-session", `${sessionId}.json`);',
			"fs.mkdirSync(path.dirname(wp), { recursive: true });",
			'fs.writeFileSync(wp, JSON.stringify({ contractVersion: 3, sessionId, entries: [{ source: "mailbox", ref: "clean-agent", since: new Date(now).toISOString(), deadline: new Date(now + 3600000).toISOString() }] }));',
			"",
		].join("\n"),
	);
	await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	try {
		const filter = { source: `npm:${caseSpec.npm}`, extensions: ["extensions/pi-auto-lease.ts"] };
		fs.writeFileSync(settingsFile, JSON.stringify({ packages: [filter] }));
		const env = caseEnv(c, {
			PI_MAILBOX_DIR: mailboxDir, PI_AUTO_AGENT_STATE: autoStateDir,
			PI_HUB: "1", PI_HUB_URL: `http://127.0.0.1:${server.address().port}`, PI_HUB_TOKEN: token,
			PI_AUTO_LEASE_MS: "1000", PI_RUNTIME_QUIET: "1", PI_BIN: c.env?.PI_BIN ?? PI_BIN,
			LEASE_HELPER: helper, LEASE_STATE: autoStateDir, LEASE_SID: sessionId,
		});
		// bash 先按 $$ 写等待件再 exec pi，保留 pid，避免 session_start 竞态。
		const shellLine = 'node "$LEASE_HELPER" "$$" "$LEASE_STATE" "$LEASE_SID" && exec "$PI_BIN" "$@"';
		const commandLine = { cmd: "bash", args: ["-c", shellLine, "bash", ...rpcArgs(agentDir)] };
		const rpc = startRpc({ agentDir, cwd, env, commandLine });
		try {
			const names = await rpcCommands(rpc, problems);
			if (caseSpec.expectCommands.some((n) => names.includes(n))) problems.push("lease 资源过滤未生效");
			const deadline = Date.now() + 7_000;
			while (!rpc.exit && Date.now() < deadline && !requests.length) await new Promise((r) => setTimeout(r, 100));
			if (!requests.length || requests.includes(false)) problems.push("lease 薄入口未按约定 POST /lease");
			return { leasePosts: requests.length, filter };
		} finally {
			await finishRpc(rpc, problems);
		}
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
		fs.writeFileSync(settingsFile, savedSettings);
	}
}

// ── 显式本地来源：不走 npm view，不接受自定义 registry、工作区路径或缓存兜底。──
const exec = promisify(execFile);
const HOST = "@earendil-works/pi-coding-agent";

function requireCheck(ok, message, exitCode = 1) {
	if (!ok) throw Object.assign(new Error(message), { exitCode });
}

function regular(file) {
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	requireCheck(st?.isFile() && st.nlink === 1 && fs.realpathSync(file) === file, `缺文件或混入链接：${file}`);
	return file;
}

// 只允许固定的仓外依赖，不能拿已发包代替缺席的工作区包。
function hubClient() {
	const item = hubClientMaterial(ROOT);
	requireCheck(fs.existsSync(item.tarball), "缺 pi-hub-client 材料：请运行 node scripts/release/registry/consumer.mjs", 77);
	regular(item.tarball);
	return item;
}

// 只扩展本地验收；无参数公网诊断不增加下载。pi-last-report 有独立扩展，
// 此处只消费其 /service，不能把它当作不声明 pi.extensions 的纯库。
const TASKBOARD = {
	npm: "pi-taskboard",
	expectedExtensions: ["./extensions/pi-taskboard.ts"],
	internalLibs: ["pi-auto-core", "pi-plugin-kit", "pi-session-jsonl", "pi-notify-core"],
};

// Pi 自身提供宿主与 typebox；前者按实际版本核验，后者只接受 * 且须由扩展真正加载。
export function taskboardHostPeer(pkg, dep, range) {
	if (pkg === TASKBOARD.npm && dep === "typebox") return range === "*";
	return (pkg === TASKBOARD.npm || pkg === "pi-last-report") && dep === HOST;
}

// 以真实包内清单区分宿主 peer、可选 peer 和必装依赖。
function localPlan(snapshotDir, name) {
	const current = name === TASKBOARD.npm ? TASKBOARD : CASES.find((c) => c.npm === name);
	requireCheck(current, "本地检查需指定一个受支持的功能包");
	const snapshot = verifySnapshot(snapshotDir);
	const { packages } = snapshot.manifest;
	const spec = caseForVersion(current, packages[name]?.version);
	const { dir } = assertRegistryToolsReady(ROOT);
	// 两个库均在 B2 锁内，不能退回工作区 node_modules。
	const load = createRequire(path.join(dir, "package.json"));
	const tool = (n) => {
		const dirPath = path.join(dir, "node_modules", n);
		requireCheck(fs.existsSync(dirPath), `缺 B2 工具材料 ${n}`, 77);
		return load(dirPath);
	};
	const semver = tool("semver");
	const tar = tool("tar-stream");
	const names = new Set([name]);
	const materials = new Map();
	for (const n of names) {
		const p = Object.hasOwn(packages, n) ? packages[n] : null;
		requireCheck(p || n === "pi-hub-client", `快照缺少依赖 ${n}`);
		requireCheck(!p || n !== "pi-hub-client", "仓外 pi-hub-client 必须来自固定材料");
		const material = inspectMaterial(p ? {
			name: n, version: p.version, sri: p.sri, tarball: path.join(snapshot.snapshotDir, p.artifact), kind: "candidate",
		} : hubClient());
		requireCheck(material.ok, `${n} 材料不符：${material.reason}`);
		const m = material.packageJson;
		if (spec === TASKBOARD && n === name) {
			requireCheck(m.peerDependencies?.typebox === "*" && m.peerDependencies?.[HOST] && m.dependencies?.["pi-last-report"],
				"Taskboard 缺少宿主或报告服务声明");
		}
		if (n === name) requireCheck(isDeepStrictEqual(m.pi?.extensions, spec.expectedExtensions), `${name} 扩展入口声明与预期不符`);
		const deps = { ...m.peerDependencies, ...m.dependencies, ...m.optionalDependencies };
		requireCheck(!p || isDeepStrictEqual(deps, p.dependencies), `${n} 包内依赖与快照不符`);
		for (const [dep, range] of Object.entries(deps)) {
			requireCheck(typeof range === "string" && semver.validRange(range), `${n} 非 registry 依赖 ${dep}`);
			if (m.peerDependencies?.[dep] && !m.dependencies?.[dep] && !m.optionalDependencies?.[dep]) {
				if (m.peerDependenciesMeta?.[dep]?.optional) continue;
				if (spec === TASKBOARD && taskboardHostPeer(n, dep, range)) continue;
			}
			names.add(dep);
		}
		materials.set(n, material);
	}
	for (const { name: pkg, packageJson: m } of materials.values()) {
		for (const [dep, range] of Object.entries({ ...m.peerDependencies, ...m.dependencies, ...m.optionalDependencies })) {
			const target = materials.get(dep);
			if (target) requireCheck(semver.satisfies(target.version, range), `${pkg} 依赖范围/下限不符：${dep}@${target.version} 不满足 ${range}`);
		}
	}
	return { snapshotId: snapshot.snapshotId, spec, materials: [...materials.values()], semver, tar };
}

// 每次重开都用新 HOME/cwd/状态/缓存，避免上次的 boot 审计、presence 或 npmrc 充当本次证据。
function localCase(installDir, registry) {
	const base = fs.mkdtempSync(path.join(installDir, "run-"));
	const agentDir = path.join(installDir, "agent");
	const sub = (name) => {
		const dir = path.join(base, name);
		fs.mkdirSync(dir);
		return dir;
	};
	const cwd = sub("cwd"), mailboxDir = sub("mailbox"), autoStateDir = sub("auto-state");
	const env = {
		PATH: process.env.PATH, HOME: sub("home"), TMPDIR: sub("tmp"), LANG: "C.UTF-8",
		PI_BIN: "pi", PI_CODING_AGENT_DIR: agentDir, PI_MAILBOX_DIR: mailboxDir, PI_AUTO_AGENT_STATE: autoStateDir,
		npm_config_cache: sub("cache"), npm_config_userconfig: path.join(base, "npmrc"),
		npm_config_globalconfig: path.join(base, "global-npmrc"), npm_config_registry: registry ?? "http://127.0.0.1:9/",
		npm_config_offline: registry ? "false" : "true", npm_config_ignore_scripts: "true", npm_config_audit: "false",
		npm_config_fund: "false", npm_config_update_notifier: "false", npm_config_fetch_retries: "0",
	};
	for (const file of [env.npm_config_userconfig, env.npm_config_globalconfig]) fs.writeFileSync(file, "");
	return { base, agentDir, cwd, mailboxDir, autoStateDir, env };
}

async function localCommand(c, cmd, args, cwd = c.cwd) {
	try {
		const { stdout, stderr } = await exec(cmd, args, { cwd, env: c.env, timeout: 90_000 });
		requireCheck(!/ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|failed to load extension/i.test(stderr), `${cmd} 加载失败`);
		return stdout.trim();
	} catch (err) {
		const missing = err.code === "ENOENT" && args[0] === "--version";
		throw Object.assign(new Error(`${cmd} ${args[0]} 失败 (${err.code ?? "加载错误"})`), { exitCode: missing ? 77 : 1 });
	}
}

function verifyRequests({ registry, requests }, materials) {
	requireCheck(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(registry) && new URL(registry).origin === registry, "非回环 registry");
	const paths = new Set();
	for (const { name, version } of materials) {
		paths.add(`/${name}`);
		paths.add(`/${name}/-/${name}-${version}.tgz`);
	}
	const missing = new Set(paths);
	for (const r of requests) {
		requireCheck(r.method === "GET" && r.remoteAddress === "127.0.0.1" && paths.has(r.path) &&
			(r.statusCode === 200 || (r.statusCode === 304 && !r.path.endsWith(".tgz"))), "非预期消费者请求");
		if (r.statusCode === 200) missing.delete(r.path);
	}
	requireCheck(!missing.size, `缺消费者请求：${[...missing].join(", ")}`);
}

async function installFromRegistry(installDir, plan) {
	const preflight = localCase(installDir);
	for (const bin of ["pi", "npm"]) await localCommand(preflight, bin, ["--version"]);
	fs.rmSync(preflight.base, { recursive: true });
	const h = await startRegistry({ projectRoot: ROOT });
	try {
		await importMaterials(h, plan.materials);
		await verifyMaterialsPresent(h, plan.materials);
		const c = localCase(installDir, h.url);
		const name = plan.spec.npm;
		const point = registryInfo(h).requests.length;
		// 同进程运行 Verdaccio；这里不能用同步子进程阻塞请求处理。
		await localCommand(c, "pi", ["--agent-dir", c.agentDir, "install", `npm:${name}`]);
		const requests = registryInfo(h).requests.slice(point);
		const receipt = { name, snapshotId: plan.snapshotId, registry: h.url, requests, locks: lockDigests(c.agentDir) };
		verifyRequests(receipt, plan.materials);
		fs.rmSync(c.base, { recursive: true });
		return receipt;
	} finally {
		const stopped = await stopRegistry(h);
		requireCheck(stopped.portReleased && stopped.removed, "临时 registry 未清理");
	}
}

// 不把锁文件等同于安装内容：直接流读已验 tgz，逐文件复核，拒绝多余文件、嵌套旧库、软/硬链。
// 不向消费者解包，唯一允许的链接是 npm 为已验 bin 创建的精确入口。
async function verifyFiles(nm, plan) {
	const expected = new Map([[".package-lock.json", null]]);
	const dirs = new Set();
	const add = (rel, value) => {
		requireCheck(!expected.has(rel), `重复文件 ${rel}`);
		expected.set(rel, value);
		for (let d = path.dirname(rel); d !== "."; d = path.dirname(d)) dirs.add(d);
	};
	for (const { name, sri, tarball, packageJson } of plan.materials) {
		const bytes = fs.readFileSync(tarball);
		requireCheck(sha512Sri(bytes) === sri, `${name} 压缩包摘要变化`);
		const entries = plan.tar.extract();
		entries.end(gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 }));
		for await (const entry of entries) {
			const { name: file, type } = entry.header;
			const parts = file.split("/");
			requireCheck(type === "file" && parts.shift() === "package" && parts.length &&
				parts.every((s) => s && !["..", ".", "node_modules"].includes(s)), `${name} 包内路径或类型不符`);
			const chunks = [];
			for await (const chunk of entry) chunks.push(chunk);
			add(`${name}/${parts.join("/")}`, { sri: sha512Sri(Buffer.concat(chunks)) });
		}
		for (const [bin, target] of Object.entries(packageJson.bin ?? {})) {
			const rel = path.join(name, target);
			requireCheck(!bin.includes("/") && rel.startsWith(`${name}/`) && expected.has(rel), `无效 bin ${bin}`);
			add(`.bin/${bin}`, { link: path.join(nm, rel) });
		}
	}
	function walk(dir) {
		for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, item.name);
			const rel = path.relative(nm, file);
			if (item.isDirectory()) {
				requireCheck(dirs.has(rel), `多余目录或嵌套旧库 ${rel}`);
				walk(file);
				continue;
			}
			const want = expected.get(rel);
			if (item.isSymbolicLink() || want?.link) {
				requireCheck(item.isSymbolicLink() && want?.link && fs.realpathSync(file) === want.link, `非预期软链 ${rel}`);
			} else {
				requireCheck(expected.has(rel) && item.isFile(), `未验证来源 ${rel}`);
				regular(file);
				if (want) requireCheck(sha512Sri(fs.readFileSync(file)) === want.sri, `安装内容摘要不符 ${rel}`);
			}
			expected.delete(rel);
		}
	}
	walk(nm);
	requireCheck(!expected.size, `缺安装文件或入口 ${[...expected.keys()].slice(0, 3).join(", ")}`);
}

function lockDigests(agentDir) {
	const npm = path.join(agentDir, "npm");
	return Object.fromEntries(["package.json", "package-lock.json", "node_modules/.package-lock.json"].map((file) =>
		[file, sha256File(regular(path.join(npm, file)))]));
}

async function verifyInstallation(agentDir, plan, receipt) {
	const { spec, materials, semver } = plan;
	const npm = path.join(agentDir, "npm");
	const nm = path.join(npm, "node_modules");
	requireCheck(fs.realpathSync(nm) === nm, "安装目录混入软链");
	const json = (rel) => readJson(regular(path.join(npm, rel)));
	const settings = readJson(regular(path.join(agentDir, "settings.json")));
	requireCheck(isDeepStrictEqual(settings, { packages: [`npm:${spec.npm}`] }), "settings 不是唯一预期功能包");
	const allowed = new Set(["npm", "settings.json", "models-store.json", "auth.json", "state"]);
	for (const item of fs.readdirSync(agentDir, { withFileTypes: true })) {
		requireCheck(allowed.has(item.name) && !item.isSymbolicLink(), `额外加载来源或软链 ${item.name}`);
	}
	for (const item of fs.readdirSync(npm)) {
		requireCheck([".gitignore", "node_modules", "package-lock.json", "package.json"].includes(item), `额外 npm 来源 ${item}`);
	}
	await verifyFiles(nm, plan);
	const manifest = json("package.json");
	const lock = json("package-lock.json").packages;
	const hidden = json("node_modules/.package-lock.json").packages;
	const deps = manifest.dependencies;
	requireCheck(isDeepStrictEqual(Object.keys(deps), [spec.npm]) && isDeepStrictEqual(lock[""]?.dependencies, deps) &&
		semver.satisfies(materials[0].version, deps[spec.npm]), "消费者未单独安装指定根");
	requireCheck(Object.keys(lock).length === materials.length + 1 && Object.keys(hidden).length === materials.length, "锁含额外或缺少依赖");
	const installed = [];
	for (const { name, version, sri, packageJson } of materials) {
		const key = `node_modules/${name}`;
		const p = lock[key];
		requireCheck(p && !p.link && p.version === version && p.integrity === sri &&
			p.resolved === `${receipt.registry}/${name}/-/${name}-${version}.tgz` && isDeepStrictEqual(hidden[key], p), `${name} 锁来源/版本/SRI 不符`);
		requireCheck(isDeepStrictEqual(p.dependencies ?? {}, packageJson.dependencies ?? {}), `${name} 锁依赖下限不符`);
		const m = json(`${key}/package.json`);
		requireCheck(m.name === name && m.version === version, `${name} 实际安装身份不符`);
		installed.push({ name: m.name, version: m.version, sri: p.integrity, resolved: p.resolved });
	}
	requireCheck(isDeepStrictEqual(lockDigests(agentDir), receipt.locks), "消费者清单或锁摘要变化");
	const { problems } = inspectInstalledTree(agentDir, spec);
	requireCheck(!problems.length, problems.join(" | "));
	return installed;
}

async function loadTaskboard(c, prefix, problems) {
	// A recheck must exercise a new database, never reuse a prior test card or the operator's board.
	c.env.PI_TASKBOARD_STATE = path.join(c.base, "board");
	c.env.PI_TASKBOARD_MAILBOX_BIN = "/bin/false";
	c.env.PI_TASKBOARD_PI_BIN = "/bin/false";
	const cli = path.join(prefix, "node_modules", ".bin", "taskboard");
	const title = "isolated install check";
	const draft = JSON.parse(await localCommand(c, cli, ["create", title, "--draft", "--json"]));
	requireCheck(draft.ok && draft.task?.id && draft.task.state === "new", "taskboard 建草稿失败");
	const view = JSON.parse(await localCommand(c, cli, ["show", draft.task.id, "--json"]));
	requireCheck(view.ok && view.task?.id === draft.task.id && view.task.state === "new" && view.task.title === title, "taskboard 草稿回读失败");
	const result = JSON.parse(await localCommand(c, process.execPath, ["--input-type=module", "-e",
		"import {inspectTaskboardClaims} from 'pi-taskboard/contract'; console.log(JSON.stringify(inspectTaskboardClaims({sessionId:'offline'})))"], prefix));
	requireCheck(result.available && result.apiVersion === 2 && result.schemaVersion === 11 &&
		isDeepStrictEqual(result.claims, []), "taskboard 只读契约不符");
	const rpc = startRpc({ agentDir: c.agentDir, cwd: c.cwd, env: caseEnv(c) });
	try {
		const commands = (await rpcCommands(rpc, problems)).filter(n => n === "board");
		if (commands.length !== 1) problems.push("期望唯一 /board 命令");
		return { cli: "taskboard create --draft + show", contract: result.apiVersion, rpc: { commands } };
	} finally {
		await finishRpc(rpc, problems);
	}
}

async function loadLocal(c, plan) {
	const { spec, semver } = plan;
	const piVersion = await localCommand(c, "pi", ["--version"]);
	for (const { packageJson: m } of plan.materials) {
		const range = m.peerDependencies?.[HOST];
		if (range) requireCheck(semver.satisfies(piVersion, range), `${m.name} 宿主版本不满足 ${range}`);
	}
	const list = await localCommand(c, "pi", ["--agent-dir", c.agentDir, "list"]);
	const problems = inspectListOutput(list, spec);
	const prefix = path.join(c.agentDir, "npm");
	requireCheck(list.split("\n").some((line) => line.trim() === path.join(prefix, "node_modules", spec.npm)), "pi list 未指向本安装树");
	const load = { piVersion, list: `npm:${spec.npm}` };
	if (spec === TASKBOARD) {
		Object.assign(load, await loadTaskboard(c, prefix, problems));
	} else if (spec.npm === "pi-mailbox") {
		await localCommand(c, path.join(prefix, "node_modules", ".bin", "mailbox-send"), ["--list"]);
		const types = await localCommand(c, process.execPath, ["-e",
			"import('pi-mailbox/contract').then(m => console.log(typeof m.mailboxRoot, typeof m.writeMessage))"], prefix);
		requireCheck(types === "function function", "pi-mailbox/contract 不可用");
		load.cli = "mailbox-send --list";
		load.rpc = await runMailboxLoad(c, spec, problems);
	} else {
		load.rpc = await runAutoLoad(c, spec, problems);
		if (spec === AUTO_V8) load.lease = await runLeaseLoad(c, spec, c.base, problems);
	}
	requireCheck(!problems.length, problems.join(" | "));
	return load;
}

function externalDir(dir) {
	const abs = path.resolve(dir);
	requireCheck(fs.realpathSync(abs) === abs && abs !== ROOT && !abs.startsWith(`${ROOT}${path.sep}`), "需要真实仓外目录");
	return abs;
}

/** B4 复用面：从磁盘重验快照、原安装记录、双锁和全部文件，再用新状态实开 RPC。不需要运行 registry。 */
export async function recheckLocalAgent({ snapshotDir, name, installDir }) {
	installDir = externalDir(installDir);
	const plan = localPlan(snapshotDir, name);
	requireCheck(fs.readdirSync(installDir).every((n) => ["install.json", "agent"].includes(n)), "隔离安装目录存在额外来源");
	const receipt = readJson(regular(path.join(installDir, "install.json")));
	requireCheck(receipt?.snapshotId === plan.snapshotId && receipt.name === name, "安装记录与指定快照或根不符");
	verifyRequests(receipt, plan.materials);
	const agentDir = path.join(installDir, "agent");
	const installed = await verifyInstallation(agentDir, plan, receipt);
	const c = localCase(installDir);
	try {
		const load = await loadLocal(c, plan);
		await verifyInstallation(agentDir, plan, receipt);
		return { ...receipt, installDir, agentDir, installed, load };
	} finally {
		fs.rmSync(c.base, { recursive: true, force: true });
	}
}

/** 只在已存在的仓外 parentDir 下新建私有目录；keep=true 且通过时转交调用方管理。 */
export async function installLocalAgent({ snapshotDir, name, parentDir = os.tmpdir(), keep = false }) {
	const plan = localPlan(snapshotDir, name);
	const installDir = fs.mkdtempSync(path.join(externalDir(parentDir), "pi-consumer-"));
	let retained = false;
	try {
		fs.mkdirSync(path.join(installDir, "agent"));
		const receipt = await installFromRegistry(installDir, plan);
		fs.writeFileSync(path.join(installDir, "install.json"), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
		const result = await recheckLocalAgent({ snapshotDir, name, installDir });
		retained = keep === true;
		return { ...result, retained };
	} finally {
		if (!retained) fs.rmSync(installDir, { recursive: true, force: true });
	}
}

async function runLocal(snapshotDir, name) {
	let pass = 0;
	try {
		requireCheck(snapshotDir, "--local-snapshot 需要快照目录");
		for (const root of name ? [name] : CASES.map((c) => c.npm)) {
			const result = await installLocalAgent({ snapshotDir, name: root });
			console.log(`PASS local ${JSON.stringify(result)}`);
			pass++;
		}
		console.log(`SUMMARY pass=${pass} fail=0 skip=0`);
		return 0;
	} catch (err) {
		const missing = err.exitCode === 77;
		console.error(`${missing ? "SKIP" : "FAIL"} local ${err.message}`);
		console.log(`SUMMARY pass=${pass} fail=${+!missing} skip=${+missing}`);
		return missing ? 77 : 1;
	}
}

async function runMain() {
	const need = [
		["pi", hasBin(PI_BIN, ["--version"])],
		["npm", hasBin("npm", ["--version"])],
	];
	for (const [name, r] of need) {
		if (!r.ok) {
			console.log(`SKIP clean-agent 缺 ${name}（${short(r.out || r.error)}）`);
			console.log("SUMMARY pass=0 fail=0 skip=1");
			return 77;
		}
	}
	for (const caseSpec of CASES) {
		const probe = probeNpm(caseSpec.npm);
		if (probe.code === 77) {
			console.log(`SKIP clean-agent 无网（npm view ${caseSpec.npm}：${probe.error}）`);
			console.log("SUMMARY pass=0 fail=0 skip=1");
			return 77;
		}
		if (probe.code !== 0) {
			console.log(`FAIL install:${caseSpec.npm} npm view 失败：${probe.error}`);
			console.log("SUMMARY pass=0 fail=1 skip=0");
			return 1;
		}
	}

	let pass = 0;
	let fail = 0;
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-clean-agent-"));
	try {
		for (const [i, caseSpec] of CASES.entries()) {
			const problems = [];
			const c = setupCaseDirs(tmpRoot, i, caseSpec, [`npm:${caseSpec.npm}`]);
			const install = spawnSync(PI_BIN, ["--agent-dir", c.agentDir, "install", `npm:${caseSpec.npm}`], {
				encoding: "utf8",
				timeout: 180_000,
				env: { ...process.env, PI_CODING_AGENT_DIR: c.agentDir },
				cwd: c.cwd,
			});
			const installText = `${install.stdout ?? ""}\n${install.stderr ?? ""}`;
			if (install.status !== 0) {
				if (isNetworkFailure(installText)) {
					console.log(`SKIP clean-agent 安装时无网（${caseSpec.npm}）：${short(installText)}`);
					console.log("SUMMARY pass=0 fail=0 skip=1");
					return 77;
				}
				problems.push(`pi install npm:${caseSpec.npm} 失败（rc=${install.status}）：${short(installText)}`);
			} else {
				const manifest = readJson(path.join(c.agentDir, "npm/node_modules", caseSpec.npm, "package.json"));
				const spec = caseForVersion(caseSpec, manifest?.version);
				const inspected = inspectInstalledTree(c.agentDir, spec);
				problems.push(...inspected.problems);
				problems.push(...checkPkgInstalled(c.agentDir, spec));
				if (spec.npm === "pi-mailbox") await runMailboxLoad(c, spec, problems);
				else {
					await runAutoLoad(c, spec, problems);
					if (spec === AUTO_V8) await runLeaseLoad(c, spec, tmpRoot, problems);
				}
			}
			if (problems.length === 0) {
				pass += 1;
				console.log(`PASS ${caseSpec.npm} 干净安装：依赖齐全/无内部库条目/入口齐全/RPC 加载无错/期望资源在位`);
			} else {
				fail += 1;
				for (const p of problems) console.log(`FAIL ${caseSpec.npm} ${p}`);
			}
		}
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
	console.log(`SUMMARY pass=${pass} fail=${fail} skip=0`);
	return fail > 0 ? 1 : 0;
}

/** 阴性控制：用纯文件夹具证明「好样本绿、缺依赖/嵌套旧库/缺入口/内部库进 list 各自红」。 */
async function runSelftest() {
	let pass = 0;
	let fail = 0;
	const ok = (label) => {
		pass += 1;
		console.log(`PASS ${label}`);
	};
	const bad = (label, why) => {
		fail += 1;
		console.log(`FAIL ${label} ${why}`);
	};
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-clean-agent-selftest-"));
	try {
		const makeFixture = (name, mutate = null) => {
			const base = path.join(tmp, name);
			const agent = path.join(base, "agent");
			const nm = path.join(agent, "npm", "node_modules");
			const mk = (rel, obj) => {
				const dir = path.join(nm, rel);
				fs.mkdirSync(dir, { recursive: true });
				fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(obj, null, 2));
				return dir;
			};
			const featureDir = mk("fixture-feature", {
				name: "fixture-feature",
				version: "1.0.0",
				pi: { extensions: ["./index.ts"] },
				dependencies: { "fixture-dep": "^1.0.0", "pi-session-registry": "^0.2.0" },
			});
			fs.writeFileSync(path.join(featureDir, "index.ts"), "export default function () {}\n");
			mk("fixture-dep", { name: "fixture-dep", version: "1.0.0" });
			mk("pi-session-registry", { name: "pi-session-registry", version: "0.2.1", exports: { "./extension": "./extensions/pi-session-registry.ts" } });
			if (mutate) mutate({ agent, nm, featureDir });
			return { agent };
		};

		const spec = { npm: "fixture-feature", expectedExtensions: ["./index.ts"], internalLibs: ["pi-session-registry"] };

		const good = makeFixture("good");
		const rGood = inspectInstalledTree(good.agent, spec);
		if (rGood.problems.length === 0) ok("好样本（依赖齐/入口在/内部库顶层唯一）");
		else bad("好样本应绿", rGood.problems.join(" | "));

		const missingDep = makeFixture("missing-dep", ({ nm }) => fs.rmSync(path.join(nm, "fixture-dep"), { recursive: true, force: true }));
		const rMissing = inspectInstalledTree(missingDep.agent, spec);
		if (rMissing.problems.some((p) => /缺少依赖/.test(p))) ok("缺运行时依赖 ⇒ 红（缺少依赖）");
		else bad("缺依赖应红", rMissing.problems.join(" | ") || "无问题返回");

		const nested = makeFixture("nested", ({ featureDir }) => {
			const nestedDir = path.join(featureDir, "node_modules", "pi-session-registry");
			fs.mkdirSync(nestedDir, { recursive: true });
			fs.writeFileSync(
				path.join(nestedDir, "package.json"),
				JSON.stringify({ name: "pi-session-registry", version: "0.1.0", exports: { ".": "./index.ts" }, pi: { extensions: ["./index.ts"] } }),
			);
		});
		const rNested = inspectInstalledTree(nested.agent, spec);
		if (rNested.problems.some((p) => /出现 2 份|未在顶层|仍声明|仍暴露/.test(p))) ok("嵌套旧版内部库 ⇒ 红（副本/旧形状）");
		else bad("嵌套旧库应红", rNested.problems.join(" | ") || "无问题返回");

		const noEntry = makeFixture("no-entry", ({ featureDir }) => fs.rmSync(path.join(featureDir, "index.ts")));
		const rNoEntry = inspectInstalledTree(noEntry.agent, spec);
		if (rNoEntry.problems.some((p) => /入口 .*不在安装目录里/.test(p))) ok("pi.extensions 入口文件缺失 ⇒ 红");
		else bad("缺入口应红", rNoEntry.problems.join(" | ") || "无问题返回");

		const listLeak = `User packages:\n  npm:fixture-feature\n    /tmp/x/node_modules/pi-session-registry/index.ts`;
		const rLeak = inspectListOutput(listLeak, { npm: "fixture-feature" });
		if (rLeak.some((p) => /泄漏内部库名/.test(p))) ok("pi list 泄漏内部库名 ⇒ 红");
		else bad("list 泄漏应红", rLeak.join(" | ") || "无问题返回");

		const offline = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--probe-network", "pi-mailbox"], {
			encoding: "utf8",
			timeout: 15_000,
			env: { ...process.env, npm_config_registry: "http://127.0.0.1:9/" },
		});
		if (offline.status === 77 && /SKIP/.test(offline.stdout) && /无网/.test(offline.stdout)) ok("无网探针 ⇒ SKIP 77（不伪装 FAIL/PASS）");
		else bad("无网应 SKIP 77", `rc=${offline.status} out=${short(offline.stdout)} err=${short(offline.stderr)}`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
	console.log(`SUMMARY pass=${pass} fail=${fail} skip=0`);
	return fail > 0 ? 1 : 0;
}

function runProbeNetwork(pkg) {
	const probe = probeNpm(pkg);
	if (probe.code === 0) {
		console.log(`PASS probe-network ${pkg}@${probe.version}`);
		return 0;
	}
	if (probe.code === 77) {
		console.log(`SKIP clean-agent 无网（npm view ${pkg}：${probe.error}）`);
		return 77;
	}
	console.log(`FAIL probe-network ${pkg}：${probe.error}`);
	return 1;
}

async function main(argv) {
	if (argv.includes("-h") || argv.includes("--help")) {
		console.log("用法: node scripts/check-clean-agent.mjs [--local-snapshot <目录> [根包]|--selftest|--probe-network <pkg>|--help]");
		console.log("  （默认）干净临时 agentDir 从 npm 安装 pi-mailbox 与 pi-auto-unattended 并做 L/D/M/R 判据");
		console.log("  --local-snapshot  仅用已验快照与 B2 本地材料；默认 Mailbox 和 Auto，可单选 pi-taskboard；不回退公网");
		console.log("  --selftest        阴性控制（evaluator fixtures + 无网 SKIP 77）");
		console.log("退出码: 0 全过 / 1 有 FAIL / 77 前置不成立（无 pi/npm 或无网）");
		return 0;
	}
	if (argv[0] === "--local-snapshot" && argv.length <= 3) return runLocal(argv[1], argv[2]);
	if (argv.includes("--selftest")) return runSelftest();
	if (argv.includes("--probe-network")) return runProbeNetwork(argv[argv.indexOf("--probe-network") + 1] ?? "pi-mailbox");
	if (argv.length) return 1;
	return runMain();
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
