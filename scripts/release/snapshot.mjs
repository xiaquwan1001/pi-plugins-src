// scripts/release/snapshot.mjs — B1：按固定提交构建可复现开发快照（设计报告 §4.1）
//
// 口径与边界：
//   1. 源码来源只有两种，显式区分：
//        - 干净提交（默认）：从 git 固定提交导出（git archive），source.dirty=false；
//        - 工作树试验（worktree=true）：导出 HEAD + 工作树改动（含未跟踪且未被忽略的文件），
//          一律标记 source.dirty；dirty 快照不得用于正式批次（verifySnapshot({formal:true})
//          抛 DIRTY_SNAPSHOT，A0 的 validateRecordSet 也会拒绝 batch 引用 dirty 快照）。
//   2. 包发现：根 package.json 的 workspaces → 按每个 package.json 的 npm 包名定位真实目录。
//      嵌套 workspace（如 group/nested-b）与嵌套声明的 workspaces 都会展开；包名重复、目录越界、
//      路径含软链一律拒绝。
//   3. 打包只在仓外缓存目录（默认 baselinePaths(root).cacheDir 下的 snapshots/，或显式注入的
//      仓外目录）中的隔离导出目录执行：独立 HOME、独立 npm 配置/缓存、--offline、--ignore-scripts；
//      不安装依赖、不访问公网 registry、不写源码树或生产目录。每次构建在根批量预览一次、真实打包两次，
//      每轮核对工作区全集，逐包比对两份原件的 SRI。
//   4. 产物：<snapshotRoot>/<snapshotId>/manifest.json（只读，A0 严格 snapshot 记录）与
//      packages/<包>/<name>-<version>.tgz。snapshotId 由 source + toolchain + baselineId + packages
//      （含每包 SRI）推导：同一提交重复构建得到相同 snapshotId/SRI；同版本改内容得到不同 SRI 与
//      snapshotId，分包存放互不覆盖。
//   5. 实际包内文件复用 scripts/private-patterns.mjs 的规则（pathRules / contentRules /
//      advisoryRules / JSON_RULES）：对解包后的真实内容扫描，block 命中即失败；--strict 语义下
//      advisory 也失败。同时核对声明入口（pi/bin/exports/main/types）都在文件表里、dry-run 与
//      实际压缩包文件表一致，漏文件或软链/越界条目都失败。
//   6. 生命周期脚本策略：所有 npm pack 一律 --ignore-scripts，不执行 prepack/prepare/postpack；
//      当前仓库没有必须靠脚本生成的发布文件。若未来加入生成步骤，须在隔离环境显式构建并重扫
//      真实压缩包，不能假设目录发布与 npm pack 的脚本行为相同。
//   7. 复用 A0（records.mjs）严格记录与 A1（baseline.mjs）的仓外缓存路径；本模块不复制发布判据、
//      不写基线、不发布、不启动常驻服务。

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { baselinePaths } from "./baseline.mjs";
import {
	FORMAT_VERSION,
	RECORD_FORMAT,
	assertArtifactPath,
	assertNoDuplicateKeys,
	assertNpmPackageName,
	assertRelativeRepoPath,
	parseRecord,
	serializeRecord,
	validateRecord,
} from "./records.mjs";
import { jsonHits, lineHits, loadRules, walk } from "../private-patterns.mjs";

export const SNAPSHOT_KIND = "snapshot";

export const SNAPSHOT_LIFECYCLE_POLICY = Object.freeze({
	ignoreScripts: true,
	note: "所有 npm pack 均带 --ignore-scripts：不执行 prepack/prepare/postpack；若要加入生成步骤，须在隔离环境显式构建并重扫真实压缩包。",
});

const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const IMAGE_EXT = /\.(?:png|jpe?g|gif|bmp|ico|webp)$/i;

export class SnapshotError extends Error {
	constructor(code, message, details = {}) {
		super(`${code}: ${message}`);
		this.name = "SnapshotError";
		this.code = code;
		this.details = details;
	}
}

// ───────────────────────────── 通用工具 ─────────────────────────────

