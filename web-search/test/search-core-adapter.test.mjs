// 跨层离线回归：web-search-core 的新去噪/去重/动态输出预算/结构化输出语义，
// 经 Pi 扩展（pi.registerTool → execute）与 MCP stdio 适配层后仍然成立。
// 全部离线：Pi 路径注入假 exec（不 spawn），MCP 路径用临时目录里的假 curl 挡在 PATH 前面；
// 临时 HOME / 关 keyring / 显式假凭据，不联网、不读真实凭据。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../mcp-server.mjs", import.meta.url));
const REPO = dirname(SERVER);
const HTTP_MARKER = "\n--HTTP_STATUS--";

const home = mkdtempSync(join(tmpdir(), "ws-adapter-home-"));
const cwd = mkdtempSync(join(tmpdir(), "ws-adapter-cwd-"));
const originalEnv = process.env;
const FIRECRAWL_KEY = "fc-adapter-fixture-key-0123456789";
const BRAVE_KEY = "brave-adapter-fixture-key-0123456789";

let tools;
let activeExec = async () => {
	throw new Error("unexpected exec");
};

before(async () => {
	process.env = {
		PATH: originalEnv.PATH ?? "/usr/bin:/bin",
		HOME: home,
		PI_CODING_AGENT_DIR: home,
		WEBSEARCH_KEYRING: "0",
		FIRECRAWL_API_KEY: FIRECRAWL_KEY,
	};
	// 与 mcp-server.mjs / bin/websearch.mjs 同口径：先注册擦类型 loader，再 import 包内 .ts（含 node_modules 下 web-search-core 的 .ts 出口）。
	const { registerTsStrip } = await import("web-search-core/ts-strip");
	registerTsStrip(import.meta.url);
	const { default: plugin } = await import("../src/index.ts");
	const registered = new Map();
	plugin({
		exec: (command, args, options) => activeExec(command, args, options),
		registerTool(tool) {
			registered.set(tool.name, tool);
		},
		registerCommand() {},
		on() {},
	});
	tools = registered;
});

