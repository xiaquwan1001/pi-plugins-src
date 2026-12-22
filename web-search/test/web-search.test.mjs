// web-search 的最小行为门禁（2026-12-05 审计：本仓 2140 行、0 测试）。
// 覆盖的是「不联网也能验」的部分：错误分类/排序/解析/格式化，以及用假 curl 跑通一次
// search 与 fetch 的成功/失败路径。真实后端连通性靠 web_providers 工具现场测。
process.env.WEBSEARCH_KEYRING = "0"; // 别在测试里碰 keyring（secret-tool 要会话总线）

import assert from "node:assert/strict";
import test from "node:test";

import {
	challengeOrder,
	classifyFailure,
	collapse,
	formatHits,
	fetchCandidates,
	fetchOnce,
	httpHint,
	isMarkWorthy,
	markedDomainOrder,
	parseJson,
	providerSummary,
	scrub,
	searchCandidates,
	searchOnce,
	truncate,
} from "web-search-core/client";
import { getProvider, providers } from "web-search-core/providers";
import { parseEnvText, providerEnvName, resolveRuntime } from "web-search-core/config";

const HTTP_MARKER = "\n--HTTP_STATUS--";

/** 假 ExecFn：命令回来是 `{code, stdout, stderr}`；curl 路径由我们拼上状态码标记。 */
function fakeExec({ status = 200, body = "", stderr = "", code = 0 } = {}) {
	const calls = [];
	const exec = async (command, args) => {
		calls.push({ command, args });
		if (command === "curl") return { code, stdout: `${body}${HTTP_MARKER}${status}`, stderr };
		return { code, stdout: body, stderr };
	};
	return { exec, calls };
}

const runtimeOf = (apiKey = "fc-test-key-0123456789") => ({
	apiKey,
	enabled: true,
	priority: 100,
	keySource: "config",
});

// ---------------------------------------------------------------- 纯函数

test("parseJson 坏 JSON 返回 undefined，不抛", () => {
	assert.deepEqual(parseJson('{"a":1}'), { a: 1 });
	assert.equal(parseJson("<html>"), undefined);
});

test("scrub 只红化足够长的密钥，且不漏在片段里", () => {
	const key = "fc-test-key-0123456789";
	const out = scrub(`Authorization: Bearer ${key} failed`, [key, "short", ""]);
	assert.equal(out.includes(key), false);
	assert.match(out, /Bearer \*\*\* failed/);
	assert.equal(scrub("nothing", []), "nothing");
});

test("collapse / truncate：空白归一与截断都带明确标记", () => {
	assert.equal(collapse(" a\n\n b\t c "), "a b c");
	assert.equal(truncate("abc", 10), "abc");
	assert.match(truncate("abcdef", 3), /^abc… \[truncated, 3 chars omitted\]$/);
});

test("httpHint 给的是可操作的判据（401/429/5xx/0）", () => {
	assert.match(httpHint(0), /no HTTP response/);
	assert.match(httpHint(401), /API key/);
	assert.match(httpHint(429), /rate limit/);
	assert.match(httpHint(503), /server error/);
	assert.equal(httpHint(418), "");
});

test("classifyFailure：状态码优先，WAF 的 403 与「密钥失效的 403」必须分开", () => {
	// 网络类
	assert.equal(classifyFailure("HTTP 0 (no HTTP response (network / DNS / TLS / timeout)): timeout"), "network");
	// 配额/凭据类
	assert.equal(classifyFailure("HTTP 402 (quota exhausted / payment required (AnySearch anonymous 402 may carry auto-generated credentials)): no credits"), "quota");
	assert.equal(classifyFailure("HTTP 429 (rate limit exceeded): too many requests"), "quota");
	// WAF/挑战类：httpHint(403) 的文案里自带 "quota"，不按内容分支就会被误判成配额
	assert.equal(classifyFailure("HTTP 403 (forbidden — key disabled/quota or IP blocked): Just a moment..."), "challenge");
	assert.equal(classifyFailure("HTTP 403 (forbidden): Access denied"), "challenge");
	// 真·密钥失效的 403（没有挑战关键词）仍算配额问题
	assert.equal(classifyFailure("HTTP 403 (forbidden — key disabled/quota or IP blocked): invalid api key"), "quota");
	assert.equal(classifyFailure("something else entirely"), "other");
	assert.equal(isMarkWorthy("challenge"), true);
	assert.equal(isMarkWorthy("other"), true);
	assert.equal(isMarkWorthy("quota"), false);
	assert.equal(isMarkWorthy("network"), false);
});

