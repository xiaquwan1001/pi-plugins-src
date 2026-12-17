/**
 * The three tools' parameter schemas, descriptions and behaviour.
 *
 * Shared by the pi extension (index.ts) and the MCP stdio server (mcp-server.mjs), so both
 * expose the same parameters, defaults and error text. The schemas are plain JSON Schema
 * objects (MCP needs JSON on the wire); index.ts wraps them with Type.Unsafe for pi.
 */
import { providers, type SearchHit } from "./providers.ts";
import {
	challengeOrder,
	classifyFailure,
	fetchCandidates,
	fetchOnce,
	formatHits,
	getProvider,
	isMarkWorthy,
	markedDomainOrder,
	providerSummary,
	searchCandidates,
	searchOnce,
	truncate,
	type Attempt,
	type ExecFn,
} from "./client.ts";
import { GLOBAL_CONFIG_PATH, GLOBAL_ENV_PATH, loadConfig, resolveRuntime } from "./config.ts";

export const PROVIDER_IDS = ["auto", "firecrawl", "brave", "exa", "tavily", "brightdata", "anysearch", "browser"] as const;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_TOTAL_MS = 120_000;
export const DEFAULT_MAX_CONTENT_CHARS = 0; // 0 = 不限制（默认）；config.maxContentChars / WEBSEARCH_MAX_CONTENT_CHARS 可设
export const MAX_OUTPUT_CHARS = 0; // 0 = 不限制（默认）；PI_WEBSEARCH_MAX_OUTPUT_CHARS / config.maxOutputChars 可设

/* ------------------------------------------------------------------ schemas */

export const WEB_SEARCH_PARAMETERS = {
	type: "object",
	properties: {
		query: { type: "string", description: "Search keywords / question. Chinese or English." },
		provider: {
			type: "string",
			enum: [...PROVIDER_IDS],
			description:
				"'auto' (default) tries every configured provider in priority order until one succeeds. Use 'browser' to force the local headless Firefox renderer (no API credits; may not pass Cloudflare; set PI_FIREFOX_HEADED=1 env for headed rendering).",
		},
		limit: { type: "number", description: "Max results (default: no client cap; provider caps apply)." },
		includeContent: {
			type: "boolean",
			description: "Also return extracted article text for each hit (default true; costs more credits/time).",
		},
	},
	required: ["query"],
};

export const WEB_FETCH_PARAMETERS = {
	type: "object",
	properties: {
		url: { type: "string", description: "Absolute http(s) URL of the article to extract." },
		provider: {
			type: "string",
			enum: [...PROVIDER_IDS],
			description:
				"'auto' (default) tries configured providers that support extraction. 'browser' forces the local headless Firefox renderer (may not pass Cloudflare).",
		},
	},
	required: ["url"],
};

export const WEB_PROVIDERS_PARAMETERS = {
	type: "object",
	properties: {
		action: { type: "string", enum: ["list", "test"], description: "'list' shows configuration; 'test' runs a 1-result live search per provider." },
		provider: { type: "string", description: "Optional provider id to limit 'test' to one backend." },
	},
	required: ["action"],
};

export const WEB_SEARCH_DESCRIPTION =
	"Search the web for articles by keyword across multiple backends (Firecrawl, Brave, Exa, Tavily, Bright Data, AnySearch, Firefox). Returns titles, URLs, snippets and optionally extracted article content. On blocked/challenge failures the remaining backends are auto-reordered to try proxy backends (Bright Data/Firecrawl, which can bypass WAFs) and the headless Firefox renderer before plain APIs. Credentials come from env vars or <agent dir>/web-search.json.";

export const WEB_FETCH_DESCRIPTION =
	"Fetch a single URL and return its cleaned article content (markdown/text) using Firecrawl, Exa, Tavily, AnySearch or a headless Firefox renderer. If extraction for a domain fails for non-network/non-quota reasons, it is auto-marked for this session and later fetches try the Firefox renderer first. Headless Firefox may still fail Cloudflare-class challenges — proxy backends (Firecrawl/Bright Data) can bypass some WAFs.";

