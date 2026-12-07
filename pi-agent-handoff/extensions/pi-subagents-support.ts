/**
 * Read-only probe of the installed `pi-subagents`: does it already ship the `sessionSwitch` option?
 *
 * Why: an unattended handoff used to deadlock on pi-subagents' "stay / take / leave" select, and this
 * package answered by patching that package's bundle. The option is upstream now
 * (nicobailon/pi-subagents#3383, merged 2026-11-27, unreleased as of pi-subagents 0.90.0), so the honest
 * split is: pi-subagents owns the policy, `pi-agent-handoff` only *looks* at the installed copy and tells
 * the user what to configure. Nothing here writes: no bundle edits, no `sessionSwitch` keys, no env vars.
 *
 * Everything is best-effort and never throws; a missing/unreadable install is `found: false`, not an error.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

export type SubagentsSupport = {
	/** A `pi-subagents` package.json was located and read. */
	found: boolean;
	version?: string;
	/** The installed copy mentions the `sessionSwitch` config key (upstream #3383). */
	supportsSessionSwitch: boolean;
	/** pi-subagents' own config file, resolved by its convention (`<agentDir>/extensions/subagent/config.json`). */
	configPath: string;
	/** `sessionSwitch.policy` as configured there; `undefined` when unset (pi-subagents then asks). */
	configuredPolicy?: string;
};

/** `sessionSwitch` as a config key, not the unrelated `sessionSwitchGuard` symbol in the bundle. */
const SUPPORT_PATTERN = /sessionSwitch(?![A-Za-z])/;
const PROBE_FILES = ["src/extension/config.ts", "src/extension/config.js"];
const CONFIG_SUFFIX = ["extensions", "subagent", "config.json"];

const require = createRequire(import.meta.url);

/** pi-subagents' `getAgentDir()`: `PI_CODING_AGENT_DIR` wins, else `~/.pi/agent`. */
export function agentDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.PI_CODING_AGENT_DIR?.trim();
	if (configured) return configured === "~" ? os.homedir() : configured;
	return path.join(os.homedir(), ".pi", "agent");
}

export function subagentsConfigPath(agentDir: string = agentDirFromEnv()): string {
	return path.join(agentDir, ...CONFIG_SUFFIX);
}

function packageJsonNamedPiSubagents(dir: string): string | undefined {
	const candidate = path.join(dir, "package.json");
	try {
		const pkg = JSON.parse(fs.readFileSync(candidate, "utf8")) as { name?: unknown };
		return pkg.name === "pi-subagents" ? candidate : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Candidate package.json paths, in order: what Node resolves (works when the package is a dependency of
 * this install), then the pi install tree. `pi-subagents` declares `exports` without `./package.json`, so
 * `resolve("pi-subagents/package.json")` throws ERR_PACKAGE_PATH_NOT_EXPORTED on today's release — resolving
 * the entry point and walking up to the manifest is what actually locates it.
 */
function candidatePackageJsons(agentDir: string): string[] {
	const found: string[] = [];
	for (const spec of ["pi-subagents/package.json", "pi-subagents"]) {
		let resolved: string;
		try {
			resolved = require.resolve(spec);
		} catch {
			continue;
		}
		let dir = path.dirname(resolved);
		for (let depth = 0; depth < 8; depth += 1) {
			const manifest = packageJsonNamedPiSubagents(dir);
			if (manifest) {
				found.push(manifest);
				break;
			}
			const parent = path.dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}
	found.push(path.join(agentDir, "npm", "node_modules", "pi-subagents", "package.json"));
	return found;
}

/** Support scan over the config sources pi-subagents ships (source and compiled); bundle only as a fallback. */
function scanForSessionSwitch(root: string): boolean {
	const sources = PROBE_FILES.map((rel) => path.join(root, rel));
	for (const file of sources) {
		try {
			if (SUPPORT_PATTERN.test(fs.readFileSync(file, "utf8"))) return true;
		} catch {
			/* absent in a bundle-only install */
		}
	}
	const bundleDir = path.join(root, "bundle");
	let names: string[] = [];
	try {
		names = fs.readdirSync(bundleDir).filter((name) => name.endsWith(".js"));
	} catch {
		return false;
	}
	for (const name of names) {
		try {
			if (SUPPORT_PATTERN.test(fs.readFileSync(path.join(bundleDir, name), "utf8"))) return true;
		} catch {
			/* unreadable chunk: ignore */
		}
	}
	return false;
}

/** Install facts, cached per package root: the filesystem layout does not change under a running session. */
const installCache = new Map<string, { found: boolean; version?: string; supportsSessionSwitch: boolean }>();

function probeInstall(packageJsonPath: string) {
	const cached = installCache.get(packageJsonPath);
	if (cached) return cached;
	let result: { found: boolean; version?: string; supportsSessionSwitch: boolean } = {
		found: false,
		supportsSessionSwitch: false,
	};
	try {
		const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as { name?: unknown; version?: unknown };
		if (pkg.name === "pi-subagents") {
			result = {
				found: true,
				version: typeof pkg.version === "string" ? pkg.version : undefined,
				supportsSessionSwitch: scanForSessionSwitch(path.dirname(packageJsonPath)),
			};
		}
	} catch {
		/* not a readable manifest */
	}
	installCache.set(packageJsonPath, result);
	return result;
}

/** `sessionSwitch.policy` from pi-subagents' config; read fresh (that file is what the user edits). */
function readConfiguredPolicy(configPath: string): string | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
		const switchConfig = raw?.sessionSwitch;
		if (!switchConfig || typeof switchConfig !== "object") return undefined;
		const policy = (switchConfig as Record<string, unknown>).policy;
		return typeof policy === "string" && policy.trim() ? policy.trim().toLowerCase() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Locate the installed pi-subagents and report whether it can honour `sessionSwitch`.
 *
 * `packageJsonPath` is the test seam: point it at a throwaway fixture instead of an install. `agentDir`
 * pins both the pi install-tree fallback and the config location the caller cares about.
 */
export function detectSubagentsSupport(
	options: { agentDir?: string; packageJsonPath?: string } = {},
): SubagentsSupport {
	const agentDir = options.agentDir ?? agentDirFromEnv();
	const configPath = subagentsConfigPath(agentDir);
	const candidates = options.packageJsonPath ? [options.packageJsonPath] : candidatePackageJsons(agentDir);
	for (const candidate of candidates) {
		const install = probeInstall(candidate);
		if (!install.found) continue;
		return {
			found: true,
			version: install.version,
			supportsSessionSwitch: install.supportsSessionSwitch,
			configPath,
			configuredPolicy: readConfiguredPolicy(configPath),
		};
	}
	return { found: false, supportsSessionSwitch: false, configPath };
}

/** Test seam: forget cached install facts. */
export function resetSubagentsSupportCache(): void {
	installCache.clear();
}