const fakeProvider = (id, { bypass = false, fallback = false } = {}) => ({
	id,
	label: id,
	bypass,
	fallback,
	capabilities: { search: true, fetch: true },
	requiresKey: true,
	configured: () => true,
	requirement: () => undefined,
});

test("challengeOrder：可绕 WAF 的代理后端优先，然后渲染器，最后普通 API（各自保持原序）", () => {
	const list = [
		fakeProvider("brave"),
		fakeProvider("brightdata", { bypass: true }),
		fakeProvider("browser"),
		fakeProvider("firecrawl", { bypass: true }),
		fakeProvider("exa"),
	].map((provider) => ({ provider, runtime: runtimeOf() }));
	assert.deepEqual(challengeOrder(list).map((c) => c.provider.id), ["brightdata", "firecrawl", "browser", "brave", "exa"]);
});

test("markedDomainOrder：已标记域名先试本地 Firefox（免费、不烧额度）", () => {
	const list = ["exa", "brightdata", "browser"].map((id) => ({
		provider: fakeProvider(id, { bypass: id === "brightdata" }),
		runtime: runtimeOf(),
	}));
	assert.deepEqual(markedDomainOrder(list).map((c) => c.provider.id), ["browser", "brightdata", "exa"]);
});

test("searchCandidates/fetchCandidates：只留已配置且支持该能力的，fallback 永远排最后", async () => {
	const config = {
		providers: { firecrawl: { apiKey: "fc-test-key-0123456789", priority: 50 } },
		env: {},
		defaultProvider: "auto",
	};
	const search = (await searchCandidates(config)).map((c) => c.provider.id);
	assert.ok(search.includes("firecrawl"), "配置了 key 的要在候选里");
	assert.equal(search.includes("brave"), false, "没 key 的不进候选");
	const anonymous = search.filter((id) => getProvider(id)?.fallback);
	if (anonymous.length) assert.equal(search.at(-1), anonymous.at(-1), "fallback 后端必须垫底");
	assert.ok((await fetchCandidates(config)).every((c) => c.provider.capabilities.fetch));
});

test("providerSummary：没配 key 的说清楚缺什么", () => {
	const firecrawl = getProvider("firecrawl");
	assert.match(providerSummary(firecrawl, runtimeOf()), /firecrawl.*\[ready\].*key=config.*caps=search\+fetch/);
	assert.match(providerSummary(firecrawl, { ...runtimeOf(), apiKey: undefined, keySource: "none" }), /needs FIRECRAWL_API_KEY/);
});

test("formatHits：序号/标题/URL/正文都出现，正文按 maxContentChars 截断", () => {
	const out = formatHits(
		[
			{ title: "T1", url: "https://a/1", snippet: "snip", content: "x".repeat(50) },
			{ title: "", url: "https://b/2" },
		],
		10,
	);
	assert.match(out, /^1\. T1\n {3}https:\/\/a\/1/);
	assert.match(out, /2\. https:\/\/b\/2/);
	assert.match(out, /truncated, 40 chars omitted/);
});

test("parseEnvText / providerEnvName：.env 语法与规范变量名", () => {
	const env = parseEnvText('# c\nFOO=1\nexport BAR="two words"\nBAZ=\'\'\n\nQUX=a=b\n');
	assert.deepEqual(env, { FOO: "1", BAR: "two words", BAZ: "", QUX: "a=b" });
	assert.equal(providerEnvName("firecrawl", "key"), "FIRECRAWL_API_KEY");
	assert.equal(providerEnvName("brightdata", "zone"), "BRIGHTDATA_ZONE");
	assert.equal(providerEnvName("nope", "key"), undefined);
});

