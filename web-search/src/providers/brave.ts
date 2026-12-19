import { asArray, asRecord, joinHighlights, str, type Provider, type SearchHit } from "./shared.ts";

export const brave: Provider = {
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
