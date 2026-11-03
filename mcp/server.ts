#!/usr/bin/env node
/**
 * Web Search MCP server — the pi-web-search core, exposed as a standard
 * Model Context Protocol (stdio) server so any MCP client (goose, Claude
 * Desktop, Cursor, …) gets the same tools as the pi extension.
 *
 * Tools: web_search | web_fetch | web_providers
 *
 * It reuses providers.ts / client.ts / config.ts verbatim (no re-implementation)
 * and only replaces pi's `pi.exec` with a local child_process exec, plus pi's
 * TypeBox parameter schemas with raw JSON Schema.
 *
 * Build (bundles core + MCP SDK into one dependency-free file):
 *   cd mcp && npm install && npm run build
 * Run:
 *   node dist/server.mjs          # speaks JSON-RPC on stdin/stdout
 */
import { spawn } from "node:child_process";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { providers } from "../providers.js";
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
} from "../client.js";
import { GLOBAL_CONFIG_PATH, GLOBAL_ENV_PATH, loadConfig, resolveRuntime } from "../config.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CONTENT_CHARS = 20_000;
const MAX_OUTPUT_CHARS = 40_000;
const PROVIDER_IDS = ["auto", "firecrawl", "brave", "exa", "tavily", "brightdata", "anysearch", "browser"];

/* ---------------------------------------------------------------- exec shim */

const exec: ExecFn = (command, args, options) =>
	new Promise((resolve) => {
		const proc = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let killed = false;
		let timer;
		const kill = () => {
			if (!killed) {
				killed = true;
				proc.kill("SIGTERM");
			}
		};
		if (options?.signal) {
			if (options.signal.aborted) kill();
			else options.signal.addEventListener("abort", kill, { once: true });
		}
		if (options?.timeout) timer = setTimeout(kill, options.timeout);
		proc.stdout.on("data", (d) => (stdout += d));
		proc.stderr.on("data", (d) => (stderr += d));
		proc.on("close", (code) => {
			if (timer) clearTimeout(timer);
			resolve({ stdout, stderr, code: code ?? 0, killed });
		});
		proc.on("error", (error) => {
			if (timer) clearTimeout(timer);
			resolve({ stdout, stderr: `${stderr}${String(error)}`, code: 127, killed });
		});
	});

/** Session-level memory: domains whose extraction failed for non-network/non-quota reasons. */
const markedDomains = new Set<string>();

/* ------------------------------------------------------------------- tools */

const providerEnum = {
	type: "string",
	enum: PROVIDER_IDS,
};

const TOOLS = [
	{
		name: "web_search",
		description:
			"Search the web by keyword across multiple backends (Firecrawl, Brave, Exa, Tavily, Bright Data, AnySearch, local headless Firefox). Returns titles, URLs, snippets and optionally extracted article content. 'auto' tries each configured backend in priority order; on blocked/challenge failures the remaining backends are auto-reordered to try proxy backends (Bright Data/Firecrawl) and the Firefox renderer before plain APIs.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "Search keywords / question. Chinese or English." },
				provider: { ...providerEnum, description: "'auto' (default) tries every configured provider until one succeeds; 'browser' forces the local headless Firefox renderer (no API credits, may not pass Cloudflare)." },
				limit: { type: "integer", minimum: 1, maximum: 25, description: "Max results (default 5, provider caps apply)." },
				includeContent: { type: "boolean", description: "Also return extracted article text for each hit (default true; costs more credits/time)." },
			},
			required: ["query"],
			additionalProperties: false,
		},
	},
	{
		name: "web_fetch",
		description:
			"Fetch a single URL and return its cleaned article content (markdown/text) using Firecrawl, Exa, Tavily, AnySearch or a headless Firefox renderer. Domains whose extraction failed for non-network/non-quota reasons are auto-marked for this session and later fetches try the Firefox renderer first.",
		inputSchema: {
			type: "object",
			properties: {
				url: { type: "string", description: "Absolute http(s) URL of the article to extract." },
				provider: { ...providerEnum, description: "'auto' (default) tries configured providers that support extraction; 'browser' forces the local headless Firefox renderer." },
			},
			required: ["url"],
			additionalProperties: false,
		},
	},
	{
		name: "web_providers",
		description:
			"Inspect the web-search backends and their configuration, or run a live 1-result connectivity test against each configured backend. Use it when web_search/web_fetch fails to diagnose which backend is misconfigured or unreachable.",
		inputSchema: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["list", "test"], description: "'list' shows configuration; 'test' runs a live 1-result search per provider." },
				provider: { type: "string", enum: PROVIDER_IDS.filter((id) => id !== "auto"), description: "Optional provider id to limit 'test' to one backend." },
			},
			required: ["action"],
			additionalProperties: false,
		},
	},
];

