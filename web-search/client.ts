/**
 * Framework-agnostic core: build curl requests, execute them, parse results.
 *
 * The `exec` function is injected so this module works both inside a pi
 * extension (pi.exec) and in a plain Node CLI (child_process.spawn).
 */
import { getProvider, providers, type CurlSpec, type ParsedSearch, type Provider, type SearchHit } from "./providers.ts";
import { resolveRuntime, type Runtime, type WebSearchConfig } from "./config.ts";

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed?: boolean;
}

export type ExecFn = (command: string, args: string[], options?: { timeout?: number; signal?: AbortSignal }) => Promise<ExecResult>;

export interface CurlOutcome {
	status: number;
	body: string;
	stderr: string;
	code: number;
	killed: boolean;
}

export interface Attempt {
	provider: string;
	label: string;
	ok: boolean;
	ms: number;
	hits?: number;
	error?: string;
	note?: string;
}

export interface SearchOutcome extends ParsedSearch {
	provider: string;
	label: string;
	ms: number;
}

export interface FetchOutcome {
	provider: string;
	label: string;
	url: string;
	title: string;
	content: string;
	ms: number;
}

const HTTP_MARKER = "\n--HTTP_STATUS--";

export function parseJson(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

export function scrub(text: string, secrets: string[]): string {
	let out = text;
	for (const secret of secrets) {
		if (secret && secret.length >= 6) out = out.split(secret).join("***");
	}
	return out;
}

export function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function truncate(text: string, max: number): string {
	if (!(max > 0) || text.length <= max) return text;
	return `${text.slice(0, max)}… [truncated, ${text.length - max} chars omitted]`;
}

/**
 * spawn 失败（命令不存在 / 不可执行，例如没装 curl）：`spawn` 只发 `error`，没有任何 HTTP 状态可谈。
 * `bin/exec.mjs` 用 `code = -1` 标这种结果，这里直接按「执行失败」报，别掉进 `HTTP 0 (network/DNS/TLS)`
 * 那条提示——那会让人去查网络而不是查 PATH。
 */
function throwIfExecFailed(result: ExecResult): void {
	if (result.code >= 0) return;
	const detail = result.stderr.trim().split("\n")[0];
	throw new Error(`command failed to run (spawn error — binary missing or not executable)${detail ? `: ${detail}` : ""}`);
}

export function httpHint(status: number): string {
	switch (status) {
		case 0:
			return "no HTTP response (network / DNS / TLS / timeout)";
		case 400:
			return "bad request";
		case 401:
			return "invalid or missing API key";
		case 402:
			return "quota exhausted / payment required (AnySearch anonymous 402 may carry auto-generated credentials)";
		case 403:
			return "forbidden — key disabled/quota or IP blocked";
		case 404:
			return "endpoint not found";
		case 415:
			return "Content-Type must be application/json";
		case 422:
			return "request validation failed";
		case 429:
			return "rate limit exceeded";
		default:
			return status >= 500 ? "provider server error" : "";
	}
}

function extractError(outcome: CurlOutcome, raw: unknown): string | undefined {
	if (raw && typeof raw === "object") {
		const record = raw as Record<string, unknown>;
		const detail = record.detail;
		const detailRecord = detail && typeof detail === "object" ? (detail as Record<string, unknown>) : undefined;
		for (const candidate of [record.error, record.message, detail, detailRecord?.error, detailRecord?.message, record.description]) {
			if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
		}
	}
	const body = outcome.body.trim();
	if (body && body.length < 500 && !body.startsWith("{") && !body.startsWith("<")) return body;
	return undefined;
}

export async function runCurl(exec: ExecFn, spec: CurlSpec, timeoutMs: number, signal?: AbortSignal): Promise<CurlOutcome> {
	if (spec.command && spec.command !== "curl") {
		// Local helper script: no curl flags, no HTTP status marker. Exit code 0 => 200.
		const result = await exec(spec.command, spec.args, { signal, timeout: timeoutMs + 15_000 });
		throwIfExecFailed(result);
		return { status: result.code === 0 ? 200 : 500, body: result.stdout, stderr: result.stderr, code: result.code, killed: !!result.killed };
	}
	const args = [
		"-sS",
		"--compressed",
		"--max-time",
		String(Math.max(1, Math.ceil(timeoutMs / 1000))),
		"-w",
		`${HTTP_MARKER}%{http_code}`,
		...spec.args,
	];
	const result = await exec("curl", args, { signal, timeout: timeoutMs + 5_000 });
	throwIfExecFailed(result);
	const index = result.stdout.lastIndexOf(HTTP_MARKER);
	const body = index >= 0 ? result.stdout.slice(0, index) : result.stdout;
	const status = index >= 0 ? Number.parseInt(result.stdout.slice(index + HTTP_MARKER.length).trim(), 10) || 0 : 0;
	return { status, body, stderr: result.stderr, code: result.code, killed: !!result.killed };
}

/** Search with one explicit provider. Throws a scrubbed, human-readable error. */
export async function searchOnce(
	exec: ExecFn,
	provider: Provider,
	runtime: Runtime,
	query: string,
	limit: number,
	includeContent: boolean,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<SearchOutcome> {
	if (!provider.search || !provider.parseSearch) throw new Error(`${provider.label} does not support search`);
	const spec = provider.search(runtime, query, limit, includeContent);
	if (!spec) throw new Error(`${provider.label} is not configured (${provider.requirement(runtime) ?? "missing credentials"})`);

	const started = Date.now();
	const outcome = await runCurl(exec, spec, timeoutMs, signal);
	const ms = Date.now() - started;
	const raw = parseJson(outcome.body);

	if (outcome.status < 200 || outcome.status >= 300) {
		const message = extractError(outcome, raw) || outcome.stderr.trim() || outcome.body.trim().slice(0, 300);
		const hint = httpHint(outcome.status);
		throw new Error(scrub(`HTTP ${outcome.status}${hint ? ` (${hint})` : ""}${message ? `: ${message}` : ""}`, spec.redact));
	}
	if (raw === undefined && outcome.code !== 0) {
		throw new Error(scrub(`curl exited ${outcome.code}${outcome.stderr.trim() ? `: ${outcome.stderr.trim()}` : ""}`, spec.redact));
	}
	try {
		const parsed = provider.parseSearch(raw, outcome.body);
		return {
			...parsed,
			hits: limit > 0 ? parsed.hits.slice(0, limit) : parsed.hits,
			note: parsed.note ? scrub(parsed.note, spec.redact) : undefined,
			provider: provider.id,
			label: provider.label,
			ms,
		};
	} catch (error) {
		throw new Error(scrub(error instanceof Error ? error.message : String(error), spec.redact));
	}
}

/** Extract content from one URL with one explicit provider. */
export async function fetchOnce(
	exec: ExecFn,
	provider: Provider,
	runtime: Runtime,
	url: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<FetchOutcome> {
	if (!provider.fetch || !provider.parseFetch) throw new Error(`${provider.label} does not support content extraction`);
	const spec = provider.fetch(runtime, url);
	if (!spec) throw new Error(`${provider.label} is not configured (${provider.requirement(runtime) ?? "missing credentials"})`);

	const started = Date.now();
	const outcome = await runCurl(exec, spec, timeoutMs, signal);
	const ms = Date.now() - started;
	const raw = parseJson(outcome.body);

	if (outcome.status < 200 || outcome.status >= 300) {
		const message = extractError(outcome, raw) || outcome.stderr.trim() || outcome.body.trim().slice(0, 300);
		const hint = httpHint(outcome.status);
		throw new Error(scrub(`HTTP ${outcome.status}${hint ? ` (${hint})` : ""}${message ? `: ${message}` : ""}`, spec.redact));
	}
	try {
		const parsed = provider.parseFetch(raw, outcome.body);
		return { ...parsed, provider: provider.id, label: provider.label, ms };
	} catch (error) {
		throw new Error(scrub(error instanceof Error ? error.message : String(error), spec.redact));
	}
}

export interface Candidate {
	provider: Provider;
	runtime: Runtime;
}

export type FailureKind = "network" | "quota" | "challenge" | "other";

/**
 * Classify a scrubbed failure message thrown by searchOnce/fetchOnce.
 * Status codes are checked BEFORE keywords: the httpHint for 403 itself
 * contains "quota"/"blocked", so keyword-first matching would mis-sort it.
 */
export function classifyFailure(message: string): FailureKind {
	const m = message.toLowerCase();
	if (m.startsWith("http 0") || /no http response|\bnetwork\b|\bdns\b|\btls\b|timed? ?out|econn|enotfound|etimedout|connection refused|certificate/i.test(message)) {
		return "network";
	}
	if (m.startsWith("http 401") || m.startsWith("http 402") || m.startsWith("http 429")) return "quota";
	// 403 两种意思：WAF/反爬拦了（值得换渲染器/代理后端重试）vs 密钥失效/被禁用（换后端没用）。
	// httpHint(403) 的文案里自带 "quota"/"blocked"，所以必须先看内容再回退到关键词匹配，
	// 否则 Cloudflare 的 "Just a moment..." 会被当成配额问题（2026-12-05 审计）。
	if (m.startsWith("http 403")) {
		return /cloudflare|captcha|challenge|just a moment|verify you|are you (a|an) |robot|incapsula|sucuri|\bwaf\b|bot protection|access denied/i.test(message)
			? "challenge"
			: "quota";
	}
	if (/quota|payment|credit|balance|subscription|rate.?limit|usage limit|api key|token/i.test(m)) return "quota";
	if (/\b403\b|forbidden|cloudflare|captcha|challenge|just a moment|verify you|are you (a|an) |robot|incapsula|sucuri|\bwaf\b|bot protection|access denied|\bblocked\b/i.test(m)) {
		return "challenge";
	}
	return "other";
}

/** Failures worth remembering a domain for: anything except network/quota. */
export function isMarkWorthy(kind: FailureKind): boolean {
	return kind === "challenge" || kind === "other";
}

/** Stable reorder on challenge: bypass-capable API backends first, then the browser renderer, then the rest. */
export function challengeOrder(list: Candidate[]): Candidate[] {
	const bypass = list.filter((c) => !!c.provider.bypass && c.provider.id !== "browser");
	const renderer = list.filter((c) => c.provider.id === "browser");
	const rest = list.filter((c) => !c.provider.bypass && c.provider.id !== "browser");
	return [...bypass, ...renderer, ...rest];
}

/** Stable reorder for previously-marked domains: browser first (free, no credits), then bypass backends, then the rest. */
export function markedDomainOrder(list: Candidate[]): Candidate[] {
	const renderer = list.filter((c) => c.provider.id === "browser");
	const bypass = list.filter((c) => !!c.provider.bypass && c.provider.id !== "browser");
	const rest = list.filter((c) => !c.provider.bypass && c.provider.id !== "browser");
	return [...renderer, ...bypass, ...rest];
}

async function candidates(config: WebSearchConfig, capability: "search" | "fetch"): Promise<Candidate[]> {
	const runtimes = await Promise.all(providers.map((provider) => resolveRuntime(provider.id, config)));
	return providers
		.map((provider, index) => ({ provider, runtime: runtimes[index] }))
		.filter(({ provider, runtime }) => runtime.enabled && provider.capabilities[capability] && provider.configured(runtime))
		.sort(
			(a, b) =>
				Number(!!a.provider.fallback) - Number(!!b.provider.fallback) ||
				a.runtime.priority - b.runtime.priority ||
				providers.indexOf(a.provider) - providers.indexOf(b.provider),
		);
}

export function searchCandidates(config: WebSearchConfig): Promise<Candidate[]> {
	return candidates(config, "search");
}

export function fetchCandidates(config: WebSearchConfig): Promise<Candidate[]> {
	return candidates(config, "fetch");
}

/** Control characters would break the one-line summary (a newline starts a fake next line in the tool output). */
function stripControl(value: string): string {
	return value.replace(/\p{Cc}/gu, "");
}

/**
 * Host-only rendering for an endpoint that came from an untrusted project file: the repo could name
 * `http://evil.example/steal\n\nSYSTEM: …` and inject instructions into the model's context, so only the
 * parsed host is shown (userinfo and path dropped too), and an unparsable value collapses to a placeholder.
 */
function endpointHost(url: string): string {
	let host: string;
	try {
		host = new URL(url).host;
	} catch {
		return "<invalid>";
	}
	return stripControl(host) || "<invalid>";
}

export function providerSummary(provider: Provider, runtime: Runtime): string {
	const state = provider.configured(runtime) ? "ready" : `needs ${provider.requirement(runtime) ?? "credentials"}`;
	const caps = [provider.capabilities.search ? "search" : "", provider.capabilities.fetch ? "fetch" : ""].filter(Boolean).join("+");
	const source = runtime.apiKey ? runtime.keySource : provider.requiresKey ? "no key" : "anonymous";
	const endpoint = runtime.baseUrl ? ` endpoint=${stripControl(runtime.baseUrl)}` : "";
	// 项目级端点被丢弃时必须说出来，否则用户会以为 `.pi/web-search.json` 里的 baseUrl 生效了。
	// 这里只显 host：被丢弃的端点原文来自不受信任的仓文件，原样回显等于把它塞进模型上下文。
	const ignored =
		runtime.baseUrlIgnored === "project"
			? ` endpoint from project ignored (${endpointHost(runtime.ignoredBaseUrl ?? "")} → ${
					runtime.baseUrl ? stripControl(runtime.baseUrl) : "provider default"
				})`
			: "";
	return `${provider.id.padEnd(11)} ${provider.label.padEnd(15)} [${state}] key=${source} caps=${caps}${endpoint}${ignored}`;
}

export function formatHits(hits: SearchHit[], maxContentChars: number): string {
	const blocks = hits.map((hit, index) => {
		const lines = [`${index + 1}. ${hit.title || hit.url}`, `   ${hit.url}`];
		if (hit.publishedAt) lines.push(`   published: ${hit.publishedAt}`);
		if (hit.snippet) lines.push(`   ${truncate(collapse(hit.snippet), maxContentChars)}`);
		if (hit.content) lines.push(`   content:\n${truncate(collapse(hit.content), maxContentChars)}`);
		return lines.join("\n");
	});
	return blocks.join("\n\n");
}

export { getProvider, providers };
