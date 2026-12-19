import { asRecord, collectResults, curlJsonError, curlPost, str, type Provider } from "./shared.ts";

export const firecrawl: Provider = {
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