export const WEB_PROVIDERS_DESCRIPTION =
	"Inspect the web-search providers and their configuration, or run a live connectivity test against each configured backend.";

/* -------------------------------------------------------------------- types */

export interface WebSearchParams {
	query: string;
	provider?: string;
	limit?: number;
	includeContent?: boolean;
}

export interface WebFetchParams {
	url: string;
	provider?: string;
}

export interface WebProvidersParams {
	action: "list" | "test";
	provider?: string;
}

/** What a tool needs from its host: the extension (pi.exec) or the MCP server (child_process). */
export interface ToolSession {
	exec: ExecFn;
	cwd: string;
	signal?: AbortSignal;
	onProgress?: (text: string) => void;
	/** Domains whose extraction failed for non-network/non-quota reasons in this session (web_fetch Plan C). */
	markedDomains: Set<string>;
}

export interface ToolOutcome<D = Record<string, unknown>> {
	text: string;
	details: D;
}

export interface WebSearchDetails {
	provider: string;
	query: string;
	results: SearchHit[];
	attempts: Attempt[];
}

export interface WebFetchDetails {
	provider: string;
	url: string;
	title: string;
	attempts: Attempt[];
}

export interface WebProvidersDetails {
	providers?: Array<{ id: string; configured: boolean; endpointIgnored?: "project" }>;
	tested?: string[];
	results?: string[];
}

/* ------------------------------------------------------------------- tools */

