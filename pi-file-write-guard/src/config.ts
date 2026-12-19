/**
 * Config for the write guard: global `<agent-dir>/extensions/write-guard.json` deep-merged with
 * project `<cwd>/.pi/write-guard.json`. A malformed file falls back to defaults; nothing here may
 * crash a session.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "pi-plugin-kit";
import { BASH_MUTATION_KINDS, type BashMutationKind } from "./bashgate.ts";

export type GuardMode = "block" | "warn";
/**
 * Per-gate severity.
 *   - `block`: refuse the call;
 *   - `warn`: allow, and append a model-visible `[write-guard warn: ...]` note to the tool result
 *     (plus a user notification);
 *   - `warn_after_block`: the first identical attempt is blocked, later identical attempts are allowed
 *     with the same model-visible warning;
 *   - `off`: skip the gate (and its work) entirely.
 */
export type CodeMode = "block" | "warn" | "off" | "warn_after_block";
export type GateCodeName = "not_read" | "modified_since_read" | "truncated_write" | "bash_mutation";

export interface GuardConfig {
	enabled: boolean;
	/**
	 * Legacy global override: `warn` downgrades every gate at once.
	 *
	 * @deprecated since 0.3.4 — 用 `codes`（每个门单独设 `block` | `warn` | `off`）。兼容保留、当前仍生效；移除按破坏性版本公告。
	 */
	mode: GuardMode;
	/**
	 * Legacy alias for `codes.not_read !== "off"`.
	 *
	 * @deprecated since 0.3.4 — 用 `codes.not_read`。兼容保留、当前仍生效；移除按破坏性版本公告。
	 */
	requireRead: boolean;
	/**
	 * Legacy alias for `codes.modified_since_read !== "off"`.
	 *
	 * @deprecated since 0.3.4 — 用 `codes.modified_since_read`。兼容保留、当前仍生效；移除按破坏性版本公告。
	 */
	checkStaleness: boolean;
	/** Per-gate severity; an explicit key here wins over the legacy aliases. */
	codes: Record<GateCodeName, CodeMode>;
	/**
	 * Per-kind severity for the bash face (`src/bashgate.ts` kinds); a kind absent here falls back to
	 * `codes.bash_mutation`. Explicit keys win over the default kind profile (and over an explicit
	 * `codes.bash_mutation` set in the same file: the latter clears the default profile, see
	 * `parseGuardConfig`).
	 */
	bashKinds: Partial<Record<BashMutationKind, CodeMode>>;
	/**
	 * Tools the read-state gates apply to. `edit` is deliberately absent: pi's edit reads the file and
	 * requires every oldText to match a unique region, so a successful edit is its own proof that
	 * the model saw the content (and a stale copy fails harmlessly).
	 */
	readGateTools: string[];
	/**
	 * Self-evidencing threshold: an overwrite of an unread file that still contains this share of the
	 * file's existing lines is allowed — the model had to know them to reproduce them, so `not_read`
	 * would be friction rather than protection.
	 */
	keepRatio: number;
	/** Glob exemptions, matched against the absolute path (see glob.ts). */
	exempt: string[];
}

/** 档位 B（0.5.0）：bash 面里高频低危的 kind 默认「首次阻断、之后警告」；dd/truncate 保持硬拦。 */
export const DEFAULT_BASH_KINDS: Partial<Record<BashMutationKind, CodeMode>> = {
	sed_inplace: "warn_after_block",
	perl_inplace: "warn_after_block",
	redirect: "warn_after_block",
	append_redirect: "warn_after_block",
	tee: "warn_after_block",
};

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
	enabled: true,
	mode: "block",
	requireRead: true,
	checkStaleness: true,
	codes: { not_read: "block", modified_since_read: "block", truncated_write: "block", bash_mutation: "block" },
	bashKinds: DEFAULT_BASH_KINDS,
	readGateTools: ["write"],
	keepRatio: 0.5,
	exempt: [],
};

