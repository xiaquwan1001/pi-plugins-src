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
 *           de-dup 审计；另以对象过滤只加载 lease 薄入口，验证有等待件时 POST /v1/sessions/:id/lease。
 *
 * 退出码：0 全过 / 1 有 FAIL / 77 前置不成立（无 pi/npm、无网，诚实 SKIP）
 * 用法：node scripts/check-clean-agent.mjs [--selftest|--probe-network <pkg>|--help]
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
		internalLibs: ["pi-presence-contract", "pi-session-registry", "pi-session-inject", "pi-auto-core", "pi-plugin-kit"],
	},
	{
		npm: "pi-auto-unattended",
		expectedExtensions: ["./extensions/pi-auto.ts", "./extensions/pi-auto-boot.ts", "./extensions/pi-auto-lease.ts"],
		expectCommands: ["auto", "astra-guard"],
		internalLibs: ["pi-auto-boot", "pi-auto-lease", "pi-auto-core", "pi-plugin-kit", "pi-session-inject", "pi-session-jsonl"],
	},
];
/** 所有不许单独出现在 pi list 的内部实现库名。 */
const ALL_INTERNAL = [
	"pi-presence-contract",
	"pi-session-jsonl",
	"pi-session-registry",
	"pi-auto-boot",
	"pi-auto-lease",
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
	for (const lib of caseSpec.internalLibs) {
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

/** 启动 pi RPC 会话，收 JSONL 记录；返回操作句柄。 */
function startRpc({ agentDir, cwd, env, commandLine = null }) {
	const child = spawn(PI_BIN, [...(commandLine ? [] : rpcArgs(agentDir)), ...(commandLine?.args ?? [])], {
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
	child.on("exit", (code, signal) => (state.exit = { code, signal }));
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
				resolve();
			}, 4_000);
			child.once("exit", () => {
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

async function runMailboxLoad(c, caseSpec, problems) {
	const env = cleanRpcEnv(c.agentDir, c.mailboxDir, c.autoStateDir);
	const rpc = startRpc({ agentDir: c.agentDir, cwd: c.cwd, env });
	try {
		rpc.send({ id: "get-commands", type: "get_commands" });
		const res = await rpc.waitRecord((r) => r.type === "response" && r.id === "get-commands", 12_000);
		if (!res?.success) problems.push(`RPC get_commands 无响应/失败：${short(JSON.stringify(res))}`);
		else {
			const names = (res.data?.commands ?? []).map((x) => x.name);
			for (const want of caseSpec.expectCommands) if (!names.includes(want)) problems.push(`期望命令 /${want} 未注册`);
		}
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
		const errs = rpc.errors();
		if (errs.length) problems.push(`扩展加载/运行错误：${errs.join(" | ")}`);
	} finally {
		await rpc.close();
	}
}

async function runAutoLoad(c, caseSpec, problems) {
	// 空 INBOX ⇒ boot 薄入口跑一次并落 skip 审计（不触发无模型时的 sendUserMessage）
	const bootDir = path.join(c.cwd, ".pi", "boot");
	fs.mkdirSync(bootDir, { recursive: true });
	fs.writeFileSync(path.join(bootDir, "INBOX.md"), "   \n\n");
	const env = cleanRpcEnv(c.agentDir, c.mailboxDir, c.autoStateDir, { PI_HUB_BOOT: "1" });
	const rpc = startRpc({ agentDir: c.agentDir, cwd: c.cwd, env });
	try {
		rpc.send({ id: "get-commands", type: "get_commands" });
		const res = await rpc.waitRecord((r) => r.type === "response" && r.id === "get-commands", 12_000);
		if (!res?.success) problems.push(`RPC get_commands 无响应/失败：${short(JSON.stringify(res))}`);
		else {
			const names = (res.data?.commands ?? []).map((x) => x.name);
			for (const want of caseSpec.expectCommands) if (!names.includes(want)) problems.push(`期望命令 /${want} 未注册`);
		}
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
		if (!/boot-brief/.test(audit) || !/no-brief/.test(audit)) problems.push(`boot 薄入口未产生空简报 skip 审计（${short(audit)}）`);
		const errs = rpc.errors();
		if (errs.length) problems.push(`扩展加载/运行错误：${errs.join(" | ")}`);
	} finally {
		await rpc.close();
	}
}

async function runLeaseLoad(c, caseSpec, tmpRoot, problems) {
	// 对象过滤只加载 lease 薄入口：证明该入口仍在功能包里且等待件下真的续 lease
	const agentDir = c.agentDir;
	const cwd = path.join(c.base, "lease-cwd");
	const mailboxDir = path.join(c.base, "lease-mailbox");
	const autoStateDir = path.join(c.base, "lease-auto-state");
	const settingsFile = path.join(agentDir, "settings.json");
	const savedSettings = fs.readFileSync(settingsFile, "utf8");
	for (const d of [cwd, mailboxDir, autoStateDir]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(
		settingsFile,
		`${JSON.stringify({ packages: [{ source: `npm:${caseSpec.npm}`, extensions: ["extensions/pi-auto-lease.ts"] }] }, null, 2)}\n`,
	);
	const requests = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			requests.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null, body });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, live: true, status: "idle" }));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const sessionId = "clean-agent-lease-sess";
	const token = "clean-agent-token";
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
	const env = cleanRpcEnv(agentDir, mailboxDir, autoStateDir, {
		PI_HUB: "1",
		PI_HUB_URL: `http://127.0.0.1:${port}`,
		PI_HUB_TOKEN: token,
		PI_AUTO_LEASE_MS: "1000",
		PI_RUNTIME_QUIET: "1",
		PI_BIN: PI_BIN,
		LEASE_HELPER: helper,
		LEASE_STATE: autoStateDir,
		LEASE_SID: sessionId,
	});
	// bash 先按 $$ 写状态/等待件再 exec pi：$$ 保留为 pi 的 pid，避免 session_start 前写盘竞态
	const shellLine = 'node "$LEASE_HELPER" "$$" "$LEASE_STATE" "$LEASE_SID" && exec "$PI_BIN" "$@"';
	const child = spawn("bash", ["-c", shellLine, "bash", ...rpcArgs(agentDir)], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
	let out = "";
	let err = "";
	child.stdout.on("data", (d) => (out += d.toString("utf8")));
	child.stderr.on("data", (d) => (err += d.toString("utf8")));
	try {
		const deadline = Date.now() + 7_000;
		while (Date.now() < deadline && requests.length < 1) await new Promise((r) => setTimeout(r, 100));
		if (requests.length < 1) problems.push(`lease 薄入口未发出 /lease 请求（等待件+hub 环境齐）stderr=${short(err)} out=${short(out)} state=${fs.existsSync(autoStateDir) ? fs.readdirSync(autoStateDir).join(",") : "none"}`);
		else {
			const req = requests[0];
			if (req.method !== "POST" || req.url !== `/v1/sessions/${sessionId}/lease` || req.auth !== `Bearer ${token}`)
				problems.push(`lease 请求形状不对：${JSON.stringify(req)}`);
		}
		const errRecords = out
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				try {
					return JSON.parse(line);
				} catch {
					return null;
				}
			})
			.filter((r) => r?.type === "extension_error");
		if (errRecords.length) problems.push(`lease 场景 extension_error：${errRecords.map((r) => short(r.error)).join(" | ")}`);
		if (/Extension error/i.test(err)) problems.push(`lease 场景宿主报扩展错误：${short(err)}`);
	} finally {
		try {
			child.stdin.end();
		} catch {}
		await new Promise((resolve) => {
			if (child.exitCode !== null) return resolve();
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {}
				resolve();
			}, 3_000);
			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
		await new Promise((resolve) => {
			server.closeAllConnections?.();
			server.close(() => resolve());
		});
		fs.writeFileSync(settingsFile, savedSettings);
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
				const inspected = inspectInstalledTree(c.agentDir, caseSpec);
				problems.push(...inspected.problems);
				problems.push(...checkPkgInstalled(c.agentDir, caseSpec));
				if (caseSpec.npm === "pi-mailbox") await runMailboxLoad(c, caseSpec, problems);
				else {
					await runAutoLoad(c, caseSpec, problems);
					await runLeaseLoad(c, caseSpec, tmpRoot, problems);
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

const argv = process.argv.slice(2);
let code;
if (argv.includes("-h") || argv.includes("--help")) {
	console.log("用法: node scripts/check-clean-agent.mjs [--selftest|--probe-network <pkg>|--help]");
	console.log("  （默认）干净临时 agentDir 从 npm 安装 pi-mailbox 与 pi-auto-unattended 并做 L/D/M/R 判据");
	console.log("  --selftest        阴性控制（evaluator fixtures + 无网 SKIP 77）");
	console.log("退出码: 0 全过 / 1 有 FAIL / 77 前置不成立（无 pi/npm 或无网）");
	code = 0;
} else if (argv.includes("--selftest")) {
	code = await runSelftest();
} else if (argv.includes("--probe-network")) {
	code = runProbeNetwork(argv[argv.indexOf("--probe-network") + 1] ?? "pi-mailbox");
} else {
	code = await runMain();
}
process.exit(code);
