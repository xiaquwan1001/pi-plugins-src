/**
 * Web Search — a thin, multi-provider web search / content extraction extension.
 *
 * Tools exposed to the LLM:
 *   web_search     keyword search across Firecrawl / Brave / Exa / Tavily / Bright Data / AnySearch
 *   web_fetch      fetch + clean the article content of a URL
 *   web_providers  list configured providers and test connectivity
 *
 * Command:
 *   /websearch [status|test [provider]|key <provider> <key>|zone <provider> <zone>|default <provider>|help]
 *
 * Providers are called through `curl` (see providers.ts) with an explicit
 * backend + API key, exactly as each vendor documents it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { providers, type SearchHit } from "./providers.js";
import {
	formatHits,
	fetchCandidates,
	fetchOnce,
	getProvider,
	providerSummary,
	searchCandidates,
	searchOnce,
	truncate,
	type Attempt,
	type ExecFn,
} from "./client.js";
import {
	GLOBAL_CONFIG_PATH,
	GLOBAL_ENV_PATH,
	loadConfig,
	resolveRuntime,
	saveCredential,
	setDefaultProvider,
} from "./config.js";

const PROVIDER_IDS = ["auto", "firecrawl", "brave", "exa", "tavily", "brightdata", "anysearch", "browser"] as const;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CONTENT_CHARS = 20_000;
const MAX_OUTPUT_CHARS = 40_000;

const WebSearchParams = Type.Object({
	query: Type.String({ description: "Search keywords / question. Chinese or English." }),
	provider: Type.Optional(
		StringEnum(PROVIDER_IDS, {
			description: "'auto' (default) tries every configured provider in priority order until one succeeds.",
		}),
	),
	limit: Type.Optional(Type.Number({ description: "Max results (default 5, provider caps apply)." })),
	includeContent: Type.Optional(
		Type.Boolean({ description: "Also return extracted article text for each hit (default true; costs more credits/time)." }),
	),
});

const WebFetchParams = Type.Object({
	url: Type.String({ description: "Absolute http(s) URL of the article to extract." }),
	provider: Type.Optional(
		StringEnum(PROVIDER_IDS, { description: "'auto' (default) tries configured providers that support extraction." }),
	),
});

const WebProvidersParams = Type.Object({
	action: StringEnum(["list", "test"] as const, {
		description: "'list' shows configuration; 'test' runs a 1-result live search per provider.",
	}),
	provider: Type.Optional(Type.String({ description: "Optional provider id to limit 'test' to one backend." })),
});

export default function (pi: ExtensionAPI) {
	const exec: ExecFn = (command, args, options) => pi.exec(command, args, options);

	/* ------------------------------------------------------------- web_search */
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web for articles by keyword across multiple backends (Firecrawl, Brave, Exa, Tavily, Bright Data, AnySearch, Firefox). Returns titles, URLs, snippets and optionally extracted article content. Credentials come from env vars or ~/.pi/agent/web-search.json.",
		promptSnippet: "Keyword web search across configured providers (Firecrawl/Brave/Exa/Tavily/Bright Data/AnySearch)",
		promptGuidelines: [
			"Use web_search when the user asks to search the internet or find articles/links on a topic.",
			"Use web_providers with action='list' or action='test' when web_search fails, to diagnose which backend is misconfigured or unreachable.",
			"Use web_fetch to read the full content of a specific URL returned by web_search.",
		],
		parameters: WebSearchParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const config = loadConfig(ctx.cwd);
			const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
			const maxContentChars = config.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;
			const limit = Math.max(1, Math.min(Math.floor(params.limit ?? 5), 25));
			const includeContent = params.includeContent !== false;
			const requested = (params.provider ?? config.defaultProvider ?? "auto").toLowerCase();

			let candidates;
			if (requested !== "auto") {
				const provider = getProvider(requested);
				if (!provider) throw new Error(`Unknown provider "${requested}". Known: ${providers.map((p) => p.id).join(", ")}`);
				candidates = [{ provider, runtime: resolveRuntime(provider.id, config) }];
			} else {
				candidates = searchCandidates(config);
			}
			if (candidates.length === 0) {
				throw new Error(
					`No web-search provider is configured. Add keys to ${GLOBAL_ENV_PATH} (or export ` +
						`FIRECRAWL_API_KEY / BRAVE_API_KEY / EXA_API_KEY / TAVILY_API_KEY / BRIGHTDATA_API_KEY; AnySearch works anonymously). Run /websearch help.`,
				);
			}

			const attempts: Attempt[] = [];
			for (const candidate of candidates) {
				if (signal?.aborted) throw new Error("Cancelled");
				onUpdate?.({ content: [{ type: "text", text: `Searching with ${candidate.provider.label}…` }], details: {} });
				try {
					const parsed = await searchOnce(exec, candidate.provider, candidate.runtime, params.query, limit, includeContent, timeoutMs, signal);
					attempts.push({ provider: parsed.provider, label: parsed.label, ok: true, ms: parsed.ms, hits: parsed.hits.length, note: parsed.note });
					const isLast = candidate === candidates[candidates.length - 1];
					if (parsed.hits.length === 0 && !isLast) continue;
					const header = `Provider: ${parsed.label} | query: ${JSON.stringify(params.query)} | ${parsed.hits.length} result(s) | ${parsed.ms}ms`;
					const note = parsed.note ? `\nNote: ${parsed.note}` : "";
					const body = parsed.hits.length ? formatHits(parsed.hits, maxContentChars) : "No results.";
					const failed = attempts.filter((a) => !a.ok);
					const footer = failed.length ? `\n\n(fallback attempts: ${failed.map((a) => `${a.provider}✗ ${a.error}`).join(" | ")})` : "";
					return {
						content: [{ type: "text", text: truncate(`${header}${note}\n\n${body}${footer}`, MAX_OUTPUT_CHARS) }],
						details: { provider: parsed.provider, query: params.query, results: parsed.hits, attempts },
					};
				} catch (error) {
					attempts.push({ provider: candidate.provider.id, label: candidate.provider.label, ok: false, ms: 0, error: error instanceof Error ? error.message : String(error) });
				}
			}

			const report = attempts.map((a) => `- ${a.label}: ${a.ok ? `${a.hits} result(s), ${a.ms}ms` : a.error}`).join("\n");
			throw new Error(`All providers failed for query ${JSON.stringify(params.query)}:\n${report}`);
		},
	});

	/* -------------------------------------------------------------- web_fetch */
	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description: "Fetch a single URL and return its cleaned article content (markdown/text) using Firecrawl, Exa, Tavily, AnySearch or a headless Firefox renderer.",
		promptSnippet: "Fetch and clean the main content of a URL (Firecrawl/Exa/Tavily/AnySearch, Firefox fallback)",
		parameters: WebFetchParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const config = loadConfig(ctx.cwd);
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
				candidates = [{ provider, runtime: resolveRuntime(provider.id, config) }];
			} else {
				candidates = fetchCandidates(config);
			}
			if (candidates.length === 0) throw new Error("No provider with extraction support is configured. Run /websearch help.");

			const attempts: Attempt[] = [];
			for (const candidate of candidates) {
				if (signal?.aborted) throw new Error("Cancelled");
				onUpdate?.({ content: [{ type: "text", text: `Fetching with ${candidate.provider.label}…` }], details: {} });
				try {
					const parsed = await fetchOnce(exec, candidate.provider, candidate.runtime, url, timeoutMs, signal);
					const isLast = candidate === candidates[candidates.length - 1];
					if (!parsed.content.trim() && !isLast) continue;
					attempts.push({ provider: parsed.provider, label: parsed.label, ok: true, ms: parsed.ms });
					const meta = `Provider: ${parsed.label} | ${parsed.url || url}${parsed.title ? `\nTitle: ${parsed.title}` : ""}`;
					return {
						content: [{ type: "text", text: truncate(`${meta}\n\n${parsed.content}`, maxContentChars) }],
						details: { provider: parsed.provider, url, title: parsed.title, attempts },
					};
				} catch (error) {
					attempts.push({ provider: candidate.provider.id, label: candidate.provider.label, ok: false, ms: 0, error: error instanceof Error ? error.message : String(error) });
				}
			}
			const report = attempts.map((a) => `- ${a.label}: ${a.ok ? `${a.ms}ms` : a.error}`).join("\n");
			throw new Error(`All providers failed to fetch ${url}:\n${report}`);
		},
	});

	/* ---------------------------------------------------------- web_providers */
	pi.registerTool({
		name: "web_providers",
		label: "Web Providers",
		description: "Inspect the web-search providers and their configuration, or run a live connectivity test against each configured backend.",
		promptSnippet: "List/test configured web-search backends (keys, connectivity, error diagnosis)",
		parameters: WebProvidersParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const config = loadConfig(ctx.cwd);
			const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

			if (params.action === "list") {
				const lines = providers.map((provider) => providerSummary(provider, resolveRuntime(provider.id, config)));
				const defaults = `default provider: ${config.defaultProvider ?? "auto"}\nenv file (recommended): ${GLOBAL_ENV_PATH}\njson config (optional):   ${GLOBAL_CONFIG_PATH}`;
				return {
					content: [{ type: "text", text: `Web-search providers:\n${lines.join("\n")}\n\n${defaults}` }],
					details: { providers: providers.map((p) => ({ id: p.id, configured: p.configured(resolveRuntime(p.id, config)) })) },
				};
			}

			const targets = params.provider ? providers.filter((p) => p.id === params.provider!.toLowerCase()) : providers;
			if (targets.length === 0) throw new Error(`Unknown provider "${params.provider}".`);
			const results: string[] = [];
			for (const provider of targets) {
				if (signal?.aborted) throw new Error("Cancelled");
				const runtime = resolveRuntime(provider.id, config);
				if (!provider.configured(runtime)) {
					results.push(`✗ ${provider.id}: not configured — needs ${provider.requirement(runtime) ?? "credentials"}`);
					continue;
				}
				if (!provider.capabilities.search) {
					results.push(`• ${provider.id}: configured (no search capability to test)`);
					continue;
				}
				onUpdate?.({ content: [{ type: "text", text: `Testing ${provider.label}…` }], details: {} });
				try {
					const parsed = await searchOnce(exec, provider, runtime, "hello world", 1, false, timeoutMs, signal);
					results.push(`✓ ${provider.id}: OK in ${parsed.ms}ms (${parsed.hits.length} hit${parsed.hits.length === 1 ? "" : "s"})`);
				} catch (error) {
					results.push(`✗ ${provider.id}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			return { content: [{ type: "text", text: `Connectivity test:\n${results.join("\n")}` }], details: { tested: targets.map((p) => p.id), results } };
		},
	});

	/* ------------------------------------------------------------- /websearch */
	pi.registerCommand("websearch", {
		description: "Manage web-search providers (status, test, key, zone, default)",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const action = (parts[0] ?? "status").toLowerCase();
			const config = loadConfig(ctx.cwd);

			if (action === "help") {
				ctx.ui.notify(
					[
						"/websearch status                 — show provider configuration",
						"/websearch test [provider]         — live connectivity test",
						"/websearch key <provider> <key>    — save an API key to .env",
						"/websearch zone <provider> <zone>  — save a Bright Data SERP zone to .env",
						"/websearch default <provider|auto> — set the default backend (WEBSEARCH_DEFAULT_PROVIDER)",
						"",
						`Env file (recommended): ${GLOBAL_ENV_PATH}`,
						`JSON config (optional): ${GLOBAL_CONFIG_PATH}`,
						"Keys: FIRECRAWL_API_KEY, BRAVE_API_KEY, EXA_API_KEY, TAVILY_API_KEY, BRIGHTDATA_API_KEY+BRIGHTDATA_ZONE, ANYSEARCH_API_KEY",
					].join("\n"),
					"info",
				);
				return;
			}

			if (action === "status") {
				const lines = providers.map((provider) => providerSummary(provider, resolveRuntime(provider.id, config)));
				ctx.ui.notify(`Web-search providers:\n${lines.join("\n")}\ndefault: ${config.defaultProvider ?? "auto"}\nenv: ${GLOBAL_ENV_PATH}`, "info");
				return;
			}

			if (action === "key" || action === "zone") {
				const providerId = (parts[1] ?? "").toLowerCase();
				const value = parts.slice(2).join(" ").trim();
				if (!providerId || !getProvider(providerId)) {
					ctx.ui.notify(`Usage: /websearch ${action} <provider> <value>. Providers: ${providers.map((p) => p.id).join(", ")}`, "error");
					return;
				}
				if (!value) {
					ctx.ui.notify(`Usage: /websearch ${action} ${providerId} <value>`, "error");
					return;
				}
				const { path, varName } = saveCredential(providerId, action === "key" ? "key" : "zone", value);
				ctx.ui.notify(`Saved ${varName} for ${providerId} to ${path}`, "info");
				return;
			}

			if (action === "default") {
				const providerId = (parts[1] ?? "").toLowerCase();
				if (providerId !== "auto" && !getProvider(providerId)) {
					ctx.ui.notify(`Usage: /websearch default <provider|auto>. Providers: auto, ${providers.map((p) => p.id).join(", ")}`, "error");
					return;
				}
				const path = setDefaultProvider(providerId);
				ctx.ui.notify(`Default provider set to ${providerId} (WEBSEARCH_DEFAULT_PROVIDER in ${path})`, "info");
				return;
			}

			if (action === "test") {
				const providerId = parts[1]?.toLowerCase();
				const targets = providerId ? providers.filter((p) => p.id === providerId) : providers;
				if (targets.length === 0) {
					ctx.ui.notify(`Unknown provider "${providerId}".`, "error");
					return;
				}
				const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
				const lines: string[] = [];
				for (const provider of targets) {
					const runtime = resolveRuntime(provider.id, config);
					if (!provider.configured(runtime)) {
						lines.push(`✗ ${provider.id}: not configured (${provider.requirement(runtime) ?? "credentials"})`);
						continue;
					}
					if (!provider.capabilities.search) {
						lines.push(`• ${provider.id}: configured (no search to test)`);
						continue;
					}
					try {
						const parsed = await searchOnce(exec, provider, runtime, "hello world", 1, false, timeoutMs, ctx.signal);
						lines.push(`✓ ${provider.id}: OK in ${parsed.ms}ms (${parsed.hits.length} hit)`);
					} catch (error) {
						lines.push(`✗ ${provider.id}: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
				ctx.ui.notify(`Connectivity test:\n${lines.join("\n")}`, "info");
				return;
			}

			ctx.ui.notify(`Unknown action "${action}". Try /websearch help.`, "error");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const config = loadConfig(ctx.cwd);
		const configured = providers.filter((provider) => provider.configured(resolveRuntime(provider.id, config)));
		if (configured.length === 0) {
			ctx.ui.notify("web-search: no provider configured. AnySearch works anonymously; run /websearch help to add keys.", "warning");
		}
	});
}

// Re-export for the standalone CLI / type consumers.
export type { SearchHit };