after(() => {
	process.env = originalEnv;
	rmSync(home, { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ fixtures */

// 固定搜索结果夹具（provider 无关的 { title, url, snippet, content }，经 Firecrawl 假响应映射）。
const WIDGET_HITS = [
	{
		title: "<strong>Widget timeout</strong> settings — Acme Docs",
		url: "https://docs.acme.example/widget/timeout",
		snippet:
			"Skip to main content | Login | Subscribe\nThe widget timeout default is 30 seconds.\nWe use cookies to improve your experience.",
		content: [
			"[Home](https://docs.acme.example/) [Docs](https://docs.acme.example/docs) [Pricing](https://docs.acme.example/pricing)",
			"Set WIDGET_TIMEOUT to override the default.",
			"![diagram](https://docs.acme.example/timeout.png)",
			"Subscribe to our newsletter.",
			"All rights reserved.",
		].join("\n"),
	},
	{
		title: "Timeout &amp; retries — Acme Docs",
		url: "https://docs.acme.example/widget/retries",
		snippet: "The widget timeout default is 30 seconds. Set WIDGET_TIMEOUT=60 for slow uploads.",
		content: ["The widget timeout default is 30 seconds.", "Home | Docs | Pricing | Blog", "Subscribe to our newsletter.", "All rights reserved."].join("\n"),
	},
];

const WIDGET_NOISE = [
	"Skip to main content",
	"Subscribe to our newsletter",
	"All rights reserved",
	"We use cookies",
	"[Pricing]",
	"docs.acme.example/pricing",
	"<strong>",
	"&amp;",
	"Base64-Image-Removed",
];

const TRACK_URLS = [
	"https://example.org/a?id=7&utm_source=test",
	"https://example.org/a?id=7",
	"https://example.org/a?id=7&fbclid=test",
	"https://example.org/a?id=8",
	"https://example.org/a?id=8#api",
	"https://example.org/a?id=8#install",
	"https://example.org/b",
];

const TRACK_HITS = TRACK_URLS.map((url) => ({ title: "", url, snippet: "tracking fixture answer" }));

const BUDGET_STRESS_HITS = [
	{
		title: "Primary database failover guide",
		url: "https://ops.example.com/db/failover-guide",
		snippet: "Database failover recovery starts with promoting the replica.",
		content: [
			"Database failover recovery overview. Follow the operator checklist before any database failover recovery step.",
			...Array.from({ length: 24 }, (_, i) => `Step ${i + 1}: verify replication health and record database failover recovery notes for the on-call engineer.`),
		].join("\n"),
	},
	{
		title: "Recovery runbook",
		url: "https://ops.example.com/db/recovery-runbook",
		snippet: "Then promote the replica and fence the primary.",
		content: "Runbook details for database failover recovery.",
	},
	{
		title: "Failover checklist",
		url: "https://ops.example.com/db/checklist",
		snippet: "Confirm replication lag before cutting traffic.",
		content: "Checklist for database failover recovery.",
	},
	{
		title: "Replication notes",
		url: "https://ops.example.com/db/replication",
		snippet: "Measure replication lag in seconds.",
		content: "Notes about replication lag.",
	},
	{
		title: "Incident postmortem",
		url: "https://ops.example.com/db/postmortem",
		snippet: "Postmortem: fence the primary before promotion.",
		content: "Retrospective for the database failover recovery drill.",
	},
];

const TINY_HITS = [
	{ title: "A", url: "https://a/1", snippet: "alpha answer" },
	{ title: "B", url: "https://b/2", snippet: "beta answer" },
	{ title: "C", url: "https://c/3", snippet: "gamma answer" },
];

const LONG_BODY = "long text ".repeat(400).trim();

function firecrawlBody(hits) {
	return JSON.stringify({
		success: true,
		data: {
			web: hits.map((hit) => ({
				title: hit.title,
				url: hit.url,
				description: hit.snippet,
				markdown: hit.content,
			})),
		},
	});
}

/* ------------------------------------------------------------------- helpers */

/** text 与结构化 results 必须来自同一组字段，且编号顺序一致（适配层不能各写一份）。 */
function assertTextMatchesDetails(text, results) {
	for (let i = 0; i < results.length; i++) {
		const hit = results[i];
		assert.ok(text.includes(`${i + 1}. ${hit.title}`), `missing heading ${i + 1}: ${hit.title}`);
		if (hit.title !== hit.url) assert.ok(text.includes(`   ${hit.url}`), `missing complete URL for ${i + 1}: ${hit.url}`);
		if (hit.snippet) assert.ok(text.includes(`   ${hit.snippet}`), `snippet differs for ${i + 1}`);
		if (hit.content) assert.ok(text.includes(`   content:\n${hit.content}`), `content differs for ${i + 1}`);
	}
	const numbered = [...text.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]));
	assert.deepEqual(numbered, results.map((_, index) => index + 1), "text/details result ordering must match");
}

function assertNoNoise(serialized, noise) {
	for (const token of noise) assert.equal(serialized.includes(token), false, `noise leaked: ${token}`);
}

/** 走 Pi 扩展注册的 web_search.execute；假 exec 返回固定 Firecrawl 响应并记录入参。 */
async function runPiSearch(hits, { params = {}, outputCap, cwdOverride, execImpl } = {}) {
	const calls = [];
	const stdout = `${firecrawlBody(hits)}${HTTP_MARKER}200`;
	const exec =
		execImpl ??
		(async (command, args) => {
			calls.push({ command, args });
			return { code: 0, stdout, stderr: "" };
		});
	activeExec = exec;
	const previousCap = process.env.PI_WEBSEARCH_MAX_OUTPUT_CHARS;
	if (outputCap === undefined) delete process.env.PI_WEBSEARCH_MAX_OUTPUT_CHARS;
	else process.env.PI_WEBSEARCH_MAX_OUTPUT_CHARS = String(outputCap);
	try {
		const outcome = await tools.get("web_search").execute(
			"call-1",
			{ provider: "firecrawl", ...params },
			undefined,
			undefined,
			{ cwd: cwdOverride ?? cwd },
		);
		return { text: outcome.content[0].text, details: outcome.details, calls };
	} finally {
		if (previousCap === undefined) delete process.env.PI_WEBSEARCH_MAX_OUTPUT_CHARS;
		else process.env.PI_WEBSEARCH_MAX_OUTPUT_CHARS = previousCap;
		activeExec = async () => {
			throw new Error("unexpected exec");
		};
	}
}

function payloadOf(call) {
	const index = call.args.indexOf("--data-raw");
	assert.ok(index >= 0, "curl call must carry --data-raw");
	return JSON.parse(call.args[index + 1]);
}

function shellQuote(value) {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function writeFakeCurl(t, scriptBody) {
	const bin = mkdtempSync(join(tmpdir(), "ws-adapter-bin-"));
	t.after(() => rmSync(bin, { recursive: true, force: true }));
	const curl = join(bin, "curl");
	writeFileSync(curl, `#!/bin/sh\n${scriptBody}\n`);
	chmodSync(curl, 0o755);
	return bin;
}

function firecrawlCurlScript(hits) {
	return [`printf '%s' ${shellQuote(firecrawlBody(hits))}`, `printf '\\n--HTTP_STATUS--200'`].join("\n");
}

function tempHome(t, { maxContentChars } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "ws-adapter-mcp-home-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	if (maxContentChars !== undefined) writeFileSync(join(dir, "web-search.json"), JSON.stringify({ maxContentChars }));
	return dir;
}

function mcpEnv(bin, serverHome, { outputCap, extra = {} } = {}) {
	return {
		PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
		HOME: serverHome,
		PI_CODING_AGENT_DIR: serverHome,
		WEBSEARCH_KEYRING: "0",
		FIRECRAWL_API_KEY: FIRECRAWL_KEY,
		...(outputCap === undefined ? {} : { PI_WEBSEARCH_MAX_OUTPUT_CHARS: String(outputCap) }),
		...extra,
	};
}

/** 起 MCP stdio 子进程，走真实 JSON-RPC 换行分帧；env 只含测试显式给的假配置。 */
function startMcp(t, env, serverCwd = REPO) {
	const child = spawn(process.execPath, [SERVER], { cwd: serverCwd, env, stdio: ["pipe", "pipe", "pipe"] });
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => (stderr += chunk));

	const waiters = new Map();
	let buffer = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let newline;
		while ((newline = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			const waiter = waiters.get(message.id);
			if (waiter) {
				waiters.delete(message.id);
				waiter(message);
			}
		}
	});
	child.on("close", () => {
		for (const waiter of waiters.values()) waiter(undefined);
		waiters.clear();
	});
	t.after(() => child.kill());

	let nextId = 1;
	const send = (method, params) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			const timer = setTimeout(() => {
				waiters.delete(id);
				reject(new Error(`timeout waiting for ${method}; stderr: ${stderr}`));
			}, 30_000);
			waiters.set(id, (message) => {
				clearTimeout(timer);
				if (!message) reject(new Error(`server exited during ${method}; stderr: ${stderr}`));
				else resolve(message);
			});
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});
	const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
	return { child, send, notify, stderr: () => stderr };
}

