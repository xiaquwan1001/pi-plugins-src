/**
 * Provider registry: thin, curl-based adapters for the supported search backends.
 *
 * Each provider knows how to turn a (query | url) + credentials into a concrete
 * `curl` argv, and how to parse the JSON it returns. Everything runs through
 * `pi.exec("curl", args)` (shell:false), so user/LLM input can never be
 * interpreted by a shell.
 *
 * Verified against the official docs (2026-09). Endpoints:
 *   firecrawl  POST https://api.firecrawl.dev/v2/search
 *   brave      GET  https://api.search.brave.com/res/v1/web/search
 *   exa        POST https://api.exa.ai/search
 *   tavily     POST https://api.tavily.com/search
 *   brightdata POST https://api.brightdata.com/request
 *   anysearch  POST https://api.anysearch.com/v1/search
 */
import type { Runtime } from "./config.ts";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface CurlSpec {
	/** curl arguments, WITHOUT the leading "curl" and WITHOUT shared -sS/-w flags. */
	args: string[];
	/** Secret values to redact from logs / error messages. */
	redact: string[];
	/** Executable to run; defaults to "curl". Set for local helper scripts (e.g. the Firefox renderer). */
	command?: string;
}

export interface SearchHit {
	title: string;
	url: string;
	snippet?: string;
	content?: string;
	score?: number;
	publishedAt?: string;
}

export interface ParsedSearch {
	hits: SearchHit[];
	/** Optional provider note (warning field etc). */
	note?: string;
}

export interface ParsedFetch {
	url: string;
	title: string;
	content: string;
}

export interface Provider {
	id: string;
	label: string;
	docs: string;
	capabilities: { search: boolean; fetch: boolean };
	/** Whether the provider refuses to work without an API key. */
	requiresKey: boolean;
	/** Sort after every non-fallback provider regardless of priority. */
	fallback?: boolean;
	/** Runs through the vendor's proxy network — can bypass WAF/bot challenges (Bright Data, Firecrawl). */
	bypass?: boolean;
	configured(runtime: Runtime): boolean;
	/** Short human description of what is missing to be usable. */
	requirement(runtime: Runtime): string | undefined;
	search?(runtime: Runtime, query: string, limit: number, includeContent: boolean): CurlSpec | null;
	parseSearch?(raw: unknown, body: string): ParsedSearch;
	fetch?(runtime: Runtime, url: string): CurlSpec | null;
	parseFetch?(raw: unknown, body: string): ParsedFetch;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
	return typeof value === "string" ? value : value == null ? "" : String(value);
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function joinHighlights(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	const parts = asArray(value).map((v) => str(v)).filter(Boolean);
	return parts.length ? parts.join(" … ") : undefined;
}

function curlPost(url: string, headers: string[], body: unknown, redact: string[]): CurlSpec {
	return {
		args: ["-X", "POST", url, "-H", "Content-Type: application/json", ...headers.flatMap((h) => ["-H", h]), "--data-raw", JSON.stringify(body)],
		redact,
	};
}

function curlJsonError(raw: unknown, fallback: string): string {
	const r = asRecord(raw);
	if (!r) return fallback;
	const detail = asRecord(r.detail);
	const candidates = [r.error, r.message, r.detail, detail?.error, detail?.message, r.description];
	for (const c of candidates) {
		const text = str(c);
		if (text) return text;
	}
	return fallback;
}

/** Recursively collect objects that look like a search result ({url,title}). */
function collectResults(value: unknown): SearchHit[] {
	const out: SearchHit[] = [];
	const seen = new Set<string>();
	const walk = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		const rec = asRecord(node);
		if (!rec) return;
		if (typeof rec.url === "string" && rec.url.startsWith("http")) {
			if (!seen.has(rec.url)) {
				seen.add(rec.url);
				out.push({
					title: str(rec.title) || str(rec.name) || rec.url,
					url: rec.url,
					snippet: str(rec.description) || str(rec.snippet) || undefined,
					content: str(rec.content) || str(rec.markdown) || undefined,
					score: num(rec.score) ?? num(rec.position),
					publishedAt: str(rec.publishedDate) || str(rec.published_date) || undefined,
				});
			}
			return;
		}
		for (const child of Object.values(rec)) walk(child);
	};
	walk(value);
	return out;
}