/* ----------------------------------------------------------------- handlers */

function text(value: string) {
	return { content: [{ type: "text", text: value }] };
}

function failure(message: string) {
	return { content: [{ type: "text", text: message }], isError: true };
}

function pickCandidates(kind: "search" | "fetch", requested: string, config: ReturnType<typeof loadConfig>) {
	if (requested !== "auto") {
		const provider = getProvider(requested);
		if (!provider) throw new Error(`Unknown provider "${requested}". Known: ${providers.map((p) => p.id).join(", ")}`);
		if (kind === "fetch" && !provider.capabilities.fetch) throw new Error(`${provider.label} does not support content extraction.`);
		return [{ provider, runtime: resolveRuntime(provider.id, config) }];
	}
	const candidates = kind === "search" ? searchCandidates(config) : fetchCandidates(config);
	if (candidates.length === 0) {
		throw new Error(
			kind === "search"
				? `No web-search provider is configured. Add keys to ${GLOBAL_ENV_PATH} (or export FIRECRAWL_API_KEY / BRAVE_API_KEY / EXA_API_KEY / TAVILY_API_KEY; AnySearch works anonymously).`
				: "No provider with extraction support is configured.",
		);
	}
	return candidates;
}

async function runSearch(params: Record<string, unknown>) {
	const config = loadConfig(process.cwd());
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxContentChars = config.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;
	const query = String(params.query ?? "");
	const limit = Math.max(1, Math.min(Math.floor(Number(params.limit ?? 5)), 25));
	const includeContent = params.includeContent !== false;
	const requested = String(params.provider ?? config.defaultProvider ?? "auto").toLowerCase();

	let candidates = pickCandidates("search", requested, config);
	const attempts: Attempt[] = [];
	let idx = 0;
	while (idx < candidates.length) {
		const candidate = candidates[idx];
		try {
			const parsed = await searchOnce(exec, candidate.provider, candidate.runtime, query, limit, includeContent, timeoutMs);
			attempts.push({ provider: parsed.provider, label: parsed.label, ok: true, ms: parsed.ms, hits: parsed.hits.length, note: parsed.note });
			const isLast = idx === candidates.length - 1;
			if (parsed.hits.length === 0 && !isLast) {
				idx++;
				continue;
			}
			const header = `Provider: ${parsed.label} | query: ${JSON.stringify(query)} | ${parsed.hits.length} result(s) | ${parsed.ms}ms`;
			const note = parsed.note ? `\nNote: ${parsed.note}` : "";
			const body = parsed.hits.length ? formatHits(parsed.hits, maxContentChars) : "No results.";
			const failed = attempts.filter((a) => !a.ok);
			const footer = failed.length ? `\n\n(fallback attempts: ${failed.map((a) => `${a.provider}✗ ${a.error}`).join(" | ")})` : "";
			return text(truncate(`${header}${note}\n\n${body}${footer}`, MAX_OUTPUT_CHARS));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			attempts.push({ provider: candidate.provider.id, label: candidate.provider.label, ok: false, ms: 0, error: message });
			idx++;
			if (requested === "auto" && classifyFailure(message) === "challenge") {
				candidates = [...candidates.slice(0, idx), ...challengeOrder(candidates.slice(idx))];
			}
		}
	}
	const report = attempts.map((a) => `- ${a.label}: ${a.ok ? `${a.hits} result(s), ${a.ms}ms` : a.error}`).join("\n");
	return failure(`All providers failed for query ${JSON.stringify(query)}:\n${report}`);
}

