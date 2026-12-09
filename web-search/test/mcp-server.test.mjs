// MCP stdio server 的行为门禁：起子进程走真实 JSON-RPC 握手（换行分隔帧），
// 验 initialize / tools/list / tools/call。tools/call 用假 curl（临时目录里挡在 PATH 前面）
// 走 firecrawl 路径；真实网络只用 AnySearch 匿名试一次，失败就诚实跳过。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveJiti } from "../bin/jiti.mjs";

const SERVER = fileURLToPath(new URL("../mcp-server.mjs", import.meta.url));
const REPO = dirname(SERVER);
process.env.WEBSEARCH_KEYRING = "0"; // 别在测试里碰 keyring（secret-tool 要会话总线）

const JITI = resolveJiti();
const SKIP = JITI ? false : "jiti is not installed here; the MCP server cannot load the TS sources";

/** 起一个 MCP server 子进程；send() 按 id 等响应，notify() 不等。 */
function startServer(t, env = {}) {
	const child = spawn(process.execPath, [SERVER], {
		cwd: REPO,
		env: { ...process.env, ...env },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => (stderr += chunk));

	const waiters = new Map();
	const seen = [];
	let buffer = "";
	let exited;
	const exit = new Promise((resolve) => (exited = resolve));
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let newline;
		while ((newline = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			seen.push(message);
			const waiter = waiters.get(message.id);
			if (waiter) {
				waiters.delete(message.id);
				waiter(message);
			}
		}
	});
	child.on("close", () => {
		exited();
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
			}, 120_000);
			waiters.set(id, (message) => {
				clearTimeout(timer);
				if (!message) reject(new Error(`server exited during ${method}; stderr: ${stderr}`));
				else resolve(message);
			});
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});
	const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
	/** Wait for a frame the id-keyed `send()` cannot see (id-null protocol errors). */
	const waitFor = (predicate) =>
		new Promise((resolve, reject) => {
			const deadline = Date.now() + 30_000;
			const poll = () => {
				const hit = seen.find(predicate);
				if (hit) resolve(hit);
				else if (Date.now() > deadline) reject(new Error(`timeout waiting for frame; stderr: ${stderr}`));
				else setTimeout(poll, 10);
			};
			poll();
		});

	return { child, send, notify, waitFor, stderr: () => stderr, exit };
}

async function connected(t, env) {
	const server = startServer(t, env);
	const init = await server.send("initialize", {
		protocolVersion: "2025-11-25",
		capabilities: {},
		clientInfo: { name: "test", version: "0" },
	});
	server.notify("notifications/initialized");
	return { server, init };
}

test("initialize 回 2025-11-25 握手，tools/list 列三个工具（同扩展 schema）", { skip: SKIP }, async (t) => {
	const { server, init } = await connected(t);
	assert.equal(init.jsonrpc, "2.0");
	assert.equal(init.result.protocolVersion, "2025-11-25");
	assert.equal(typeof init.result.capabilities.tools, "object");
	assert.equal(init.result.serverInfo.name, "web-search");

	const list = await server.send("tools/list");
	const tools = list.result.tools;
	assert.deepEqual(tools.map((tool) => tool.name).sort(), ["web_fetch", "web_providers", "web_search"]);
	for (const tool of tools) {
		assert.equal(tool.inputSchema.type, "object");
		assert.ok(Array.isArray(tool.inputSchema.required));
		assert.ok(tool.description.length > 40);
	}
	const search = tools.find((tool) => tool.name === "web_search");
	assert.deepEqual(search.inputSchema.required, ["query"]);
	assert.deepEqual(search.inputSchema.properties.provider.enum, ["auto", "firecrawl", "brave", "exa", "tavily", "brightdata", "anysearch", "browser"]);
	assert.equal(search.inputSchema.properties.limit.type, "number");
});