/* ------------------------------------------------------------------ firecrawl */

const firecrawl: Provider = {
	id: "firecrawl",
	label: "Firecrawl",
	docs: "https://docs.firecrawl.dev/features/search",
	capabilities: { search: true, fetch: true },
	requiresKey: true,
	bypass: true,
	configured: (rt) => !!rt.apiKey,
	requirement: (rt) => (rt.apiKey ? undefined : "FIRECRAWL_API_KEY (or providers.firecrawl.apiKey)"),
	search(rt, query, limit, includeContent) {
		const body: Record<string, unknown> = { query, sources: ["web"] };
		if (limit > 0) body.limit = limit;
		if (includeContent) body.scrapeOptions = { formats: ["markdown"], onlyMainContent: true };
		return curlPost(rt.baseUrl ?? "https://api.firecrawl.dev/v2/search", [`Authorization: Bearer ${rt.apiKey}`], body, [rt.apiKey ?? ""]);
	},
	parseSearch(raw) {
		const r = asRecord(raw);
		if (r?.success === false) throw new Error(curlJsonError(raw, "Firecrawl search failed"));
		const data = asRecord(r?.data);
		const hits = collectResults(data?.web ?? data ?? r?.data);
		const note = str(r?.warning) || undefined;
		return { hits, note };
	},
	fetch(rt, url) {
		const body = { url, formats: ["markdown"], onlyMainContent: true };
		return curlPost(rt.baseUrl ?? "https://api.firecrawl.dev/v2/scrape", [`Authorization: Bearer ${rt.apiKey}`], body, [rt.apiKey ?? ""]);
	},
	parseFetch(raw) {
		const r = asRecord(raw);
		if (r?.success === false) throw new Error(curlJsonError(raw, "Firecrawl scrape failed"));
		const d = asRecord(r?.data) ?? {};
		const meta = asRecord(d.metadata) ?? {};
		return {
			url: str(meta.sourceURL) || str(meta.url) || str(d.url),
			title: str(meta.title),
			content: str(d.markdown) || str(d.content) || str(d.html),
		};
	},
};

/* ---------------------------------------------------------------------- brave */

const brave: Provider = {
	id: "brave",
	label: "Brave Search",
	docs: "https://api-dashboard.search.brave.com/app/documentation/web-search/get-started",
	capabilities: { search: true, fetch: false },
	requiresKey: true,
	configured: (rt) => !!rt.apiKey,
	requirement: (rt) => (rt.apiKey ? undefined : "BRAVE_API_KEY (or providers.brave.apiKey)"),
	search(rt, query, limit) {
		const params = new URLSearchParams({
			q: query,
			count: String(limit > 0 ? Math.min(limit, 20) : 20),
			safesearch: "moderate",
			extra_snippets: "true",
		});
		const url = `${rt.baseUrl ?? "https://api.search.brave.com/res/v1/web/search"}?${params.toString()}`;
		return {
			args: [url, "-H", "Accept: application/json", "-H", `X-Subscription-Token: ${rt.apiKey}`],
			redact: [rt.apiKey ?? ""],
		};
	},
	parseSearch(raw) {
		const r = asRecord(raw);
		const web = asRecord(r?.web);
		const hits = asArray(web?.results).map((item) => {
			const rec = asRecord(item) ?? {};
			const extra = joinHighlights(rec.extra_snippets);
			const description = str(rec.description);
			return {
				title: str(rec.title) || str(rec.url),
				url: str(rec.url),
				snippet: [description, extra].filter(Boolean).join(" — ") || undefined,
				publishedAt: str(rec.age) || str(rec.page_age) || undefined,
			} satisfies SearchHit;
		});
		return { hits: hits.filter((h) => h.url) };
	},
};

/* ------------------------------------------------------------------------ exa */

