#!/usr/bin/env node
/**
 * check-catalog —— `pi-plugins-ecosystem/catalog.json` 与各包 `package.json` 的对拍门。
 *
 * 为什么需要这条腿：catalog.json 是**随包发布**的数据（外面的人靠它看全貌），它的版本号、
 * npm 名、依赖关系每发一次版就会漂；漂了不会让任何用例变红，只会让别人的 `pi-ecosystem status`
 * 说谎（提示「缺」一个其实已经装的版本、或指到不存在的 npm 名）。所以在这里一次性判：
 *
 *   a. 双向全集：根 package.json 的 workspaces ↔ catalog.packages 的 dir，双向差集必须为空
 *   b. 身份一致：catalog.npm == 该目录 package.json 的 name，catalog.version == 它的 version
 *   c. 依赖一致：catalog.requires ↔ 该包 package.json 的 dependencies 中属于本 catalog 的那部分（双向）
 *   d. 结构合法：直接复用包内 `src/catalog.mjs` 的 catalogChecks（不写第二份校验）
 *   e. 文案可用：summary 非空且 ≤ 240 字符（画廊/列表都按一行展示）
 *
 * 退出码（与本仓三态同口径）：0 全过 / 1 有漂移 / 77 前置不成立（不是 monorepo 检出）/ 2 用法错误
 * 用法：node scripts/check-catalog.mjs [--check|--write|--help]
 *   --write  按各包 package.json 回填 catalog 的 npm/version 两个字段（summary/requires 仍由人裁定）
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG_DIR = join(ROOT, "pi-plugins-ecosystem");
const CATALOG_PATH = join(CATALOG_DIR, "catalog.json");
const ROOT_PKG = join(ROOT, "package.json");

function usage() {
	return [
		"用法: node scripts/check-catalog.mjs [--check|--write|--help]",
		"  --check  （默认）workspaces ↔ catalog ↔ package.json 三边对拍，有漂移 exit 1",
		"  --write  按 package.json 回填 catalog 的 npm / version 字段",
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
			const manifest = readManifest(entry.dir);
			if (!manifest) continue;
			const before = `${entry.npm}@${entry.version}`;
			entry.npm = manifest.name;
			entry.version = manifest.version;
			if (`${entry.npm}@${entry.version}` !== before) changed += 1;
		}
		writeFileSync(CATALOG_PATH, `${JSON.stringify(catalog, null, 2)}\n`);
		process.stdout.write(`wrote catalog.json (${changed} entr${changed === 1 ? "y" : "ies"} updated)\n`);
		return 0;
	}

	const problems = await check(rootPkg, catalog);
	if (problems.length > 0) {
		for (const p of problems) process.stderr.write(`DRIFT ${p}\n`);
		process.stderr.write(`FAIL ${problems.length} 处漂移（catalog.json ↔ package.json）；修：node scripts/check-catalog.mjs --write 后再看 summary/requires\n`);
		return 1;
	}
	process.stdout.write(`PASS catalog 与 ${(catalog.packages ?? []).length} 个 workspace 包一致\n`);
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
	const workspaces = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
	const entries = Array.isArray(catalog.packages) ? catalog.packages : [];


	// a. 双向全集
	const catalogDirs = new Set(entries.map((e) => e.dir));
	const workspaceDirs = new Set(workspaces);
	for (const dir of workspaces) if (!catalogDirs.has(dir)) problems.push(`workspace ${dir} 不在 catalog 里`);
	for (const dir of catalogDirs) if (!workspaceDirs.has(dir)) problems.push(`catalog 里的 ${dir} 不是 workspace`);

	// b/c/e. 每个条目与它的 package.json 对拍
	const catalogNpm = new Set(entries.map((e) => e.npm));
	for (const entry of entries) {
		const manifest = readManifest(entry.dir);
		if (!manifest) {
			problems.push(`${entry.dir}: package.json 缺失或不可解析`);
			continue;
		}
		if (manifest.private === true) problems.push(`${entry.dir}: 是 private 包，不能进 catalog`);
		if (entry.npm !== manifest.name) problems.push(`${entry.dir}: catalog npm=${entry.npm} != package.json name=${manifest.name}`);
		if (entry.version !== manifest.version) problems.push(`${entry.dir}: catalog ${entry.version} != package.json ${manifest.version}`);
		if (typeof entry.summary !== "string" || !entry.summary.trim()) problems.push(`${entry.dir}: summary 为空`);
		else if (entry.summary.length > 240) problems.push(`${entry.dir}: summary ${entry.summary.length} 字符（>240）`);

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
