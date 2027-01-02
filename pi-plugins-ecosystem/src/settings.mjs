/**
 * settings —— read what is actually installed, without writing anything.
 *
 * Sources: `<agent dir>/settings.json` (personal; `packages`) and `<cwd>/.pi/settings.json`
 * (project, only trusted projects count for pi, but this tool only reports). Each entry is
 * either a plain string or an object with `source` plus resource filters; both are read.
 *
 * Pi distinguishes npm names and absolute local paths. Only the catalog groups
 * different sources by manifest name. Git declarations are opaque to this CLI.
 */
import fs from "node:fs";
import path from "node:path";

import { agentDir as kitAgentDir, expandHome } from "pi-plugin-kit";

import { npmNameFromSource } from "./catalog.mjs";

// 默认目录与 `~` 展开的唯一实现都在 pi-plugin-kit；这里保留 override 与 env 的优先级口径
// （2026-12-18 起遵循 kit 的 env.HOME 优先口径，此前忽略 env.HOME）。
export const agentDir = (env = process.env, override) => {
	const raw = String(override ?? env.PI_CODING_AGENT_DIR ?? "").trim();
	return raw ? expandHome(raw, env) : kitAgentDir(env);
};

/** Read-only reports are best effort. A preview must distinguish missing from unreadable. */
export function readSettings(file, { strict = false } = {}) {
	let parsed;
	try {
		parsed = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (strict && (error.code !== "ENOENT" || fs.lstatSync(file, { throwIfNoEntry: false }))) {
			throw new Error(`cannot read settings: ${file}`);
		}
		return { file, exists: false, packages: [] };
	}
	if (strict && (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
		(Object.hasOwn(parsed, "packages") && !Array.isArray(parsed.packages)))) {
		throw new Error(`invalid settings or packages list: ${file}`);
	}
	const packages = Array.isArray(parsed?.packages) ? parsed.packages : [];
	return {
		file,
		exists: true,
		packages: packages
			.map((decl) => {
				const source = typeof decl === "string" ? decl : typeof decl?.source === "string" ? decl.source : null;
				if (strict && !source?.trim()) throw new Error(`invalid package declaration: ${file}`);
				if (!source) return null;
				const filter = typeof decl === "object" && decl ? decl : null;
				return { source: source.trim(), filter };
			})
			.filter(Boolean),
	};
}

/** Read a package manifest without loading code. */
export function packageInfo(dir) {
	try {
		const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
		return typeof manifest?.name === "string" ? { name: manifest.name, version: manifest.version ?? null } : null;
	} catch {
		return null;
	}
}

/** Expand one source declaration into `{ source, kind, name, version, path }`. */
export function resolveSource(source, baseDir, exists = fs.existsSync, env = process.env) {
	const npm = npmNameFromSource(source);
	if (npm) return { source, kind: "npm", name: npm, version: null, path: null };
	const isGit = /^(git:|https?:\/\/|git@)/.test(source);
	if (isGit) {
		const tail = source
			.replace(/^git:/, "")
			.replace(/[#?].*$/, "")
			.replace(/@[^/@]*$/, "")
			.replace(/\.git$/, "")
			.split(/[/:]/)
			.pop();
		return { source, kind: "git", name: tail || source, version: null, path: null };
	}
	const expanded = expandHome(source, env);
	const abs = path.resolve(baseDir, expanded);
	const found = packageInfo(abs);
	return {
		source, kind: "local", path: abs, exists: exists(abs), version: found?.version ?? null,
		name: found?.name || path.basename(abs), hasManifestName: !!found?.name,
	};
}

/**
 * Everything declared in the personal and (optionally) project settings.
 * Keep distinct locations visible. This is a declaration report, not a simulation of resource loading.
 */
export function installedPackages({ agentDir: dirOverride, cwd = process.cwd(), env = process.env, strict = false } = {}) {
	const dir = agentDir(env, dirOverride);
	const personal = readSettings(path.join(dir, "settings.json"), { strict });
	const project = readSettings(path.join(cwd, ".pi", "settings.json"), { strict });
	const out = new Map();
	for (const [scope, settings] of [
		["personal", personal],
		["project", project],
	]) {
		const baseDir = path.dirname(settings.file);
		for (const decl of settings.packages) {
			const resolved = resolveSource(decl.source, baseDir, fs.existsSync, env);
			// Project npm installs live under <cwd>/.pi/npm, not the personal agent dir.
			if (resolved.kind === "npm") resolved.path = path.resolve(baseDir, "npm", "node_modules", resolved.name);
			const identity = resolved.kind === "npm" ? resolved.name : resolved.path ?? resolved.source;
			out.set(`${resolved.kind}:${identity}`, { ...resolved, scope, filter: decl.filter });
		}
	}
	return {
		agentDir: dir ?? agentDir(env),
		settingsFiles: [personal, project].filter((s) => s.exists).map((s) => s.file),
		packages: [...out.values()],
	};
}