test("resolveRuntime：JSON 里的 key 优先，来源要标清楚", async () => {
	const rt = await resolveRuntime("firecrawl", { providers: { firecrawl: { apiKey: "  fc-json-key  ", priority: 7 } }, env: {} });
	assert.equal(rt.apiKey, "fc-json-key");
	assert.equal(rt.keySource, "config");
	assert.equal(rt.priority, 7);
	// env 兜底（keyring 已关）
	const fromEnv = await resolveRuntime("brave", { providers: {}, env: { BRAVE_API_KEY: "env-key-123456" } });
	assert.equal(fromEnv.apiKey, "env-key-123456");
	assert.equal(fromEnv.keySource, "env:BRAVE_API_KEY");
});

// ---------------------------------------------------------------- 用假 curl 跑通一遍

test("searchOnce：firecrawl 返回解析出 hits，且只取 limit 条", async () => {
	const body = JSON.stringify({
		success: true,
		data: {
			web: [
				{ url: "https://a/1", title: "A", description: "da", markdown: "# A" },
				{ url: "https://b/2", title: "B" },
				{ url: "https://c/3", title: "C" },
			],
		},
	});
	const { exec, calls } = fakeExec({ body });
	const out = await searchOnce(exec, getProvider("firecrawl"), runtimeOf(), "q", 2, true, 5_000);
	assert.equal(out.provider, "firecrawl");
	assert.equal(out.hits.length, 2);
	assert.deepEqual(out.hits[0], {
		title: "A",
		url: "https://a/1",
		snippet: "da",
		content: "# A",
		score: undefined,
		publishedAt: undefined,
	});
	assert.equal(calls[0].command, "curl");
	const authHeader = calls[0].args.find((a) => a.startsWith("Authorization: Bearer "));
	assert.ok(authHeader, "key 走 Authorization header（不进 URL）");
	assert.equal(calls[0].args.some((a) => a.startsWith("http") && a.includes("fc-test-key")), false, "URL 里不能带密钥");
});

test("searchOnce：403 + 挑战页抛的是可分类错误，且密钥被红化", async () => {
	const { exec } = fakeExec({ status: 403, body: '<html>Just a moment...</html>' });
	await assert.rejects(
		() => searchOnce(exec, getProvider("firecrawl"), runtimeOf(), "q", 5, false, 5_000),
		(error) => {
			assert.match(error.message, /HTTP 403/);
			assert.equal(error.message.includes("fc-test-key-0123456789"), false, "错误里不能带出密钥");
			return true;
		},
	);
});

test("fetchOnce：成功时给出 content，失败时带上状态码提示", async () => {
	const ok = fakeExec({ body: JSON.stringify({ success: true, data: { markdown: "# hello", metadata: { sourceURL: "https://x/y", title: "T" } } }) });
	const out = await fetchOnce(ok.exec, getProvider("firecrawl"), runtimeOf(), "https://x/y", 5_000);
	assert.equal(out.content, "# hello");
	assert.equal(out.title, "T");

	const bad = fakeExec({ status: 429, body: JSON.stringify({ success: false, error: "rate limit" }) });
	await assert.rejects(() => fetchOnce(bad.exec, getProvider("firecrawl"), runtimeOf(), "https://x/y", 5_000), /HTTP 429/);
});

test("providers 注册表：id 唯一、能力自洽（fetch 的必须有 parseFetch）", () => {
	const ids = providers.map((p) => p.id);
	assert.deepEqual(ids, [...new Set(ids)], "provider id 不能重复");
	for (const p of providers) {
		assert.equal(typeof p.configured, "function", `${p.id}: configured 必须是函数`);
		if (p.capabilities.search) assert.equal(typeof p.parseSearch, "function", `${p.id}: 声明 search 就必须有 parseSearch`);
		if (p.capabilities.fetch) assert.equal(typeof p.parseFetch, "function", `${p.id}: 声明 fetch 就必须有 parseFetch`);
	}
});
