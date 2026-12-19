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
import type { Runtime } from "../config.ts";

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

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

export function str(value: unknown): string {
	return typeof value === "string" ? value : value == null ? "" : String(value);
}

export function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function joinHighlights(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	const parts = asArray(value).map((v) => str(v)).filter(Boolean);
	return parts.length ? parts.join(" … ") : undefined;
}

export function curlPost(url: string, headers: string[], body: unknown, redact: string[]): CurlSpec {
	return {
		args: ["-X", "POST", url, "-H", "Content-Type: application/json", ...headers.flatMap((h) => ["-H", h]), "--data-raw", JSON.stringify(body)],
		redact,
	};
}

export function curlJsonError(raw: unknown, fallback: string): string {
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
export function collectResults(value: unknown): SearchHit[] {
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
