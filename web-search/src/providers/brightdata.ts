import { asArray, asRecord, curlJsonError, curlPost, num, str, type Provider, type SearchHit } from "./shared.ts";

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

export const brightdata: Provider = {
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