test("tools/call web_providers list：不联网，列 7 个后端", { skip: SKIP }, async (t) => {
	const { server } = await connected(t);
	const call = await server.send("tools/call", { name: "web_providers", arguments: { action: "list" } });
	assert.equal(call.result.isError, undefined);
	const text = call.result.content[0].text;
	assert.match(text, /^Web-search providers:/);
	assert.equal(call.result.structuredContent.providers.length, 7);
	for (const provider of call.result.structuredContent.providers) assert.equal(typeof provider.configured, "boolean");
});

test("tools/call 参数错误回 isError 结果（不是协议错误）", { skip: SKIP }, async (t) => {
	const { server } = await connected(t);
	const call = await server.send("tools/call", { name: "web_search", arguments: { query: "x", provider: "nope" } });
	assert.equal(call.result.isError, true);
	assert.match(call.result.content[0].text, /^Unknown provider "nope"\. Known: firecrawl, brave/);
});

test("tools/call web_search 走假 curl：解析出命中并回 structuredContent", { skip: SKIP }, async (t) => {
	const bin = mkdtempSync(join(tmpdir(), "websearch-mcp-"));
	const curl = join(bin, "curl");
	writeFileSync(
		curl,
		[
			"#!/bin/sh",
			`printf '%s' '{"success":true,"data":{"web":[{"url":"https://example.com/a","title":"Fake result","description":"fake snippet"}]}}'`,
			`printf '\\n--HTTP_STATUS--200'`,
			"",
		].join("\n"),
	);
	chmodSync(curl, 0o755);

	const { server } = await connected(t, {
		PATH: `${bin}:${process.env.PATH}`,
		FIRECRAWL_API_KEY: "fc-test-key-0123456789",
		WEBSEARCH_TIMEOUT_MS: "10000",
	});
	const call = await server.send("tools/call", { name: "web_search", arguments: { query: "hello", provider: "firecrawl", limit: 3 } });
	assert.equal(call.result.isError, undefined, call.result.content[0].text);
	const text = call.result.content[0].text;
	assert.match(text, /Provider: Firecrawl \| query: "hello" \| 1 result\(s\)/);
	assert.match(text, /Fake result/);
	assert.match(text, /https:\/\/example\.com\/a/);
	assert.equal(call.result.structuredContent.provider, "firecrawl");
	assert.equal(call.result.structuredContent.results[0].url, "https://example.com/a");
	assert.equal(call.result.structuredContent.attempts[0].ok, true);
});

test("握手与分发走共享骨架（mcp-stdio-server）：坏 JSON -32700、未知方法 -32601、未知工具是 isError", { skip: SKIP }, async (t) => {
	const { server } = await connected(t);

	const unknownMethod = await server.send("resources/list");
	assert.equal(unknownMethod.error.code, -32601);

	// 坏 JSON 的响应 id 是 null，`send()` 按 id 等不到 —— 直接写半条帧，再等 id=null 的 -32700。
	server.child.stdin.write('{"jsonrpc":"2.0",\n');
	const parseError = await server.waitFor((message) => message.error?.code === -32700);
	assert.equal(parseError.id, null);

	// 未知工具按 isError 结果回（与 wechat 网关同一口径），不是协议错误：客户端不会因此重连。
	const badTool = await server.send("tools/call", { name: "web_nope", arguments: {} });
	assert.equal(badTool.error, undefined);
	assert.equal(badTool.result.isError, true);
	assert.match(badTool.result.content[0].text, /^Unknown tool: web_nope\./);
});

test("tools/call web_search 真网络（AnySearch 匿名）：失败则诚实跳过", { skip: SKIP }, async (t) => {
	const { server } = await connected(t, { WEBSEARCH_TIMEOUT_MS: "10000" });
	const call = await server.send("tools/call", { name: "web_search", arguments: { query: "hello world", provider: "anysearch", limit: 1, includeContent: false } });
	if (call.result.isError) {
		// `t.skip()` 只标状态、不停执行：少了这个 return，断网时这条会变成假红（2026-12-09 实测无外网）
		t.skip(`AnySearch unreachable from here: ${call.result.content[0].text.split("\n")[0]}`);
		return;
	}
	assert.match(call.result.content[0].text, /Provider: AnySearch/);
	assert.ok(Array.isArray(call.result.structuredContent.results));
});
