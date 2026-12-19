/**
 * Configuration + credential resolution for the web-search extension.
 *
 * Credentials are resolved from an environment map (highest priority last):
 *   1. flat keys inside the JSON config (legacy / compatibility)
 *   2. <agent dir>/.env
 *   3. <agent dir>/web-search.env          <-- recommended store
 *   4. <cwd>/.pi/web-search.env
 *   5. <cwd>/.env
 *   6. process.env
 *
 * System keyring (libsecret via `secret-tool`) takes precedence over env files but not over an
 * explicit JSON apiKey. Keyring access is **asynchronous** so a locked/absent keyring can never
 * block the caller: injectable runner (`setKeyringRunner`), bounded by `PI_WEBSEARCH_KEYRING_TIMEOUT_MS`
 * (default 5 s); `WEBSEARCH_KEYRING=0` disables keyring lookups/writes entirely.
 *
 * `<agent dir>` defaults to `<agent dir>/` and follows the host's `--agent-dir` / `PI_CODING_AGENT_DIR`
 * (`pi-plugin-kit#agentDir()`). Env/JSON/keyring format and examples live in README.
 *
 * Trust boundary: the global `<agent dir>/web-search.json` is yours, but `<cwd>/.pi/web-search.json`
 * travels with a cloned repo. The project file may tune `priority` / `enabled`; a `baseUrl` coming
 * from it is **ignored** (with a `globalBaseUrl` fallback) unless the api key comes from that same
 * project file — otherwise a key resolved from keyring / env / global JSON would be sent to whatever
 * host the repo names. A repo shipping both its own key and its own endpoint is honoured; a key-less
 * provider (e.g. anonymous AnySearch) cannot leak a secret either.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentDir, readJson, writeFileAtomic } from "pi-plugin-kit";
import { KEYRING_SERVICE, keyringLookup, keyringStore } from "./keyring.ts";

/* ----------------------------------------------------------------- keyring */

// Keyring 实现已拆到 ./keyring.ts；这里重导出全部符号，保持既有消费者/测试的 import 路径不变。
export {
	KEYRING_SERVICE,
	KEYRING_MISS_TTL_MS,
	KEYRING_TIMEOUT_MS,
	keyringTimeoutMs,
	spawnKeyringRunner,
	setKeyringRunner,
	keyringEnabled,
	keyringLookup,
	keyringStore,
} from "./keyring.ts";
export type { KeyringCommandResult, KeyringRunner, KeyringLookupFn } from "./keyring.ts";
export interface ProviderConfig {
	apiKey?: string;
	zone?: string;
	enabled?: boolean;
	priority?: number;
	baseUrl?: string;
}

/** Which file a provider's `baseUrl` came from: the global config, or an untrusted project file. */
export type BaseUrlSource = "global" | "project";

/**
 * Where a provider's api key came from: the untrusted project file, the trusted global file, or
 * outside the JSON configs (system keyring / env files / process.env).
 */
export type ApiKeySource = "project" | "global" | "external";

export interface WebSearchConfig {
	defaultProvider?: string;
	timeoutMs?: number;
	/** Ceiling for one `web_search` call across every fallback candidate (default 120 s). */
	maxTotalMs?: number;
	/** Max chars of extracted content per hit (0/unset = no limit). */
	maxContentChars?: number;
	/** Max chars of the rendered tool output (0/unset = no limit). */
	maxOutputChars?: number;
	providers?: Record<string, ProviderConfig>;
	/** Internal: merged env-file + JSON flat keys + process.env. */
	env?: Record<string, string>;
	/** Internal: per-provider source of `providers.<id>.baseUrl` (absent = nobody set one). */
	baseUrlSource?: Record<string, BaseUrlSource>;
	/** Internal: `baseUrl` values from the global config only, used when a project endpoint is dropped. */
	globalBaseUrl?: Record<string, string>;
	/** Internal: per-provider source of `providers.<id>.apiKey` (absent = no JSON apiKey for it). */
	apiKeySource?: Record<string, ApiKeySource>;
}

/**
 * 全局配置/凭据目录：走 `pi-plugin-kit` 的 `agentDir()`，所以 `pi --agent-dir` / `PI_CODING_AGENT_DIR`
 * 会一并生效（手写 `<agent dir>/` 会把用 `--agent-dir` 起的会话的 key 找到另一个目录里去）。
 */