function parseCodeMode(value: unknown): CodeMode | undefined {
	return value === "block" || value === "warn" || value === "off" || value === "warn_after_block" ? value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 0.3.4 起这三个键是 legacy（兼容保留、仍生效）：值 → 替代键。
 * 表本身也是判据：扩展拿它给用户一句「改哪个键」。
 */
export const DEPRECATED_CONFIG_KEYS = {
	mode: "codes（逐个门设 block | warn | off）",
	requireRead: "codes.not_read",
	checkStaleness: "codes.modified_since_read",
} as const;

export type DeprecatedConfigKey = keyof typeof DEPRECATED_CONFIG_KEYS;

/** 原始配置（两份文件 deep-merge 后的 JSON）里出现的 legacy 键。 */
export function deprecatedConfigKeysIn(raw: unknown): DeprecatedConfigKey[] {
	if (!isPlainObject(raw)) return [];
	return (Object.keys(DEPRECATED_CONFIG_KEYS) as DeprecatedConfigKey[]).filter((key) => key in raw);
}

export function deepMerge<T extends Record<string, unknown>>(base: T, override: Record<string, unknown>): T {
	const result: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(override)) {
		const current = result[key];
		result[key] = isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value;
	}
	return result as T;
}

/** Arrays/records are copied so callers can never mutate the shared defaults. */
function freshDefaultConfig(): GuardConfig {
	return {
		...DEFAULT_GUARD_CONFIG,
		codes: { ...DEFAULT_GUARD_CONFIG.codes },
		bashKinds: { ...DEFAULT_GUARD_CONFIG.bashKinds },
		readGateTools: [...DEFAULT_GUARD_CONFIG.readGateTools],
		exempt: [...DEFAULT_GUARD_CONFIG.exempt],
	};
}

export function parseGuardConfig(raw: unknown): GuardConfig {
	if (!isPlainObject(raw)) return freshDefaultConfig();
	const config: GuardConfig = freshDefaultConfig();
	if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
	if (raw.mode === "warn" || raw.mode === "block") config.mode = raw.mode;
	if (typeof raw.requireRead === "boolean") config.requireRead = raw.requireRead;
	if (typeof raw.checkStaleness === "boolean") config.checkStaleness = raw.checkStaleness;
	if (Array.isArray(raw.readGateTools)) {
		config.readGateTools = raw.readGateTools.filter((value): value is string => typeof value === "string");
	}
	if (typeof raw.keepRatio === "number" && raw.keepRatio >= 0 && raw.keepRatio <= 1) config.keepRatio = raw.keepRatio;

	// Legacy booleans act as defaults; explicit per-gate severities override them.
	const codes: Record<GateCodeName, CodeMode> = {
		not_read: config.requireRead ? config.codes.not_read : "off",
		modified_since_read: config.checkStaleness ? config.codes.modified_since_read : "off",
		truncated_write: config.codes.truncated_write,
		bash_mutation: config.codes.bash_mutation,
	};
	let explicitBashMutation = false;
	if (isPlainObject(raw.codes)) {
		for (const key of ["not_read", "modified_since_read", "truncated_write", "bash_mutation"] as const) {
			const parsed = parseCodeMode(raw.codes[key]);
			if (parsed) {
				codes[key] = parsed;
				if (key === "bash_mutation") explicitBashMutation = true;
			}
		}
	}
	config.codes = codes;

	// 显式写的 `codes.bash_mutation` 覆盖默认的按 kind 档位（旧配置「一键 off/warn/block 整个 bash 面」
	// 继续生效），此时只有显式写的 `bashKinds` 才逐 kind 覆盖它；没写 `codes.bash_mutation` 时，
	// `bashKinds` 在默认档位表上逐项覆盖。
	const bashKinds: Partial<Record<BashMutationKind, CodeMode>> = explicitBashMutation ? {} : { ...config.bashKinds };
	if (isPlainObject(raw.bashKinds)) {
		for (const kind of BASH_MUTATION_KINDS) {
			const parsed = parseCodeMode(raw.bashKinds[kind]);
			if (parsed) bashKinds[kind] = parsed;
		}
	}
	config.bashKinds = bashKinds;
	if (Array.isArray(raw.exempt)) {
		config.exempt = raw.exempt.filter((value): value is string => typeof value === "string");
	}
	return config;
}

