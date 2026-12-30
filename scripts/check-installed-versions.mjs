#!/usr/bin/env node
/**
 * check-installed-versions —— 「统一发布与本机安装版本体检」（只读）。
 *
 * 每个 workspace 源码包对照三份事实：
 *   1) 声明版本：源码 package.json 的 version，以及选定安装面（agentDir/npm/package.json、workspace 依赖）里声明的范围；
 *   2) 磁盘实装：从 project node_modules / 选定 agentDir 的 npm node_modules 按 Node 解析规则实际解析到的副本版本；
 *   3) 已发布版本：显式 `--check-published` 时才调只读 `npm view <pkg> version --json`，否则只用 `--published-cache`
 *      注入的离线缓存，默认完全离线。
 *
 * 口径（为什么这样判，不是风格检查）：
 *   - 声明 ≠ 实装 ≠ 已加载：JSON / 简报里 `declared`、`disk`、`runtime` 三列分开写；
 *     `runtime` 恒为 `{ status: "unknown", loaded: null }` —— 本脚本不加载扩展、不探测 RPC，绝不把「未知」说成已加载。
 *   - 软链不是 npm 实装：node_modules 里的软链若指向本仓 workspace 目录，记 `workspace-link`；指向仓内其它路径记
 *     `repo-link`；指向仓外独立仓（例如 web-search-core 指向邻仓）记 `external-symlink`。三者都不算「本机已安装」。
 *   - 本地路径依赖（file:/link:/portal:/workspace: 或相对路径）解析到源目录本身；源目录缺失才算错，不按「npm 缺失」误报。
 *   - 嵌套 node_modules：按 Node 的向上解析规则从消费方目录起找，先命中就近的嵌套副本，并标注 layout=nested；
 *     同时扫描已装包内部的嵌套副本（nested-shadow），避免旧库被偷偷遮蔽。
 *   - 旧版 / 不匹配：实装版本不满足声明范围是 error；满足范围但落后/领先源码是 warn；缺失已声明依赖是 error。
 *   - 只读、脱敏、不读凭据：只读 package.json 的 name/version/dependencies 等字段，不打开 auth/settings/凭据文件，
 *     输出路径把用户家目录折叠成 `~`，绝不打印原始配置。
 *   - 公开基线（A1）：`--baseline <file>` 读取 A0 契约的持久基线记录，逐包给出基线对照状态
 *     （consistent / pending-verification / conflict / candidate-advance / candidate-missing / blocked）；
 *     `--candidate-digests <file>` 注入本地候选摘要缓存（可重建、可清），`--receipt <file>` 只读公开回执；
 *     `--refresh-baseline` 只把候选差异附到报告里（refresh.writes=false），永不改写已核实基线文件；
 *     基线缺失只标注 blocked/baseline-missing（不推断首次发布）；任何面都不推断运行时加载版本。
 *
 * 退出码：0 无 error（允许 warn/info） / 1 有 error / 77 前置不成立（根 package.json 无 workspaces）/ 2 用法错误
 * 用法：node scripts/check-installed-versions.mjs [--json] [--root <dir>] [--project <dir>] [--agent-dir <dir>]
 *         [--published-cache <file>] [--check-published] [--baseline <file>] [--candidate-digests <file>]
 *         [--receipt <file>] [--refresh-baseline] [--help]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	baselinePaths,
	readBaseline,
	readCandidateCache,
	refreshBaseline,
} from "./release/baseline.mjs";
import { validateRecord } from "./release/records.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_AGENT_DIR = path.join(os.homedir(), ".pi", "agent");

function usage() {
	return [
		"用法: node scripts/check-installed-versions.mjs [选项]",
		"  --json                    输出机器可读 JSON（默认输出人类简报）",
		"  --root <dir>              monorepo 根（默认脚本上一级；离线 fixture 用）",
		"  --project <dir>           项目 node_modules 所在根（默认同 --root）",
		"  --agent-dir <dir>         选定 agentDir（默认 ~/.pi/agent；实装解析 <agentDir>/npm/node_modules）",
		"  --published-cache <file>  离线已发布版本缓存 JSON（{ \"pkg\": \"1.2.3\" } 或 { \"packages\": {...} }）",
		"  --check-published         显式联网：对每个非 private workspace 调只读 npm view <pkg> version --json",
		"  --baseline <file>         读取已核实公开基线（A0 baseline 记录；缺失报 blocked，不推断首次发布）",
		"  --candidate-digests <file> 注入本地候选摘要缓存 JSON（可重建；不写基线）",
		"  --receipt <file>          注入公开回执记录（只读对照，不写基线）",
		"  --refresh-baseline        显式刷新：只在报告里给出候选差异（writes=false，不改写基线）",
		"  --help                    本帮助",
		"默认离线，不自动 install / publish；退出码 0 无 error / 1 有 error / 77 前置不成立 / 2 用法错误",
	].join("\n");
}

function parseArgs(argv) {
	const opts = {
		json: false,
		root: DEFAULT_ROOT,
		project: null,
		agentDir: process.env.PI_AGENT_DIR || DEFAULT_AGENT_DIR,
		publishedCache: null,
		checkPublished: false,
		baseline: null,
		candidateDigests: null,
		receipt: null,
		refreshBaseline: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--json") opts.json = true;
		else if (a === "--check-published") opts.checkPublished = true;
		else if (a === "--refresh-baseline") opts.refreshBaseline = true;
		else if (a === "--root") opts.root = requireValue(argv, ++i, a);
		else if (a === "--project") opts.project = requireValue(argv, ++i, a);
		else if (a === "--agent-dir") opts.agentDir = requireValue(argv, ++i, a);
		else if (a === "--published-cache") opts.publishedCache = requireValue(argv, ++i, a);
		else if (a === "--baseline") opts.baseline = requireValue(argv, ++i, a);
		else if (a === "--candidate-digests") opts.candidateDigests = requireValue(argv, ++i, a);
		else if (a === "--receipt") opts.receipt = requireValue(argv, ++i, a);
		else if (a === "-h" || a === "--help") {
			process.stdout.write(`${usage()}\n`);
			process.exit(0);
		} else {
			process.stderr.write(`unknown arg: ${a}\n${usage()}\n`);
			process.exit(2);
		}
	}
	opts.root = path.resolve(opts.root);
	opts.project = opts.project ? path.resolve(opts.project) : opts.root;
	opts.agentDir = path.resolve(opts.agentDir);
	if (opts.publishedCache) opts.publishedCache = path.resolve(opts.publishedCache);
	if (opts.baseline) opts.baseline = path.resolve(opts.baseline);
	if (opts.candidateDigests) opts.candidateDigests = path.resolve(opts.candidateDigests);
	if (opts.receipt) opts.receipt = path.resolve(opts.receipt);
	return opts;
}

function requireValue(argv, index, flag) {
	const value = argv[index];
	if (!value || value.startsWith("--")) {
		process.stderr.write(`missing value for ${flag}\n${usage()}\n`);
		process.exit(2);
	}
	return value;
}

// ───────────────────────────── 通用只读工具 ─────────────────────────────

function lstatSafe(p) {
	try {
		return fs.lstatSync(p);
	} catch {
		return null;
	}
}

function realpathSafe(p) {
	try {
		return fs.realpathSync(p);
	} catch {
		return null;
	}
}

function readJsonSafe(p) {
	try {
		return JSON.parse(fs.readFileSync(p, "utf8"));
	} catch {
		return null;
	}
}

function isInside(parent, child) {
	if (!parent || !child) return false;
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 只脱敏路径：家目录折叠成 `~`；绝不读/输出配置与凭据内容。 */
function redactPath(p) {
	if (typeof p !== "string" || p.length === 0) return p;
	const home = os.homedir();
	if (p === home) return "~";
	if (p.startsWith(`${home}${path.sep}`)) return `~${p.slice(home.length)}`;
	return p;
}

