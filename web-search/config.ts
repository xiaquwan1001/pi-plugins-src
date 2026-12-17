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
 * `<agent dir>` 默认是 `<agent dir>/`，与宿主的 `--agent-dir` / `PI_CODING_AGENT_DIR` 同步
 * （解析走 `pi-plugin-kit` 的 `agentDir()`）。
 *
 * Credentials may also live in the system keyring (libsecret via `secret-tool`),
 * which takes precedence over env files (but not over an explicit JSON apiKey).
 * Keyring access is **asynchronous** so a locked/absent keyring can never block the caller:
 * the runner is injectable (`setKeyringRunner`) and bounded by `PI_WEBSEARCH_KEYRING_TIMEOUT_MS`
 * (default 5 s).
 *
 *   secret-tool store --label "pi web-search brightdata apiKey" \
 *     service pi-web-search provider brightdata field apiKey
 *
 * Set WEBSEARCH_KEYRING=0 to disable keyring lookups/writes entirely.
 *
 * Fallback: keep keys in `<agent dir>/web-search.env` (created with 0600):
 *
 *   FIRECRAWL_API_KEY=fc-...
 *   BRAVE_API_KEY=...
 *   EXA_API_KEY=...
 *   TAVILY_API_KEY=tvly-...
 *   BRIGHTDATA_API_KEY=...        # Bright Data also needs a SERP zone:
 *   BRIGHTDATA_ZONE=serp_api1
 *   ANYSEARCH_API_KEY=...         # optional, anonymous quota works without it
 *   WEBSEARCH_DEFAULT_PROVIDER=auto
 *
 * The JSON config remains supported for advanced settings (priority, baseUrl,
 * enabled, and nested *or* flat provider keys):
 *
 * {
 *   "defaultProvider": "auto",
 *   "timeoutMs": 60000,
 *   "maxContentChars": 20000,
 *   "providers": { "firecrawl": { "apiKey": "...", "priority": 10 } }
 * }
 *
 * Trust boundary: the global `<agent dir>/web-search.json` is yours, but `<cwd>/.pi/web-search.json`
 * travels with a cloned repo. The project file may tune `priority` / `enabled`; a `baseUrl` coming
 * from it is **ignored** (with a `globalBaseUrl` fallback) unless the api key comes from that same
 * project file — otherwise a key resolved from the keyring / env / global JSON would be sent to
 * whatever host the repo names. A repo shipping both its own key and its own endpoint (a self-hosted
 * gateway) exposes nothing of yours, so that pair is honoured; a key-less provider (e.g. anonymous
 * AnySearch) cannot leak a secret either, so its project endpoint is harmless.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentDir } from "pi-plugin-kit";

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

/* ----------------------------------------------------------------- keyring */

/** libsecret attribute set used for every pi web-search credential. */
export const KEYRING_SERVICE = "pi web-search";

/** How long a keyring **miss** stays cached (see `keyringLookup`). */
export const KEYRING_MISS_TTL_MS = 30_000;

/** Default ceiling for one `secret-tool` call; `PI_WEBSEARCH_KEYRING_TIMEOUT_MS` overrides it. */
export const KEYRING_TIMEOUT_MS = 5_000;

/** Effective `secret-tool` timeout: the env override when it is a positive number, else 5 s. */
export function keyringTimeoutMs(): number {
	const raw = Number((process.env.PI_WEBSEARCH_KEYRING_TIMEOUT_MS ?? "").trim());
	return Number.isFinite(raw) && raw > 0 ? raw : KEYRING_TIMEOUT_MS;
}

interface KeyringCacheEntry {
	value: string | undefined;
	at: number;
}

const keyringCache = new Map<string, KeyringCacheEntry>();
/** In-flight lookups, so N providers resolving at once fork `secret-tool` once per credential. */
const keyringInflight = new Map<string, Promise<string | undefined>>();

/** Result of one keyring command; `code` is -1 for spawn failures and timeouts. */
export interface KeyringCommandResult {
	code: number;
	stdout: string;
}

/**
 * Async `secret-tool` runner. The host injects one (`setKeyringRunner`): the pi extension routes
 * lookups through `pi.exec`, while the CLI / MCP server / tests use the promise-spawn default.
 * `input` is a secret to write on stdin (`secret-tool store`).
 */
export type KeyringRunner = (
	command: string,
	args: string[],
	options?: { input?: string; timeoutMs?: number },
) => Promise<KeyringCommandResult>;

/** Default runner: spawn `secret-tool` without a shell and settle once, never blocking the loop. */
export function spawnKeyringRunner(
	command: string,
	args: string[],
	options: { input?: string; timeoutMs?: number } = {},
): Promise<KeyringCommandResult> {
	return new Promise((resolve) => {
		let stdout = "";
		let settled = false;
		const finish = (result: KeyringCommandResult): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(result);
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		const child = spawn(command, args, { stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "ignore"] });
		timer = setTimeout(() => {
			child.kill("SIGTERM");
			finish({ code: -1, stdout });
		}, options.timeoutMs ?? keyringTimeoutMs());
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => (stdout += chunk));
		if (options.input !== undefined) {
			child.stdin?.on("error", () => {}); // the child may exit before reading; that is a normal "miss"
			child.stdin?.end(`${options.input}\n`);
		}
		child.on("error", () => finish({ code: -1, stdout })); // secret-tool not installed
		child.on("close", (code) => finish({ code: code ?? -1, stdout }));
	});
}

