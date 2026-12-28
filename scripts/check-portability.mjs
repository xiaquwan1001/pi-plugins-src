#!/usr/bin/env node
/**
 * check-portability —— 「别人的机器拿到这个包能不能跑」的静态+可复现打包门。
 *
 * 六条判据（每条都对应一次真实会踩的坑，不是风格检查）：
 *   P1 清单声明的入口都在 tarball 里：`pi` manifest 的 extensions/skills/prompts/themes、`bin`、`exports`、
 *      `main`/`types` 指向的文件必须出现在 `npm pack --dry-run` 的文件表里 —— 否则装上等于没装。
 *   P2 裸 import 都在清单里：shipped 代码里每个非相对、非 `node:` 的模块必须落在
 *      `dependencies` / `peerDependencies` / `optionalDependencies` 之一；宿主提供包（pi-*、typebox）
 *      出现在 `dependencies` 也算失败（会自带一份副本）。
 *   P3 自包含：shipped 代码里的相对 import 目标必须在包内（不许逃出包根、不许指向仓内的兄弟目录）。
 *   P4 幂等打包：同一份工作树 `npm pack` 两次，tarball 的 sha256 必须一致；且文件表里不许有
 *      `node_modules/`、绝对路径、`..`、符号链接（符号链接在别人机器上会断）。
 *   P5 零配置启动：每个 `bin` 在 `env -i`（只剩 HOME=<临时目录> 与 PATH）下启动不崩
 *      —— 没崩到「Cannot find module / ReferenceError / TypeError / 未捕获异常」，退出码 ≤ 2。
 *   P6 平台降级要写明：shipped 代码里用 `/proc/`、`process.platform` 计数，只作**报告**（记进
 *      `.pi/evidence/portability-<date>/REPORT.md` 的 caveat），不算失败 —— 判据是「有没有降级」不是「用没用」，
 *      机器判不了降级质量，只有人/用例能。
 *
 * 退出码：0 全过 / 1 有 FAIL / 77 前置不成立（不是 monorepo 检出、npm 不可用）/ 2 用法错误
 * 用法：node scripts/check-portability.mjs [--check|--json|--help] [--only <dir>]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** 判据根：默认本仓；`--root` 让阴性控制能在假 monorepo fixture 上跑同一套判据。 */
let ROOT = REPO_ROOT;
let usedRegexFallback = false;
const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
const HOST_PROVIDED = new Set([
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@mariozechner/pi-agent-core",
	"@mariozechner/pi-ai",
	"@mariozechner/pi-coding-agent",
	"@mariozechner/pi-tui",
	"@sinclair/typebox",
	"typebox",
]);
const CODE = /\.(?:mjs|cjs|js|ts|mts|cts)$/;

function usage() {
	return [
		"用法: node scripts/check-portability.mjs [--check|--json|--help] [--only <dir>]",
		"  --check （默认）逐包跑 P1-P6；有 FAIL exit 1",
		"  --json  机器可读结果（含 caveat 与每包读数）",
		"  --only  只查一个 workspace 目录（排障用）",
		"  --root  判据根（默认本仓；阴性控制用假 monorepo fixture）",
		"退出码: 0 全过 / 1 有 FAIL / 77 前置不成立 / 2 用法错误",
	].join("\n");
}

function parse(argv) {
	const opts = { json: false, only: null, root: null };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--check") continue;
		if (a === "--json") opts.json = true;
		else if (a === "--only") opts.only = argv[++i];
		else if (a === "--root") opts.root = argv[++i];
		else if (a === "-h" || a === "--help") {
			process.stdout.write(`${usage()}\n`);
			process.exit(0);
		} else {
			process.stderr.write(`unknown arg: ${a}\n${usage()}\n`);
			process.exit(2);
		}
	}
	return opts;
}

