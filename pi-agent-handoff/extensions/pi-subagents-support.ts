/**
 * Read-only probe of the installed `pi-subagents`: does the copy Pi actually loads honour `sessionSwitch`?
 *
 * Why: an unattended handoff used to deadlock on pi-subagents' "stay / take / leave" select, and this
 * package answered by patching that package's bundle. The option is pi-subagents' own now (upstream
 * nicobailon/pi-subagents#3383, commit 7db673d4) and takes two keys, `promptTimeoutMs` + `timeoutAnswer`;
 * the `policy` key that PR started with was dropped before the merge. So the honest split is: pi-subagents
 * owns the answer, `pi-agent-handoff` only *reads* the loaded install plus that install's config and says
 * what is missing. Nothing here writes: no bundle edits, no `sessionSwitch` keys, no env vars.
 *
 * Which copy is "the installed one": the npm release (pi-subagents 0.90.0, 2026-11-22) predates the option
 * and ignores it, so the working setup pins a source checkout through `settings.json` `packages`. That entry
 * is therefore the first candidate here — a probe that only looked at `npm/node_modules` would report
 * "unsupported" for a source install and nag on every `session_start`.
 *
 * When this reports `configuredPolicy` (the answer that will actually be used, `"ask"` excluded) the caller
 * stays silent; when it does not, the caller's hint is the fix: point `packages` at a checkout containing
 * #3383, or set `sessionSwitch.promptTimeoutMs` so the select can time out by itself.
 *
 * Everything is best-effort and never throws; a missing/unreadable install is `found: false`, not an error.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { agentDir, expandHome } from "pi-plugin-kit";

export type SubagentsSupport = {
	/** A `pi-subagents` package.json was located and read. */
	found: boolean;
	version?: string;
	/** The installed copy mentions the `sessionSwitch` config key (upstream #3383). */
	supportsSessionSwitch: boolean;
	/** pi-subagents' own config file, resolved by its convention (`<agentDir>/extensions/subagent/config.json`). */
	configPath: string;
	/**
	 * The answer pi-subagents will use without a human (`take` / `leave` / `stay`), lowercased; `undefined`
	 * when the config does not answer, i.e. the TUI select still waits (or, without a UI, proceeds).
	 */
	configuredPolicy?: string;
};

/** `sessionSwitch` as a config key, not the unrelated `sessionSwitchGuard` symbol in the bundle. */
const SUPPORT_PATTERN = /sessionSwitch(?![A-Za-z])/;
/**
 * A copy that *dereferences* `sessionSwitch.policy` honours that key. Upstream 7db673d4 validates the section
 * key by key and rejects everything but `promptTimeoutMs` / `timeoutAnswer`, so the `policy` it still carries
 * in its defaults object is a mention, not support: reading the key is the only thing a fork that answers
 * through `policy` has to do.
 */
const POLICY_KEY_PATTERN = /sessionSwitch\??\.policy(?![A-Za-z])/;
const PROBE_FILES = ["src/extension/config.ts", "src/extension/config.js"];
const CONFIG_SUFFIX = ["extensions", "subagent", "config.json"];

const require = createRequire(import.meta.url);

/**
 * pi-subagents' `getAgentDir()`: `PI_CODING_AGENT_DIR` wins, else `~/.pi/agent`.
 *
 * The `~` expansion and the `<home>/.pi/agent` default are `pi-plugin-kit`'s (`expandHome` / `agentDir`):
 * hand-copying them here is how this file and pi-auto drifted apart. `configured === "~"` still resolves to
 * the home dir itself (not `<home>/.pi/agent`), which is what pi-subagents means by it.
 */
export const agentDirFromEnv = (env: NodeJS.ProcessEnv = process.env): string =>
	env.PI_CODING_AGENT_DIR?.trim() === "~" ? (expandHome("~", env) as string) : agentDir(env);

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
 * pi-subagents' roots declared by `settings.json` `packages`, which is what Pi loads (and what the user
 * edits). Entries are `npm:<name>[@<version>]` or paths relative to the agent dir, exactly like
 * `PackageManager` resolves them.
 */
/**
 * Where Pi puts a `git:` entry: user scope is `<agentDir>/git/<host>/<path>` (`PackageManager.getGitInstallPath`,
 * root = `join(agentDir, "git")` + `source.host` + `source.path`). Handles the shapes `pi install` accepts
 * (`git:git@host:owner/repo`, `git:https://host/owner/repo[.git]`, `git:ssh://git@host/owner/repo`, `#ref` trimmed).
 * A pinned ref installs under `temporary`, which is a hash dir: no candidate here, the other fallbacks apply.
 */