async function connectedMcp(t, env, serverCwd) {
	const server = startMcp(t, env, serverCwd);
	const init = await server.send("initialize", {
		protocolVersion: "2025-11-25",
		capabilities: {},
		clientInfo: { name: "adapter-test", version: "0" },
	});
	assert.equal(init.result?.protocolVersion, "2025-11-25", init.error?.message ?? server.stderr());
	server.notify("notifications/initialized");
	return server;
}

async function callMcpSearch(server, args) {
	const call = await server.send("tools/call", {
		name: "web_search",
		arguments: { provider: "firecrawl", ...args },
	});
	assert.equal(call.result?.isError, undefined, call.result?.content?.[0]?.text ?? JSON.stringify(call));
	return { text: call.result.content[0].text, details: call.result.structuredContent };
}

/* ---------------------------------------------- Pi extension: registerTool */

test("Pi web_search：跟踪 URL 变体在 limit 前合并，保留首见 URL 与有意义参数/锚点", async () => {
	const { text, details, calls } = await runPiSearch(TRACK_HITS, { params: { query: "tracking fixture", limit: 4 } });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].command, "curl");
	assert.equal(payloadOf(calls[0]).limit, 4);
	const expected = [0, 3, 4, 5].map((index) => TRACK_URLS[index]);
	assert.deepEqual(details.results.map((hit) => hit.url), expected);
	assert.equal(details.attempts[0].hits, 4);
	assert.equal(text.match(/https:\/\/example\.org/g)?.length, 4, "no duplicated URL as title");
	assertTextMatchesDetails(text, details.results);
});

