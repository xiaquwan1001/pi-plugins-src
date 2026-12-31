#!/usr/bin/env node
/**
 * bench-plugins —— pi 插件启动/登记开销基线（静态加载 + 假宿主登记；无模型、无联网、隔离临时目录）。
 *
 * 每个扩展入口在**独立子进程**里测：`import(entry)`（模块求值）→ `default(pi)`（假宿主登记）。
 * 不调用 session_start、不建会话、不联网；每次测量用新的临时 HOME / PI_CODING_AGENT_DIR / TMPDIR
 * 和最小化 env（不继承 API key 等敏感变量），测完即删。
 *
 * 用法：
 *   node scripts/bench/bench-plugins.mjs                 # 人类摘要（默认全部有 pi.extensions 的入口）
 *   node scripts/bench/bench-plugins.mjs --json          # 机读 JSON（stdout 只有 JSON）
 *   node scripts/bench/bench-plugins.mjs --both          # JSON + 人类摘要
 *   node scripts/bench/bench-plugins.mjs --plugins pi-last-report,context-meter --runs 1
 *   node scripts/bench/bench-plugins.mjs --list          # 列出会测哪些入口 / 哪些包是 n/a
 *   node scripts/bench/bench-plugins.mjs --out /tmp/bench.json --json
 * 选项：
 *   --plugins <a,b>   只测指定包（workspace 目录名或 npm 名）；未知包退出 2
 *   --runs <n>        每个入口跑几次（默认 3；每次都是新子进程）
 *   --strict          有扩展入口的选中包若没测成 measured（n/a）则退出 1
 *   --timeout-ms <n>  单个探针子进程超时（默认 20000）
 *   --list            只列计划（入口 + 无扩展库包），不测量
 *   -h, --help        用法
 * 退出码：0 完成（n/a 如实列出）/ 1 --strict 有 n/a / 2 用法或环境错误
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");
const PROBE_PATH = path.join(HERE, "probe.mjs");
const RESIDENCY_PROBE_PATH = path.join(HERE, "residency-probe.mjs");
const PROBE_MARKER = "__PI_BENCH_PROBE__";
const RESIDENCY_MARKER = "__PI_BENCH_RESIDENCY__";
const SCHEMA_VERSION = 1;
const DEFAULT_RESIDENCY_WINDOW_MS = 250;
const DEFAULT_RESIDENCY_EXIT_GRACE_MS = 500;
const BLOCKED_EXIT_CODE = 86;

const RESIDENCY_SCOPE =
	"real timers enabled in a separate isolated child per entry: import + default(pi) register + fake-host session_start -> short observation window -> session_shutdown cleanup -> natural-exit check; fake ctx, temp HOME/PI_CODING_AGENT_DIR/TMPDIR/cwd, no model, fetch and net.Socket.connect blocked, pi.exec disabled";

function unavailableResidency(reason, windowMs = DEFAULT_RESIDENCY_WINDOW_MS) {
	return {
		status: "n/a",
		measured: false,
		reason,
		windowMs,
		static: null,
		runtime: null,
		cleanup: null,
		eventListenersByEvent: {},
		networkAttempts: null,
		execCalls: null,
		unknownHostCalls: [],
		asyncErrors: [],
	};
}

export const METRIC_DEFINITIONS = {
	importMs: "wall time inside a fresh child process for dynamic import(extensionEntry) including dependencies; excludes Web Search TS loader setup",
	registerMs: "wall time for calling the extension default export with a fake host that records registrations",
	totalMs: "importMs + registerMs",
	toolDescriptionChars:
		"sum of String(tool.description).length over tools registered by the extension (parameters JSON chars reported separately)",
	toolParametersChars: "sum of JSON.stringify(tool.parameters).length over registered tools",
	eventListenerCount: "number of pi.on(event, handler) registrations observed at registration time (handlers, not distinct events)",
	timersAtLoad: "setTimeout/setInterval/setImmediate calls intercepted during import + registration (code-execution observation, not OS handles)",
	globalRegistrations:
		"new globalThis own keys matching the repo's pi.* provider convention (e.g. pi.handoff.provider, pi.session.spawn.provider) added during import + registration; unrelated dependency globals are listed separately",
	networkAttempts: "fetch() / pi.exec() calls intercepted during import + registration (all disabled/blocked)",
	diskWrites: "regular files/bytes present in the isolated temp HOME+agentDir+cwd after the probe exits",
	residencyActiveTimersAtRegister:
		"real timer handles still live immediately after import + registration (before session_start), measured by the residency probe",
	residencyActiveTimersAfterStart:
		"real timer handles still live after fake-host session_start (intervals, pending timeouts, immediates)",
	residencyFiredInWindow:
		"number of real timer callback invocations observed during the short observation window after session_start",
	residencyClearedByShutdown:
		"timer handles cleared/stopped during the fake-host session_shutdown cleanup phase",
	residencyActiveTimersAfterShutdown:
		"timer handles still live after session_shutdown; leaked timers are also listed with kind/delay/phase/refed",
	residencyBlocksExit:
		"true when a ref'd timer or non-stdio active resource remains after session_shutdown; naturalExit is observed by the parent (false when the probe needs the forced-exit watchdog)",
	residencyEventListeners:
		"number of pi.on(event, handler) handlers retained by the fake host after registration (same registration surface, reported by the residency probe)",
};

/** 仓内进程级 provider/共享槽登记都用 `pi.*` 命名（Symbol.for 或字符串键）；其余新全局来自依赖惰性初始化。 */
export function isPluginGlobal(name) {
	return /^pi\./i.test(String(name)) || /^Symbol\(pi\./i.test(String(name));
}

function usage() {
	return [
		"用法: node scripts/bench/bench-plugins.mjs [options]",
		"      --json | --both | (默认人类摘要)",
		"      --plugins <workspace 目录名或 npm 名，逗号分隔>",
		"      --runs <n>（默认 3）  --timeout-ms <n>（默认 20000）",
		"      --out <file>        把机读 JSON 写到文件（默认不写任何文件）",
		"      --residency-window-ms <50..5000>  真实常驻观察窗口（默认 250ms）",
		"      --list              只列出入口计划与 n/a 包",
		"      --strict            有扩展入口但未测成 measured 时退出 1",
		"      -h, --help",
		"退出码: 0 完成 / 1 --strict 有 n/a / 2 用法或环境错误",
	].join("\n");
}

export function parseArgs(argv) {
	const opts = {
		format: "human",
		plugins: null,
		runs: 3,
		timeoutMs: 20000,
		residencyWindowMs: DEFAULT_RESIDENCY_WINDOW_MS,
		out: null,
		list: false,
		strict: false,
		help: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--json") opts.format = "json";
		else if (arg === "--human") opts.format = "human";
		else if (arg === "--both") opts.format = "both";
		else if (arg === "--list") opts.list = true;
		else if (arg === "--strict") opts.strict = true;
		else if (arg === "-h" || arg === "--help") opts.help = true;
		else if (arg === "--plugins") {
			const raw = argv[++i];
			if (!raw) throw new UsageError("--plugins 需要逗号分隔的包名");
			opts.plugins = raw
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
			if (opts.plugins.length === 0) throw new UsageError("--plugins 不能为空");
		} else if (arg === "--runs") {
			const raw = argv[++i];
			const n = Number(raw);
			if (!Number.isInteger(n) || n < 1 || n > 50) throw new UsageError("--runs 需要 1..50 的整数");
			opts.runs = n;
		} else if (arg === "--timeout-ms") {
			const n = Number(argv[++i]);
			if (!Number.isInteger(n) || n < 1000 || n > 300000) throw new UsageError("--timeout-ms 需要 1000..300000 的整数");
			opts.timeoutMs = n;
		} else if (arg === "--residency-window-ms") {
			const n = Number(argv[++i]);
			if (!Number.isInteger(n) || n < 50 || n > 5000) throw new UsageError("--residency-window-ms 需要 50..5000 的整数");
			opts.residencyWindowMs = n;
		} else if (arg === "--out") {
			const p = argv[++i];
			if (!p) throw new UsageError("--out 需要文件路径");
			opts.out = p;
		} else {
			throw new UsageError(`未知参数: ${arg}`);
		}
	}
	return opts;
}

export class UsageError extends Error {}

function readJson(file) {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** 从根 workspaces + 各包 pi.extensions + ecosystem catalog 生成测量计划。 */
export function buildPlan(repoRoot = REPO_ROOT) {
	const rootPkg = readJson(path.join(repoRoot, "package.json"));
	const workspaces = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
	let catalogEntries = [];
	try {
		const catalog = readJson(path.join(repoRoot, "pi-plugins-ecosystem", "catalog.json"));
		if (Array.isArray(catalog.packages)) catalogEntries = catalog.packages;
	} catch {
		/* catalog 缺失时 tier/kind 用 unknown，不影响测量 */
	}
	const catalogByDir = new Map(catalogEntries.map((p) => [p.dir, p]));
	const packages = [];
	for (const ws of workspaces) {
		const manifestPath = path.join(repoRoot, ws, "package.json");
		if (!fs.existsSync(manifestPath)) continue;
		const manifest = readJson(manifestPath);
		const meta = catalogByDir.get(ws) ?? {};
		const extensions = Array.isArray(manifest.pi?.extensions) ? manifest.pi.extensions : [];
		packages.push({
			packageDir: ws,
			npm: typeof manifest.name === "string" ? manifest.name : ws,
			tier: typeof meta.tier === "string" ? meta.tier : "unknown",
			kind: typeof meta.kind === "string" ? meta.kind : "unknown",
			extensions: extensions.map((ext) => {
				const rel = String(ext).replace(/^\.\//, "");
				return {
					packageDir: ws,
					npm: typeof manifest.name === "string" ? manifest.name : ws,
					tier: typeof meta.tier === "string" ? meta.tier : "unknown",
					kind: typeof meta.kind === "string" ? meta.kind : "unknown",
					entry: rel,
					entryPath: path.join(repoRoot, ws, rel),
				};
			}),
		});
	}
	const allEntries = packages.flatMap((p) => p.extensions);
	const withoutExtension = packages
		.filter((p) => p.extensions.length === 0)
		.map((p) => ({
			packageDir: p.packageDir,
			npm: p.npm,
			tier: p.tier,
			kind: p.kind,
			status: "n/a",
			reason: "no pi.extensions entry (library / CLI-only package; nothing to register)",
		}));
	return { packages, allEntries, withoutExtension };
}

export function selectPlan(plan, selectors) {
	if (!selectors || selectors.length === 0) {
		return {
			entries: plan.allEntries,
			withoutExtension: plan.withoutExtension,
		};
	}
	const wanted = new Set(selectors);
	const known = new Set(plan.packages.flatMap((p) => [p.packageDir, p.npm]));
	const unknown = selectors.filter((s) => !known.has(s));
	if (unknown.length > 0) throw new UsageError(`未知包: ${unknown.join(", ")}`);
	const match = (item) => wanted.has(item.packageDir) || wanted.has(item.npm);
	return {
		entries: plan.allEntries.filter(match),
		withoutExtension: plan.withoutExtension.filter(match),
	};
}

function listFilesRecursive(dir) {
	let count = 0;
	let bytes = 0;
	const stack = [dir];
	while (stack.length > 0) {
		const cur = stack.pop();
		let entries;
		try {
			entries = fs.readdirSync(cur, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const ent of entries) {
			const full = path.join(cur, ent.name);
			if (ent.isDirectory()) stack.push(full);
			else if (ent.isFile()) {
				count += 1;
				try {
					bytes += fs.statSync(full).size;
				} catch {
					/* 文件在统计前消失：忽略字节数 */
				}
			}
		}
	}
	return { count, bytes };
}

/** 把本机路径换成占位符，避免输出泄漏用户名/家目录/临时目录。 */
export function sanitizeText(text, roots = []) {
	if (typeof text !== "string" || text.length === 0) return text;
	const replacements = [];
	for (const [value, token] of roots) {
		if (typeof value === "string" && value.length > 0) replacements.push([value, token]);
	}
	replacements.sort((a, b) => b[0].length - a[0].length);
	let out = text;
	for (const [value, token] of replacements) out = out.split(value).join(token);
	// A symlinked dependency can resolve outside both the checkout and the isolated HOME.
	return out.replace(/\/(?:home|Users)\/[^/\s"']+/g, "<home>");
}

function sanitizeDeep(value, roots) {
	if (typeof value === "string") return sanitizeText(value, roots);
	if (Array.isArray(value)) return value.map((v) => sanitizeDeep(v, roots));
	if (value && typeof value === "object") {
		const out = {};
		for (const [k, v] of Object.entries(value)) {
			out[sanitizeText(k, roots)] = sanitizeDeep(v, roots);
		}
		return out;
	}
	return value;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	if (sorted.length === 0) return 0;
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarizeTiming(runs, key) {
	const values = runs.map((r) => r[key]);
	return {
		min: Number(Math.min(...values).toFixed(3)),
		median: Number(median(values).toFixed(3)),
		max: Number(Math.max(...values).toFixed(3)),
	};
}

function runProbeOnce(entry, opts, roots) {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bench-run-"));
	const homeDir = path.join(tmpRoot, "home");
	const agentDir = path.join(tmpRoot, "agent");
	const workDir = path.join(tmpRoot, "work");
	const tmpDir = path.join(tmpRoot, "tmp");
	for (const dir of [homeDir, agentDir, workDir, tmpDir]) fs.mkdirSync(dir, { recursive: true });
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: homeDir,
		TMPDIR: tmpDir,
		TMP: tmpDir,
		TEMP: tmpDir,
		PI_CODING_AGENT_DIR: agentDir,
		LANG: "C",
		LC_ALL: "C",
		TZ: "UTC",
		PI_BENCH_PROBE_ARG: JSON.stringify({ npm: entry.npm, entryPath: entry.entryPath, repoRoot: REPO_ROOT }),
	};
	const localRoots = [
		[tmpRoot, "<tmp>"],
		[entry.entryPath, `<repo>/${entry.packageDir}/${entry.entry}`],
		...roots,
	];
	try {
		const res = spawnSync(process.execPath, [PROBE_PATH], {
			cwd: workDir,
			env,
			encoding: "utf8",
			timeout: opts.timeoutMs,
			maxBuffer: 4 * 1024 * 1024,
			killSignal: "SIGKILL",
		});
		const disk = listFilesRecursive(tmpRoot);
		const agentDisk = listFilesRecursive(agentDir);
		const diskWrites = {
			files: disk.count,
			bytes: disk.bytes,
			agentDirFiles: agentDisk.count,
			agentDirBytes: agentDisk.bytes,
		};
		if (res.error) {
			const code = res.error.code === "ETIMEDOUT" || res.signal === "SIGKILL" ? "timeout" : String(res.error.code ?? "spawn_error");
			return { ok: false, phase: "spawn", errorName: "SpawnError", errorMessage: `${code} after ${opts.timeoutMs}ms`, diskWrites };
		}
		const lines = String(res.stdout ?? "").split(/\r?\n/);
		let payload = null;
		for (let i = lines.length - 1; i >= 0; i -= 1) {
			if (lines[i].startsWith(PROBE_MARKER)) {
				try {
					payload = JSON.parse(lines[i].slice(PROBE_MARKER.length));
				} catch {
					payload = null;
				}
				break;
			}
		}
		if (!payload) {
			const stderrTail = String(res.stderr ?? "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(-240);
			return {
				ok: false,
				phase: "probe",
				errorName: "ProbeNoResult",
				errorMessage: sanitizeText(`exit=${res.status ?? res.signal ?? "?"} stderr=${stderrTail || "(empty)"}`, localRoots),
				diskWrites,
			};
		}
		payload = sanitizeDeep(payload, localRoots);
		payload.diskWrites = diskWrites;
		return payload;
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
}

function parseMarkerPayload(stdout, marker) {
	const lines = String(stdout ?? "").split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		if (lines[i].startsWith(marker)) {
			try {
				return JSON.parse(lines[i].slice(marker.length));
			} catch {
				return null;
			}
		}
	}
	return null;
}

function makeIsolatedDirs(prefix) {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	const homeDir = path.join(tmpRoot, "home");
	const agentDir = path.join(tmpRoot, "agent");
	const workDir = path.join(tmpRoot, "work");
	const tmpDir = path.join(tmpRoot, "tmp");
	for (const dir of [homeDir, agentDir, workDir, tmpDir]) fs.mkdirSync(dir, { recursive: true });
	return { tmpRoot, homeDir, agentDir, workDir, tmpDir };
}

function minimalProbeEnv(dirs, extra) {
	return {
		PATH: process.env.PATH ?? "",
		HOME: dirs.homeDir,
		TMPDIR: dirs.tmpDir,
		TMP: dirs.tmpDir,
		TEMP: dirs.tmpDir,
		PI_CODING_AGENT_DIR: dirs.agentDir,
		LANG: "C",
		LC_ALL: "C",
		TZ: "UTC",
		...extra,
	};
}

/** 跑一次真实常驻探针（独立子进程、真实计时器、假宿主 session_start/shutdown、短窗口观察）。 */
function runResidencyOnce(entry, opts, roots) {
	const windowMs = opts.windowMs;
	const exitGraceMs = opts.exitGraceMs;
	const dirs = makeIsolatedDirs("pi-bench-residency-");
	const localRoots = [
		[dirs.tmpRoot, "<tmp>"],
		[entry.entryPath, `<repo>/${entry.packageDir}/${entry.entry}`],
		...roots,
	];
	const env = minimalProbeEnv(dirs, {
		PI_BENCH_RESIDENCY_ARG: JSON.stringify({
			npm: entry.npm,
			entryPath: entry.entryPath,
			repoRoot: REPO_ROOT,
			windowMs,
			exitGraceMs,
		}),
	});
	try {
		const res = spawnSync(process.execPath, [RESIDENCY_PROBE_PATH], {
			cwd: dirs.workDir,
			env,
			encoding: "utf8",
			timeout: windowMs + exitGraceMs + 3000,
			maxBuffer: 4 * 1024 * 1024,
			killSignal: "SIGKILL",
		});
		const payload = parseMarkerPayload(res.stdout, RESIDENCY_MARKER);
		if (!payload) {
			const timedOut = res.error?.code === "ETIMEDOUT" || res.signal === "SIGKILL";
			const stderrTail = String(res.stderr ?? "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(-240);
			return {
				ok: false,
				phase: "residency",
				errorName: timedOut ? "TimeoutError" : "ResidencyProbeNoResult",
				errorMessage: sanitizeText(
					`${timedOut ? "timeout" : `exit=${res.status ?? res.signal ?? "?"}`} stderr=${stderrTail || "(empty)"}`,
					localRoots,
				),
			};
		}
		const clean = sanitizeDeep(payload, localRoots);
		const timedOut = res.error?.code === "ETIMEDOUT" || res.signal === "SIGKILL";
		const forcedExit = !timedOut && res.status === BLOCKED_EXIT_CODE;
		clean.processExit = {
			naturalExit: !timedOut && !forcedExit && res.status === 0,
			forcedExit,
			timedOut,
			exitCode: res.status ?? null,
			signal: res.signal ?? null,
		};
		return clean;
	} finally {
		fs.rmSync(dirs.tmpRoot, { recursive: true, force: true });
	}
}

function transformResidency(payload, windowMs) {
	if (!payload || payload.ok !== true) {
		return unavailableResidency(
			`residency probe failed${payload?.phase ? ` (${payload.phase})` : ""}: ${payload?.errorName ?? "Error"}: ${payload?.errorMessage ?? "unknown error"}`,
			windowMs,
		);
	}
	const timers = payload.timers ?? {};
	const sessionStart = payload.sessionStart ?? { handlerCount: 0, invoked: false, errors: [] };
	const sessionShutdown = payload.sessionShutdown ?? { handlerCount: 0, invoked: false, errors: [] };
	const cleanup = payload.cleanup ?? {};
	const processExit = payload.processExit ?? {};
	const startErrors = Array.isArray(sessionStart.errors) ? sessionStart.errors : [];
	const shutdownErrors = Array.isArray(sessionShutdown.errors) ? sessionShutdown.errors : [];
	const errorReasons = [
		...(startErrors.map((e) => `session_start ${e.errorName}: ${e.errorMessage}`)),
		...(shutdownErrors.map((e) => `session_shutdown ${e.errorName}: ${e.errorMessage}`)),
	];
	const status = errorReasons.length > 0 ? "n/a" : "measured";
	const reason = errorReasons.length > 0 ? errorReasons.join("; ") : null;
	return {
		status,
		measured: status === "measured",
		reason,
		windowMs,
		static: {
			eventListenerCount: payload.eventListenerCount ?? 0,
			sessionStartHandlers: sessionStart.handlerCount ?? 0,
			sessionShutdownHandlers: sessionShutdown.handlerCount ?? 0,
			timersCreatedAtLoad: {
				setTimeout: timers.createdAtLoad?.setTimeout ?? 0,
				setInterval: timers.createdAtLoad?.setInterval ?? 0,
				setImmediate: timers.createdAtLoad?.setImmediate ?? 0,
				total: timers.createdAtLoad?.total ?? 0,
			},
			activeTimersAtRegister: timers.atRegister?.active ?? 0,
			refdTimersAtRegister: timers.atRegister?.refd ?? 0,
			unrefedTimersAtRegister: timers.atRegister?.unrefed ?? 0,
			timerDelaysAtRegisterMs: timers.atRegister?.delaysMs ?? [],
			activeResourcesAtRegister: payload.resources?.atRegister ?? null,
		},
		runtime: {
			sessionStartInvoked: Boolean(sessionStart.invoked),
			sessionStartErrors: startErrors,
			eventListenerCountAfterStart: payload.eventListenerCountAfterStart ?? 0,
			timersCreatedDuringSessionStart: timers.createdByPhase?.session_start ?? 0,
			activeTimersAfterStart: timers.afterStart?.active ?? 0,
			refdTimersAfterStart: timers.afterStart?.refd ?? 0,
			unrefedTimersAfterStart: timers.afterStart?.unrefed ?? 0,
			timerDelaysAfterStartMs: timers.afterStart?.delaysMs ?? [],
			activeResourcesAfterStart: payload.resources?.afterStart ?? null,
			observation: {
				windowMs,
				firedTotal: timers.observation?.firedTotal ?? 0,
				firedTimers: timers.observation?.firedTimers ?? 0,
				firedByKind: timers.observation?.firedByKind ?? { setTimeout: 0, setInterval: 0, setImmediate: 0 },
				firedTimersDetail: timers.observation?.firedTimersDetail ?? [],
				activeTimersAfterWindow: timers.afterWindow?.active ?? 0,
				refdTimersAfterWindow: timers.afterWindow?.refd ?? 0,
			},
		},
		cleanup: {
			sessionShutdownInvoked: Boolean(sessionShutdown.invoked),
			sessionShutdownErrors: shutdownErrors,
			clearedByShutdown: cleanup.clearedByShutdown ?? 0,
			activeTimersAfterShutdown: cleanup.activeTimersAfterShutdown ?? 0,
			refdTimersAfterShutdown: cleanup.refdTimersAfterShutdown ?? 0,
			unrefedTimersAfterShutdown: timers.afterShutdown?.unrefed ?? 0,
			timerDelaysAfterShutdownMs: timers.afterShutdown?.delaysMs ?? [],
			activeResourcesAfterShutdown: payload.resources?.afterShutdown ?? null,
			leakedTimers: timers.leaked ?? [],
			leakedTimerCount: cleanup.leakedTimerCount ?? timers.leaked?.length ?? 0,
			blocksExit: Boolean(cleanup.blocksExit) || processExit.forcedExit === true,
			naturalExit: processExit.naturalExit === true,
			forcedExit: processExit.forcedExit === true,
			timedOut: processExit.timedOut === true,
			exitCode: processExit.exitCode ?? null,
		},
		eventListenersByEvent: payload.eventListenersByEvent ?? {},
		networkAttempts: payload.networkAttempts ?? 0,
		execCalls: payload.execCalls ?? 0,
		unknownHostCalls: payload.unknownHostCalls ?? [],
		asyncErrors: payload.asyncErrors ?? [],
	};
}

/** 测量单个扩展入口（runs 次独立子进程）；供 CLI 与测试直接调用。 */
export function measureEntry(entry, opts = {}) {
	const runs = Number.isInteger(opts.runs) && opts.runs >= 1 ? opts.runs : 3;
	const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs >= 1000 ? opts.timeoutMs : 20000;
	const residencyWindowMs =
		Number.isInteger(opts.residencyWindowMs) && opts.residencyWindowMs >= 0
			? opts.residencyWindowMs
			: DEFAULT_RESIDENCY_WINDOW_MS;
	const residencyExitGraceMs =
		Number.isInteger(opts.residencyExitGraceMs) && opts.residencyExitGraceMs >= 0
			? opts.residencyExitGraceMs
			: DEFAULT_RESIDENCY_EXIT_GRACE_MS;
	const roots = opts.roots ?? [
		[os.homedir(), "<home>"],
		[REPO_ROOT, "<repo>"],
	];
	const results = [];
	for (let i = 0; i < runs; i += 1) {
		results.push(runProbeOnce(entry, { timeoutMs }, roots));
	}
	const base = {
		packageDir: entry.packageDir,
		npm: entry.npm,
		tier: entry.tier,
		kind: entry.kind,
		entry: entry.entry,
		runs,
		status: "measured",
		reason: null,
	};
	const failed = results.find((r) => r.ok !== true);
	if (failed) {
		return {
			...base,
			status: "n/a",
			reason: `${failed.phase ?? "probe"} ${failed.errorName ?? "Error"}: ${failed.errorMessage ?? "unknown error"}`,
			timing: null,
			registration: null,
			resourceRegistrations: null,
			residency: unavailableResidency(
				`not probed: static import/registration failed (${failed.phase ?? "probe"} ${failed.errorName ?? "Error"})`,
				residencyWindowMs,
			),
			registrationConsistent: null,
		};
	}

	const first = results[0];
	const tools = first.tools ?? [];
	const commands = first.commands ?? [];
	const shortcuts = first.shortcuts ?? [];
	const eventListeners = first.eventListeners ?? [];
	const registration = {
		tools,
		toolCount: tools.length,
		toolDescriptionChars: tools.reduce((sum, t) => sum + (t.descriptionChars ?? 0), 0),
		toolParametersChars: tools.reduce((sum, t) => sum + (t.parametersChars ?? 0), 0),
		commands,
		commandCount: commands.length,
		commandDescriptionChars: commands.reduce((sum, c) => sum + (c.descriptionChars ?? 0), 0),
		shortcuts,
		shortcutCount: shortcuts.length,
		eventListeners,
		eventListenerCount: eventListeners.reduce((sum, e) => sum + (e.handlers ?? 0), 0),
		eventNames: eventListeners.map((e) => e.event),
	};
	const timerCounts = first.timers ?? { setTimeout: 0, setInterval: 0, setImmediate: 0, delaysMs: [] };
	const allGlobals = first.globalsAdded ?? [];
	const pluginGlobals = allGlobals.filter(isPluginGlobal);
	const otherGlobals = allGlobals.filter((name) => !isPluginGlobal(name));
	const resourceRegistrations = {
		timersAtLoad: {
			setTimeout: timerCounts.setTimeout ?? 0,
			setInterval: timerCounts.setInterval ?? 0,
			setImmediate: timerCounts.setImmediate ?? 0,
		},
		timerCount: (timerCounts.setTimeout ?? 0) + (timerCounts.setInterval ?? 0) + (timerCounts.setImmediate ?? 0),
		timerDelaysMs: timerCounts.delaysMs ?? [],
		pluginGlobals,
		globalRegistrations: pluginGlobals.length,
		globalsAdded: allGlobals,
		otherGlobalsAdded: otherGlobals,
		networkAttempts: first.fetchCalls ?? 0,
		execCalls: first.execCalls ?? 0,
		unknownHostCalls: first.unknownHostCalls ?? [],
		diskWrites: first.diskWrites ?? { files: 0, bytes: 0, agentDirFiles: 0, agentDirBytes: 0 },
	};
	const signatureOf = (r) =>
		JSON.stringify({
			tools: r.tools,
			commands: r.commands,
			shortcuts: r.shortcuts,
			eventListeners: r.eventListeners,
			timers: {
				setTimeout: r.timers?.setTimeout ?? 0,
				setInterval: r.timers?.setInterval ?? 0,
				setImmediate: r.timers?.setImmediate ?? 0,
			},
			pluginGlobals: (r.globalsAdded ?? []).filter(isPluginGlobal),
			fetchCalls: r.fetchCalls ?? 0,
			execCalls: r.execCalls ?? 0,
		});
	const firstSignature = signatureOf(first);
	const registrationConsistent = results.every((r) => signatureOf(r) === firstSignature);

	const totalRuns = results.map((r) => Number(((r.importMs ?? 0) + (r.registerMs ?? 0)).toFixed(3)));
	const residencyPayload = runResidencyOnce(
		entry,
		{ windowMs: residencyWindowMs, exitGraceMs: residencyExitGraceMs },
		roots,
	);
	const residency = transformResidency(residencyPayload, residencyWindowMs);
	return {
		...base,
		timing: {
			importMs: summarizeTiming(results, "importMs"),
			registerMs: summarizeTiming(results, "registerMs"),
			totalMs: {
				min: Number(Math.min(...totalRuns).toFixed(3)),
				median: Number(median(totalRuns).toFixed(3)),
				max: Number(Math.max(...totalRuns).toFixed(3)),
			},
		},
		registration,
		resourceRegistrations,
		residency,
		registrationConsistent,
		asyncErrors: first.asyncErrors ?? [],
	};
}

function computeSummary(entries, withoutExtension) {
	const measured = entries.filter((e) => e.status === "measured");
	const na = entries.filter((e) => e.status !== "measured");
	const sum = (list, fn) => list.reduce((acc, item) => acc + (fn(item) ?? 0), 0);
	const slowestBy = (key) => {
		let best = null;
		for (const e of measured) {
			const value = e.timing?.[key]?.median ?? null;
			if (value === null) continue;
			if (!best || value > best.value) best = { entry: `${e.packageDir}:${e.entry}`, value };
		}
		return best;
	};
	return {
		entriesTotal: entries.length,
		measured: measured.length,
		na: na.length,
		packagesWithoutExtension: withoutExtension.length,
		registrationConsistent: measured.every((e) => e.registrationConsistent !== false),
		residencyMeasured: measured.filter((e) => e.residency?.status === "measured").length,
		residencyNa: measured.filter((e) => e.residency?.status !== "measured").length,
		totals: {
			tools: sum(measured, (e) => e.registration.toolCount),
			commands: sum(measured, (e) => e.registration.commandCount),
			shortcuts: sum(measured, (e) => e.registration.shortcutCount),
			eventListeners: sum(measured, (e) => e.registration.eventListenerCount),
			toolDescriptionChars: sum(measured, (e) => e.registration.toolDescriptionChars),
			toolParametersChars: sum(measured, (e) => e.registration.toolParametersChars),
			timersAtLoad: sum(measured, (e) => e.resourceRegistrations.timerCount),
			globalRegistrations: sum(measured, (e) => e.resourceRegistrations.globalRegistrations),
			networkAttempts: sum(measured, (e) => e.resourceRegistrations.networkAttempts),
			diskWritesFiles: sum(measured, (e) => e.resourceRegistrations.diskWrites.files),
			diskWritesBytes: sum(measured, (e) => e.resourceRegistrations.diskWrites.bytes),
			residencyActiveTimersAfterStart: sum(measured, (e) => e.residency?.runtime?.activeTimersAfterStart),
			residencyFiredInWindow: sum(measured, (e) => e.residency?.runtime?.observation?.firedTotal),
			residencyClearedByShutdown: sum(measured, (e) => e.residency?.cleanup?.clearedByShutdown),
			residencyLeakedTimers: sum(measured, (e) => e.residency?.cleanup?.leakedTimerCount),
			residencyBlocksExit: measured.filter((e) => e.residency?.cleanup?.blocksExit === true).length,
		},
		slowestByImport: slowestBy("importMs"),
		slowestByRegister: slowestBy("registerMs"),
	};
}

function pad(value, width) {
	const text = String(value);
	return text.length >= width ? text : text + " ".repeat(width - text.length);
}

export function formatHuman(report) {
	const lines = [];
	const m = report.machine;
	lines.push(`pi-plugin-bench (static load + registration + real residency) node=${m.node} platform=${m.platform}/${m.arch} cpus=${m.cpuCount}`);
	lines.push(
		`isolation: static timing = fresh child per run x${report.method.runsPerEntry}; residency = separate child, real timers, fake-host session_start/shutdown, window=${report.method.residencyWindowMs}ms; temp HOME/PI_CODING_AGENT_DIR/TMPDIR; fetch/net blocked`,
	);
	lines.push(
		`${pad("package", 28)} ${pad("entry", 34)} ${pad("status", 8)} ${pad("import_ms", 9)} ${pad("reg_ms", 7)} ${pad("tools", 5)} ${pad("desc_chars", 10)} ${pad("events", 6)} ${pad("timers", 6)} ${pad("globals", 7)} ${pad("disk_files", 10)} ${pad("res", 8)} ${pad("res_act", 7)} ${pad("res_fire", 8)} ${pad("res_leak", 8)}`,
	);
	for (const e of report.entries) {
		if (e.status === "measured") {
			lines.push(
				`${pad(e.packageDir, 28)} ${pad(e.entry, 34)} ${pad(e.status, 8)} ${pad(e.timing.importMs.median.toFixed(2), 9)} ${pad(e.timing.registerMs.median.toFixed(2), 7)} ${pad(e.registration.toolCount, 5)} ${pad(e.registration.toolDescriptionChars, 10)} ${pad(e.registration.eventListenerCount, 6)} ${pad(e.resourceRegistrations.timerCount, 6)} ${pad(e.resourceRegistrations.globalRegistrations, 7)} ${pad(e.resourceRegistrations.diskWrites.files, 10)} ${pad(e.residency?.status ?? "n/a", 8)} ${pad(e.residency?.runtime?.activeTimersAfterStart ?? "-", 7)} ${pad(e.residency?.runtime?.observation?.firedTotal ?? "-", 8)} ${pad(e.residency?.cleanup?.leakedTimerCount ?? "-", 8)}`,
			);
		} else {
			lines.push(
				`${pad(e.packageDir, 28)} ${pad(e.entry, 34)} ${pad(e.status, 8)} ${pad("-", 9)} ${pad("-", 7)} ${pad("-", 5)} ${pad("-", 10)} ${pad("-", 6)} ${pad("-", 6)} ${pad("-", 7)} ${pad("-", 10)} ${pad(e.residency?.status ?? "n/a", 8)} ${pad("-", 7)} ${pad("-", 8)} ${pad("-", 8)}  ${e.reason}`,
			);
		}
	}
	for (const p of report.packagesWithoutExtension) {
		lines.push(`${pad(p.packageDir, 28)} ${pad("(no pi.extensions)", 34)} ${pad("n/a", 8)}  ${p.reason}`);
	}
	const t = report.summary.totals;
	lines.push(
		`SUMMARY entries=${report.summary.entriesTotal} measured=${report.summary.measured} na=${report.summary.na} packages_without_extension=${report.summary.packagesWithoutExtension} tools=${t.tools} commands=${t.commands} shortcuts=${t.shortcuts} events=${t.eventListeners} tool_description_chars=${t.toolDescriptionChars} timers_at_load=${t.timersAtLoad} globals=${t.globalRegistrations} network_attempts=${t.networkAttempts} disk_files=${t.diskWritesFiles} residency_measured=${report.summary.residencyMeasured} residency_na=${report.summary.residencyNa} residency_active_after_start=${t.residencyActiveTimersAfterStart} residency_fired_in_window=${t.residencyFiredInWindow} residency_leaked=${t.residencyLeakedTimers} residency_blocks_exit=${t.residencyBlocksExit}`,
	);
	lines.push(`NOTE ${m.note}`);
	lines.push(`NOTE residency: real timers + fake-host session_start/shutdown in isolated temp agentDir; window=${report.method.residencyWindowMs}ms; no model/network; leaked/blocksExit are reported per entry`);
	return `${lines.join("\n")}\n`;
}

export function buildReport(planSelection, opts) {
	const entries = planSelection.entries.map((entry) => measureEntry(entry, opts));
	const report = {
		schemaVersion: SCHEMA_VERSION,
		tool: "pi-plugins-bench",
		generatedAt: new Date().toISOString(),
		machine: {
			node: process.version,
			platform: process.platform,
			arch: process.arch,
			cpuCount: os.cpus().length,
			note: "timings are machine-specific and environment-dependent; do not commit benchmark output as a baseline",
		},
		method: {
			runsPerEntry: opts.runs ?? 3,
			residencyWindowMs: opts.residencyWindowMs ?? DEFAULT_RESIDENCY_WINDOW_MS,
			perRunIsolation:
				"fresh child process; temp HOME/PI_CODING_AGENT_DIR/TMPDIR/cwd per run; minimal env (no API keys or host PI_* markers); fetch and net.Socket.connect blocked; pi.exec disabled; static timing virtualizes timers; residency child uses real timers",
			scope:
				"static timing: import + default(pi) registration only (session_start NOT invoked, timers virtualized). residency: separate child per entry invokes fake-host session_start, observes real timers for a short window, then session_shutdown cleanup and natural-exit check",
			metricDefinitions: METRIC_DEFINITIONS,
			residencyNote: RESIDENCY_SCOPE,
		},
		entries,
		packagesWithoutExtension: planSelection.withoutExtension,
		summary: computeSummary(entries, planSelection.withoutExtension),
	};
	const roots = [
		[os.homedir(), "<home>"],
		[REPO_ROOT, "<repo>"],
	];
	return sanitizeDeep(report, roots);
}

export function formatList(plan) {
	const lines = [];
	lines.push("entries:");
	for (const e of plan.allEntries) lines.push(`  ${e.packageDir}\t${e.npm}\t${e.entry}`);
	lines.push("packages without pi.extensions (n/a):");
	for (const p of plan.withoutExtension) lines.push(`  ${p.packageDir}\t${p.npm}\t${p.reason}`);
	return `${lines.join("\n")}\n`;
}

async function main(argv) {
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (error) {
		if (error instanceof UsageError) {
			process.stderr.write(`${error.message}\n${usage()}\n`);
			process.exit(2);
		}
		throw error;
	}
	if (opts.help) {
		process.stdout.write(`${usage()}\n`);
		return 0;
	}
	const plan = buildPlan(REPO_ROOT);
	let selection;
	try {
		selection = selectPlan(plan, opts.plugins);
	} catch (error) {
		if (error instanceof UsageError) {
			process.stderr.write(`${error.message}\n${usage()}\n`);
			return 2;
		}
		throw error;
	}
	if (opts.list) {
		process.stdout.write(formatList({ allEntries: selection.entries, withoutExtension: selection.withoutExtension }));
		return 0;
	}
	const report = buildReport(selection, opts);
	const jsonText = `${JSON.stringify(report, null, 2)}\n`;
	if (opts.out) {
		fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
		fs.writeFileSync(opts.out, jsonText);
	}
	if (opts.format === "json") process.stdout.write(jsonText);
	else if (opts.format === "both") process.stdout.write(`${jsonText}\n${formatHuman(report)}`);
	else process.stdout.write(formatHuman(report));
	const naWithExtensions = selection.entries.filter((e) => {
		const measured = report.entries.find((r) => r.packageDir === e.packageDir && r.entry === e.entry);
		return measured?.status !== "measured";
	});
	if (opts.strict && naWithExtensions.length > 0) return 1;
	return 0;
}

const isMain = (() => {
	try {
		return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
})();

if (isMain) {
	main(process.argv.slice(2))
		.then((code) => process.exit(code ?? 0))
		.catch((error) => {
			process.stderr.write(`bench-plugins internal error: ${error?.stack ?? error}\n`);
			process.exit(2);
		});
}