export async function runWebSearch(session: ToolSession, params: WebSearchParams): Promise<ToolOutcome<WebSearchDetails>> {
	const { exec, cwd, signal, onProgress } = session;
	const config = loadConfig(cwd);
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxContentChars = config.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;
	const outCap = Number(process.env.PI_WEBSEARCH_MAX_OUTPUT_CHARS ?? config.maxOutputChars ?? MAX_OUTPUT_CHARS);
	const maxOutputChars = Number.isFinite(outCap) && outCap > 0 ? Math.floor(outCap) : 0;
	const limit = params.limit === undefined || params.limit === null ? 0 : Math.max(1, Math.floor(params.limit));
	const includeContent = params.includeContent !== false;
	const requested = (params.provider ?? config.defaultProvider ?? "auto").toLowerCase();

	let candidates;
	if (requested !== "auto") {
		const provider = getProvider(requested);
		if (!provider) throw new Error(`Unknown provider "${requested}". Known: ${providers.map((p) => p.id).join(", ")}`);
		candidates = [{ provider, runtime: await resolveRuntime(provider.id, config) }];
	} else {
		candidates = await searchCandidates(config);
	}
	if (candidates.length === 0) {
		throw new Error(
			`No web-search provider is configured. Add keys to ${GLOBAL_ENV_PATH} (or export ` +
				`FIRECRAWL_API_KEY / BRAVE_API_KEY / EXA_API_KEY / TAVILY_API_KEY / BRIGHTDATA_API_KEY; AnySearch works anonymously). Run /websearch help.`,
		);
	}

	const attempts: Attempt[] = [];
	// 总预算：一次 web_search 最多试 7 个候选，每个都给满 timeoutMs 就是 ~7×65s。没有 signal 的
	// MCP 客户端按 Esc 救不了，所以跨候选要有同一个 deadline；到点就把已有的 attempts 报出来。
	const budgetMs = config.maxTotalMs ?? DEFAULT_MAX_TOTAL_MS;
	const deadline = Date.now() + budgetMs;
	let idx = 0;
	while (idx < candidates.length) {
		const candidate = candidates[idx];
		if (signal?.aborted) throw new Error("Cancelled");
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		onProgress?.(`Searching with ${candidate.provider.label}…`);
		try {
			const parsed = await searchOnce(
				exec,
				candidate.provider,
				candidate.runtime,
				params.query,
				limit,
				includeContent,
				Math.min(timeoutMs, remaining),
				signal,
			);
			attempts.push({ provider: parsed.provider, label: parsed.label, ok: true, ms: parsed.ms, hits: parsed.hits.length, note: parsed.note });
			const isLast = idx === candidates.length - 1;
			if (parsed.hits.length === 0 && !isLast) {
				idx++;
				continue;
			}
			const header = `Provider: ${parsed.label} | query: ${JSON.stringify(params.query)} | ${parsed.hits.length} result(s) | ${parsed.ms}ms`;
			const note = parsed.note ? `\nNote: ${parsed.note}` : "";
			const body = parsed.hits.length ? formatHits(parsed.hits, maxContentChars) : "No results.";
			const failed = attempts.filter((a) => !a.ok);
			const footer = failed.length ? `\n\n(fallback attempts: ${failed.map((a) => `${a.provider}✗ ${a.error}`).join(" | ")})` : "";
			return {
				text: truncate(`${header}${note}\n\n${body}${footer}`, maxOutputChars),
				details: { provider: parsed.provider, query: params.query, results: parsed.hits, attempts },
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			attempts.push({ provider: candidate.provider.id, label: candidate.provider.label, ok: false, ms: 0, error: message });
			idx++;
			// Plan B: a challenge/blocked failure means the remaining plain APIs will
			// mostly burn time too — reorder so bypass-capable backends (proxy
			// networks) and the renderer are tried next, before plain APIs.
			if (requested === "auto" && classifyFailure(message) === "challenge") {
				candidates = [...candidates.slice(0, idx), ...challengeOrder(candidates.slice(idx))];
			}
		}
	}

	const report = attempts.map((a) => `- ${a.label}: ${a.ok ? `${a.hits} result(s), ${a.ms}ms` : a.error}`).join("\n");
	const exhausted = Date.now() >= deadline ? ` (total budget ${budgetMs}ms exhausted)` : "";
	throw new Error(`All providers failed for query ${JSON.stringify(params.query)}${exhausted}:\n${report || "(no attempt started)"}`);
}

export async function runWebFetch(session: ToolSession, params: WebFetchParams): Promise<ToolOutcome<WebFetchDetails>> {
	const { exec, cwd, signal, onProgress, markedDomains } = session;
	const config = loadConfig(cwd);
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxContentChars = config.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;
	const requested = (params.provider ?? config.defaultProvider ?? "auto").toLowerCase();
	const url = params.url.trim();
	if (!/^https?:\/\//i.test(url)) throw new Error(`web_fetch expects an absolute http(s) URL, got: ${url}`);

	let candidates;
	if (requested !== "auto") {
		const provider = getProvider(requested);
		if (!provider) throw new Error(`Unknown provider "${requested}".`);
		if (!provider.capabilities.fetch) throw new Error(`${provider.label} does not support content extraction.`);
		candidates = [{ provider, runtime: await resolveRuntime(provider.id, config) }];
	} else {
		candidates = await fetchCandidates(config);
	}
	if (candidates.length === 0) throw new Error("No provider with extraction support is configured. Run /websearch help.");

	let domain = "";
	try {
		domain = new URL(url).hostname.toLowerCase();
	} catch {
		/* unreachable: url already validated above */
	}
	const reordered = requested === "auto" && domain !== "" && markedDomains.has(domain);
	if (reordered) candidates = markedDomainOrder(candidates);

	const attempts: Attempt[] = [];
	const markIfWorthy = (): void => {
		const failed = attempts.filter((a) => !a.ok);
		if (domain && failed.some((a) => isMarkWorthy(classifyFailure(a.error ?? "")))) markedDomains.add(domain);
	};

	let idx = 0;
	while (idx < candidates.length) {
		const candidate = candidates[idx];
		if (signal?.aborted) throw new Error("Cancelled");
		onProgress?.(`Fetching with ${candidate.provider.label}…`);
		try {
			const parsed = await fetchOnce(exec, candidate.provider, candidate.runtime, url, timeoutMs, signal);
			const isLast = idx === candidates.length - 1;
			if (!parsed.content.trim() && !isLast) {
				idx++;
				continue;
			}
			attempts.push({ provider: parsed.provider, label: parsed.label, ok: true, ms: parsed.ms });
			// Learning case: the renderer rescued a domain the APIs could not — mark it.
			if (parsed.provider === "browser") markIfWorthy();
			const note = reordered ? `\nNote: ${domain} is marked this session (earlier extraction failed for non-network/non-quota reasons); the local Firefox renderer was tried first.` : "";
			const meta = `Provider: ${parsed.label} | ${parsed.url || url}${parsed.title ? `\nTitle: ${parsed.title}` : ""}${note}`;
			return {
				text: truncate(`${meta}\n\n${parsed.content}`, maxContentChars),
				details: { provider: parsed.provider, url, title: parsed.title, attempts },
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			attempts.push({ provider: candidate.provider.id, label: candidate.provider.label, ok: false, ms: 0, error: message });
			idx++;
			// Plan B: same challenge fast-jump as web_search.
			if (requested === "auto" && classifyFailure(message) === "challenge") {
				candidates = [...candidates.slice(0, idx), ...challengeOrder(candidates.slice(idx))];
			}
		}
	}
	// Plan C: everything failed — remember the domain when the failures were
	// not plain network/quota problems (those resolve on their own; WAF
	// hostility does not).
	markIfWorthy();
	const report = attempts.map((a) => `- ${a.label}: ${a.ok ? `${a.ms}ms` : a.error}`).join("\n");
	throw new Error(`All providers failed to fetch ${url}:\n${report}`);
}

export async function runWebProviders(session: ToolSession, params: WebProvidersParams): Promise<ToolOutcome<WebProvidersDetails>> {
	const { exec, cwd, signal, onProgress } = session;
	// schema 里的 enum 只是 advertise（服务端不校验）：`action: "bogus"` 会静默跑成连通性测试，
	// 真的去打一轮付费 API。错误的 action 必须在动手之前就报出来。
	if (params.action !== "list" && params.action !== "test") throw new Error('web_providers action must be "list" or "test"');
	const config = loadConfig(cwd);
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	if (params.action === "list") {
		// 一次并发算好：keyring 查寻是异步的，但每多调一次 resolveRuntime 就多一遍查寻。
		const runtimes = await Promise.all(providers.map((provider) => resolveRuntime(provider.id, config)));
		const lines = providers.map((provider, index) => providerSummary(provider, runtimes[index]));
		// `Provider.docs` 的唯一消费者：每个后端一行文档 URL，省得去翻 README。
		const docs = providers.map((provider) => `${provider.id}: ${provider.docs}`).join("\n");
		const defaults = `default provider: ${config.defaultProvider ?? "auto"}\nenv file (recommended): ${GLOBAL_ENV_PATH}\njson config (optional):   ${GLOBAL_CONFIG_PATH}`;
		return {
			text: `Web-search providers:\n${lines.join("\n")}\n\ndocs:\n${docs}\n\n${defaults}`,
			details: {
				providers: providers.map((provider, index) => ({
					id: provider.id,
					configured: provider.configured(runtimes[index]),
					endpointIgnored: runtimes[index].baseUrlIgnored,
				})),
			},
		};
	}

	const targets = params.provider ? providers.filter((p) => p.id === params.provider!.toLowerCase()) : providers;
	if (targets.length === 0) throw new Error(`Unknown provider "${params.provider}".`);
	const results: string[] = [];
	for (const provider of targets) {
		if (signal?.aborted) throw new Error("Cancelled");
		const runtime = await resolveRuntime(provider.id, config);
		if (!provider.configured(runtime)) {
			results.push(`✗ ${provider.id}: not configured — needs ${provider.requirement(runtime) ?? "credentials"}`);
			continue;
		}
		if (!provider.capabilities.search) {
			results.push(`• ${provider.id}: configured (no search capability to test)`);
			continue;
		}
		onProgress?.(`Testing ${provider.label}…`);
		try {
			const parsed = await searchOnce(exec, provider, runtime, "hello world", 1, false, timeoutMs, signal);
			results.push(`✓ ${provider.id}: OK in ${parsed.ms}ms (${parsed.hits.length} hit${parsed.hits.length === 1 ? "" : "s"})`);
		} catch (error) {
			results.push(`✗ ${provider.id}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { text: `Connectivity test:\n${results.join("\n")}`, details: { tested: targets.map((p) => p.id), results } };
}
