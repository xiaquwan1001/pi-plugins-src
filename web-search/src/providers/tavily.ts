import { asArray, asRecord, curlJsonError, curlPost, num, str, type Provider, type SearchHit } from "./shared.ts";

export const tavily: Provider = {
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