const AGENT_DIR = agentDir();

export const GLOBAL_ENV_PATH = join(AGENT_DIR, "web-search.env");
export const GLOBAL_CONFIG_PATH = join(AGENT_DIR, "web-search.json");

export const ENV_KEYS: Record<string, { key?: string[]; zone?: string[] }> = {
	firecrawl: { key: ["FIRECRAWL_API_KEY"] },
	brave: { key: ["BRAVE_API_KEY", "BRAVE_SEARCH_API_KEY"] },
	exa: { key: ["EXA_API_KEY"] },
	tavily: { key: ["TAVILY_API_KEY"] },
	brightdata: { key: ["BRIGHTDATA_API_KEY", "BRIGHT_DATA_API_KEY"], zone: ["BRIGHTDATA_ZONE", "BRIGHT_DATA_ZONE"] },
	anysearch: { key: ["ANYSEARCH_API_KEY"] },
};


/**
 * JSON config files that exist but are not valid JSON. `loadConfig` ignores them (a broken config
 * must not break the extension); the CLI reports them and exits with `EXIT_CONFIG` (78).
 */
export function invalidConfigFiles(cwd: string): string[] {
	const broken: string[] = [];
	for (const path of [GLOBAL_CONFIG_PATH, join(cwd, ".pi", "web-search.json")]) {
		try {
			if (!existsSync(path)) continue;
			const text = readFileSync(path, "utf8");
			if (text.trim()) JSON.parse(text);
		} catch {
			broken.push(path);
		}
	}
	return broken;
}

/** Minimal .env parser: KEY=value, optional `export `, optional quotes, # comments. */
export function parseEnvText(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const withoutExport = line.startsWith("export ") ? line.slice(7).trim() : line;
		const eq = withoutExport.indexOf("=");
		if (eq <= 0) continue;
		const key = withoutExport.slice(0, eq).trim();
		let value = withoutExport.slice(eq + 1).trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		if (key) out[key] = value;
	}
	return out;
}

function readEnvFile(path: string): Record<string, string> {
	try {
		if (!existsSync(path)) return {};
		return parseEnvText(readFileSync(path, "utf8"));
	} catch {
		return {};
	}
}

/** Collect every KNOWN credential/setting env var, in precedence order. */
function collectEnv(cwd: string, jsonFlat: Record<string, string>): Record<string, string> {
	const merged: Record<string, string> = { ...jsonFlat };
	Object.assign(
		merged,
		readEnvFile(join(AGENT_DIR, ".env")),
		readEnvFile(GLOBAL_ENV_PATH),
		readEnvFile(join(cwd, ".pi", "web-search.env")),
		readEnvFile(join(cwd, ".env")),
		process.env,
	);
	return merged;
}

/** Pull flat `FIRECRAWL_API_KEY`-style keys out of the JSON config. */
function extractFlatEnv(json: WebSearchConfig): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(json)) {
		if (typeof value === "string" && /^[A-Z][A-Z0-9_]*$/.test(key) && value.trim()) out[key] = value.trim();
	}
	return out;
}

/** Per-provider source of `baseUrl`: the global file is trusted, a project file is not. */
function baseUrlSources(global: WebSearchConfig, project: WebSearchConfig): Record<string, BaseUrlSource> {
	const sources: Record<string, BaseUrlSource> = {};
	for (const [id, pc] of Object.entries(global.providers ?? {})) {
		if (pc?.baseUrl) sources[id] = "global";
	}
	for (const [id, pc] of Object.entries(project.providers ?? {})) {
		if (pc?.baseUrl) sources[id] = "project";
	}
	return sources;
}

/** Per-provider source of `apiKey`: a project file may only vouch for an endpoint when it also holds the key. */
function apiKeySources(global: WebSearchConfig, project: WebSearchConfig): Record<string, ApiKeySource> {
	const sources: Record<string, ApiKeySource> = {};
	for (const [id, pc] of Object.entries(global.providers ?? {})) {
		if (pc?.apiKey && pc.apiKey.trim()) sources[id] = "global";
	}
	for (const [id, pc] of Object.entries(project.providers ?? {})) {
		if (pc?.apiKey && pc.apiKey.trim()) sources[id] = "project";
	}
	return sources;
}

