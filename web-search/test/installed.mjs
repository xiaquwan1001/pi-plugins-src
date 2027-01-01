// Copy this probe and the example config into an isolated npm project. See README.
// No dependency on the workspace, host settings, Firefox or a model. --live is opt-in.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const [mode, option] = process.argv.slice(2);
assert.ok(["pi", "mcp"].includes(mode) && (!option || option === "--live"));
assert.ok(!process.env.PI_FIREFOX_PROFILE && !process.env.PI_CODING_AGENT_DIR, "Run in an empty environment (see README)");
const live = option === "--live";
const modules = fileURLToPath(new URL("./node_modules/", import.meta.url));
const config = JSON.parse(readFileSync(new URL("./web-search.example.json", import.meta.url), "utf8"));
const home = mkdtempSync(join(tmpdir(), "public-search-"));
const original = process.cwd();
process.env = { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: home, PI_OFFLINE: "1" };
process.chdir(home);
const calls = [];
const server = createServer(async (req, res) => {
	const url = new URL(req.url, "http://127.0.0.1");
	const first = url.pathname === "/a/v1/search";
	calls.push(url.pathname);
	let data = "";
	for await (const chunk of req) data += chunk;
	const query = first ? JSON.parse(data).query : url.searchParams.get("q");
	if (query === "slow") {
		res.once("close", () => calls.push("closed"));
		return;
	}
	if (first && query === "error") {
		res.writeHead(503).end("unavailable");
		return;
	}
	const results = query === "empty" || (first && query === "fallback") ? [] : [
		{ title: "公开测试", url: "https://example.com/page", snippet: "中文摘要", description: "中文摘要" },
	];
	res.setHeader("Content-Type", "application/json");
	res.end(JSON.stringify(first ? { code: 0, data: { results, metadata: {} } } : { web: { results } }));
});
let close;
try {
	if (!live) {
		await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
		const loopback = "http://127.0.0.1:" + server.address().port;
		config.webSearch.allowedProviders = config.searchRouting.providers = ["anysearch", "brave"];
		Object.assign(config, { anysearchBaseUrl: loopback + "/a", braveBaseUrl: loopback + "/b", braveApiKey: "fixture-only", maxTotalMs: 50 });
	}
	writeFileSync(join(home, "web-search.json"), JSON.stringify(config), { mode: 0o600 });
	const expected = ["fetch_content", "get_search_content", "web_search"];
	let invoke;
	if (mode === "pi") {
		const { createAgentSession, SessionManager } = await import("@earendil-works/pi-coding-agent");
		const packages = ["pi-web-access", "pi-web-search-local"].map(pkg => join(modules, pkg));
		writeFileSync(join(home, "settings.json"), JSON.stringify({ packages }));
		const { session, extensionsResult } = await createAgentSession({ cwd: home, agentDir: home,
			sessionManager: SessionManager.inMemory(), noTools: "builtin" });
		close = () => session.dispose();
		await session.bindExtensions({});
		assert.deepEqual(extensionsResult.errors, []);
		const tools = [...expected, "firefox_fetch", "firefox_search"].sort();
		assert.deepEqual(extensionsResult.extensions.flatMap(e => [...e.tools.keys()]).sort(), tools);
		assert.deepEqual(session.getActiveToolNames().sort(), tools);
		const runner = session.extensionRunner;
		invoke = (name, args, timeout) => runner.getToolDefinition(name).execute("probe", args,
			AbortSignal.timeout(timeout), undefined, runner.createContext());
		await assert.rejects(invoke("firefox_fetch", { url: "https://example.com/" }, 3000), /Require PI_FIREFOX_HEADED/);
	} else {
		const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
		const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
		const client = new Client({ name: "public-search-probe", version: "1" });
		close = () => client.close();
		await client.connect(new StdioClientTransport({ command: join(modules, ".bin/pi-web-access-mcp"), cwd: home, env: process.env }));
		assert.equal(client.getServerVersion().version, "0.49.0");
		const { tools } = await client.listTools();
		assert.deepEqual(tools.map(t => t.name).sort(), expected);
		assert.ok(tools.every(t => t.name === "get_search_content" || t.description.includes("Retrieval-only")));
		invoke = (name, args, timeout) => client.callTool({ name, arguments: args }, undefined, { timeout });
		for (const args of [{ query: "x", limit: 1 }, { query: "x", provider: "browser" }]) {
			assert.equal((await invoke("web_search", args, 3000)).isError, true);
		}
	}
	async function check(name, args, match) {
		const result = await invoke(name, args, 20_000);
		assert.ok(!result.isError);
		assert.ok(result.content.some(c => c.type === "text" && match.test(c.text)), name);
		console.log(mode, name, args.query || "MDN", "OK", result.content[0].text.length);
	}
	if (live) {
		await check("web_search", { query: "MDN HTTP 请求方法 中文", numResults: 2 }, /请求方法/);
		await check("fetch_content", { url: "https://developer.mozilla.org/zh-CN/docs/Web/HTTP" }, /超文本传输协议/);
	} else {
		for (const query of ["normal", "fallback", "empty", "error"]) {
			calls.length = 0;
			await check("web_search", { query }, query === "empty" ? /No results/ : /公开测试/);
			assert.deepEqual(calls, query === "normal" ? ["/a/v1/search"] : ["/a/v1/search", "/b/web/search"]);
		}
		if (mode === "mcp") {
			assert.equal((await invoke("web_search", { query: "error", provider: "anysearch" }, 3000)).isError, true);
		}
		calls.length = 0;
		// maxTotalMs=50 is not the new budget. Cancel via the Pi signal or MCP client timeout.
		const started = performance.now();
		await assert.rejects(invoke("web_search", { query: "slow" }, 500),
			mode === "pi" ? { name: "SearchProviderError" } : { code: -32001 });
		assert.ok(performance.now() - started >= 400);
		for (let i = 0; i < 50 && !calls.includes("closed"); i++) await sleep(20);
		assert.deepEqual(calls, ["/a/v1/search", "closed"]);
		await check("web_search", { query: "after cancellation" }, /公开测试/);
	}
} finally {
	await close?.();
	server.closeAllConnections();
	server.close();
	process.chdir(original);
	rmSync(home, { recursive: true, force: true });
}
