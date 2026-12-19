import { asArray, asRecord, curlJsonError, curlPost, joinHighlights, num, str, type Provider, type SearchHit } from "./shared.ts";

export const exa: Provider = {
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