async function runFetch(params: Record<string, unknown>) {
	const config = loadConfig(process.cwd());
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxContentChars = config.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;
	const requested = String(params.provider ?? config.defaultProvider ?? "auto").toLowerCase();
	const url = String(params.url ?? "").trim();
	if (!/^https?:\/\//i.test(url)) return failure(`web_fetch expects an absolute http(s) URL, got: ${url}`);

	let candidates = pickCandidates("fetch", requested, config);
	let domain = "";
	try {
		domain = new URL(url).hostname.toLowerCase();
	} catch {
		/* validated above */
	}
	const reordered = requested === "auto" && domain !== "" && markedDomains.has(domain);
	if (reordered) candidates = markedDomainOrder(candidates);

	const attempts: Attempt[] = [];
	const markIfWorthy = () => {
		const failed = attempts.filter((a) => !a.ok);
		if (domain && failed.some((a) => isMarkWorthy(classifyFailure(a.error ?? "")))) markedDomains.add(domain);
	};

	let idx = 0;
	while (idx < candidates.length) {
		const candidate = candidates[idx];
		try {
			const parsed = await fetchOnce(exec, candidate.provider, candidate.runtime, url, timeoutMs);
			const isLast = idx === candidates.length - 1;
			if (!parsed.content.trim() && !isLast) {
				idx++;
				continue;
			}
			attempts.push({ provider: parsed.provider, label: parsed.label, ok: true, ms: parsed.ms });
			if (parsed.provider === "browser") markIfWorthy();
			const note = reordered
				? `\nNote: ${domain} is marked this session (earlier extraction failed for non-network/non-quota reasons); the local Firefox renderer was tried first.`
				: "";
			const meta = `Provider: ${parsed.label} | ${parsed.url || url}${parsed.title ? `\nTitle: ${parsed.title}` : ""}${note}`;
			return text(truncate(`${meta}\n\n${parsed.content}`, maxContentChars));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			attempts.push({ provider: candidate.provider.id, label: candidate.provider.label, ok: false, ms: 0, error: message });
			idx++;
			if (requested === "auto" && classifyFailure(message) === "challenge") {
				candidates = [...candidates.slice(0, idx), ...challengeOrder(candidates.slice(idx))];
			}
		}
	}
	markIfWorthy();
	const report = attempts.map((a) => `- ${a.label}: ${a.ok ? `${a.ms}ms` : a.error}`).join("\n");
	return failure(`All providers failed to fetch ${url}:\n${report}`);
}

async function runProviders(params: Record<string, unknown>) {
	const config = loadConfig(process.cwd());
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const action = String(params.action ?? "list").toLowerCase();

	if (action !== "test") {
		const lines = providers.map((provider) => providerSummary(provider, resolveRuntime(provider.id, config)));
		const defaults = `default provider: ${config.defaultProvider ?? "auto"}\nenv file (recommended): ${GLOBAL_ENV_PATH}\njson config (optional):   ${GLOBAL_CONFIG_PATH}`;
		return text(`Web-search providers:\n${lines.join("\n")}\n\n${defaults}`);
	}

	const only = params.provider ? String(params.provider).toLowerCase() : undefined;
	const targets = only ? providers.filter((p) => p.id === only) : providers;
	if (targets.length === 0) return failure(`Unknown provider "${only}".`);
	const results: string[] = [];
	for (const provider of targets) {
		const runtime = resolveRuntime(provider.id, config);
		if (!provider.configured(runtime)) {
			results.push(`✗ ${provider.id}: not configured — needs ${provider.requirement(runtime) ?? "credentials"}`);
			continue;
		}
		if (!provider.capabilities.search) {
			results.push(`• ${provider.id}: configured (no search capability to test)`);
			continue;
		}
		try {
			const parsed = await searchOnce(exec, provider, runtime, "hello world", 1, false, timeoutMs);
			results.push(`✓ ${provider.id}: OK in ${parsed.ms}ms (${parsed.hits.length} hit${parsed.hits.length === 1 ? "" : "s"})`);
		} catch (error) {
			results.push(`✗ ${provider.id}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return text(`Connectivity test:\n${results.join("\n")}`);
}

/* ------------------------------------------------------------------- server */

const server = new Server(
	{ name: "websearch", version: "0.1.0" },
	{ capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
	const { name, arguments: args = {} } = request.params;
	try {
		if (name === "web_search") return await runSearch(args);
		if (name === "web_fetch") return await runFetch(args);
		if (name === "web_providers") return await runProviders(args);
		return failure(`Unknown tool "${name}". Available: ${TOOLS.map((t) => t.name).join(", ")}`);
	} catch (error) {
		return failure(error instanceof Error ? error.message : String(error));
	}
});

await server.connect(new StdioServerTransport());
console.error(`[websearch-mcp] ready (${providers.length} providers, ${TOOLS.length} tools)`);
