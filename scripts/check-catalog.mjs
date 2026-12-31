#!/usr/bin/env node
/**
 * check-catalog —— `pi-plugins-ecosystem/catalog.json` 与各包 `package.json` 的对拍门。
 *
 * catalog.json 随包发布，既决定 status 的缺项，也决定 add 的安装目标。离线检查：
 *
 *   a. 双向全集：根 workspaces ↔ catalog 活跃项；退役条目仅与 registry 核对
 *   b. 身份一致：catalog.npm == 该目录 package.json 的 name（不记录/校验 version）
 *   c. 依赖一致：catalog.requires ↔ 该包 package.json 的 dependencies 中属于本 catalog 的那部分（双向）
 *   d. 结构合法：直接复用包内 `src/catalog.mjs` 的 catalogChecks（不写第二份校验）
 *   e. 文案可用：summary 非空且 ≤ 240 字符（画廊/列表都按一行展示）
 *   f. registry.tsv 的退役状态与 catalog 一致；cli/skill 标签与清单一致
 *
 * 退出码（与本仓三态同口径）：0 全过 / 1 有漂移 / 77 前置不成立（不是 monorepo 检出）/ 2 用法错误
 * 用法：node scripts/check-catalog.mjs [--check|--write|--help]
 *   --write  按各包 package.json 回填 catalog 的 npm 字段并删掉遗留 version（summary/requires 仍由人裁定）
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG_DIR = join(ROOT, "pi-plugins-ecosystem");
const CATALOG_PATH = join(CATALOG_DIR, "catalog.json");
const ROOT_PKG = join(ROOT, "package.json");
const REGISTRY = join(ROOT, "registry.tsv");

function usage() {
	return [
		"用法: node scripts/check-catalog.mjs [--check|--write|--help]",
		"  --check  （默认）workspaces ↔ catalog ↔ package.json 三边对拍，有漂移 exit 1",
		"  --write  按 package.json 回填 catalog 的 npm（并去掉不该记录的 version）",
		"  --help   本帮助",
		"退出码: 0 全过 / 1 有漂移 / 77 前置不成立 / 2 用法错误",
	].join("\n");
}

async function main(argv) {
	let mode = "check";
	for (const a of argv) {
		if (a === "--check") mode = "check";
		else if (a === "--write") mode = "write";
		else if (a === "-h" || a === "--help") {
			process.stdout.write(`${usage()}\n`);
			return 0;
		} else {
			process.stderr.write(`unknown arg: ${a}\n${usage()}\n`);
			return 2;
		}
	}

	if (!existsSync(ROOT_PKG) || !existsSync(CATALOG_PATH)) {
		process.stdout.write("SKIP 不是 monorepo 检出（缺根 package.json 或 pi-plugins-ecosystem/catalog.json）\n");
		return 77;
	}

	let rootPkg;
	let catalog;
	try {
		rootPkg = JSON.parse(readFileSync(ROOT_PKG, "utf8"));
		catalog = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));
	} catch (error) {
		process.stderr.write(`FAIL 读不了 package.json / catalog.json：${error.message}\n`);
		return 1;
	}

	if (mode === "write") {
		let changed = 0;
		for (const entry of catalog.packages ?? []) {
			if (entry.tier === "retired") continue;
			const manifest = readManifest(entry.dir);
			if (!manifest) continue;
			const before = `${entry.npm}#${"version" in entry ? "has-version" : "no-version"}`;
			entry.npm = manifest.name;
			delete entry.version;
			if (`${entry.npm}#${"version" in entry ? "has-version" : "no-version"}` !== before) changed += 1;
		}
		writeFileSync(CATALOG_PATH, `${JSON.stringify(catalog, null, 2)}\n`);
		process.stdout.write(`wrote catalog.json (${changed} entr${changed === 1 ? "y" : "ies"} updated)\n`);
		return 0;
	}

	if (!existsSync(REGISTRY)) {
		process.stdout.write("SKIP 缺 registry.tsv，无法核对退役状态\n");
		return 77;
	}
	const problems = await check(rootPkg, catalog);
	if (problems.length > 0) {
		for (const p of problems) process.stderr.write(`DRIFT ${p}\n`);
		process.stderr.write(`FAIL ${problems.length} 处漂移；--write 只修 npm 名和遗留版本字段，其余须手工核对\n`);
		return 1;
	}
	process.stdout.write(`PASS catalog 与 ${rootPkg.workspaces.length} 个 workspace 包一致\n`);
	return 0;
}

function readManifest(dir) {
	const file = join(ROOT, dir, "package.json");
	if (!existsSync(file)) return null;
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

async function check(rootPkg, catalog) {
	const problems = [];

	// d. 结构：复用包内校验器（唯一实现；本脚本不写第二份形状判据）
	try {
		const { catalogChecks } = await import(new URL("../pi-plugins-ecosystem/src/catalog.mjs", import.meta.url));
		for (const p of catalogChecks(catalog)) problems.push(`结构：${p}`);
	} catch (error) {
		problems.push(`结构：包内 catalogChecks 跑不起来（${error.message}）`);
	}
	if (problems.length) return problems;
	const workspaces = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
	const entries = Array.isArray(catalog.packages) ? catalog.packages : [];

	// 按完整 workspace 后缀匹配，不访问登记的物理路径；支持异地 checkout、嵌套目录及 npm 别名。
	const registry = new Map();
	const dirs = entries.map((entry) => entry.dir);
	const rows = readFileSync(REGISTRY, "utf8").split(/\r?\n/);
	for (const line of rows) {
		if (!line.trim() || line.trimStart().startsWith("#")) continue;
		const [, , location, , , , lifecycle] = line.split("\t").map((s) => s.trim());
		const dir = dirs.find((w) => location === w || location?.endsWith(`/${w}`));
		if (!dir) continue; // registry 也收录独立仓
		if (registry.has(dir)) problems.push(`${dir}: registry 重复登记`);
		registry.set(dir, lifecycle);
	}

	// a. 双向全集
	const catalogDirs = new Set(entries.filter((e) => e.tier !== "retired").map((e) => e.dir));
	const workspaceDirs = new Set(workspaces);
	for (const dir of workspaces) if (!catalogDirs.has(dir)) problems.push(`workspace ${dir} 不在 catalog 里`);
	for (const dir of catalogDirs) if (!workspaceDirs.has(dir)) problems.push(`catalog 里的 ${dir} 不是 workspace`);

	// b/c/e. 每个条目与它的 package.json 对拍
	const catalogNpm = new Set(entries.map((e) => e.npm));
	for (const entry of entries) {
		const lifecycle = registry.get(entry.dir);
		if (lifecycle !== (entry.tier === "retired" ? "退役" : "活跃")) {
			problems.push(`${entry.dir}: registry lifecycle=${lifecycle ?? "缺失"} 与 tier=${entry.tier} 不一致`);
		}
		if (typeof entry.summary !== "string" || !entry.summary.trim()) problems.push(`${entry.dir}: summary 为空`);
		else if (entry.summary.length > 240) problems.push(`${entry.dir}: summary ${entry.summary.length} 字符（>240）`);
		if (entry.tier === "retired") {
			if (entry.requires.length) problems.push(`${entry.dir}: 退役条目不能要求安装依赖`);
			continue;
		}
		const manifest = readManifest(entry.dir);
		if (!manifest) {
			problems.push(`${entry.dir}: package.json 缺失或不可解析`);
			continue;
		}
		for (const [tag, present] of [["cli", manifest.bin], ["skill", manifest.pi?.skills?.length]]) {
			if (Boolean(present) !== entry.loadsAs.includes(tag)) problems.push(`${entry.dir}: loadsAs 的 ${tag} 与清单不一致`);
		}
		if (manifest.private === true) problems.push(`${entry.dir}: 是 private 包，不能进 catalog`);
		if (entry.npm !== manifest.name) problems.push(`${entry.dir}: catalog npm=${entry.npm} != package.json name=${manifest.name}`);

		const depsInFamily = Object.keys(manifest.dependencies ?? {}).filter((d) => catalogNpm.has(d));
		const requires = new Set(entry.requires ?? []);
		for (const dep of depsInFamily) if (!requires.has(dep)) problems.push(`${entry.dir}: 依赖 ${dep} 没写进 requires`);
		for (const dep of requires) if (!depsInFamily.includes(dep)) problems.push(`${entry.dir}: requires 里的 ${dep} 不是它的 dependencies`);
	}

	const entryPackage = entries.find((e) => e.npm === catalog.entryPackage);
	if (!entryPackage) problems.push(`entryPackage ${catalog.entryPackage} 不在 catalog 里`);
	else if (entryPackage.kind !== "entry") problems.push(`entryPackage ${catalog.entryPackage} 的 kind 必须是 entry`);
	return problems;
}

process.exitCode = await main(process.argv.slice(2));
