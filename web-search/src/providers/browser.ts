import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { asArray, asRecord, str, type Provider, type SearchHit } from "./shared.ts";

const HELPER_PATH = fileURLToPath(new URL("../../bin/browserfetch.mjs", import.meta.url));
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
export const browser: Provider = {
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