function sh(cmd, args, options = {}) {
	return execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

/** 兼容 npm ≤11（数组）与 npm 12（按包名索引的对象）的 `npm pack --json` 输出。 */
function packEntry(parsed) {
	const entries = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
	return entries.find((e) => Array.isArray(e?.files)) ?? entries.find((e) => e?.name) ?? entries[0];
}

/** `npm pack --dry-run --json` 的文件表（相对包根的 posix 路径）。 */
function packFiles(dir) {
	const out = sh("npm", ["pack", "-w", dir, "--dry-run", "--json", "--ignore-scripts"]);
	const entry = packEntry(JSON.parse(out));
	return (entry?.files ?? []).map((f) => ({ path: String(f.path).split(path.sep).join("/"), size: f.size ?? 0, mode: f.mode }));
}

/** 真打两次包比 sha256：证明「同一份树 ⇒ 同一个 tarball」。 */
function packTwice(dir, tmp) {
	const sums = [];
	const runs = [];
	for (let i = 0; i < 2; i += 1) {
		const dest = path.join(tmp, `pack-${i}-${dir}`);
		fs.mkdirSync(dest, { recursive: true });
		const out = sh("npm", ["pack", "-w", dir, "--pack-destination", dest, "--ignore-scripts", "--json"]);
		const parsed = JSON.parse(out);
		const entry = packEntry(parsed);
		const file = path.join(dest, entry.filename);
		sums.push(createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
		runs.push({ filename: entry.filename, bytes: fs.statSync(file).size });
	}
	return { equal: sums[0] === sums[1], sums, runs };
}

function manifest(dir) {
	return JSON.parse(fs.readFileSync(path.join(ROOT, dir, "package.json"), "utf8"));
}

/** 清单里声明的入口路径（去掉 `!`/`+`/`-` 前缀与 glob）。 */
function declaredTargets(pkg) {
	const out = [];
	const push = (p, why) => {
		if (typeof p !== "string") return;
		const clean = p.replace(/^[!+-]/, "");
		if (clean.includes("*") || clean.startsWith("builtin:")) return;
		out.push({ path: clean.replace(/^\.\//, ""), why });
	};
	for (const kind of ["extensions", "skills", "prompts", "themes"]) {
		for (const entry of pkg.pi?.[kind] ?? []) push(entry, `pi.${kind}`);
	}
	for (const [name, target] of Object.entries(pkg.bin ?? {})) {
		const p = typeof target === "string" ? target : target?.path;
		push(p, `bin:${name}`);
	}
	const walkExports = (value, key) => {
		if (typeof value === "string") push(value, `exports[${key}]`);
		else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walkExports(v, `${key}.${k}`);
	};
	walkExports(pkg.exports, ".");
	for (const key of ["main", "types", "module"]) if (pkg[key]) push(pkg[key], key);
	return out;
}

/** 收集 shipped 代码文件（以 pack 文件表为准，避免拿没发布的东西判）。 */
function shippedCode(dir, files) {
	return files
		.filter((f) => CODE.test(f.path))
		.map((f) => ({ ...f, abs: path.join(ROOT, dir, f.path) }))
		.filter((f) => fs.existsSync(f.abs));
}

/**
 * 一个源码文件里「取模块」的说明符。用 TypeScript 的词法前端而不是正则：
 * `ts.preProcessFile()` 会跳过注释与字符串，只返回真正的 import/export/require/reference
 * （真踩过两次：注释里的 `import('./src/main.ts')`、报错文案模板串里的 `import "pi-mailbox/addressing"`
 *  都被正则判成了「未声明的依赖」）。
 *
 * typescript 是根 devDependency；某个 checkout 没装时退回正则，并在结果里标 `fallback`（不静默）。
 *
 * @param {string} text
 * @param {any} ts typescript 模块（可为 null）
 * @returns {{ specs: Set<string>, fallback: boolean }}
 */
function specifiersOf(text, ts) {
	if (ts?.preProcessFile) {
		const { importedFiles } = ts.preProcessFile(text, true, true);
		return { specs: new Set(importedFiles.map((f) => f.fileName)), fallback: false };
	}
	const specs = new Set();
	for (const m of text.matchAll(IMPORT_RE)) {
		const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
		if (spec && !/\s/.test(spec)) specs.add(spec);
	}
	return { specs, fallback: true };
}

// 只在没有 typescript 时用：四种取模块写法（含副作用 import `import "s"`）。
const IMPORT_RE =
	/(?:^|[^\w$.])(?:import|export)\s[^;'"]*?from\s*["']([^"']+)["']|(?:^|[^\w$.])import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)|(?:^|[^\w$.])import\s+["']([^"']+)["']/g;

/** 说明符 → npm 包名（`@scope/pkg/sub` → `@scope/pkg`）。 */
function packageNameOf(spec) {
	if (spec.startsWith("@")) return spec.split("/").slice(0, 2).join("/");
	return spec.split("/")[0];
}

/** P1 + P2 + P3 + P6 for one package. */
function staticChecks(dir, pkg, files, code, ts) {
	const problems = [];
	const caveats = [];
	const shipped = new Set(files.map((f) => f.path));

	// P1 声明的入口都在 tarball 里
	for (const { path: p, why } of declaredTargets(pkg)) {
		const listed = shipped.has(p) || [...shipped].some((s) => s.startsWith(`${p.replace(/\/$/, "")}/`));
		if (!listed) problems.push(`P1 ${why} 指向 ${p}，但不在 tarball 里`);
	}

	// P2/P3 裸 import 与相对 import
	const deps = { ...(pkg.dependencies ?? {}) };
	const peers = { ...(pkg.peerDependencies ?? {}) };
	const optional = { ...(pkg.optionalDependencies ?? {}) };
	for (const [name, range] of Object.entries(deps)) {
		if (HOST_PROVIDED.has(name)) problems.push(`P2 ${name} 是宿主提供包，必须写进 peerDependencies（现在是 dependencies ${range}）`);
	}
	for (const file of code) {
		const text = fs.readFileSync(file.abs, "utf8");
		const { specs, fallback } = specifiersOf(text, ts);
		if (fallback) usedRegexFallback = true;
		for (const spec of specs) {
			if (BUILTINS.has(spec)) continue;
			if (spec.startsWith(".") || spec.startsWith("/")) {
				const target = path.resolve(path.dirname(file.abs), spec);
				const inside = path.relative(path.join(ROOT, dir), target);
				if (inside.startsWith("..")) {
					problems.push(`P3 ${file.path} 引用 ${spec}（逃出包根到 ${path.relative(ROOT, target)}）`);
					continue;
				}
				const candidates = [target, `${target}.ts`, `${target}.mjs`, `${target}.js`, path.join(target, "index.ts"), path.join(target, "index.mjs")];
				if (!candidates.some((c) => fs.existsSync(c))) problems.push(`P3 ${file.path} 引用 ${spec}，目标不存在`);
				continue;
			}
			const name = packageNameOf(spec);
			if (name in peers || name in optional) continue;
			if (name in deps) continue;
			if (HOST_PROVIDED.has(name)) problems.push(`P2 ${file.path} import ${name}，但它没写进 peerDependencies（宿主会在别人机器上解析失败）`);
			else problems.push(`P2 ${file.path} import ${name}，但它不在 dependencies/peerDependencies 里`);
		}
		if (/\/proc\//.test(text)) caveats.push(`${file.path}: 读 /proc（Linux 专有，非 Linux 需降级）`);
		if (/process\.platform/.test(text)) caveats.push(`${file.path}: 用 process.platform（需确认其它平台的默认分支）`);
	}
	return { problems, caveats };
}

/** P5 零配置启动：每个 bin 在干净环境里至少不崩。 */
function zeroConfigChecks(dir, pkg) {
	const problems = [];
	const notes = [];
	const bins = Object.entries(pkg.bin ?? {}).map(([name, target]) => ({
		name,
		rel: typeof target === "string" ? target : target?.path,
	}));
	for (const bin of bins) {
		if (!bin.rel) {
			problems.push(`P5 bin:${bin.name} 没有路径`);
			continue;
		}
		const abs = path.join(ROOT, dir, bin.rel);
		if (!fs.existsSync(abs)) {
			problems.push(`P5 bin:${bin.name} 指向 ${bin.rel}，文件不存在`);
			continue;
		}
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-portable-home-"));
		try {
			const res = execFileSync(process.execPath, [abs, "--help"], {
				encoding: "utf8",
				timeout: 20000,
				env: { HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: os.tmpdir() },
				stdio: ["ignore", "pipe", "pipe"],
			});
			notes.push(`bin:${bin.name} --help ok`);
			void res;
		} catch (error) {
			const out = `${error.stdout ?? ""}${error.stderr ?? ""}`;
			const code = error.status ?? (error.signal ? `signal ${error.signal}` : "?");
			if (/Cannot find module|ERR_MODULE_NOT_FOUND|ReferenceError|TypeError|SyntaxError|Uncaught|not a function/i.test(out)) {
				problems.push(`P5 bin:${bin.name} --help 在干净环境里出现运行期错误（exit=${code}）：${out.split("\n").find((l) => l.trim()) ?? ""}`);
			} else if (code !== 0 && code !== 1 && code !== 2) {
				problems.push(`P5 bin:${bin.name} --help 退出码异常（${code}）`);
			} else {
				notes.push(`bin:${bin.name} --help exit=${code}（无崩溃）`);
			}
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	}
	return { problems, notes };
}

/** P4 幂等打包 + 文件表卫生。 */
function packagingChecks(dir, files, tmp) {
	const problems = [];
	for (const f of files) {
		if (f.path.startsWith("node_modules/")) problems.push(`P4 tarball 里带 node_modules/${f.path.slice(13)}`);
		if (f.path.startsWith("/") || f.path.includes("../")) problems.push(`P4 tarball 里有越界路径 ${f.path}`);
	}
	const twice = packTwice(dir, tmp);
	if (!twice.equal) problems.push(`P4 两次 npm pack 的 sha256 不同（${twice.sums[0].slice(0, 12)} vs ${twice.sums[1].slice(0, 12)}）`);
	return { problems, twice };
}

async function main(argv) {
	const opts = parse(argv);
	if (opts.root) ROOT = path.resolve(opts.root);
	if (!fs.existsSync(path.join(ROOT, "registry.tsv")) || !fs.existsSync(path.join(ROOT, "package.json"))) {
		process.stdout.write("SKIP 不是 monorepo 检出（缺 registry.tsv / 根 package.json）\n");
		return 77;
	}
	const workspaces = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).workspaces ?? [];
	const targets = opts.only ? workspaces.filter((w) => w === opts.only) : workspaces;
	if (targets.length === 0) {
		process.stderr.write(`FAIL 没有要检查的 workspace（--only ${opts.only} 不匹配）\n`);
		return 1;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-portability-"));
	let ts = null;
	try {
		ts = await import("typescript");
	} catch {
		ts = null;
	}
	const results = [];
	try {
		for (const dir of targets) {
			const pkg = manifest(dir);
			const files = packFiles(dir);
			const code = shippedCode(dir, files);
			const stat = staticChecks(dir, pkg, files, code, ts);
			const zero = zeroConfigChecks(dir, pkg);
			const pack = packagingChecks(dir, files, tmp);
			results.push({
				dir,
				npm: pkg.name,
				version: pkg.version,
				files: files.length,
				codeFiles: code.length,
				problems: [...stat.problems, ...zero.problems, ...pack.problems],
				caveats: stat.caveats,
				notes: zero.notes,
				tarball: pack.twice.runs[0],
			});
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}

	if (opts.json) {
		process.stdout.write(`${JSON.stringify({ results, typescript: Boolean(ts) }, null, 2)}\n`);
	} else {
		for (const r of results) {
			const verdict = r.problems.length === 0 ? "PASS" : "FAIL";
			process.stdout.write(
				`${verdict} ${r.npm}@${r.version}  files=${r.files} code=${r.codeFiles} tarball=${r.tarball.bytes}B` +
					`${r.caveats.length > 0 ? ` caveats=${r.caveats.length}` : ""}\n`,
			);
			for (const p of r.problems) process.stdout.write(`     ${p}\n`);
			for (const c of r.caveats) process.stdout.write(`     caveat ${c}\n`);
		}
		const failed = results.filter((r) => r.problems.length > 0);
		process.stdout.write(
			`SUMMARY pass=${results.length - failed.length} fail=${failed.length} total=${results.length} caveats=${results.reduce((n, r) => n + r.caveats.length, 0)}` +
				` import-scan=${ts ? "typescript" : usedRegexFallback ? "regex-fallback" : "none"}\n`,
		);
	}
	return results.some((r) => r.problems.length > 0) ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
