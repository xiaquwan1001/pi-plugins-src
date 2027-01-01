/** Local, explicit Firefox operations. Public search/fetch belong to pi-web-access. */
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const helper = fileURLToPath(new URL("../bin/browserfetch.mjs", import.meta.url));
const maxChars = 12_000;

export default function (pi: ExtensionAPI) {
	async function render(args: string[], signal?: AbortSignal) {
		signal?.throwIfAborted();
		const result = await pi.exec(process.execPath, [helper, ...args], {
			signal, timeout: 35_000, maxBuffer: 4 * 1024 * 1024,
		});
		signal?.throwIfAborted();
		if (result.truncated || result.killed) throw new Error("Firefox exceeded time or output budget");
		let page;
		try {
			page = JSON.parse(result.stdout);
		} catch {
			throw new Error("Firefox helper returned no complete response");
		}
		if (result.code !== 0 || page.error) throw new Error(page.error || "Firefox helper failed");
		return page;
	}

	function reply(text: string) {
		const truncated = text.length > maxChars;
		const suffix = "\n… [truncated]";
		const body = truncated ? text.slice(0, maxChars - suffix.length) + suffix : text;
		return { content: [{ type: "text" as const, text: body }], details: { truncated } };
	}

	pi.registerTool({
		name: "firefox_search",
		label: "Firefox search",
		executionMode: "sequential",
		description: "Search public keywords in the dedicated headed Firefox profile (Bing by default). Sends the query to the search engine; never send private URLs or secrets.",
		parameters: Type.Object({
			query: Type.String({ minLength: 1 }),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
		}),
		async execute(_id, { query, limit = 8 }, signal) {
			if (!query.trim() || !Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("Expected a query and limit 1..20");
			const { hits } = await render(["search", query, "--limit", String(limit)], signal);
			if (!Array.isArray(hits)) throw new Error("Invalid Firefox search response");
			return reply(hits.map(({ title, url, snippet }) => [title, url, snippet].filter(Boolean).join("\n")).join("\n\n") || "No results.");
		},
	});

	pi.registerTool({
		name: "firefox_fetch",
		label: "Firefox fetch",
		executionMode: "sequential",
		description: "Read an authorized HTTP(S) page using the dedicated headed Firefox profile. For dynamic or signed-in pages; returns page text to this session. No hosted fallback.",
		parameters: Type.Object({ url: Type.String({ minLength: 1 }) }),
		async execute(_id, { url }, signal) {
			const page = await render(["fetch", url], signal);
			if (!page.content?.trim()) throw new Error("No page text");
			return reply([page.title, page.url, page.content].join("\n"));
		},
	});
}