const exa: Provider = {
	id: "exa",
	label: "Exa",
	docs: "https://docs.exa.ai/reference/search",
	capabilities: { search: true, fetch: true },
	requiresKey: true,
	configured: (rt) => !!rt.apiKey,
	requirement: (rt) => (rt.apiKey ? undefined : "EXA_API_KEY (or providers.exa.apiKey)"),
	search(rt, query, limit, includeContent) {
		const body: Record<string, unknown> = { query, type: "auto", numResults: limit > 0 ? Math.min(limit, 100) : 100 };
		body.contents = includeContent ? { text: { maxCharacters: 5000 }, highlights: true } : { highlights: true };
		return curlPost(rt.baseUrl ?? "https://api.exa.ai/search", [`x-api-key: ${rt.apiKey}`], body, [rt.apiKey ?? ""]);
	},
	parseSearch(raw) {
		const r = asRecord(raw);
		if (r?.error) throw new Error(curlJsonError(raw, "Exa search failed"));
		const hits = asArray(r?.results).map((item) => {
			const rec = asRecord(item) ?? {};
			return {
				title: str(rec.title) || str(rec.url),
				url: str(rec.url),
				snippet: joinHighlights(rec.highlights) || str(rec.summary) || undefined,
				content: str(rec.text) || undefined,
				score: num(rec.score),
				publishedAt: str(rec.publishedDate) || undefined,
			} satisfies SearchHit;
		});
		return { hits: hits.filter((h) => h.url) };
	},
	fetch(rt, url) {
		const body = { urls: [url], text: { maxCharacters: 100000 }, highlights: true };
		return curlPost(rt.baseUrl ?? "https://api.exa.ai/contents", [`x-api-key: ${rt.apiKey}`], body, [rt.apiKey ?? ""]);
	},
	parseFetch(raw) {
		const r = asRecord(raw);
		if (r?.error) throw new Error(curlJsonError(raw, "Exa contents failed"));
		const first = asRecord(asArray(r?.results)[0]) ?? {};
		return {
			url: str(first.url),
			title: str(first.title),
			content: str(first.text) || joinHighlights(first.highlights) || "",
		};
	},
};

/* --------------------------------------------------------------------- tavily */

const tavily: Provider = {
	id: "tavily",
	label: "Tavily",
	docs: "https://docs.tavily.com/documentation/api-reference/endpoint/search",
	capabilities: { search: true, fetch: true },
	requiresKey: true,
	configured: (rt) => !!rt.apiKey,
	requirement: (rt) => (rt.apiKey ? undefined : "TAVILY_API_KEY (or providers.tavily.apiKey)"),
	search(rt, query, limit, includeContent) {
		const body = {
			query,
			topic: "general",
			search_depth: "basic",
			max_results: limit > 0 ? Math.min(limit, 20) : 20,
			include_answer: false,
			include_raw_content: includeContent,
		};
		return curlPost(rt.baseUrl ?? "https://api.tavily.com/search", [`Authorization: Bearer ${rt.apiKey}`], body, [rt.apiKey ?? ""]);
	},
	parseSearch(raw) {
		const r = asRecord(raw);
		if (r?.error) throw new Error(curlJsonError(raw, "Tavily search failed"));
		const hits = asArray(r?.results).map((item) => {
			const rec = asRecord(item) ?? {};
			return {
				title: str(rec.title) || str(rec.url),
				url: str(rec.url),
				snippet: str(rec.content) || undefined,
				content: str(rec.raw_content) || undefined,
				score: num(rec.score),
			} satisfies SearchHit;
		});
		return { hits: hits.filter((h) => h.url) };
	},
	fetch(rt, url) {
		const body = { urls: [url] };
		return curlPost(rt.baseUrl ?? "https://api.tavily.com/extract", [`Authorization: Bearer ${rt.apiKey}`], body, [rt.apiKey ?? ""]);
	},
	parseFetch(raw) {
		const r = asRecord(raw);
		if (r?.error) throw new Error(curlJsonError(raw, "Tavily extract failed"));
		const first = asRecord(asArray(r?.results)[0]) ?? {};
		const content = str(first.raw_content) || str(first.content);
		if (!content) {
			const failed = asRecord(asArray(r?.failed_results)[0]) ?? {};
			throw new Error(str(failed.error) || "Tavily could not extract content from this URL");
		}
		return { url: str(first.url), title: "", content };
	},
};