test("Pi web_search：默认/正文摘要去导航广告，includeContent 才带清洗后的短摘录且不泄整页", async () => {
	const withoutContent = await runPiSearch(WIDGET_HITS, { params: { query: "widget timeout", limit: 2 } });
	assert.equal(payloadOf(withoutContent.calls[0]).scrapeOptions, undefined, "includeContent=false 不应向 provider 要 markdown");
	assert.deepEqual(
		withoutContent.details.results.map((hit) => hit.title),
		["Widget timeout settings — Acme Docs", "Timeout & retries — Acme Docs"],
	);
	assert.equal(withoutContent.details.results[0].snippet, "The widget timeout default is 30 seconds.");
	assert.equal(withoutContent.details.results[1].snippet, "Set WIDGET_TIMEOUT=60 for slow uploads.");
	for (const hit of withoutContent.details.results) assert.equal("content" in hit, false);
	assertNoNoise(JSON.stringify({ text: withoutContent.text, details: withoutContent.details }), WIDGET_NOISE);
	assert.equal(withoutContent.text.includes("Set WIDGET_TIMEOUT to override the default."), false, "未请求正文时不得泄漏页面内容");
	assertTextMatchesDetails(withoutContent.text, withoutContent.details.results);

	const withContent = await runPiSearch(WIDGET_HITS, { params: { query: "widget timeout", includeContent: true, limit: 2 } });
	assert.deepEqual(payloadOf(withContent.calls[0]).scrapeOptions, { formats: ["markdown"], onlyMainContent: true });
	assert.equal(withContent.details.results[0].content, "Set WIDGET_TIMEOUT to override the default.");
	assert.equal("content" in withContent.details.results[1], false, "纯噪声正文只留引用，不输出字段");
	assert.equal(withContent.text.split("The widget timeout default is 30 seconds.").length - 1, 1, "跨命中重复事实只保留一次");
	assertNoNoise(JSON.stringify({ text: withContent.text, details: withContent.details }), WIDGET_NOISE);
	assertTextMatchesDetails(withContent.text, withContent.details.results);

	const tail = await runPiSearch(
		[{ title: "Guide", url: "https://example.org/guide", content: `Widget timeout ${"long text ".repeat(2_000)}TAIL_MARKER` }],
		{ params: { query: "widget timeout", includeContent: true } },
	);
	assert.match(tail.text, /Widget timeout/);
	assert.match(tail.text, /truncated/);
	assert.ok(tail.details.results[0].content.length < 1300);
	assert.equal(JSON.stringify({ text: tail.text, details: tail.details }).includes("TAIL_MARKER"), false, "不得把整页尾部塞进结构化输出");
	assertTextMatchesDetails(tail.text, tail.details.results);
});

test("Pi web_search：maxOutputChars 预算下每条来源标题+完整 URL 保留，先裁摘要正文再显式标记", async () => {
	const { text, details } = await runPiSearch(BUDGET_STRESS_HITS, {
		params: { query: "database failover recovery", includeContent: true },
		outputCap: 900,
	});
	assert.ok(text.length <= 900, `text is ${text.length} > 900`);
	assert.equal(details.results.length, 5);
	for (const hit of BUDGET_STRESS_HITS) {
		assert.ok(text.includes(`${hit.title}\n   ${hit.url}`), `missing complete citation: ${hit.title}`);
	}
	for (const fact of ["promote the replica", "fence the primary", "replication lag"]) assert.ok(text.includes(fact), `missing fact: ${fact}`);
	assert.match(text, /output budget \d+ chars: details trimmed/);
	assert.doesNotMatch(text, /\[truncated, \d+ chars omitted\]/, "不能再走旧的整串截断");
	assert.equal(JSON.stringify(details).includes("Step 24"), false, "长正文被预算裁剪");
	assertTextMatchesDetails(text, details.results);
});