export function gitInstallDir(agentDir: string, entry: string): string | undefined {
	const url = entry
		.slice("git:".length)
		.split("#")[0]
		.trim()
		.replace(/^(?:https?|ssh|git):\/\//i, "");
	const match = /^(?:[^@/]+@)?([^/:]+)[:/](.+)$/.exec(url);
	if (!match) return undefined;
	const host = match[1];
	const repoPath = match[2].replace(/^\/+/, "").replace(/\.git$/, "");
	if (!host || !repoPath) return undefined;
	return path.join(agentDir, "git", host, repoPath);
}

function packageJsonFromSettings(agentDir: string): string | undefined {
	let entries: unknown;
	try {
		entries = (JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")) as { packages?: unknown })
			.packages;
	} catch {
		return undefined;
	}
	if (!Array.isArray(entries)) return undefined;
	for (const entry of entries) {
		if (typeof entry !== "string") continue;
		// Three entry shapes Pi resolves differently; `git:` used to fall through to `path.resolve(agentDir, entry)`,
		// which turns `git:git@github.com:owner/repo` into a literal `agentDir/git:git@…` that never exists (so an
		// installed-and-configured checkout was reported as `found: false` and nagged on every `session_start`).
		const dir = entry.startsWith("npm:")
			? path.join(agentDir, "npm", "node_modules", entry.slice("npm:".length).replace(/@[^@/]*$/, ""))
			: entry.startsWith("git:")
				? gitInstallDir(agentDir, entry)
				: path.resolve(agentDir, entry);
		if (!dir) continue;
		// The manifest's name is the check, not the entry text: a checkout can be named anything.
		const manifest = packageJsonNamedPiSubagents(dir);
		if (manifest) return manifest;
	}
	return undefined;
}

/**
 * Candidate package.json paths, in order: `settings.json` `packages`, then what Node resolves (works when
 * the package is a dependency of this install), then the pi install tree. `pi-subagents` declares `exports`
 * without `./package.json`, so `resolve("pi-subagents/package.json")` throws ERR_PACKAGE_PATH_NOT_EXPORTED
 * on today's release — resolving the entry point and walking up to the manifest is what actually locates it.
 */
function candidatePackageJsons(agentDir: string): string[] {
	const found: string[] = [];
	// What Pi loads first: `settings.json` names the copy, so it beats anything this file can resolve.
	const fromSettings = packageJsonFromSettings(agentDir);
	if (fromSettings) found.push(fromSettings);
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
function scanInstall(root: string): { supportsSessionSwitch: boolean; honoursPolicyKey: boolean } {
	const found = { supportsSessionSwitch: false, honoursPolicyKey: false };
	const note = (text: string) => {
		if (SUPPORT_PATTERN.test(text)) found.supportsSessionSwitch = true;
		if (POLICY_KEY_PATTERN.test(text)) found.honoursPolicyKey = true;
	};
	for (const rel of PROBE_FILES) {
		try {
			note(fs.readFileSync(path.join(root, rel), "utf8"));
		} catch {
			/* absent in a bundle-only install */
		}
	}
	if (found.supportsSessionSwitch) return found;
	const bundleDir = path.join(root, "bundle");
	let names: string[] = [];
	try {
		names = fs.readdirSync(bundleDir).filter((name) => name.endsWith(".js"));
	} catch {
		return found;
	}
	for (const name of names) {
		try {
			note(fs.readFileSync(path.join(bundleDir, name), "utf8"));
		} catch {
			/* unreadable chunk: ignore */
		}
	}
	return found;
}

/** Install facts, cached per package root: the filesystem layout does not change under a running session. */
const installCache = new Map<
	string,
	{ found: boolean; version?: string; supportsSessionSwitch: boolean; honoursPolicyKey: boolean }
>();

function probeInstall(packageJsonPath: string) {
	const cached = installCache.get(packageJsonPath);
	if (cached) return cached;
	let result: { found: boolean; version?: string; supportsSessionSwitch: boolean; honoursPolicyKey: boolean } = {
		found: false,
		supportsSessionSwitch: false,
		honoursPolicyKey: false,
	};
	try {
		const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as { name?: unknown; version?: unknown };
		if (pkg.name === "pi-subagents") {
			const { supportsSessionSwitch, honoursPolicyKey } = scanInstall(path.dirname(packageJsonPath));
			result = {
				found: true,
				version: typeof pkg.version === "string" ? pkg.version : undefined,
				supportsSessionSwitch,
				honoursPolicyKey,
			};
		}
	} catch {
		/* not a readable manifest */
	}
	installCache.set(packageJsonPath, result);
	return result;
}

/**
 * The answer pi-subagents derives from its own config, read fresh (that file is what the user edits).
 *
 * `promptTimeoutMs` is the key that decides it: `0`/absent keeps the old unbounded select, so
 * `timeoutAnswer` alone is not an answer, and neither is a `timeoutAnswer` upstream would reject. `policy`
 * counts only on an install that *dereferences* the key: upstream 7db673d4 rejects any other `sessionSwitch`
 * key, so a config carrying `policy` next to its fail-closed keys is thrown away whole (that is the
 * `needs-config` case, not an answer).
 */
function readConfiguredAnswer(configPath: string, honoursPolicyKey: boolean): string | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
		const switchConfig = raw?.sessionSwitch;
		if (!switchConfig || typeof switchConfig !== "object") return undefined;
		const section = switchConfig as Record<string, unknown>;
		const normalize = (value: unknown) =>
			typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
		if (honoursPolicyKey) {
			const policy = normalize(section.policy);
			if (policy) return policy;
		}
		const timeout = section.promptTimeoutMs;
		if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout <= 0) return undefined;
		const answer = normalize(section.timeoutAnswer);
		return answer === "take" || answer === "leave" || answer === "stay" ? answer : undefined;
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
			configuredPolicy: readConfiguredAnswer(configPath, install.honoursPolicyKey),
		};
	}
	return { found: false, supportsSessionSwitch: false, configPath };
}

/** Test seam: forget cached install facts. */
export function resetSubagentsSupportCache(): void {
	installCache.clear();
}