/** Unwrap the Bright Data `/request` envelope `{status_code, headers, body:"<json>"}`. */
function unwrapBrightData(raw: unknown): unknown {
	const envelope = asRecord(raw);
	if (envelope && typeof envelope.body === "string" && ("status_code" in envelope || "headers" in envelope)) {
		const upstream = Number(envelope.status_code ?? 0);
		if (Number.isFinite(upstream) && upstream >= 400) {
			const headers = asRecord(envelope.headers) ?? {};
			const err = str(headers["x-brd-error"]);
			const warn = str(headers["x-brd-serp-warn"]);
			throw new Error(`upstream HTTP ${upstream}${err ? `: ${err}` : ""}${warn ? ` (${warn})` : ""}`);
		}
		try {
			return JSON.parse(envelope.body);
		} catch {
			return undefined;
		}
	}
	return raw;
}

/* ----------------------------------------------------------------- brightdata */

const brightdata: Provider = {
	id: "brightdata",
	label: "Bright Data SERP",
	docs: "https://docs.brightdata.com/scraping-automation/serp-api/introduction",
	capabilities: { search: true, fetch: false },
	requiresKey: true,
	bypass: true,
	configured: (rt) => !!rt.apiKey && !!rt.zone,
	requirement: (rt) => {
		if (!rt.apiKey) return "BRIGHTDATA_API_KEY (or providers.brightdata.apiKey)";
		if (!rt.zone) return "BRIGHTDATA_ZONE / providers.brightdata.zone (SERP API zone name)";
		return undefined;
	},
	search(rt, query, limit) {
		// NOTE: Google rejects the legacy `num` query parameter from this zone; we
		// fetch the top results and trim to `limit` locally instead.
		const target = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&gl=us`;
		void limit;
		const body = { zone: rt.zone, url: target, format: "json", data_format: "parsed_light" };
		return curlPost(rt.baseUrl ?? "https://api.brightdata.com/request", [`Authorization: Bearer ${rt.apiKey}`], body, [rt.apiKey ?? ""]);
	},
	parseSearch(raw) {
		const payload = unwrapBrightData(raw);
		const r = asRecord(payload);
		if (r?.error) throw new Error(curlJsonError(payload, "Bright Data request failed"));

		const organic = asArray(r?.organic);
		const results = asArray(r?.results).filter((x) => {
			const rec = asRecord(x) ?? {};
			return str(rec.type) === "organic" || str(rec.url).startsWith("http") || str(rec.link).startsWith("http");
		});
		const items = organic.length ? organic : results;
		const hits = items
			.map((item) => {
				const rec = asRecord(item) ?? {};
				const url = str(rec.link) || str(rec.url);
				return {
					title: str(rec.title) || url,
					url,
					snippet: str(rec.description) || str(rec.snippet) || undefined,
					score: num(rec.global_rank) ?? num(rec.position),
				} satisfies SearchHit;
			})
			.filter((hit) => hit.url.startsWith("http"));
		return { hits };
	},
};

/* ------------------------------------------------------------------ anysearch */

const anysearch: Provider = {
	id: "anysearch",
	label: "AnySearch",
	docs: "https://anysearch.com/docs/api-endpoints/v1-search",
	// Anonymous traffic is allowed (rate-limited per IP + daily free quota).
	capabilities: { search: true, fetch: true },
	requiresKey: false,
	configured: () => true,
	requirement: () => undefined,
	search(rt, query, limit, includeContent) {
		const body: Record<string, unknown> = { query, max_results: limit > 0 ? Math.min(limit, 10) : 10 };
		if (includeContent) body.format = "markdown";
		const headers = [`Authorization: Bearer ${rt.apiKey}`].filter(() => !!rt.apiKey);
		return curlPost(rt.baseUrl ?? "https://api.anysearch.com/v1/search", headers, body, [rt.apiKey ?? ""]);
	},
	parseSearch(raw) {
		const r = asRecord(raw);
		if (r && r.code !== undefined && Number(r.code) !== 0) {
			throw new Error(curlJsonError(raw, `AnySearch error (code ${str(r.code)})`));
		}
		const data = asRecord(r?.data);
		const hits = asArray(data?.results).map((item) => {
			const rec = asRecord(item) ?? {};
			return {
				title: str(rec.title) || str(rec.url),
				url: str(rec.url),
				snippet: str(rec.snippet) || undefined,
				content: str(rec.content) || undefined,
			} satisfies SearchHit;
		});
		const meta = asRecord(data?.metadata);
		const note = num(meta?.total_results) !== undefined ? `total_results=${str(meta?.total_results)}` : undefined;
		return { hits: hits.filter((h) => h.url), note };
	},
	fetch(rt, url) {
		const headers = [`Authorization: Bearer ${rt.apiKey}`].filter(() => !!rt.apiKey);
		return curlPost(rt.baseUrl ?? "https://api.anysearch.com/v1/extract", headers, { url }, [rt.apiKey ?? ""]);
	},
	parseFetch(raw, body) {
		const r = asRecord(raw);
		if (r && r.code !== undefined && Number(r.code) !== 0) {
			throw new Error(curlJsonError(raw, "AnySearch extract failed"));
		}
		const d = asRecord(r?.data) ?? {};
		return { url: str(d.url), title: str(d.title), content: str(d.content) || body };
	},
};

/* ------------------------------------------------------------------- browser */

const HELPER_PATH = fileURLToPath(new URL("../bin/browserfetch.mjs", import.meta.url));
const FIREFOX_BIN = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
/** 标记文件：存在即用有头（真实渲染）Firefox，运行中也能切。 */
const FIREFOX_HEADED_MARKER = join(homedir(), "pi-firefox", "headed");

function firefoxHeaded(): boolean {
	const env = process.env.PI_FIREFOX_HEADED;
	if (env === "1") return true;
	if (env === "0") return false;
	return existsSync(FIREFOX_HEADED_MARKER);
}

/**
 * Last-resort renderer: drives Firefox over WebDriver BiDi (no geckodriver, no
 * API key, no Chromium anywhere in the stack). Used when every HTTP API fails —
 * WAF/JS-blocked pages, challenge interstitials, or exhausted quotas. Sorted last.
 * 无头默认；`touch ~/pi-firefox/headed`（或 PI_FIREFOX_HEADED=1）切有头真实渲染，
 * 删掉标记即回无头。PI_FIREFOX_PROFILE=<dir> 复用登录态。
 */
const browser: Provider = {
	id: "browser",
	get label() {
		return firefoxHeaded() ? "Firefox (headed)" : "Firefox (headless)";
	},
	docs: "https://www.w3.org/TR/webdriver-bidi/",
	capabilities: { search: true, fetch: true },
	requiresKey: false,
	fallback: true,
	configured: () => existsSync(HELPER_PATH) && existsSync(FIREFOX_BIN),
	requirement: () => {
		if (!existsSync(HELPER_PATH)) return `helper script ${HELPER_PATH}`;
		if (!existsSync(FIREFOX_BIN)) return `firefox binary ${FIREFOX_BIN} (set PI_FIREFOX_BIN)`;
		return undefined;
	},
	search(rt, query, limit) {
		void rt;
		const args = [HELPER_PATH, "search", query, ...(limit > 0 ? ["--limit", String(limit)] : [])];
		return { command: process.execPath, args, redact: [] };
	},
	parseSearch(raw) {
		const r = asRecord(raw);
		const hits = asArray(r?.hits).map((item) => {
			const rec = asRecord(item) ?? {};
			return {
				title: str(rec.title) || str(rec.url),
				url: str(rec.url),
				snippet: str(rec.snippet) || undefined,
			} satisfies SearchHit;
		});
		return { hits: hits.filter((h) => h.url.startsWith("http")) };
	},
	fetch(rt, url) {
		void rt;
		return { command: process.execPath, args: [HELPER_PATH, "fetch", url], redact: [] };
	},
	parseFetch(raw) {
		const r = asRecord(raw) ?? {};
		return { url: str(r.url), title: str(r.title), content: str(r.content) };
	},
};

export const providers: Provider[] = [firecrawl, brave, exa, tavily, brightdata, anysearch, browser];

export function getProvider(id: string): Provider | undefined {
	return providers.find((p) => p.id === id.toLowerCase());
}