test("Pi web_search：极小预算显式降级，只给完整引用或预算标记，不吐半截 URL", async () => {
	const oneCitation = await runPiSearch(TINY_HITS, { params: { query: "widget timeout answer" }, outputCap: 150 });
	assert.ok(oneCitation.text.length <= 150, `text is ${oneCitation.text.length} > 150`);
	assert.equal(oneCitation.details.results.length, 1);
	assert.match(oneCitation.text, /1\. A\n   https:\/\/a\/1/);
	assert.match(oneCitation.text, /2 source\(s\) omitted; output budget \d+ chars/);
	assert.doesNotMatch(oneCitation.text, /https:\/\/b\/2|https:\/\/c\/3|beta answer|gamma answer/);
	assertTextMatchesDetails(oneCitation.text, oneCitation.details.results);

	const zeroCitations = await runPiSearch(TINY_HITS, { params: { query: "widget timeout answer" }, outputCap: 120 });
	assert.ok(zeroCitations.text.length <= 120, `text is ${zeroCitations.text.length} > 120`);
	assert.equal(zeroCitations.details.results.length, 0);
	assert.doesNotMatch(zeroCitations.text, /https:\/\//);
	assert.match(zeroCitations.text, /output budget \d+ chars/);
	assert.match(zeroCitations.text, /3 source\(s\) omit/, "even the marker itself is clipped to the tiny cap");
	assertTextMatchesDetails(zeroCitations.text, zeroCitations.details.results);
});

test("Pi web_search：0 语义仍是正文与输出预算都不设限", async () => {
	const zeroCwd = mkdtempSync(join(tmpdir(), "ws-adapter-zero-"));
	try {
		mkdirSync(join(zeroCwd, ".pi"), { recursive: true });
		writeFileSync(join(zeroCwd, ".pi", "web-search.json"), JSON.stringify({ maxContentChars: 0 }));
		const { text, details } = await runPiSearch([{ title: "Long", url: "https://long.example/page", snippet: "long text", content: LONG_BODY }], {
			params: { query: "long", includeContent: true },
			outputCap: 0,
			cwdOverride: zeroCwd,
		});
		assert.equal(details.results[0].content, LONG_BODY);
		assert.ok(text.includes(LONG_BODY));
		assert.equal(text.includes("output budget"), false);
		assert.equal(text.includes("[truncated"), false);
		assertTextMatchesDetails(text, details.results);
	} finally {
		rmSync(zeroCwd, { recursive: true, force: true });
	}
});

test("Pi web_search：auto 回退时页脚/attempts 如实报告失败，成功结果仍去噪且不泄凭据", async () => {
	process.env.BRAVE_API_KEY = BRAVE_KEY;
	try {
		const calls = [];
		const execImpl = async (command, args) => {
			calls.push({ command, args });
			const callText = args.join(" ");
			if (callText.includes("api.firecrawl.dev")) {
				return { code: 0, stdout: `${JSON.stringify({ success: false, error: "invalid api key" })}${HTTP_MARKER}401`, stderr: "" };
			}
			if (callText.includes("api.search.brave.com")) {
				return {
					code: 0,
					stdout: `${JSON.stringify({
						web: {
							results: [
								{
									title: "Brave fallback result",
									url: "https://fallback.example/page",
									description: "Skip to main content\nWidget timeout answer from Brave.",
									extra_snippets: ["extra snippet"],
								},
							],
						},
					})}${HTTP_MARKER}200`,
					stderr: "",
				};
			}
			throw new Error(`unexpected curl target: ${callText}`);
		};
		const { text, details } = await runPiSearch([], {
			params: { query: "widget timeout", provider: "auto", limit: 2 },
			execImpl,
		});
		assert.equal(calls.length, 2);
		assert.equal(details.provider, "brave");
		assert.equal(details.attempts[0].provider, "firecrawl");
		assert.equal(details.attempts[0].ok, false);
		assert.match(details.attempts[0].error, /^HTTP 401/);
		assert.equal(details.attempts[1].provider, "brave");
		assert.equal(details.attempts[1].ok, true);
		assert.equal(details.results[0].url, "https://fallback.example/page");
		assert.match(text, /Provider: Brave Search/);
		assert.match(text, /fallback attempts: firecrawl✗ HTTP 401/);
		assert.match(text, /Widget timeout answer from Brave\./);
		assert.doesNotMatch(text, /Skip to main content/);
		assert.equal(JSON.stringify({ text, details }).includes(FIRECRAWL_KEY), false);
		assert.equal(JSON.stringify({ text, details }).includes(BRAVE_KEY), false);
		assertTextMatchesDetails(text, details.results);
	} finally {
		delete process.env.BRAVE_API_KEY;
	}
});

/* ---------------------------------------------------------------- MCP path */

test("MCP tools/call web_search：跟踪 URL 去重经 structuredContent 与文本一致", async (t) => {
	const bin = writeFakeCurl(t, firecrawlCurlScript(TRACK_HITS));
	const serverHome = tempHome(t);
	const server = await connectedMcp(t, mcpEnv(bin, serverHome));
	const { text, details } = await callMcpSearch(server, { query: "tracking fixture", limit: 4 });
	const expected = [0, 3, 4, 5].map((index) => TRACK_URLS[index]);
	assert.deepEqual(details.results.map((hit) => hit.url), expected);
	assert.equal(details.attempts[0].hits, 4);
	assert.equal(text.match(/https:\/\/example\.org/g)?.length, 4);
	assertTextMatchesDetails(text, details.results);
});

test("MCP tools/call web_search：去噪+includeContent 一致、纯噪声命中不吐字段、不泄漏整页尾部", async (t) => {
	const hits = [
		...WIDGET_HITS,
		{
			title: "Long guide",
			url: "https://docs.acme.example/widget/long",
			content: `Widget timeout ${"long text ".repeat(2_000)}TAIL_MARKER`,
		},
	];
	const bin = writeFakeCurl(t, firecrawlCurlScript(hits));
	const serverHome = tempHome(t);
	const server = await connectedMcp(t, mcpEnv(bin, serverHome));
	const { text, details } = await callMcpSearch(server, { query: "widget timeout", includeContent: true, limit: 3 });
	assert.equal(details.results.length, 3);
	assert.equal(details.results[0].title, "Widget timeout settings — Acme Docs");
	assert.equal(details.results[0].snippet, "The widget timeout default is 30 seconds.");
	assert.equal(details.results[0].content, "Set WIDGET_TIMEOUT to override the default.");
	assert.equal("content" in details.results[1], false);
	assert.match(details.results[2].content, /Widget timeout/);
	assert.ok(details.results[2].content.length < 1300);
	assert.equal(JSON.stringify({ text, details }).includes("TAIL_MARKER"), false);
	assertNoNoise(JSON.stringify({ text, details }), WIDGET_NOISE);
	assert.match(text, /truncated/);
	assert.equal(text.split("The widget timeout default is 30 seconds.").length - 1, 1);
	assertTextMatchesDetails(text, details.results);
});

test("MCP tools/call web_search：maxOutputChars 预算保住全部来源标题+完整 URL 并与 structuredContent 一致", async (t) => {
	const bin = writeFakeCurl(t, firecrawlCurlScript(BUDGET_STRESS_HITS));
	const serverHome = tempHome(t);
	const server = await connectedMcp(t, mcpEnv(bin, serverHome, { outputCap: 900 }));
	const { text, details } = await callMcpSearch(server, { query: "database failover recovery", includeContent: true });
	assert.ok(text.length <= 900, `text is ${text.length} > 900`);
	assert.equal(details.results.length, 5);
	for (const hit of BUDGET_STRESS_HITS) assert.ok(text.includes(`${hit.title}\n   ${hit.url}`), `missing complete citation: ${hit.title}`);
	assert.match(text, /output budget \d+ chars: details trimmed/);
	assert.doesNotMatch(text, /\[truncated, \d+ chars omitted\]/);
	assert.equal(JSON.stringify(details).includes("Step 24"), false);
	assertTextMatchesDetails(text, details.results);
});

test("MCP tools/call web_search：极小预算显式降级且 structuredContent 只含未被裁掉的来源", async (t) => {
	const bin = writeFakeCurl(t, firecrawlCurlScript(TINY_HITS));
	const serverHome = tempHome(t);
	const server = await connectedMcp(t, mcpEnv(bin, serverHome, { outputCap: 150 }));
	const { text, details } = await callMcpSearch(server, { query: "widget timeout answer" });
	assert.ok(text.length <= 150, `text is ${text.length} > 150`);
	assert.equal(details.results.length, 1);
	assert.match(text, /1\. A\n   https:\/\/a\/1/);
	assert.match(text, /2 source\(s\) omitted; output budget \d+ chars/);
	assert.doesNotMatch(text, /https:\/\/b\/2|https:\/\/c\/3|beta answer|gamma answer/);
	assertTextMatchesDetails(text, details.results);
});

test("MCP tools/call web_search：0 语义仍不设正文与输出上限", async (t) => {
	const bin = writeFakeCurl(t, firecrawlCurlScript([{ title: "Long", url: "https://long.example/page", snippet: "long text", content: LONG_BODY }]));
	const serverHome = tempHome(t, { maxContentChars: 0 });
	const server = await connectedMcp(t, mcpEnv(bin, serverHome, { outputCap: 0 }));
	const { text, details } = await callMcpSearch(server, { query: "long", includeContent: true });
	assert.equal(details.results[0].content, LONG_BODY);
	assert.ok(text.includes(LONG_BODY));
	assert.equal(text.includes("output budget"), false);
	assert.equal(text.includes("[truncated"), false);
	assertTextMatchesDetails(text, details.results);
});

test("MCP tools/call web_search：auto 回退经 structuredContent 报失败并保留清洗后的成功结果", async (t) => {
	const script = [
		'case "$*" in',
		`  *api.firecrawl.dev*) printf '%s' ${shellQuote(JSON.stringify({ success: false, error: "invalid api key" }))}; printf '\\n--HTTP_STATUS--401' ;;`,
		`  *api.search.brave.com*) printf '%s' ${shellQuote(
			JSON.stringify({
				web: {
					results: [
						{
							title: "Brave fallback result",
							url: "https://fallback.example/page",
							description: "Skip to main content\nWidget timeout answer from Brave.",
							extra_snippets: ["extra snippet"],
						},
					],
				},
			}),
		)}; printf '\\n--HTTP_STATUS--200' ;;`,
		`  *) printf '%s' '{}'; printf '\\n--HTTP_STATUS--404' ;;`,
		"esac",
	].join("\n");
	const bin = writeFakeCurl(t, script);
	const serverHome = tempHome(t);
	const server = await connectedMcp(t, mcpEnv(bin, serverHome, { extra: { BRAVE_API_KEY: BRAVE_KEY } }));
	const call = await server.send("tools/call", {
		name: "web_search",
		arguments: { query: "widget timeout", provider: "auto", limit: 2 },
	});
	assert.equal(call.result.isError, undefined, call.result.content?.[0]?.text);
	const text = call.result.content[0].text;
	const details = call.result.structuredContent;
	assert.equal(details.provider, "brave");
	assert.equal(details.attempts[0].ok, false);
	assert.match(details.attempts[0].error, /^HTTP 401/);
	assert.equal(details.attempts[1].ok, true);
	assert.equal(details.results[0].url, "https://fallback.example/page");
	assert.match(text, /fallback attempts: firecrawl✗ HTTP 401/);
	assert.match(text, /Widget timeout answer from Brave\./);
	assert.doesNotMatch(text, /Skip to main content/);
	assert.equal(JSON.stringify({ text, details }).includes(FIRECRAWL_KEY), false);
	assert.equal(JSON.stringify({ text, details }).includes(BRAVE_KEY), false);
	assertTextMatchesDetails(text, details.results);
});