function stableStringify(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
	const keys = Object.keys(value).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function isInside(parent, child) {
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realpathSafe(p) {
	try {
		return fs.realpathSync(p);
	} catch {
		return null;
	}
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sriOfBuffer(bytes) {
	return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

export function sriOfFile(file) {
	return sriOfBuffer(fs.readFileSync(file));
}

/** 项目专属仓外缓存路径（遵守 A1 baselinePaths 的 cacheDir）。 */
export function snapshotPaths(projectRoot) {
	const base = baselinePaths(projectRoot);
	return {
		root: base.root,
		cacheDir: base.cacheDir,
		snapshotsDir: path.join(base.cacheDir, "snapshots"),
	};
}

/** 清单里声明的入口路径（去掉 `!`/`+`/`-` 前缀与 glob）。 */
export function declaredTargets(pkg) {
	const out = [];
	const push = (p, why) => {
		if (typeof p !== "string") return;
		const clean = p.replace(/^[!+-]/, "");
		if (clean.includes("*") || clean.startsWith("builtin:")) return;
		out.push({ path: clean.replace(/^\.\//, ""), why });
	};
	for (const kind of ["extensions", "skills", "prompts", "themes"]) {
		for (const entry of pkg?.pi?.[kind] ?? []) push(entry, `pi.${kind}`);
	}
	const bins = typeof pkg?.bin === "string" ? { [pkg.name]: pkg.bin } : pkg?.bin;
	for (const [name, target] of Object.entries(bins ?? {})) {
		push(typeof target === "string" ? target : target?.path, `bin:${name}`);
	}
	const walkExports = (value, key) => {
		if (typeof value === "string") push(value, `exports[${key}]`);
		else if (value && typeof value === "object") {
			for (const [k, v] of Object.entries(value)) walkExports(v, `${key}.${k}`);
		}
	};
	walkExports(pkg?.exports, ".");
	for (const key of ["main", "types", "module"]) if (pkg?.[key]) push(pkg[key], key);
	return out;
}

// ───────────────────────────── workspace 发现 ─────────────────────────────

function readWorkspacePatterns(pkg, label) {
	const raw = Array.isArray(pkg?.workspaces)
		? pkg.workspaces
		: Array.isArray(pkg?.workspaces?.packages)
			? pkg.workspaces.packages
			: [];
	for (const pattern of raw) {
		if (typeof pattern !== "string") {
			throw new SnapshotError("INVALID_WORKSPACE_PATTERN", `${label} 的 workspaces 含非字符串项`);
		}
	}
	return raw;
}

function expandWorkspacePattern(baseAbs, pattern) {
	if (typeof pattern !== "string" || pattern.trim() === "") {
		throw new SnapshotError("INVALID_WORKSPACE_PATTERN", "workspace 模式不能为空");
	}
	if (pattern.includes("\\") || path.posix.isAbsolute(pattern) || /^[A-Za-z]:/.test(pattern)) {
		throw new SnapshotError("INVALID_WORKSPACE_PATTERN", `workspace 模式必须是相对 POSIX 路径：${pattern}`);
	}
	const parts = pattern.replace(/^\.\//, "").split("/").filter((part) => part !== "" && part !== ".");
	if (parts.length === 0 || parts.some((part) => part === "..")) {
		throw new SnapshotError("INVALID_WORKSPACE_PATTERN", `workspace 模式不得越界：${pattern}`);
	}
	let current = [baseAbs];
	for (const part of parts) {
		const next = [];
		if (part.includes("*")) {
			const re = new RegExp(`^${part.split("*").map(escapeRegExp).join("[^/]*")}$`);
			for (const dir of current) {
				let entries;
				try {
					entries = fs.readdirSync(dir, { withFileTypes: true });
				} catch {
					continue;
				}
				for (const entry of entries) {
					if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
					if (re.test(entry.name)) next.push(path.join(dir, entry.name));
				}
			}
		} else {
			for (const dir of current) next.push(path.join(dir, part));
		}
		current = next;
	}
	return current.sort();
}

function assertRealDirWithin(rootReal, absDir, label) {
	const resolved = path.resolve(absDir);
	let real;
	try {
		real = fs.realpathSync(resolved);
	} catch {
		throw new SnapshotError("WORKSPACE_NOT_FOUND", `${label} 目录不存在：${absDir}`);
	}
	if (real !== resolved) {
		throw new SnapshotError("SYMLINK_ESCAPE", `${label} 路径含软链：${absDir}`);
	}
	if (!isInside(rootReal, real)) {
		throw new SnapshotError("SYMLINK_ESCAPE", `${label} 越出仓库根：${absDir}`);
	}
	return real;
}

/**
 * 从仓根 package.json 的 workspaces 发现包，返回 npm 名 → 真实目录。
 * 返回 { root, packages: [{name, version, path, absDir, pkg}], byName }，按包名排序。
 */
export function discoverWorkspaces(root) {
	const rootReal = realpathSafe(path.resolve(root));
	if (!rootReal) throw new SnapshotError("INVALID_ROOT", `仓库根不存在：${root}`);
	const rootPkgFile = path.join(rootReal, "package.json");
	let rootPkg;
	try {
		if (!fs.lstatSync(rootPkgFile).isFile()) throw new Error("根清单必须是普通文件");
		rootPkg = JSON.parse(fs.readFileSync(rootPkgFile, "utf8"));
	} catch (error) {
		throw new SnapshotError("INVALID_ROOT", `无法读取根 package.json：${error.message}`);
	}
	const patterns = readWorkspacePatterns(rootPkg, "根 package.json");
	if (patterns.length === 0) throw new SnapshotError("NO_WORKSPACES", "根 package.json 未声明 workspaces");
	const byName = new Map();
	const packages = [];
	const visited = new Set();
	const visit = (baseAbs, list, owner) => {
		for (const pattern of list) {
			const wildcard = pattern.includes("*");
			for (const absDir of expandWorkspacePattern(baseAbs, pattern)) {
				const pkgFile = path.join(absDir, "package.json");
				if (!fs.existsSync(pkgFile)) {
					if (wildcard) continue;
					throw new SnapshotError(
						"WORKSPACE_NOT_FOUND",
						`${owner} 的 workspace 缺 package.json：${path.relative(rootReal, absDir) || pattern}`,
					);
				}
				const real = assertRealDirWithin(rootReal, absDir, `workspace ${pattern}`);
				if (visited.has(real)) continue;
				visited.add(real);
				const pkgStat = fs.lstatSync(pkgFile);
				if (pkgStat.isSymbolicLink() || !pkgStat.isFile()) {
					throw new SnapshotError("SYMLINK_ESCAPE", `workspace 的 package.json 必须是普通文件：${path.relative(rootReal, pkgFile)}`);
				}
				let pkg;
				try {
					pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
				} catch (error) {
					throw new SnapshotError("INVALID_WORKSPACE_PACKAGE", `无法解析 ${path.relative(rootReal, pkgFile)}：${error.message}`);
				}
				const rel = path.relative(rootReal, real).split(path.sep).join("/");
				if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
					throw new SnapshotError("PATH_ESCAPE", `workspace 必须在仓内：${absDir}`);
				}
				try {
					assertNpmPackageName(pkg.name, `workspace ${rel} 的包名`);
				} catch (error) {
					throw new SnapshotError("INVALID_WORKSPACE_NAME", `${rel} 不是合法 npm 包：${error.message}`);
				}
				if (byName.has(pkg.name)) {
					throw new SnapshotError(
						"DUPLICATE_PACKAGE_NAME",
						`包名 ${pkg.name} 同时出现在 ${byName.get(pkg.name).path} 与 ${rel}`,
					);
				}
				const entry = { name: pkg.name, version: pkg.version, path: rel, absDir: real, pkg };
				byName.set(pkg.name, entry);
				packages.push(entry);
				const nested = readWorkspacePatterns(pkg, `workspace ${pkg.name}`);
				if (nested.length > 0) visit(real, nested, `workspace ${pkg.name}`);
			}
		}
	};
	visit(rootReal, patterns, "根 package.json");
	if (packages.length === 0) throw new SnapshotError("NO_WORKSPACES", "未发现任何 workspace 包");
	packages.sort((a, b) => a.name.localeCompare(b.name));
	return { root: rootReal, packages, byName };
}

// ───────────────────────────── 源码导出（只写隔离目录） ─────────────────────────────

function git(rootAbs, args, { encoding = "utf8" } = {}) {
	try {
		return execFileSync("git", ["-C", rootAbs, ...args], {
			encoding,
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 256 * 1024 * 1024,
		});
	} catch (error) {
		const detail = `${error.stderr ?? ""}${error.message ?? ""}`.toString().trim().split("\n").slice(-3).join(" | ");
		throw new SnapshotError("GIT_FAILED", `git ${args.join(" ")} 失败：${detail}`);
	}
}

function exportCommit(rootAbs, commit, destDir) {
	fs.mkdirSync(destDir, { recursive: true });
	// 仅在私有临时目录按 Git 可执行位恢复 0644/0755；不依赖用户配置或改进程 umask。
	const archive = git(rootAbs, ["-c", "tar.umask=0022", "archive", "--format=tar", commit], { encoding: null });
	try {
		execFileSync("tar", ["-xpf", "-", "-C", destDir], {
			input: archive,
			stdio: ["pipe", "ignore", "pipe"],
			maxBuffer: 256 * 1024 * 1024,
		});
	} catch (error) {
		throw new SnapshotError("EXPORT_FAILED", `解包 ${commit} 失败：${error.message}`);
	}
}

function exportWorktree(rootAbs, commit, destDir) {
	let listed;
	try {
		listed = execFileSync("git", ["-C", rootAbs, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 64 * 1024 * 1024,
		});
	} catch (error) {
		throw new SnapshotError("GIT_FAILED", `枚举工作树文件失败：${error.message}`);
	}
	const commitTime = Number(git(rootAbs, ["show", "-s", "--format=%ct", commit]).trim()) || 0;
	fs.mkdirSync(destDir, { recursive: true });
	for (const rel of listed.split("\0").filter(Boolean)) {
		if (rel.includes("\\") || path.posix.isAbsolute(rel) || rel.split("/").some((part) => part === ".." || part === ".")) {
			throw new SnapshotError("PATH_ESCAPE", `工作树文件路径越界：${rel}`);
		}
		const src = path.join(rootAbs, ...rel.split("/"));
		let stat;
		try {
			stat = fs.lstatSync(src);
		} catch {
			continue; // 已删除的跟踪文件：工作树试验中以删除状态为准
		}
		if (stat.isSymbolicLink()) {
			const real = realpathSafe(src);
			if (!real || !isInside(rootAbs, real)) {
				throw new SnapshotError("SYMLINK_ESCAPE", `工作树试验不接受越界软链：${rel}`);
			}
			throw new SnapshotError("SYMLINK_ESCAPE", `工作树试验不接受软链：${rel}`);
		}
		if (!stat.isFile()) continue;
		if (!isInside(rootAbs, path.resolve(src)) || realpathSafe(src) !== src) {
			throw new SnapshotError("PATH_ESCAPE", `工作树文件越界：${rel}`);
		}
		const dst = path.join(destDir, ...rel.split("/"));
		fs.mkdirSync(path.dirname(dst), { recursive: true });
		fs.copyFileSync(src, dst);
		fs.chmodSync(dst, stat.mode & 0o777);
		if (commitTime > 0) fs.utimesSync(dst, commitTime, commitTime);
	}
}

// ───────────────────────────── 隔离的离线 npm 环境 ─────────────────────────────

function makeIsolatedNpmEnv(workDir) {
	const home = path.join(workDir, "home");
	fs.mkdirSync(home, { recursive: true });
	const userconfig = path.join(home, "npmrc");
	const globalconfig = path.join(home, "global.npmrc");
	fs.writeFileSync(userconfig, "");
	fs.writeFileSync(globalconfig, "");
	const cache = path.join(home, "npm-cache");
	fs.mkdirSync(cache, { recursive: true });
	return {
		HOME: home,
		TMPDIR: workDir,
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		NO_COLOR: "1",
		npm_config_userconfig: userconfig,
		npm_config_globalconfig: globalconfig,
		npm_config_cache: cache,
		npm_config_offline: "true",
		npm_config_ignore_scripts: "true",
		npm_config_update_notifier: "false",
		npm_config_audit: "false",
		npm_config_fund: "false",
		npm_config_loglevel: "error",
		// 不访问公网 registry；pack 在本地完成，不解析依赖。
		npm_config_registry: "http://127.0.0.1:9/",
		npm_config_proxy: "",
		npm_config_https_proxy: "",
	};
}

function npmRun(args, { cwd, env, timeoutMs }) {
	try {
		return execFileSync("npm", args, {
			cwd,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: timeoutMs,
			maxBuffer: 64 * 1024 * 1024,
		});
	} catch (error) {
		const detail = `${error.stderr ?? ""}${error.stdout ?? ""}${error.message ?? ""}`.trim().split("\n").slice(-4).join(" | ");
		throw new SnapshotError("NPM_FAILED", `npm ${args.join(" ")} 失败（exit=${error.status ?? "?"}）：${detail}`);
	}
}

function parsePackJson(out, context) {
	let parsed;
	try {
		parsed = JSON.parse(out);
		assertNoDuplicateKeys(out);
	} catch (error) {
		throw new SnapshotError("PACK_OUTPUT_INVALID", `${context} JSON 输出无效：${error.message}`);
	}
	if (!parsed || typeof parsed !== "object") {
		throw new SnapshotError("PACK_OUTPUT_INVALID", `${context} 输出不是数组或对象`);
	}
	return parsed;
}

function packWorkspaces({ root, byName }, { packRoot, env, timeoutMs = 120000, selectors = ["--workspaces"] }, pass) {
	const dryRun = pass === 0;
	const context = `npm pack ${selectors.join(" ")} ${dryRun ? "--dry-run" : "#" + pass}`;
	const invalid = (message) => {
		throw new SnapshotError("PACK_OUTPUT_INVALID", `${context}：${message}`);
	};
	const dest = path.join(packRoot, String(pass));
	fs.mkdirSync(dest);
	const args = ["pack", ...selectors, "--pack-destination", dest, "--json", "--ignore-scripts", "--offline"];
	if (dryRun) args.push("--dry-run");
	const out = npmRun(args, { cwd: root, env, timeoutMs });
	const parsed = parsePackJson(out, context);

	// npm 11 数组与 npm 12 按名对象均须完整覆盖所选工作区，不依赖返回顺序。
	const entries = new Map();
	const filenames = new Set();
	for (const [key, entry] of Object.entries(parsed)) {
		const workspace = byName.get(entry?.name);
		if (!workspace) invalid(`未知包条目：${key}`);
		const { name, version } = workspace;
		if (!Array.isArray(parsed) && key !== name) invalid(`键 ${key} 与包名 ${name} 不一致`);
		if (entries.has(name)) invalid(`重复包名 ${name}`);
		if (typeof version !== "string" || !/^[A-Za-z0-9.+-]+$/.test(version) || entry.version !== version) {
			invalid(`${name} 的版本非法或与源码不一致`);
		}
		const expected = `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
		if (entry.filename !== expected) invalid(`${name} 的压缩包文件名非法`);
		if (filenames.has(expected)) invalid(`压缩包文件名冲突：${expected}`);
		filenames.add(expected);
		if (!Array.isArray(entry.files)) invalid(`${name} 缺少 files 文件表`);
		const files = entry.files.map((file) => {
			try {
				return assertRelativeRepoPath(file?.path, name);
			} catch (error) {
				invalid(error.message);
			}
		});
		if (!files.includes("package.json") || new Set(files).size !== files.length) invalid(`${name} 文件表缺少清单或路径重复`);
		entries.set(name, { filename: expected, file: path.join(dest, expected), files });
	}
	for (const name of byName.keys()) {
		if (!entries.has(name)) invalid(`缺少工作区 ${name}`);
	}
	if (realpathSafe(dest) !== dest || !fs.lstatSync(dest).isDirectory()) invalid("输出目录被替换");
	const output = fs.readdirSync(dest, { withFileTypes: true });
	if (output.length !== (dryRun ? 0 : filenames.size) || output.some((item) => !item.isFile() || !filenames.has(item.name))) {
		invalid("输出目录含多余、缺失或非普通文件的产物");
	}
	return entries;
}

/** 工作树两道门独立取样，按声明或命令行顺序报告；不创建、复用或替代提交快照。 */
export function packForChecks(root, { dirs, twice = false } = {}) {
	let { root: cwd, byName } = discoverWorkspaces(root);
	// byName 保留发现顺序；packages 为快照按包名排序。
	let targets = [...byName.values()];
	let selectors;
	if (dirs) {
		const byDir = new Map(targets.map((pkg) => [pkg.absDir, pkg]));
		targets = dirs.map((dir) => {
			const pkg = byDir.get(path.resolve(cwd, dir));
			if (!pkg) throw new SnapshotError("WORKSPACE_NOT_FOUND", `没有匹配的 workspace：${dir}`);
			return pkg;
		});
		if (!targets.length) throw new SnapshotError("NO_WORKSPACES", "没有要检查的 workspace");
		// 即使按名 -w，包名与父目录同名时 npm 也会带上子包。只传已发现的本地路径。
		byName = new Map(targets.map((pkg) => [pkg.name, pkg]));
		selectors = ["--workspaces=false", ...Array.from(byName.values(), (pkg) => `./${pkg.path}`)];
	}
	const discovery = { root: cwd, byName };
	const packRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "pi-pack-"));
	try {
		const options = { packRoot, selectors, env: makeIsolatedNpmEnv(packRoot) };
		const preview = packWorkspaces(discovery, options, 0);
		const runs = twice ? [1, 2].map((pass) => packWorkspaces(discovery, options, pass)) : [];
		return targets.map((workspace) => {
			const { name } = workspace;
			const { files, filename } = preview.get(name);
			const tarballs = runs.map((run) => {
				const entry = run.get(name);
				comparePackedFiles(workspace, files, entry.files);
				const data = fs.readFileSync(entry.file);
				return { filename, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
			});
			return { workspace, files, tarballs };
		});
	} finally {
		fs.rmSync(packRoot, { recursive: true, force: true });
	}
}

function checkDeclaredTargets(workspace, files, context) {
	const shipped = new Set(files);
	for (const { path: target, why } of declaredTargets(workspace.pkg)) {
		const listed = shipped.has(target) || [...shipped].some((file) => file.startsWith(`${target.replace(/\/$/, "")}/`));
		if (!listed) {
			throw new SnapshotError(
				"MISSING_PACKED_FILE",
				`包 ${workspace.name}（${context}）的 ${why} 指向 ${target}，但不在打包文件表中`,
				{ package: workspace.name, target, why },
			);
		}
	}
}

function listTarballFiles(tgz, packageName) {
	let verbose;
	let list;
	try {
		verbose = execFileSync("tar", ["-tvzf", tgz], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
		list = execFileSync("tar", ["-tzf", tgz], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
	} catch (error) {
		throw new SnapshotError("TARBALL_INVALID", `无法读取 ${packageName} 的压缩包：${error.message}`);
	}
	for (const line of verbose.split("\n").filter(Boolean)) {
		const type = line[0];
		if (type !== "-" && type !== "d") {
			throw new SnapshotError("SYMLINK_IN_TARBALL", `包 ${packageName} 的压缩包含不允许的条目类型（${type}）`);
		}
	}
	const files = [];
	for (const name of list.split("\n").filter(Boolean)) {
		if (name.endsWith("/")) continue;
		if (name.startsWith("/") || name.includes("\\") || name.split("/").some((part) => part === ".." || part === ".")) {
			throw new SnapshotError("TARBALL_PATH_ESCAPE", `包 ${packageName} 的压缩包路径越界：${name}`);
		}
		const parts = name.split("/");
		if (parts.length < 2 || parts[0] !== "package") {
			throw new SnapshotError("TARBALL_PATH_ESCAPE", `包 ${packageName} 的压缩包条目不在 package/ 下：${name}`);
		}
		const rel = parts.slice(1).join("/");
		if (rel) files.push(rel);
	}
	return files.sort();
}

function comparePackedFiles(workspace, dryFiles, actualFiles) {
	const dry = new Set(dryFiles);
	const actual = new Set(actualFiles);
	const missing = dryFiles.filter((file) => !actual.has(file));
	if (missing.length > 0) {
		throw new SnapshotError("MISSING_PACKED_FILE", `包 ${workspace.name} 实际压缩包缺少文件：${missing.join(", ")}`, {
			package: workspace.name,
			missing,
		});
	}
	const extra = actualFiles.filter((file) => !dry.has(file));
	if (extra.length > 0) {
		throw new SnapshotError("TARBALL_FILE_MISMATCH", `包 ${workspace.name} 实际压缩包多出未声明文件：${extra.join(", ")}`, {
			package: workspace.name,
			extra,
		});
	}
}

// ───────────────────────────── 真实包内容扫描（复用 private-patterns 规则） ─────────────────────────────

function stripContactFields(text, relPath) {
	if (path.basename(relPath) !== "package.json") return text;
	try {
		const pkg = JSON.parse(text);
		delete pkg.author;
		delete pkg.maintainers;
		delete pkg.contributors;
		return JSON.stringify(pkg, null, 2);
	} catch {
		return text;
	}
}

function scanLines(text, relPath, rules, hits, push) {
	const licenseLine = /(^|\/)LICENSE(?:\.md|\.txt)?$/i.test(relPath);
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		for (const hit of lineHits(lines[i], rules, { licenseLine })) {
			push({ ...hit, file: relPath, line: i + 1 });
		}
	}
}

function scanExtracted(dir, rules, packageName) {
	const hits = [];
	const files = walk(dir);
	const allRules = [...rules.contentRules, ...rules.advisoryRules];
	for (const rel of files) {
		for (const rule of rules.pathRules) {
			if (rule.re.test(rel)) {
				hits.push({ tier: "block", package: packageName, file: rel, line: 0, pattern: rule.id, note: rule.note });
			}
		}
		const abs = path.join(dir, ...rel.split("/"));
		const buf = fs.readFileSync(abs);
		const binary = buf.subarray(0, 8192).includes(0);
		if (buf.length > MAX_SCAN_BYTES || binary) {
			if (IMAGE_EXT.test(rel)) {
				try {
					const text = execFileSync("strings", ["-a", abs], {
						encoding: "utf8",
						timeout: 30000,
						maxBuffer: 16 * 1024 * 1024,
						stdio: ["ignore", "pipe", "pipe"],
					});
					scanLines(text, rel, allRules, hits, (hit) => hits.push({ ...hit, tier: hit.tier, package: packageName }));
				} catch {
					hits.push({ tier: "advisory", package: packageName, file: rel, line: 0, pattern: "binary-unscanned", note: "二进制未扫描（strings 不可用）" });
				}
			} else {
				hits.push({ tier: "advisory", package: packageName, file: rel, line: 0, pattern: "binary-unscanned", note: "二进制/超大文件未扫描" });
			}
			continue;
		}
		const raw = buf.toString("utf8");
		scanLines(stripContactFields(raw, rel), rel, allRules, hits, (hit) => hits.push({ ...hit, package: packageName }));
		for (const hit of jsonHits(rel, raw)) {
			hits.push({ tier: hit.tier, package: packageName, file: rel, line: 0, pattern: hit.pattern, note: hit.note, message: hit.message });
		}
	}
	return { files: files.length, hits };
}

// ───────────────────────────── 依赖与快照 ID ─────────────────────────────

function snapshotDependencies(pkg) {
	const out = {};
	const layers = [pkg?.peerDependencies, pkg?.dependencies, pkg?.optionalDependencies];
	for (const layer of layers) {
		if (!layer || typeof layer !== "object" || Array.isArray(layer)) continue;
		for (const [name, range] of Object.entries(layer)) {
			if (typeof range === "string") out[name] = range;
		}
	}
	return out;
}

function snapshotMaterial(record) {
	return {
		source: { commit: record.source.commit, dirty: record.source.dirty },
		toolchain: { node: record.toolchain.node, npm: record.toolchain.npm },
		baselineId: record.baselineId,
		packages: record.packages,
	};
}

export function deriveSnapshotId(record) {
	return `snapshot-${createHash("sha256").update(stableStringify(snapshotMaterial(record))).digest("hex")}`;
}

function safeArtifactName(name) {
	return encodeURIComponent(name);
}

// 在任何 mkdir 之前检查已有祖先，防止软链把新目录写入源码树。
function ensureExternalCache(requested, root) {
	let ancestor = requested;
	while (!fs.existsSync(ancestor)) {
		const parent = path.dirname(ancestor);
		if (parent === ancestor) throw new SnapshotError("INVALID_ROOT", "无法定位缓存目录");
		ancestor = parent;
	}
	const resolved = fs.realpathSync(ancestor);
	const target = path.resolve(resolved, path.relative(ancestor, requested));
	if (isInside(root, requested) || isInside(root, target)) {
		throw new SnapshotError("CACHE_INSIDE_REPO", "快照缓存必须位于仓库之外");
	}
	fs.mkdirSync(target, { recursive: true, mode: 0o700 });
	if (realpathSafe(target) !== target) throw new SnapshotError("SYMLINK_ESCAPE", "快照缓存路径发生变化");
	return target;
}

// ───────────────────────────── 构建快照 ─────────────────────────────

export async function buildSnapshot(options = {}) {
	const rootArg = typeof options.root === "string" && options.root.trim() !== "" ? path.resolve(options.root) : process.cwd();
	const rootReal = realpathSafe(rootArg);
	if (!rootReal) throw new SnapshotError("INVALID_ROOT", `仓库根不存在：${rootArg}`);
	const ref = options.ref ?? "HEAD";
	const worktree = options.worktree === true;
	const strict = options.strict === true;
	const baselineId = options.baselineId ?? "baseline-unverified";
	const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
	if (!Number.isFinite(now.getTime())) throw new SnapshotError("INVALID_TIME", "now 不是合法时间");
	const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 120000;

	const requestedRoot = options.snapshotRoot ? path.resolve(options.snapshotRoot) : snapshotPaths(rootReal).snapshotsDir;
	const cacheReal = ensureExternalCache(requestedRoot, rootReal);

	const workDir = fs.mkdtempSync(path.join(cacheReal, ".build-"));
	const exportDir = path.join(workDir, "export");
	const stageDir = path.join(workDir, "stage");
	const packRoot = path.join(workDir, "packs");
	const scanRoot = path.join(workDir, "scan");
	try {
		let commit;
		let dirty;
		if (worktree) {
			commit = git(rootReal, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
			if (ref !== "HEAD") {
				const resolvedRef = git(rootReal, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
				if (resolvedRef !== commit) {
					throw new SnapshotError("INVALID_REF", "dirty 工作树试验只能以 HEAD 为源码提交");
				}
			}
			// 只有从 git archive 导出的固定树才能进入正式流程。
			dirty = true;
			exportWorktree(rootReal, commit, exportDir);
		} else {
			commit = git(rootReal, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
			dirty = false;
			exportCommit(rootReal, commit, exportDir);
		}

		// 不允许导出树的链接指向仓外，也不让项目级 npm 配置改变隔离参数。
		for (const entry of fs.readdirSync(exportDir, { recursive: true, withFileTypes: true })) {
			if (entry.isSymbolicLink()) throw new SnapshotError("SYMLINK_ESCAPE", "导出树不得包含软链");
			if (entry.name === ".npmrc") throw new SnapshotError("PROJECT_NPM_CONFIG", "导出树中不可包含项目级 npm 配置");
		}
		const env = makeIsolatedNpmEnv(workDir);
		const npmVersion = npmRun(["--version"], { cwd: workDir, env, timeoutMs: 30000 }).trim();
		const toolchain = { node: process.version, npm: npmVersion };

		const discovery = discoverWorkspaces(exportDir);
		const rules = await loadRules();
		fs.mkdirSync(stageDir, { recursive: true });
		fs.mkdirSync(packRoot, { recursive: true });
		fs.mkdirSync(scanRoot, { recursive: true });

		const packages = {};
		const scans = [];
		const blockHits = [];
		const advisoryHits = [];
		const packOptions = { packRoot, env, timeoutMs };
		const preview = packWorkspaces(discovery, packOptions, 0);
		for (const workspace of discovery.packages) {
			checkDeclaredTargets(workspace, preview.get(workspace.name).files, "dry-run 文件表");
		}
		const first = packWorkspaces(discovery, packOptions, 1);
		const second = packWorkspaces(discovery, packOptions, 2);
		for (const workspace of discovery.packages) {
			const original = first.get(workspace.name);
			const repeat = second.get(workspace.name);
			const sri = sriOfFile(original.file);
			const secondSri = sriOfFile(repeat.file);
			if (sri !== secondSri) {
				throw new SnapshotError(
					"TARBALL_NOT_REPRODUCIBLE",
					`包 ${workspace.name} 两次 npm pack 的 SRI 不一致`,
					{ package: workspace.name, first: sri, second: secondSri },
				);
			}

			const actualFiles = listTarballFiles(original.file, workspace.name);
			for (const report of [preview.get(workspace.name), original, repeat]) {
				comparePackedFiles(workspace, report.files, actualFiles);
			}
			checkDeclaredTargets(workspace, actualFiles, "实际压缩包");

			const scanDir = path.join(scanRoot, safeArtifactName(workspace.name));
			fs.mkdirSync(scanDir, { recursive: true });
			const packageDir = path.join(scanDir, "package");
			try {
				execFileSync("tar", ["-xf", original.file, "-C", scanDir], { stdio: ["ignore", "ignore", "pipe"] });
				// 同文件表的两个包即使两轮都被调换，仍须按原件中的清单识别。
				const packed = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
				if (packed?.name !== workspace.name || packed.version !== workspace.version) {
					throw new Error("包内 package.json 的名称/版本与工作区不符");
				}
			} catch (error) {
				throw new SnapshotError("TARBALL_INVALID", `解包 ${workspace.name} 压缩包失败：${error.message}`);
			}
			const scan = scanExtracted(packageDir, rules, workspace.name);
			for (const hit of scan.hits) {
				if (hit.tier === "block") blockHits.push(hit);
				else advisoryHits.push(hit);
			}
			scans.push({ name: workspace.name, files: scan.files, hits: scan.hits });

			const artifactRel = `packages/${safeArtifactName(workspace.name)}/${original.filename}`;
			const artifactAbs = path.join(stageDir, ...artifactRel.split("/"));
			fs.mkdirSync(path.dirname(artifactAbs), { recursive: true });
			fs.copyFileSync(original.file, artifactAbs);
			fs.chmodSync(artifactAbs, 0o444);

			packages[workspace.name] = {
				name: workspace.name,
				path: workspace.path,
				version: workspace.version,
				sri,
				artifact: artifactRel,
				dependencies: snapshotDependencies(workspace.pkg),
			};
		}

		if (blockHits.length > 0) {
			throw new SnapshotError(
				"PREPUBLISH_SCAN_BLOCKED",
				`实际包内容扫描命中阻断规则 ${blockHits.length} 条：${blockHits.slice(0, 3).map((h) => `${h.package}:${h.file}:${h.pattern}`).join(", ")}`,
				{hits: blockHits},
			);
		}
		if (strict && advisoryHits.length > 0) {
			throw new SnapshotError(
				"PREPUBLISH_SCAN_ADVISORY",
				`严格模式下实际包内容扫描命中 advisory ${advisoryHits.length} 条`,
				{hits: advisoryHits},
			);
		}

		const draft = {
			format: RECORD_FORMAT,
			formatVersion: FORMAT_VERSION,
			kind: SNAPSHOT_KIND,
			snapshotId: "snapshot-pending",
			createdAt: now.toISOString(),
			source: { commit, dirty },
			toolchain,
			baselineId,
			packages,
		};
		draft.snapshotId = deriveSnapshotId(draft);
		const record = validateRecord(draft, { expectedKind: SNAPSHOT_KIND });
		const manifestText = serializeRecord(record, { expectedKind: SNAPSHOT_KIND });
		const manifestPath = path.join(stageDir, "manifest.json");
		fs.writeFileSync(manifestPath, manifestText, { mode: 0o444 });
		fs.chmodSync(manifestPath, 0o444);

		const finalDir = path.join(cacheReal, record.snapshotId);
		if (fs.existsSync(finalDir)) {
			const existing = verifySnapshot(finalDir);
			const sameContent =
				existing.manifest.snapshotId === record.snapshotId &&
				existing.manifest.source.commit === record.source.commit &&
				existing.manifest.source.dirty === record.source.dirty &&
				existing.manifest.baselineId === record.baselineId &&
				stableStringify(existing.manifest.packages) === stableStringify(record.packages);
			if (!sameContent) {
				throw new SnapshotError("SNAPSHOT_CONFLICT", `快照 ${record.snapshotId} 已存在但内容不一致，拒绝覆盖`);
			}
			return {
				snapshotId: record.snapshotId,
				snapshotDir: finalDir,
				manifestFile: path.join(finalDir, "manifest.json"),
				manifest: existing.manifest,
				reused: true,
				scans,
				source: record.source,
				toolchain: record.toolchain,
			};
		}
		fs.renameSync(stageDir, finalDir);
		return {
			snapshotId: record.snapshotId,
			snapshotDir: finalDir,
			manifestFile: path.join(finalDir, "manifest.json"),
			manifest: record,
			reused: false,
			scans,
			source: record.source,
			toolchain: record.toolchain,
		};
	} finally {
		fs.rmSync(workDir, { recursive: true, force: true });
	}
}

// ───────────────────────────── 只读校验（B3 校验实际字节 / 正式准入） ─────────────────────────────

/**
 * 校验一个快照目录：manifest 是 A0 严格 snapshot 记录、snapshotId 与内容一致、
 * 每个产物字节的 SRI 与 manifest 一致、产物路径不得软链逃逸。
 * formal=true 时拒绝 dirty 快照（DIRTY_SNAPSHOT）。
 */
export function verifySnapshot(snapshotDir, { formal = false } = {}) {
	const dirAbs = path.resolve(snapshotDir);
	const dirReal = realpathSafe(dirAbs);
	if (!dirReal) throw new SnapshotError("SNAPSHOT_MISSING", `快照目录不存在：${snapshotDir}`);
	if (dirReal !== dirAbs) throw new SnapshotError("SYMLINK_ESCAPE", "快照目录不得经软链重定向");
	const manifestFile = path.join(dirReal, "manifest.json");
	let manifestStat;
	try {
		manifestStat = fs.lstatSync(manifestFile);
	} catch {
		throw new SnapshotError("SNAPSHOT_MISSING", `快照缺少 manifest.json：${manifestFile}`);
	}
	if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
		throw new SnapshotError("SNAPSHOT_MANIFEST_TAMPERED", "manifest.json 必须是普通文件且不得是软链");
	}
	let text;
	try {
		text = fs.readFileSync(manifestFile, "utf8");
	} catch (error) {
		throw new SnapshotError("SNAPSHOT_MANIFEST_TAMPERED", `无法读取 manifest.json：${error.message}`);
	}
	const record = parseRecord(text, { expectedKind: SNAPSHOT_KIND });
	const expectedId = deriveSnapshotId(record);
	if (record.snapshotId !== expectedId || path.basename(dirReal) !== expectedId) {
		throw new SnapshotError("SNAPSHOT_ID_MISMATCH", "目录名、快照 ID 与 manifest 内容必须一致");
	}
	if (formal && record.source.dirty) {
		throw new SnapshotError("DIRTY_SNAPSHOT", `dirty 快照 ${record.snapshotId} 不得用于正式发布`);
	}
	const artifacts = [];
	for (const [name, entry] of Object.entries(record.packages)) {
		assertArtifactPath(entry.artifact, `snapshot.packages["${name}"].artifact`);
		const abs = path.join(dirReal, ...entry.artifact.split("/"));
		if (!isInside(dirReal, abs)) {
			throw new SnapshotError("ARTIFACT_PATH_ESCAPE", `包 ${name} 的产物路径越出快照目录：${entry.artifact}`);
		}
		let stat;
		try {
			stat = fs.lstatSync(abs);
		} catch {
			throw new SnapshotError("SNAPSHOT_ARTIFACT_MISSING", `包 ${name} 的产物不存在：${entry.artifact}`);
		}
		if (stat.isSymbolicLink() || !stat.isFile()) {
			throw new SnapshotError("SNAPSHOT_ARTIFACT_TAMPERED", `包 ${name} 的产物必须是普通文件且不得是软链`);
		}
		const realAbs = realpathSafe(abs);
		if (realAbs !== abs || !isInside(dirReal, realAbs)) {
			throw new SnapshotError("SYMLINK_ESCAPE", `包 ${name} 的产物解析到快照目录之外：${entry.artifact}`);
		}
		const bytes = fs.readFileSync(abs);
		const sri = sriOfBuffer(bytes);
		if (sri !== entry.sri) {
			throw new SnapshotError(
				"SNAPSHOT_ARTIFACT_TAMPERED",
				`包 ${name} 的产物字节与 manifest 摘要不符`,
				{ package: name, expected: entry.sri, actual: sri },
			);
		}
		artifacts.push({ name, file: abs, bytes: bytes.length, sri });
	}
	return {
		snapshotId: record.snapshotId,
		snapshotDir: dirReal,
		manifestFile,
		manifest: record,
		artifacts,
	};
}

export { SnapshotError as default };