/** pi resolves its agent dir from `PI_CODING_AGENT_DIR`, falling back to `<agent dir>/` (kit 的同一口径). */
export const resolveAgentDir = agentDir;

export interface LoadConfigOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	/** File-system read, injectable for tests. Returns undefined when the file is absent. */
	readText?: (path: string) => string | undefined;
}

/** The two config files a cwd reads, global first (the project file wins on the merge). */
export function configPaths(cwd: string, options: { agentDir?: string; env?: NodeJS.ProcessEnv } = {}): [string, string] {
	const agentDir = options.agentDir ?? resolveAgentDir(options.env);
	return [join(agentDir, "extensions", "write-guard.json"), join(cwd, ".pi", "write-guard.json")];
}

/** File mtime, or undefined when the file is absent (created/deleted also counts as a change). */
function fileMtimeMs(path: string): number | undefined {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
}

/** Any config file's mtime moved (including appearing/disappearing) -> a different fingerprint. */
export function configFingerprint(
	paths: string[],
	mtimeOf: (path: string) => number | undefined = fileMtimeMs,
): string {
	return paths.map((path) => mtimeOf(path) ?? "-").join("|");
}

/** Reload interval: editing `.pi/write-guard.json` works without `/reload`, parsing at most once a second. */
export const CONFIG_RELOAD_MIN_INTERVAL_MS = 1000;

export interface ConfigCacheOptions {
	now?: () => number;
	/** mtime lookup, injectable for tests. */
	mtimeOf?: (path: string) => number | undefined;
	/** Config load, injectable for tests. */
	load?: (cwd: string) => GuardConfig;
}

/**
 * Process-level config cache with mtime invalidation (REPORT §2.4): pi fires no event when a user edits
 * `.pi/write-guard.json`, so without this the file only takes effect after `/reload`. The check itself is
 * throttled to one stat+parse per second, so a per-tool-call lookup stays cheap.
 */
export class ConfigCache {
	private config: GuardConfig | undefined;
	private cwd: string | undefined;
	private fingerprint: string | undefined;
	private checkedAt = Number.NEGATIVE_INFINITY;
	private readonly options: ConfigCacheOptions;

	// 不用参数属性（`constructor(private readonly options)`）：Node 的类型剥离（strip-only）不支持它，
	// 而本包的测试直接 `node --test` 跑 `.ts`，没有编译器参与。
	constructor(options: ConfigCacheOptions = {}) {
		this.options = options;
	}

	/** `session_start` / `session_tree` / `session_compact`: the next lookup must re-parse. */
	invalidate(): void {
		this.config = undefined;
		this.cwd = undefined;
	}

	get(cwd: string): GuardConfig {
		const now = (this.options.now ?? Date.now)();
		const due = now - this.checkedAt >= CONFIG_RELOAD_MIN_INTERVAL_MS;
		if (this.config !== undefined && this.cwd === cwd && !due) return this.config;

		const fingerprint = configFingerprint(configPaths(cwd), this.options.mtimeOf);
		if (this.config === undefined || this.cwd !== cwd || fingerprint !== this.fingerprint) {
			this.config = (this.options.load ?? loadConfig)(cwd);
			this.fingerprint = fingerprint;
		}
		this.cwd = cwd;
		this.checkedAt = now;
		return this.config;
	}
}

/** 两份配置文件 deep-merge 后的原始 JSON（未解析成 `GuardConfig`）：扩展用它看 legacy 键。 */
export function readRawConfig(cwd: string, options: LoadConfigOptions = {}): Record<string, unknown> {
	const readText =
		options.readText ??
		((path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined));
	const [globalPath, projectPath] = configPaths(cwd, { agentDir: options.agentDir, env: options.env });
	const parse = (path: string): Record<string, unknown> => {
		const text = readText(path);
		if (text === undefined) return {};
		try {
			const parsed: unknown = JSON.parse(text);
			return isPlainObject(parsed) ? parsed : {};
		} catch {
			return {};
		}
	};
	return deepMerge(parse(globalPath), parse(projectPath));
}

export function loadConfig(cwd: string, options: LoadConfigOptions = {}): GuardConfig {
	return parseGuardConfig(readRawConfig(cwd, options));
}