function displayPath(p, ctx) {
	if (!p) return null;
	const abs = path.resolve(p);
	if (ctx && isInside(ctx.rootReal, abs)) return path.relative(ctx.rootReal, abs) || ".";
	return redactPath(abs);
}

// ───────────────────────────── 极简 semver（只判常见范围） ─────────────────────────────

function parseVersion(v) {
	if (typeof v !== "string") return null;
	const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
	if (!m) return null;
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		pre: m[4] || "",
	};
}

function compareParsed(a, b) {
	for (const key of ["major", "minor", "patch"]) {
		if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
	}
	if (a.pre === b.pre) return 0;
	if (!a.pre) return 1;
	if (!b.pre) return -1;
	return a.pre < b.pre ? -1 : 1;
}

/** 返回 -1 / 0 / 1；任一方不可解析返回 null。 */
function compareVersions(a, b) {
	const pa = parseVersion(a);
	const pb = parseVersion(b);
	if (!pa || !pb) return null;
	return compareParsed(pa, pb);
}

function satisfiesComparator(version, comparator) {
	const parsed = parseVersion(version);
	if (!parsed) return null;
	const c = comparator.trim();
	if (!c || c === "*" || c === "x" || c === "X" || c === "latest") return true;
	if (/^(?:file:|link:|portal:|workspace:|git\+|https?:)/.test(c) || c.startsWith(".") || c.startsWith("/")) return null;

	const m = /^(>=|<=|>|<|=|\^|~)?\s*(v?\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?$/.exec(c);
	if (!m) return null;
	const op = m[1] || "=";
	const nums = [m[2], m[3], m[4]];
	const wild = nums.map((n) => n === undefined || n === "x" || n === "X" || n === "*");
	if (wild[0]) return true; // 例如 "x" / "*" 已在上方处理，这里兜底
	const major = Number(String(m[2]).replace(/^v/, ""));
	const minor = wild[1] ? null : Number(m[3]);
	const patch = wild[2] ? null : Number(m[4]);
	const base = {
		major,
		minor: minor ?? 0,
		patch: patch ?? 0,
		pre: m[5] || "",
	};
	const cmp = compareParsed(parsed, base);

	if (op === "=") {
		if (major !== parsed.major) return false;
		if (minor !== null && minor !== parsed.minor) return false;
		if (patch !== null && patch !== parsed.patch) return false;
		if (patch !== null && base.pre !== parsed.pre) return false;
		return true;
	}
	if (op === ">=") return cmp >= 0;
	if (op === ">") return cmp > 0;
	if (op === "<=") return cmp <= 0;
	if (op === "<") return cmp < 0;
	if (op === "^") {
		if (cmp < 0) return false;
		if (base.major > 0) return parsed.major === base.major;
		if (base.minor > 0) return parsed.major === 0 && parsed.minor === base.minor;
		return parsed.major === 0 && parsed.minor === 0 && parsed.patch === base.patch;
	}
	if (op === "~") {
		if (cmp < 0) return false;
		return parsed.major === base.major && (minor === null || parsed.minor === base.minor);
	}
	return null;
}

/** 任一无法解析的比较器返回 null（unknown，不当成满足/不满足）。 */
function satisfies(version, range) {
	if (typeof version !== "string" || typeof range !== "string") return null;
	const branches = range.split("||").map((s) => s.trim());
	let sawUnknown = false;
	for (const branch of branches) {
		if (!branch) continue;
		const parts = branch.split(/\s+/).filter(Boolean);
		let ok = true;
		for (const part of parts) {
			const res = satisfiesComparator(version, part);
			if (res === null) {
				sawUnknown = true;
				ok = false;
				break;
			}
			if (!res) {
				ok = false;
				break;
			}
		}
		if (ok) return true;
	}
	return sawUnknown ? null : false;
}

// ───────────────────────────── 解析模块实装 ─────────────────────────────

/**
 * 从 fromDir 起按 Node 的 node_modules 向上解析规则找 name。
 * 返回 status：missing / installed / workspace-link / repo-link / external-symlink / broken-symlink / unexpected。
 */
function resolveModule(fromDir, name, ctx) {
	let dir = path.resolve(fromDir);
	const start = dir;
	for (;;) {
		const candidate = path.join(dir, "node_modules", name);
		const st = lstatSafe(candidate);
		if (st) {
			const layout = layoutFor(candidate, start, ctx);
			if (st.isSymbolicLink()) {
				const real = realpathSafe(candidate);
				if (!real) {
					return { status: "broken-symlink", name, version: null, path: candidate, target: null, layout, absPath: candidate };
				}
				const manifest = readJsonSafe(path.join(real, "package.json"));
				const workspaceDir = ctx.workspaceDirByReal.get(real) || null;
				const insideRepo = isInside(ctx.rootReal, real);
				let status = "repo-link";
				if (workspaceDir) status = "workspace-link";
				else if (!insideRepo) status = "external-symlink";
				return {
					status,
					name,
					version: manifest && typeof manifest.version === "string" ? manifest.version : null,
					path: candidate,
					target: real,
					layout,
					absPath: candidate,
					realPath: real,
					workspaceDir,
				};
			}
			if (st.isDirectory()) {
				const manifest = readJsonSafe(path.join(candidate, "package.json"));
				return {
					status: "installed",
					name,
					version: manifest && typeof manifest.version === "string" ? manifest.version : null,
					path: candidate,
					target: null,
					layout,
					absPath: candidate,
					realPath: realpathSafe(candidate),
					manifestName: manifest && typeof manifest.name === "string" ? manifest.name : null,
				};
			}
			return { status: "unexpected", name, version: null, path: candidate, target: null, layout, absPath: candidate };
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return { status: "missing", name, version: null, path: null, target: null, layout: null, absPath: null };
}

function layoutFor(candidate, fromDir, ctx) {
	const projectNodeModules = path.join(ctx.projectRoot, "node_modules");
	if (path.dirname(candidate) === projectNodeModules) return "top-level";
	const agentNodeModules = path.join(ctx.agentNpmDir, "node_modules");
	if (path.dirname(candidate) === agentNodeModules) return "top-level";
	const fromNodeModules = path.join(path.resolve(fromDir), "node_modules");
	if (path.dirname(candidate) === fromNodeModules) return "nested";
	return "hoisted";
}

function serializeResolution(res, declaredRange) {
	let satisfiesDeclared = null;
	if (res.version && declaredRange) {
		satisfiesDeclared = satisfies(res.version, declaredRange);
	}
	return {
		status: res.status,
		version: res.version ?? null,
		path: res.path ? redactPath(res.path) : null,
		target: res.target ? redactPath(res.target) : null,
		layout: res.layout ?? null,
		satisfiesDeclared,
	};
}

// ───────────────────────────── 依赖声明分类与本地路径 ─────────────────────────────

function isLocalSpec(spec) {
	if (typeof spec !== "string") return false;
	const s = spec.trim();
	return /^(?:file:|link:|portal:)/.test(s) || s.startsWith("./") || s.startsWith("../") || s.startsWith("/") || s.startsWith("~/");
}

function classifySpec(spec) {
	if (typeof spec !== "string") return "unknown";
	const s = spec.trim();
	if (s.startsWith("workspace:")) return "workspace-protocol";
	if (isLocalSpec(s)) return "local-path";
	return "registry";
}

function resolveLocalTarget(spec, fromDir) {
	let raw = spec.trim();
	raw = raw.replace(/^(?:file:|link:|portal:|workspace:)/, "");
	if (raw.startsWith("~/")) raw = path.join(os.homedir(), raw.slice(2));
	const target = path.resolve(fromDir, raw);
	const exists = fs.existsSync(target);
	const manifest = exists ? readJsonSafe(path.join(target, "package.json")) : null;
	return {
		spec,
		targetPath: target,
		exists,
		name: manifest && typeof manifest.name === "string" ? manifest.name : null,
		version: manifest && typeof manifest.version === "string" ? manifest.version : null,
	};
}

// ───────────────────────────── 已发布版本（默认离线） ─────────────────────────────

function loadPublishedCache(file) {
	if (!file) return { map: {}, error: null };
	const data = readJsonSafe(file);
	if (!data || typeof data !== "object") return { map: {}, error: "published-cache 不是合法 JSON 对象" };
	const raw = data.packages && typeof data.packages === "object" ? data.packages : data;
	const map = {};
	for (const [name, version] of Object.entries(raw)) {
		if (typeof version === "string" && version.trim()) map[name] = version.trim();
	}
	return { map, error: null };
}

function parseNpmViewVersion(stdout) {
	const text = String(stdout || "").trim();
	if (!text) return null;
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed === "string") return parsed;
		if (Array.isArray(parsed) && parsed.length > 0) return String(parsed[parsed.length - 1]);
	} catch {
		// 非 JSON 的裸版本号也接受
	}
	const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
	const last = lines[lines.length - 1]?.replace(/^"|"$/g, "");
	return last && /^\d+\.\d+\.\d+/.test(last) ? last : null;
}

function classifyPublishedError(error) {
	const message = `${error && error.message ? error.message : error}\n${error && error.stderr ? error.stderr : ""}`;
	if (/E404|404 Not Found|not found/i.test(message)) return { status: "pending-verification", reason: "metadata-not-found" };
	const timedOut =
		(error && error.code === "ETIMEDOUT") ||
		(error && error.killed === true) ||
		(error && error.signal === "SIGTERM") ||
		/timed?\s*out/i.test(message);
	if (timedOut) return { status: "pending-verification", reason: "metadata-timeout" };
	return { status: "pending-verification", reason: "metadata-error" };
}

function fetchPublishedVersion(name) {
	try {
		const stdout = execFileSync("npm", ["view", name, "version", "--json"], {
			encoding: "utf8",
			timeout: 15000,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const version = parseNpmViewVersion(stdout);
		if (!version) {
			return { version: null, status: "pending-verification", reason: "metadata-unparseable", error: "npm view 输出无法解析" };
		}
		return { version, status: "ok", reason: null, error: null };
	} catch (error) {
		const first = String(error && error.message ? error.message : error)
			.split(/\r?\n/)[0]
			.slice(0, 120);
		const classified = classifyPublishedError(error);
		return { version: null, status: classified.status, reason: classified.reason, error: redactPath(first) };
	}
}

function publishedWithSource(name, isPrivate, sourceVersion, ctx) {
	if (isPrivate) {
		return { version: null, source: "private-skipped", status: "skipped-private", relation: null, reason: null };
	}
	if (ctx.checkPublished) {
		if (!ctx.publishedMemo.has(name)) ctx.publishedMemo.set(name, fetchPublishedVersion(name));
		const fetched = ctx.publishedMemo.get(name);
		if (fetched.version) {
			const compared = comparePublished(fetched.version, sourceVersion, "npm-view");
			return { ...compared, reason: null };
		}
		return {
			version: null,
			source: "npm-view",
			status: fetched.status ?? "unavailable",
			relation: null,
			reason: fetched.reason ?? "metadata-error",
			error: fetched.error,
		};
	}
	if (Object.prototype.hasOwnProperty.call(ctx.publishedCache.map, name)) {
		return { ...comparePublished(ctx.publishedCache.map[name], sourceVersion, "cache"), reason: null };
	}
	return { version: null, source: "not-requested", status: "unknown", relation: null, reason: null };
}

function comparePublished(publishedVersion, sourceVersion, source) {
	if (!publishedVersion) return { version: null, source, status: "unknown", relation: null };
	if (!sourceVersion || compareVersions(sourceVersion, publishedVersion) === null) {
		return { version: publishedVersion, source, status: "unknown", relation: null };
	}
	const cmp = compareVersions(sourceVersion, publishedVersion);
	if (cmp === 0) return { version: publishedVersion, source, status: "match", relation: "same" };
	return {
		version: publishedVersion,
		source,
		status: "mismatch",
		relation: cmp > 0 ? "source-ahead" : "published-ahead",
	};
}

// ───────────────────────────── 嵌套 node_modules 扫描 ─────────────────────────────

function scanNestedCopies(installRoot, workspaceNames, ctx) {
	const found = new Map(); // name -> [{ parent, version, path }]
	const rootStat = lstatSafe(installRoot);
	if (!rootStat || !rootStat.isDirectory()) return found;
	const names = new Set(workspaceNames);

	function walkNodeModules(nodeModulesDir, depth, ownerLabel) {
		let entries;
		try {
			entries = fs.readdirSync(nodeModulesDir);
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.startsWith(".")) continue;
			const entryPath = path.join(nodeModulesDir, entry);
			const st = lstatSafe(entryPath);
			if (!st || !st.isDirectory() || st.isSymbolicLink()) continue; // 软链不是实装，不深入
			const nestedNm = path.join(entryPath, "node_modules");
			const nestedStat = lstatSafe(nestedNm);
			if (!nestedStat || !nestedStat.isDirectory()) continue;
			let children;
			try {
				children = fs.readdirSync(nestedNm);
			} catch {
				continue;
			}
			for (const child of children) {
				if (child.startsWith(".")) continue;
				if (!names.has(child)) continue;
				const childPath = path.join(nestedNm, child);
				const childStat = lstatSafe(childPath);
				if (!childStat || childStat.isSymbolicLink()) continue;
				const manifest = readJsonSafe(path.join(childPath, "package.json"));
				const list = found.get(child) || [];
				list.push({
					parent: ownerLabel || entry,
					version: manifest && typeof manifest.version === "string" ? manifest.version : null,
					path: childPath,
				});
				found.set(child, list);
			}
			if (depth > 1) {
				for (const child of children) {
					if (child.startsWith(".")) continue;
					const childPath = path.join(nestedNm, child);
					const childStat = lstatSafe(childPath);
					if (!childStat || !childStat.isDirectory() || childStat.isSymbolicLink()) continue;
					walkNodeModules(path.join(childPath, "node_modules"), depth - 1, `${ownerLabel || entry}/${child}`);
				}
			}
		}
	}

	walkNodeModules(installRoot, 2, null);
	return found;
}

// ───────────────────────────── 主体体检 ─────────────────────────────

function collectFindings() {
	const list = [];
	return {
		list,
		add(row, severity, code, message, extra = {}) {
			if (row && Array.isArray(row.findings) && !row.findings.includes(code)) row.findings.push(code);
			list.push({ severity, code, message, ...extra });
		},
	};
}

function evaluateWorkspacePackage(ws, ctx, globalFindings, nestedMaps, agentDeps) {
	const row = {
		dir: ws.dir,
		name: ws.name,
		private: ws.private,
		sourceVersion: ws.version,
		declared: {
			workspaceVersion: ws.version,
			agentSpec: Object.prototype.hasOwnProperty.call(agentDeps, ws.name) ? agentDeps[ws.name] : null,
		},
		disk: {
			project: null,
			agentDir: null,
			nestedCopies: { project: [], agentDir: [] },
		},
		runtime: {
			status: "unknown",
			loaded: null,
			note: "未探测运行时加载版本；磁盘存在 ≠ 已加载",
		},
		published: null,
		baseline: null,
		candidate: null,
		receipt: null,
		status: "unknown",
		findings: [],
	};
	const add = (severity, code, message, extra = {}) =>
		globalFindings.add(row, severity, code, message, { scope: "package", subject: ws.name, ...extra });
	const agentSpec = row.declared.agentSpec;

	const project = resolveModule(ctx.projectRoot, ws.name, ctx);
	const agent = resolveModule(ctx.agentNpmDir, ws.name, ctx);
	row.disk.project = serializeResolution(project, null);
	row.disk.agentDir = serializeResolution(agent, agentSpec);

	// project 解析：软链明确标注，不算实装
	if (project.status === "workspace-link") {
		add("info", "project-workspace-link", `project node_modules/${ws.name} 是 monorepo workspace 软链（不算本机实装）`, {
			target: redactPath(project.target),
		});
	} else if (project.status === "external-symlink") {
		add("info", "external-symlink", `project node_modules/${ws.name} 指向仓外独立仓（外部软链，不算 npm 实装）`, {
			target: redactPath(project.target),
		});
	} else if (project.status === "repo-link") {
		add("info", "project-repo-link", `project node_modules/${ws.name} 是仓内本地软链（不算 npm 实装）`, {
			target: redactPath(project.target),
		});
	} else if (project.status === "broken-symlink") {
		add("error", "broken-symlink", `project node_modules/${ws.name} 是悬空软链`);
	} else if (project.status === "installed") {
		if (!project.version) {
			add("error", "disk-version-unreadable", `project 实装副本缺可读 package.json version`);
		} else if (ws.version && project.version !== ws.version) {
			add("warn", "project-version-mismatch", `project 实装 ${project.version} ≠ 源码 ${ws.version}`, {
				diskVersion: project.version,
				sourceVersion: ws.version,
				relation: relationLabel(ws.version, project.version),
			});
		}
	}

	// agentDir 解析（主判）
	if (agent.status === "installed") {
		if (!agent.version) {
			add("error", "agent-version-unreadable", `agentDir 实装副本缺可读 package.json version`);
		} else {
			const rangeOk = agentSpec ? satisfies(agent.version, agentSpec) : null;
			if (agentSpec && rangeOk === false) {
				add("error", "agent-range-mismatch", `agentDir 实装 ${agent.version} 不满足声明 ${agentSpec}`, {
					diskVersion: agent.version,
					agentSpec,
					sourceVersion: ws.version,
				});
			} else if (ws.version && agent.version !== ws.version) {
				add("warn", "agent-version-mismatch", `agentDir 实装 ${agent.version} ≠ 源码 ${ws.version}`, {
					diskVersion: agent.version,
					agentSpec,
					sourceVersion: ws.version,
					relation: relationLabel(ws.version, agent.version),
				});
			}
		}
	} else if (agent.status === "missing") {
		if (agentSpec) {
			add("error", "agent-missing", `agentDir 声明 ${agentSpec} 但 node_modules 里缺失 ${ws.name}`, { agentSpec });
		} else {
			add("info", "agent-not-installed", `agentDir 未声明且未实装（不是错误）`);
		}
	} else if (agent.status === "workspace-link") {
		add("info", "agent-workspace-link", `agentDir node_modules/${ws.name} 是 workspace 软链，不是 npm 实装`, {
			target: redactPath(agent.target),
		});
	} else if (agent.status === "external-symlink" || agent.status === "repo-link") {
		add("info", "agent-link-not-install", `agentDir node_modules/${ws.name} 是软链（${agent.status}），不是 npm 实装`, {
			target: redactPath(agent.target),
		});
	} else if (agent.status === "broken-symlink") {
		add("error", "broken-symlink", `agentDir node_modules/${ws.name} 是悬空软链`);
	} else if (agent.status === "unexpected") {
		add("error", "agent-unexpected-entry", `agentDir node_modules/${ws.name} 既非目录也非软链`);
	}

	// 嵌套副本（已装包内部）
	const projectCopies = nestedMaps.project.get(ws.name) || [];
	const agentCopies = nestedMaps.agentDir.get(ws.name) || [];
	row.disk.nestedCopies.project = projectCopies.map((c) => ({
		parent: c.parent,
		version: c.version,
		path: displayPath(c.path, ctx),
	}));
	row.disk.nestedCopies.agentDir = agentCopies.map((c) => ({
		parent: c.parent,
		version: c.version,
		path: redactPath(c.path),
	}));
	for (const copy of agentCopies) {
		const differs = ws.version && copy.version && copy.version !== ws.version;
		add(differs ? "warn" : "info", "nested-copy", `agentDir 已装包 ${copy.parent} 内嵌 ${ws.name}@${copy.version ?? "?"}`, {
			parent: copy.parent,
			nestedVersion: copy.version,
			parentCopyVersion: ws.version,
		});
		if (differs) {
			add("warn", "nested-shadow", `嵌套副本 ${copy.parent}/node_modules/${ws.name}@${copy.version} ≠ 源码 ${ws.version}`, {
				parent: copy.parent,
				nestedVersion: copy.version,
				sourceVersion: ws.version,
			});
		}
	}
	for (const copy of projectCopies) {
		if (ws.version && copy.version && copy.version !== ws.version) {
			add("warn", "nested-shadow", `project 已装包 ${copy.parent} 内嵌 ${ws.name}@${copy.version} ≠ 源码 ${ws.version}`, {
				parent: copy.parent,
				nestedVersion: copy.version,
				sourceVersion: ws.version,
			});
		} else {
			add("info", "nested-copy", `project 已装包 ${copy.parent} 内嵌 ${ws.name}@${copy.version ?? "?"}`, {
				parent: copy.parent,
				nestedVersion: copy.version,
			});
		}
	}

	// 已发布版本
	row.published = publishedWithSource(ws.name, ws.private, ws.version, ctx);
	if (row.published.status === "mismatch") {
		const relText = row.published.relation === "source-ahead" ? "已发布落后源码（源码有未发布改动）" : "已发布领先源码";
		add("warn", "published-mismatch", `已发布 ${row.published.version} ≠ 源码 ${ws.version}：${relText}`, {
			publishedVersion: row.published.version,
			sourceVersion: ws.version,
			relation: row.published.relation,
		});
	}

	row.status = deriveInstallStatus(agent, agentSpec, ws.version);
	return row;
}

function deriveInstallStatus(agent, agentSpec, sourceVersion) {
	if (agent.status === "installed") {
		if (!agent.version) return "disk-version-unreadable";
		if (agentSpec && satisfies(agent.version, agentSpec) === false) return "range-mismatch";
		if (sourceVersion && agent.version !== sourceVersion) return "version-mismatch";
		return "match";
	}
	if (agent.status === "missing") return agentSpec ? "missing" : "not-installed";
	if (agent.status === "workspace-link" || agent.status === "repo-link" || agent.status === "external-symlink") {
		return "link-not-install";
	}
	if (agent.status === "broken-symlink") return "broken-symlink";
	if (agent.status === "unexpected") return "unexpected";
	return "unknown";
}

function relationLabel(sourceVersion, diskVersion) {
	const cmp = compareVersions(sourceVersion, diskVersion);
	if (cmp === null) return "unparseable";
	if (cmp > 0) return "installed-older";
	if (cmp < 0) return "installed-newer";
	return "same";
}

function evaluateDependency(ws, depName, spec, optional, ctx, globalFindings, workspaceByName) {
	const row = {
		from: ws.name,
		name: depName,
		declaredRange: spec,
		optional,
		kind: classifySpec(spec),
		workspaceSourceVersion: workspaceByName.has(depName) ? workspaceByName.get(depName).version : null,
		local: null,
		project: null,
		agentDir: null,
		agentAnchor: null,
		runtime: { status: "unknown", loaded: null },
		status: "unknown",
		findings: [],
	};
	const add = (severity, code, message, extra = {}) =>
		globalFindings.add(row, severity, code, message, { scope: "dependency", from: ws.name, subject: depName, ...extra });
	const isWorkspaceDep = workspaceByName.has(depName);

	// 本地文件/路径依赖：直接解析源目录
	const localTarget = isLocalSpec(spec) ? resolveLocalTarget(spec, ws.absDir) : null;
	const workspaceProtocol = row.kind === "workspace-protocol";
	let localSpec = localTarget;
	if (workspaceProtocol && isWorkspaceDep) {
		const targetWs = workspaceByName.get(depName);
		localSpec = {
			spec,
			targetPath: targetWs.absDir,
			exists: true,
			name: targetWs.name,
			version: targetWs.version,
		};
	}
	if (localSpec) {
		row.local = {
			spec: localSpec.spec,
			target: displayPath(localSpec.targetPath, ctx) || redactPath(localSpec.targetPath),
			exists: localSpec.exists,
			name: localSpec.name,
			version: localSpec.version,
		};
		if (!localSpec.exists) {
			add("error", "local-path-missing", `本地路径依赖 ${spec} 指向的目录不存在`, {
				target: row.local.target,
			});
		} else {
			add("info", "local-path-resolved", `本地路径依赖 ${spec} -> ${row.local.target} (${localSpec.name || depName}@${localSpec.version || "?"})`, {
				target: row.local.target,
				localVersion: localSpec.version,
			});
		}
	}

	// project 面：从 workspace 包目录解析（先命中 workspace/node_modules 嵌套，再 hoist 到 project/node_modules）
	const projectRes = resolveModule(ws.absDir, depName, ctx);
	row.project = serializeResolution(projectRes, row.kind === "registry" ? spec : null);
	if (!localSpec && !workspaceProtocol) {
		checkProjectResolution(projectRes, ws, depName, spec, optional, isWorkspaceDep, row.workspaceSourceVersion, add, ctx);
	} else if (projectRes.status === "broken-symlink") {
		add("error", "broken-symlink", `project 解析 ${depName} 命中悬空软链`);
	}

	// agent 面：已装消费包内部优先（Node 解析规则；能命中嵌套 node_modules），否则从 agent npm 根看
	const installedAnchor = ctx.installedAnchorCache ? ctx.installedAnchorCache.get(ws.name) : null;
	const consumerInstalled = Boolean(installedAnchor);
	const agentAnchor = consumerInstalled ? installedAnchor : ctx.agentNpmDir;
	row.agentAnchor = consumerInstalled ? "installed-package" : "agent-root";
	const agentRes = resolveModule(agentAnchor, depName, ctx);
	row.agentDir = serializeResolution(agentRes, row.kind === "registry" ? spec : null);
	if (!localSpec && !workspaceProtocol) {
		checkAgentResolution(agentRes, ws, depName, spec, optional, isWorkspaceDep, consumerInstalled, add, ctx);
	} else if (agentRes.status === "broken-symlink") {
		add("error", "broken-symlink", `agentDir 解析 ${depName} 命中悬空软链`);
	}

	row.status = summarizeDependencyStatus(row, projectRes, agentRes, localSpec);
	return row;
}

function checkProjectResolution(res, ws, depName, spec, optional, isWorkspaceDep, depSourceVersion, add, ctx) {
	const sev = optional ? "warn" : "error";
	if (res.status === "missing") {
		add(sev, "dep-missing", `project 解析不到依赖 ${depName}（${ws.dir} 声明 ${spec}）`, {
			scopeFace: "project",
			declaredRange: spec,
		});
		return;
	}
	if (res.status === "installed") {
		if (!res.version) {
			add("error", "dep-version-unreadable", `project 实装 ${depName} 缺可读 version`, { scopeFace: "project" });
			return;
		}
		const rangeOk = satisfies(res.version, spec);
		if (rangeOk === false) {
			add("error", "dep-range-mismatch", `project 实装 ${depName}@${res.version} 不满足声明 ${spec}`, {
				scopeFace: "project",
				diskVersion: res.version,
				declaredRange: spec,
			});
		}
		if (isWorkspaceDep && depSourceVersion && res.version !== depSourceVersion) {
			add("warn", "dep-version-mismatch", `project 实装 ${depName}@${res.version} ≠ 源码 ${depSourceVersion}`, {
				scopeFace: "project",
				diskVersion: res.version,
				sourceVersion: depSourceVersion,
			});
		}
		return;
	}
	if (res.status === "workspace-link") {
		if (isWorkspaceDep) {
			add("info", "workspace-link", `project 解析 ${depName} 命中 monorepo workspace 软链（不算本机实装）`, {
				scopeFace: "project",
				target: redactPath(res.target),
			});
		}
		return;
	}
	if (res.status === "external-symlink") {
		if (isWorkspaceDep) {
			add("error", "dep-external-link", `workspace 依赖 ${depName} 却解析到仓外独立仓软链`, {
				scopeFace: "project",
				target: redactPath(res.target),
			});
		} else {
			add("info", "external-symlink", `project 解析 ${depName} 命中仓外独立仓软链（不算 npm 实装）`, {
				scopeFace: "project",
				target: redactPath(res.target),
			});
		}
		return;
	}
	if (res.status === "repo-link") {
		add("info", "repo-link", `project 解析 ${depName} 命中仓内本地软链`, {
			scopeFace: "project",
			target: redactPath(res.target),
		});
		return;
	}
	if (res.status === "broken-symlink") {
		add("error", "broken-symlink", `project 解析 ${depName} 命中悬空软链`, { scopeFace: "project" });
		return;
	}
	if (res.status === "unexpected") {
		add("error", "dep-unexpected-entry", `project 解析 ${depName} 命中非目录条目`, { scopeFace: "project" });
	}
}

function checkAgentResolution(res, ws, depName, spec, optional, isWorkspaceDep, consumerInstalled, add, ctx) {
	const missingSeverity = optional ? "warn" : "error";
	if (res.status === "missing") {
		if (consumerInstalled) {
			add(missingSeverity, "dep-missing-agent", `agentDir 已装 ${ws.name} 但解析不到其依赖 ${depName}（声明 ${spec}）`, {
				scopeFace: "agentDir",
				declaredRange: spec,
			});
		}
		return;
	}
	if (res.status === "installed") {
		if (!res.version) {
			add("error", "dep-version-unreadable", `agentDir 实装 ${depName} 缺可读 version`, { scopeFace: "agentDir" });
			return;
		}
		const rangeOk = satisfies(res.version, spec);
		if (rangeOk === false) {
			add("error", "dep-range-mismatch", `agentDir 实装 ${depName}@${res.version} 不满足声明 ${spec}`, {
				scopeFace: "agentDir",
				diskVersion: res.version,
				declaredRange: spec,
			});
		}
		return;
	}
	if (res.status === "workspace-link") {
		if (isWorkspaceDep) {
			add("info", "workspace-link", `agentDir 解析 ${depName} 命中 monorepo workspace 软链（不算本机实装）`, {
				scopeFace: "agentDir",
				target: redactPath(res.target),
			});
		}
		return;
	}
	if (res.status === "external-symlink") {
		if (isWorkspaceDep) {
			add("error", "dep-external-link", `workspace 依赖 ${depName} 在 agentDir 解析到仓外软链`, {
				scopeFace: "agentDir",
				target: redactPath(res.target),
			});
		} else {
			add("info", "external-symlink", `agentDir 解析 ${depName} 命中仓外独立仓软链（不算 npm 实装）`, {
				scopeFace: "agentDir",
				target: redactPath(res.target),
			});
		}
		return;
	}
	if (res.status === "repo-link") {
		add("info", "repo-link", `agentDir 解析 ${depName} 命中仓内本地软链`, {
			scopeFace: "agentDir",
			target: redactPath(res.target),
		});
		return;
	}
	if (res.status === "broken-symlink") {
		add("error", "broken-symlink", `agentDir 解析 ${depName} 命中悬空软链`, { scopeFace: "agentDir" });
		return;
	}
	if (res.status === "unexpected") {
		add("error", "dep-unexpected-entry", `agentDir 解析 ${depName} 命中非目录条目`, { scopeFace: "agentDir" });
	}
}

function summarizeDependencyStatus(row, projectRes, agentRes, localSpec) {
	if (localSpec && !localSpec.exists) return "local-path-missing";
	if (row.findings.some((c) => c === "dep-range-mismatch" || c === "dep-missing" || c === "dep-missing-agent" || c === "dep-external-link")) {
		return "problem";
	}
	if (localSpec) return "local-path";
	if (row.kind === "workspace-protocol") return row.local && row.local.exists ? "workspace-protocol" : "workspace-missing";
	if (projectRes.status === "missing") return "missing";
	if (agentRes.status === "installed" || projectRes.status === "installed") return "resolved";
	if (projectRes.status === "external-symlink" || agentRes.status === "external-symlink") return "external-symlink";
	if (projectRes.status === "workspace-link" || projectRes.status === "repo-link") return "linked";
	return "unknown";
}

// ───────────────────────────── 读入 manifest ─────────────────────────────

function readWorkspaces(root) {
	const rootPkg = readJsonSafe(path.join(root, "package.json"));
	if (!rootPkg) return { error: "缺根 package.json 或不是合法 JSON" };
	const rawWorkspaces = Array.isArray(rootPkg.workspaces)
		? rootPkg.workspaces
		: rootPkg.workspaces && Array.isArray(rootPkg.workspaces.packages)
			? rootPkg.workspaces.packages
			: null;
	if (!rawWorkspaces || rawWorkspaces.length === 0) return { error: "根 package.json 没有 workspaces（不是 monorepo 检出）" };
	const workspaces = [];
	for (const dir of rawWorkspaces) {
		const absDir = path.join(root, dir);
		const manifest = readJsonSafe(path.join(absDir, "package.json"));
		if (!manifest || typeof manifest.name !== "string" || typeof manifest.version !== "string") {
			workspaces.push({ dir, absDir, name: null, version: null, private: false, manifest: null, unreadable: true });
			continue;
		}
		workspaces.push({
			dir,
			absDir,
			name: manifest.name,
			version: manifest.version,
			private: manifest.private === true,
			manifest,
			unreadable: false,
		});
	}
	return { workspaces, rootPkg };
}

function readAgentDependencies(agentDir) {
	const manifest = readJsonSafe(path.join(agentDir, "npm", "package.json"));
	if (!manifest) return {};
	const deps = manifest.dependencies && typeof manifest.dependencies === "object" ? manifest.dependencies : {};
	const out = {};
	for (const [name, spec] of Object.entries(deps)) {
		if (typeof spec === "string") out[name] = spec;
	}
	return out;
}

// ───────────────────────────── 公开基线 / 候选 / 回执（A1，只读） ─────────────────────────────

function loadBaselineContext(opts) {
	const ctx = {
		provided: Boolean(opts.baseline),
		file: opts.baseline,
		baseline: null,
		missing: false,
		error: null,
		candidates: {},
		candidateCache: null,
		receipt: null,
		receiptError: null,
		paths: baselinePaths(opts.root),
	};
	if (!opts.baseline) return ctx;
	try {
		ctx.baseline = readBaseline(opts.baseline, { required: true });
	} catch (error) {
		if (error && error.code === "BASELINE_MISSING") {
			ctx.missing = true;
		}
		ctx.error = error && error.code === "BASELINE_MISSING" ? null : error.message || String(error);
		return ctx;
	}
	if (opts.candidateDigests) {
		ctx.candidateCache = readCandidateCache(opts.candidateDigests);
		ctx.candidates = ctx.candidateCache.packages;
	}
	if (opts.receipt) {
		const raw = readJsonSafe(opts.receipt);
		if (!raw) {
			ctx.receiptError = "回执文件缺失或不是合法 JSON";
		} else {
			try {
				ctx.receipt = validateRecord(raw, { expectedKind: "receipt" });
			} catch (error) {
				ctx.receiptError = error.message || String(error);
			}
		}
	}
	return ctx;
}

function observationsFromPublished(packageRows) {
	const observations = {};
	for (const row of packageRows) {
		if (!row.name) continue;
		const pub = row.published || {};
		if (pub.source === "npm-view" && pub.status === "pending-verification") {
			const status = pub.reason === "metadata-not-found" ? "not-found" : pub.reason === "metadata-timeout" ? "timeout" : "error";
			observations[row.name] = { status, error: pub.error ?? null };
		} else if (pub.source === "npm-view" && pub.version) {
			observations[row.name] = { status: "ok", version: pub.version };
		} else if (pub.source === "cache" && pub.version) {
			observations[row.name] = { status: "ok", version: pub.version };
		} else if (pub.source !== "private-skipped") {
			observations[row.name] = { status: "not-requested" };
		}
	}
	return observations;
}

// ───────────────────────────── 主流程 ─────────────────────────────

function main(argv) {
	const opts = parseArgs(argv);
	const workspaceInfo = readWorkspaces(opts.root);
	if (workspaceInfo.error) {
		process.stdout.write(`SKIP ${workspaceInfo.error}（${redactPath(opts.root)}）\n`);
		return 77;
	}

	const rootReal = realpathSafe(opts.root) || path.resolve(opts.root);
	const workspaceByName = new Map();
	const workspaceDirByReal = new Map();
	for (const ws of workspaceInfo.workspaces) {
		if (ws.name && !workspaceByName.has(ws.name)) workspaceByName.set(ws.name, ws);
		if (!ws.unreadable) {
			const real = realpathSafe(ws.absDir);
			if (real) workspaceDirByReal.set(real, ws);
		}
	}

	const publishedCache = loadPublishedCache(opts.publishedCache);
	if (publishedCache.error) {
		process.stderr.write(`WARN ${publishedCache.error}（按空缓存处理）\n`);
	}

	const baselineCtx = loadBaselineContext(opts);
	if (baselineCtx.error) {
		process.stderr.write(`基线文件无效：${baselineCtx.error}\n`);
		return 2;
	}
	if (baselineCtx.candidateCache && baselineCtx.candidateCache.error) {
		process.stderr.write(`WARN ${baselineCtx.candidateCache.error}（按空候选摘要处理，不影响基线）\n`);
	}
	if (baselineCtx.receiptError) {
		process.stderr.write(`WARN 回执文件无效：${baselineCtx.receiptError}\n`);
	}

	const ctx = {
		root: opts.root,
		rootReal,
		projectRoot: opts.project,
		agentDir: opts.agentDir,
		agentNpmDir: path.join(opts.agentDir, "npm"),
		workspaceDirByReal,
		checkPublished: opts.checkPublished,
		publishedCache,
		publishedMemo: new Map(),
	};

	const agentDeps = readAgentDependencies(opts.agentDir);
	const workspaceNames = workspaceInfo.workspaces.filter((w) => w.name).map((w) => w.name);
	const nestedMaps = {
		project: scanNestedCopies(path.join(opts.project, "node_modules"), workspaceNames, ctx),
		agentDir: scanNestedCopies(path.join(opts.agentDir, "npm", "node_modules"), workspaceNames, ctx),
	};

	const globalFindings = collectFindings();
	const packageRows = [];
	const dependencyRows = [];
	const installedAnchorCache = new Map();
	const agentResForPackage = new Map();
	for (const ws of workspaceInfo.workspaces) {
		if (ws.unreadable) {
			const row = {
				dir: ws.dir,
				name: null,
				sourceVersion: null,
				unreadable: true,
				findings: [],
			};
			globalFindings.add(row, "error", "workspace-unreadable", `workspace ${ws.dir} 缺合法 package.json（name/version）`, {
				scope: "package",
				subject: ws.dir,
			});
			packageRows.push(row);
			continue;
		}
		const row = evaluateWorkspacePackage(ws, ctx, globalFindings, nestedMaps, agentDeps);
		packageRows.push(row);
		const agentRes = resolveModule(ctx.agentNpmDir, ws.name, ctx);
		agentResForPackage.set(ws.name, agentRes);
		if (agentRes.status === "installed" && agentRes.absPath) installedAnchorCache.set(ws.name, agentRes.absPath);
	}
	ctx.installedAnchorCache = installedAnchorCache;


	for (const ws of workspaceInfo.workspaces) {
		if (ws.unreadable) continue;
		const manifest = ws.manifest;
		const declared = {};
		for (const [name, spec] of Object.entries(manifest.dependencies || {})) declared[name] = { spec, optional: false };
		for (const [name, spec] of Object.entries(manifest.optionalDependencies || {})) {
			if (!declared[name]) declared[name] = { spec, optional: true };
		}
		const depNames = Object.keys(declared).sort();
		for (const depName of depNames) {
			const { spec, optional } = declared[depName];
			dependencyRows.push(
				evaluateDependency(ws, depName, spec, optional, ctx, globalFindings, workspaceByName),
			);
		}
	}

	// 公开基线对照（A1）：只读，不改写基线文件。
	let refreshReport = null;
	let baselineReport = { source: "not-provided", file: null, baselineId: null, missing: false, refreshRequested: Boolean(opts.refreshBaseline) };
	const observations = observationsFromPublished(packageRows);
	if (baselineCtx.provided) {
		refreshReport = refreshBaseline({
			baseline: baselineCtx.baseline,
			baselineMissing: baselineCtx.missing,
			candidates: baselineCtx.candidates,
			observations,
			now: new Date(),
		});
		baselineReport = {
			source: "file",
			file: redactPath(opts.baseline),
			baselineId: refreshReport.baselineId,
			baselineMissing: refreshReport.baselineMissing,
			refreshRequested: Boolean(opts.refreshBaseline),
			writes: false,
		};
		for (const row of packageRows) {
			if (!row.name) continue;
			const entry = refreshReport.packages[row.name];
			if (!entry) continue;
			row.baseline = {
				baselineId: refreshReport.baselineId,
				...(entry.baseline || {}),
				status: entry.status,
				action: entry.action,
				digestRelation: entry.digestRelation,
				commitStatus: entry.commitStatus,
				reasons: entry.reasons,
				firstReleaseInferred: entry.firstReleaseInferred,
			};
			row.candidate = entry.candidate;
			const addBaselineFinding = (severity, code, message, extra = {}) =>
				globalFindings.add(row, severity, code, message, { scope: "package", subject: row.name, ...extra });
			if (entry.status === "consistent") {
				addBaselineFinding("info", "baseline-consistent", `基线与候选摘要一致（${entry.baseline.version}；commit=${entry.commitStatus}；${entry.reasons.join(",")}）`);
			} else if (entry.status === "pending-verification") {
				addBaselineFinding("warn", "baseline-pending-verification", `基线待核实：${entry.reasons.join(",")}`, { action: entry.action });
			} else if (entry.status === "conflict") {
				addBaselineFinding("error", "baseline-conflict", `基线冲突：${entry.reasons.join(",")}（同号异摘要必须停，不得覆盖已核实基线）`, { action: entry.action });
			} else if (entry.status === "candidate-advance") {
				addBaselineFinding("warn", "baseline-candidate-diff", `候选差异 ${entry.baseline.version} -> ${entry.candidate.version}（仅提示，不改写基线）`, { action: entry.action });
			} else if (entry.status === "candidate-missing") {
				addBaselineFinding("info", "baseline-candidate-missing", `候选摘要缺失（基线保留不变：${entry.baseline.version}）`);
			} else if (entry.status === "blocked") {
				addBaselineFinding("warn", "baseline-blocked", `基线阻塞：${entry.reasons.join(",")}（不推断首次发布）`, { action: entry.action });
			}
		}
	}
	if (baselineCtx.receipt) {
		for (const row of packageRows) {
			if (!row.name) continue;
			const rec = baselineCtx.receipt.packages[row.name];
			if (!rec) continue;
			row.receipt = {
				receiptId: baselineCtx.receipt.receiptId,
				batchId: baselineCtx.receipt.batchId,
				version: rec.version,
				sri: rec.sri,
				tag: rec.tag,
				result: rec.result,
				verifiedAt: rec.verifiedAt,
				...(rec.reason ? { reason: rec.reason } : {}),
			};
			if (rec.result === "conflict") {
				globalFindings.add(row, "error", "receipt-conflict", `公开回执冲突：${rec.reason ?? ""}`, { scope: "package", subject: row.name });
			}
		}
	}

	const counts = { error: 0, warn: 0, info: 0 };
	for (const f of globalFindings.list) counts[f.severity] = (counts[f.severity] || 0) + 1;
	const status = counts.error > 0 ? "error" : counts.warn > 0 ? "attention" : "ok";

	const report = {
		schemaVersion: 1,
		mode: {
			offline: !opts.checkPublished,
			networkRequested: opts.checkPublished,
			publishedSource: opts.checkPublished ? "npm-view" : opts.publishedCache ? "cache" : "not-requested",
			baselineSource: baselineCtx.provided ? "file" : "not-provided",
		},
		baseline: baselineReport,
		refresh: opts.refreshBaseline && refreshReport ? refreshReport : null,
		roots: {
			repo: redactPath(opts.root),
			project: redactPath(opts.project),
			agentDir: redactPath(opts.agentDir),
		},
		workspaces: packageRows,
		dependencies: dependencyRows,
		findings: globalFindings.list,
		summary: {
			workspaces: packageRows.length,
			dependencies: dependencyRows.length,
			errors: counts.error,
			warnings: counts.warn,
			infos: counts.info,
			status,
			runtime: "unknown",
		},
	};

	if (opts.json) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	} else {
		process.stdout.write(renderHuman(report));
	}
	return counts.error > 0 ? 1 : 0;
}

function renderHuman(report) {
	const lines = [];
	lines.push(
		`installed-versions check（${report.mode.offline ? "离线" : "联网"}；published=${report.mode.publishedSource}；只读）`,
	);
	lines.push(`repo: ${report.roots.repo}`);
	lines.push(`project: ${report.roots.project}`);
	lines.push(`agentDir: ${report.roots.agentDir}`);
	lines.push("");
	lines.push("三者分开看：src=源码声明；project/agent=磁盘实装解析；runtime 恒为 unknown（未探测，不能当已加载）");
	lines.push("");
	lines.push(`workspaces (${report.workspaces.length}):`);
	for (const w of report.workspaces) {
		if (w.unreadable) {
			lines.push(`  ${String(w.dir).padEnd(28)} [unreadable package.json]`);
			continue;
		}
		const projectLabel = formatFace(w.disk.project);
		const agentLabel = formatFace(w.disk.agentDir);
		const pub = w.published;
		const pubLabel =
			pub.status === "match"
				? `${pub.version} (match)`
				: pub.status === "mismatch"
					? `${pub.version} (${pub.relation})`
					: pub.status === "unavailable"
						? "unavailable"
						: pub.version || "unknown";
		lines.push(
			`  ${String(w.name).padEnd(26)} src=${String(w.sourceVersion).padEnd(8)} project=${projectLabel.padEnd(22)} agent=${agentLabel.padEnd(24)} published=${pubLabel.padEnd(26)} runtime=unknown status=${w.status}`,
		);
		if (w.baseline || w.candidate || w.receipt) {
			const basePart = w.baseline
				? ` baseline=${w.baseline.version ?? "?"}(${w.baseline.status}:${w.baseline.reasons.join(",")})`
				: "";
			const candPart = w.candidate ? ` candidate=${w.candidate.version ?? "?"}` : "";
			const receiptPart = w.receipt ? ` receipt=${w.receipt.version}(${w.receipt.result})` : "";
			lines.push(`      ↳${basePart}${candPart}${receiptPart}`);
		}
	}
	if (report.refresh) {
		lines.push("");
		lines.push(`refresh (候选差异，writes=${report.refresh.writes}，不改写基线；baselineMissing=${report.refresh.baselineMissing}):`);
		for (const [name, entry] of Object.entries(report.refresh.packages)) {
			lines.push(`  ${name}: status=${entry.status} action=${entry.action} reasons=${entry.reasons.join(",") || "-"}`);
		}
	}
	if (report.dependencies.length > 0) {
		lines.push("");
		lines.push(`dependencies (${report.dependencies.length}):`);
		for (const d of report.dependencies) {
			const localPart = d.local
				? ` local=${d.local.target}@${d.local.version ?? "?"}${d.local.exists ? "" : "(missing)"}`
				: "";
			lines.push(
				`  ${d.from} -> ${d.name}  declared=${d.declaredRange}  project=${formatFace(d.project)}  agent=${formatFace(d.agentDir)}${localPart}  status=${d.status}`,
			);
		}
	}
	const severityOrder = { error: 0, warn: 1, info: 2 };
	const sorted = [...report.findings].sort((a, b) => (severityOrder[a.severity] ?? 9) - (severityOrder[b.severity] ?? 9));
	if (sorted.length > 0) {
		lines.push("");
		lines.push(
			`findings (${report.summary.errors} error / ${report.summary.warnings} warn / ${report.summary.infos} info):`,
		);
		for (const f of sorted) {
			const where = f.scope === "dependency" ? `${f.from} -> ${f.subject}` : `${f.subject}`;
			lines.push(`  [${String(f.severity).toUpperCase()}] ${f.code} ${where}: ${f.message}`);
		}
	}
	lines.push("");
	lines.push(
		`SUMMARY workspaces=${report.summary.workspaces} deps=${report.summary.dependencies} errors=${report.summary.errors} warnings=${report.summary.warnings} infos=${report.summary.infos} status=${report.summary.status} runtime=unknown`,
	);
	return `${lines.join("\n")}\n`;
}

function formatFace(res) {
	if (!res) return "?";
	if (res.status === "installed") {
		const flag = res.satisfiesDeclared === false ? "!" : "";
		const layout = res.layout && res.layout !== "top-level" ? `/${res.layout}` : "";
		return `installed@${res.version ?? "?"}${flag}${layout}`;
	}
	return res.status;
}

process.exitCode = main(process.argv.slice(2));