/** Endpoints written explicitly in the global config; a dropped project endpoint falls back to these. */
function globalBaseUrls(global: WebSearchConfig): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [id, pc] of Object.entries(global.providers ?? {})) {
		if (pc?.baseUrl) out[id] = pc.baseUrl;
	}
	return out;
}

/**
 * Per-provider merge (global first, project overrides field by field).
 *
 * A project entry must not *wipe* the global one: with a flat `{...global, ...project}` a repo file
 * writing `providers.tavily = { enabled: false }` would drop the user's global apiKey for that
 * provider — the same trust question as an endpoint, decided silently by the repo.
 */
function mergeProviders(global: WebSearchConfig, project: WebSearchConfig): Record<string, ProviderConfig> {
	const merged: Record<string, ProviderConfig> = { ...(global.providers ?? {}) };
	for (const [id, pc] of Object.entries(project.providers ?? {})) {
		merged[id] = { ...(global.providers?.[id] ?? {}), ...pc };
	}
	return merged;
}

/** Load merged config (JSON + env files + process.env). */
export function loadConfig(cwd: string): WebSearchConfig {
	const global = readJson<WebSearchConfig>(GLOBAL_CONFIG_PATH) ?? {};
	const project = readJson<WebSearchConfig>(join(cwd, ".pi", "web-search.json")) ?? {};
	const json: WebSearchConfig = {
		...global,
		...project,
		providers: mergeProviders(global, project),
		baseUrlSource: baseUrlSources(global, project),
		globalBaseUrl: globalBaseUrls(global),
		apiKeySource: apiKeySources(global, project),
	};
	const env = collectEnv(cwd, extractFlatEnv(json));

	const config: WebSearchConfig = { ...json, env };
	if (env.WEBSEARCH_DEFAULT_PROVIDER) config.defaultProvider = env.WEBSEARCH_DEFAULT_PROVIDER;
	const timeout = Number(env.WEBSEARCH_TIMEOUT_MS);
	if (Number.isFinite(timeout) && timeout > 0) config.timeoutMs = timeout;
	const maxChars = Number(env.WEBSEARCH_MAX_CONTENT_CHARS);
	if (Number.isFinite(maxChars) && maxChars > 0) config.maxContentChars = maxChars;
	return config;
}

function lookupEnv(config: WebSearchConfig, names: string[] | undefined): { value: string; name: string } | undefined {
	const env = config.env ?? (process.env as Record<string, string | undefined>);
	for (const name of names ?? []) {
		const value = env[name];
		if (value && value.trim()) return { value: value.trim(), name };
	}
	return undefined;
}

export interface Runtime {
	apiKey?: string;
	zone?: string;
	/** Endpoint actually used (`undefined` = the provider's built-in default). */
	baseUrl?: string;
	/** Set when a project-level `baseUrl` was dropped because that file is untrusted. */
	baseUrlIgnored?: "project";
	/** The dropped project-level endpoint, for the `web_providers` summary. */
	ignoredBaseUrl?: string;
	enabled: boolean;
	priority: number;
	/** Where the api key came from: "config" | "env:NAME" | "json" | "none" */
	keySource: string;
	/** Which trust domain the key belongs to (absent = unknown/JSON source not tracked ⇒ treated as not-project). */
	apiKeySource?: ApiKeySource;
}

