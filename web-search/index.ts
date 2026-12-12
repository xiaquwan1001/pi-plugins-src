/**
 * Web Search — a thin, multi-provider web search / content extraction extension.
 *
 * Tools exposed to the LLM (schemas + behaviour live in tools.ts, shared with the MCP server):
 *   web_search     keyword search across Firecrawl / Brave / Exa / Tavily / Bright Data / AnySearch / Firefox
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
import { Type } from "typebox";
import { providers, type SearchHit } from "./providers.ts";
import { getProvider, providerSummary, searchOnce, type ExecFn } from "./client.ts";
import {
	GLOBAL_CONFIG_PATH,
	GLOBAL_ENV_PATH,
	loadConfig,
	resolveRuntime,
	saveCredential,
	setDefaultProvider,
	setKeyringRunner,
	spawnKeyringRunner,
	type KeyringRunner,
} from "./config.ts";
import {
	DEFAULT_TIMEOUT_MS,
	WEB_FETCH_DESCRIPTION,
	WEB_FETCH_PARAMETERS,
	WEB_PROVIDERS_DESCRIPTION,
	WEB_PROVIDERS_PARAMETERS,
	WEB_SEARCH_DESCRIPTION,
	WEB_SEARCH_PARAMETERS,
	runWebFetch,
	runWebProviders,
	runWebSearch,
	type ToolSession,
	type WebFetchParams,
	type WebProvidersParams,
	type WebSearchParams,
} from "./tools.ts";

export default function (pi: ExtensionAPI) {
	const exec: ExecFn = (command, args, options) => pi.exec(command, args, options);

	// Keyring access must not pin the extension's event loop while a locked keyring or a missing
	// `secret-tool` times out, so lookups go through `pi.exec` (async). `secret-tool store` feeds the
	// secret on stdin, which `pi.exec` does not expose, so stores keep using the async spawn runner.
	const keyringRunner: KeyringRunner = async (command, args, options) => {
		if (options?.input !== undefined) return spawnKeyringRunner(command, args, options);
		const result = await pi.exec(command, args, { timeout: options?.timeoutMs });
		return { code: result.code, stdout: result.stdout };
	};
	setKeyringRunner(keyringRunner);

	// Session-level memory (plan C): domains whose extraction failed for
	// non-network/non-quota reasons. Later fetches try the browser renderer first.
	const markedDomains = new Set<string>();

	const session = (ctx: { cwd: string }, signal: AbortSignal | undefined, onProgress?: (text: string) => void): ToolSession => ({
		exec,
		cwd: ctx.cwd,
		signal,
		onProgress,
		markedDomains,
	});

	/* ------------------------------------------------------------- web_search */
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description: WEB_SEARCH_DESCRIPTION,
		promptSnippet: "Keyword web search across configured providers (Firecrawl/Brave/Exa/Tavily/Bright Data/AnySearch/Firefox)",
		promptGuidelines: [
			"Use web_search when the user asks to search the internet or find articles/links on a topic.",
			"Use web_providers with action='list' or action='test' when web_search fails, to diagnose which backend is misconfigured or unreachable.",
			"Use web_fetch to read the full content of a specific URL returned by web_search.",
			"WAF/anti-bot sites: web_fetch auto-marks domains whose extraction failed for non-network/non-quota reasons and retries with the Firefox renderer first next time; pass provider='browser' to force it immediately.",
		],
		parameters: Type.Unsafe(WEB_SEARCH_PARAMETERS),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const outcome = await runWebSearch(
				session(ctx, signal, (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} })),
				// parameters 是 Type.Unsafe(...) ⇒ pi 侧类型只有 unknown；运行时形状由 tools.ts 的 schema 把关。
				params as unknown as WebSearchParams,
			);
			return { content: [{ type: "text", text: outcome.text }], details: outcome.details };
		},
	});

	/* -------------------------------------------------------------- web_fetch */
	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description: WEB_FETCH_DESCRIPTION,
		promptSnippet: "Fetch and clean the main content of a URL (Firecrawl/Exa/Tavily/AnySearch, Firefox fallback)",
		parameters: Type.Unsafe(WEB_FETCH_PARAMETERS),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const outcome = await runWebFetch(
				session(ctx, signal, (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} })),
				// parameters 是 Type.Unsafe(...) ⇒ pi 侧类型只有 unknown；运行时形状由 tools.ts 的 schema 把关。
				params as unknown as WebFetchParams,
			);
			return { content: [{ type: "text", text: outcome.text }], details: outcome.details };
		},
	});

	/* ---------------------------------------------------------- web_providers */
	pi.registerTool({
		name: "web_providers",
		label: "Web Providers",
		description: WEB_PROVIDERS_DESCRIPTION,
		promptSnippet: "List/test configured web-search backends (keys, connectivity, error diagnosis)",
		parameters: Type.Unsafe(WEB_PROVIDERS_PARAMETERS),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const outcome = await runWebProviders(
				session(ctx, signal, (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} })),
				// parameters 是 Type.Unsafe(...) ⇒ pi 侧类型只有 unknown；运行时形状由 tools.ts 的 schema 把关。
				params as unknown as WebProvidersParams,
			);
			return { content: [{ type: "text", text: outcome.text }], details: outcome.details };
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
				const runtimes = await Promise.all(providers.map((provider) => resolveRuntime(provider.id, config)));
				const lines = providers.map((provider, index) => providerSummary(provider, runtimes[index]));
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
				const { path, varName } = await saveCredential(providerId, action === "key" ? "key" : "zone", value);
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
					const runtime = await resolveRuntime(provider.id, config);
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
		const runtimes = await Promise.all(providers.map((provider) => resolveRuntime(provider.id, config)));
		const configured = providers.filter((provider, index) => provider.configured(runtimes[index]));
		if (configured.length === 0) {
			ctx.ui.notify("web-search: no provider configured. AnySearch works anonymously; run /websearch help to add keys.", "warning");
		}
	});
}

// Re-export for the standalone CLI / type consumers.
export type { SearchHit };
