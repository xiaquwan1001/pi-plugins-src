/**
 * System keyring credential access for web-search (libsecret via `secret-tool`).
 *
 * Keyring access is asynchronous so a locked/absent keyring can never block the caller: the runner
 * is injectable (`setKeyringRunner`) and bounded by `PI_WEBSEARCH_KEYRING_TIMEOUT_MS` (default 5 s).
 * Set WEBSEARCH_KEYRING=0 to disable keyring lookups/writes entirely.
 */
import { spawn } from "node:child_process";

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