let keyringRunner: KeyringRunner = spawnKeyringRunner;

/** Host hook: replace the `secret-tool` runner (the pi extension passes one built on `pi.exec`). */
export function setKeyringRunner(runner: KeyringRunner): void {
	keyringRunner = runner;
}

/** `secret-tool lookup` 的注入点（单测用假实现，不必装 libsecret）。 */
export type KeyringLookupFn = (providerId: string, kind: "key" | "zone") => Promise<string | undefined> | string | undefined;

/** WEBSEARCH_KEYRING=0/false/off disables all keyring access. */
export function keyringEnabled(): boolean {
	const flag = (process.env.WEBSEARCH_KEYRING ?? "").trim().toLowerCase();
	return !(flag === "0" || flag === "false" || flag === "off" || flag === "no");
}

function keyringAttrs(providerId: string, kind: "key" | "zone"): string[] {
	return ["service", KEYRING_SERVICE, "provider", providerId, "field", kind === "key" ? "apiKey" : "zone"];
}

/** Run one keyring command; any spawn failure / timeout / rejection is a miss, never an error. */
async function runKeyring(
	command: string,
	args: string[],
	options: { input?: string; timeoutMs?: number } = {},
): Promise<KeyringCommandResult> {
	try {
		return await keyringRunner(command, args, options);
	} catch {
		return { code: -1, stdout: "" };
	}
}

async function secretToolLookup(providerId: string, kind: "key" | "zone"): Promise<string | undefined> {
	const result = await runKeyring("secret-tool", ["lookup", ...keyringAttrs(providerId, kind)], {
		timeoutMs: keyringTimeoutMs(),
	});
	if (result.code !== 0) return undefined; // missing / no entry / locked keyring / no session bus
	return result.stdout.trim() || undefined;
}

/**
 * Read a credential from the system keyring (`secret-tool lookup`).
 *
 * Both outcomes are memoised, with different lifetimes:
 *   - a **hit** lives for the whole process (no reason to fork again);
 *   - a **miss** lives for `KEYRING_MISS_TTL_MS` (30 s). A miss can be transient (locked keyring, no
 *     session bus, secret-tool installed later), but not caching it made one `web_search` fork
 *     `secret-tool` up to 12 times (6 providers × key+zone, 5 s timeout each) on a key-less machine.
 *     After the TTL the next credential resolution re-queries, so unlocking the keyring still needs no
 *     `/reload`.
 *
 * `now` is injectable so the TTL is testable without sleeping; `lookup` is injectable and async
 * (`Promise<string | undefined>` or a plain value) so tests never touch libsecret.
 */
export async function keyringLookup(
	providerId: string,
	kind: "key" | "zone",
	lookup: KeyringLookupFn = secretToolLookup,
	now: () => number = Date.now,
): Promise<string | undefined> {
	const cacheKey = `${providerId}:${kind}`;
	const cached = keyringCache.get(cacheKey);
	if (cached) {
		if (cached.value !== undefined) return cached.value;
		if (now() - cached.at < KEYRING_MISS_TTL_MS) return undefined;
	}
	if (!keyringEnabled()) return undefined;
	const pending = keyringInflight.get(cacheKey);
	if (pending) return pending;
	const promise = (async (): Promise<string | undefined> => {
		let value: string | undefined;
		try {
			value = (await lookup(providerId, kind)) || undefined;
		} catch {
			value = undefined;
		}
		keyringCache.set(cacheKey, { value, at: now() });
		keyringInflight.delete(cacheKey);
		return value;
	})();
	keyringInflight.set(cacheKey, promise);
	return promise;
}

/** Store a credential in the system keyring. Returns false when unavailable. */
export async function keyringStore(providerId: string, kind: "key" | "zone", value: string): Promise<boolean> {
	if (!keyringEnabled()) return false;
	const label = `pi ${KEYRING_SERVICE} ${providerId} ${kind === "key" ? "apiKey" : "zone"}`;
	const result = await runKeyring("secret-tool", ["store", "--label", label, ...keyringAttrs(providerId, kind)], {
		input: value,
		timeoutMs: keyringTimeoutMs(),
	});
	if (result.code !== 0) return false;
	keyringCache.set(`${providerId}:${kind}`, { value, at: Date.now() });
	return true;
}

function readJsonFile(path: string): WebSearchConfig | undefined {
	try {
		if (!existsSync(path)) return undefined;
		const text = readFileSync(path, "utf8");
		if (!text.trim()) return undefined;
		return JSON.parse(text) as WebSearchConfig;
	} catch {
		return undefined;
	}
}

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
	const global = readJsonFile(GLOBAL_CONFIG_PATH) ?? {};
	const project = readJsonFile(join(cwd, ".pi", "web-search.json")) ?? {};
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

	// 原子写：同目录 tmp（带 pid，两个进程并发写时各删各的）→ rename。直接 writeFileSync 会让
	// 扩展与 CLI 同时写这个共享 .env 时留下半截文件，下次全部凭据一起失效。
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, `${lines.join("\n")}\n`, { mode: 0o600 });
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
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
