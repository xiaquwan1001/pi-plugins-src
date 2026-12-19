import { asArray, asRecord, curlJsonError, curlPost, num, str, type Provider, type SearchHit } from "./shared.ts";

export const anysearch: Provider = {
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