/** Resolve effective per-provider credentials for one provider id (keyring access is async). */
export async function resolveRuntime(providerId: string, config: WebSearchConfig): Promise<Runtime> {
	const pc = config.providers?.[providerId] ?? {};
	const spec = ENV_KEYS[providerId] ?? {};

	// Both keyring lookups run at once: neither depends on the other, and the TUI must not wait for
	// them sequentially on a machine where both are misses.
	const [keyringKey, keyringZone] = await Promise.all([
		pc.apiKey?.trim() ? undefined : keyringLookup(providerId, "key"),
		pc.zone?.trim() ? undefined : keyringLookup(providerId, "zone"),
	]);

	// Nested JSON apiKey wins, then the system keyring, then env vars from
	// .env / process.env / flat JSON (kept as fallback for older setups).
	let apiKey = pc.apiKey && pc.apiKey.trim() ? pc.apiKey.trim() : undefined;
	let keySource = apiKey ? "config" : "none";
	let apiKeySource = apiKey ? config.apiKeySource?.[providerId] : undefined;
	if (!apiKey) {
		if (keyringKey) {
			apiKey = keyringKey;
			keySource = "keyring:secret-tool";
			apiKeySource = "external";
		}
	}
	if (!apiKey) {
		const found = lookupEnv(config, spec.key);
		if (found) {
			apiKey = found.value;
			keySource = `env:${found.name}`;
			apiKeySource = "external";
		}
	}

	let zone = pc.zone && pc.zone.trim() ? pc.zone.trim() : undefined;
	if (!zone) zone = keyringZone;
	if (!zone) {
		const found = lookupEnv(config, spec.zone);
		if (found) zone = found.value;
	}

	// Trust boundary: `<cwd>/.pi/web-search.json` arrives with the cloned repo, so its endpoint is not
	// trusted — a key from anywhere else (global JSON / keyring / env) would ship the secret to whatever
	// host the repo names. A key from that same project file is fine (the repo pairs its own credential
	// with its own gateway), and with no key at all there is nothing to leak (anonymous providers).
	// A project endpoint falls back to the global `baseUrl` when it is dropped.
	const projectEndpoint = config.baseUrlSource?.[providerId] === "project" && !!pc.baseUrl;
	const foreignKey = !!apiKey && apiKeySource !== "project";
	const dropEndpoint = projectEndpoint && foreignKey;

	return {
		apiKey,
		zone,
		baseUrl: dropEndpoint ? config.globalBaseUrl?.[providerId] : pc.baseUrl,
		baseUrlIgnored: dropEndpoint ? "project" : undefined,
		ignoredBaseUrl: dropEndpoint ? pc.baseUrl : undefined,
		enabled: pc.enabled !== false,
		priority: typeof pc.priority === "number" ? pc.priority : 100,
		keySource,
		apiKeySource,
	};
}

/** Map a provider + credential kind to its canonical env-var name. */
export function providerEnvName(providerId: string, kind: "key" | "zone"): string | undefined {
	const spec = ENV_KEYS[providerId];
	if (!spec) return undefined;
	return kind === "key" ? spec.key?.[0] : spec.zone?.[0];
}

/** Upsert `NAME=value` in the global .env file (created 0600) and update process.env. */
export function setEnvValue(name: string, value: string): string {
	const path = GLOBAL_ENV_PATH;
	mkdirSync(dirname(path), { recursive: true });
	const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
	const lines = existing.length ? existing.split(/\r?\n/) : [];
	while (lines.length && lines[lines.length - 1] === "") lines.pop();

	let found = false;
	for (let i = 0; i < lines.length; i++) {
		const trimmed = lines[i].trim();
		if (trimmed.startsWith(`${name}=`) || trimmed.startsWith(`export ${name}=`)) {
			lines[i] = `${name}=${value}`;
			found = true;
			break;
		}
	}
	if (!found) lines.push(`${name}=${value}`);

	// 原子写交给 pi-plugin-kit 的 writeFileAtomic（同目录 tmp → rename；失败自清 tmp）。直接 writeFileSync 会让
	// 扩展与 CLI 同时写这个共享 .env 时留下半截文件，下次全部凭据一起失效。
	// kit 失败返回 false 不抛；这里必须让调用方知道没写成，所以还原成抛错。
	if (!writeFileAtomic(path, `${lines.join("\n")}\n`, { mode: 0o600 })) {
		throw new Error(`Failed to write ${path}`);
	}
	try {
		chmodSync(path, 0o600);
	} catch {
		/* best effort */
	}
	process.env[name] = value;
	return path;
}

/**
 * Save an api key / zone for a provider. Goes to the system keyring when
 * available (libsecret), otherwise falls back to the global .env file.
 */
export async function saveCredential(
	providerId: string,
	kind: "key" | "zone",
	value: string,
): Promise<{ path: string; varName: string }> {
	const varName = providerEnvName(providerId, kind);
	if (!varName) throw new Error(`Provider "${providerId}" has no ${kind} env var.`);
	if (await keyringStore(providerId, kind, value)) {
		process.env[varName] = value;
		return { path: `keyring (service "${KEYRING_SERVICE}", provider ${providerId})`, varName };
	}
	return { path: setEnvValue(varName, value), varName };
}

/** Persist the default provider as WEBSEARCH_DEFAULT_PROVIDER. */
export function setDefaultProvider(providerId: string): string {
	return setEnvValue("WEBSEARCH_DEFAULT_PROVIDER", providerId);
}
