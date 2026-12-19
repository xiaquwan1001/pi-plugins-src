#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * MCP stdio server for the web-search provider registry.
 *
 * Framing (newline-delimited JSON-RPC 2.0 on stdin/stdout, the MCP stdio transport used by
 * @earendil-works/pi-mcp), the error-code table and the `initialize` / `ping` / `tools/list` / `tools/call`
 * dispatch live in the workspace package `mcp-stdio-server`; this file keeps only the tools table,
 * `callTool` and the server identity. The tools themselves are the extension's (tools.ts), so parameters,
 * defaults and error text match the pi extension.
 *
 * The protocol revision list stays here on purpose: it is a fact about the MCP client, and
 * `tests/contracts/contract-check.mjs` (C18) reads this constant and compares it verbatim with the
 * installed pi-mcp. It must not move into the skeleton — the skeleton takes the versions as an argument
 * so that a standalone bin never has to assume a host package exists.
 *
 * Diagnostics go to stderr only — stdout carries the protocol.
 */
import { createRequire, register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { serveStdio } from "mcp-stdio-server";

import { spawnExec } from "./bin/exec.mjs";

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));

/** Protocol revisions the handshake below implements (they share the same initialize/tools shapes). */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "web-search", version: require("./package.json").version };

// 本包源码是 .ts：注册「擦类型」loader（见 bin/ts-strip-loader.mjs），之后用原生 import() 载入。
try {
	register("./bin/ts-strip-loader.mjs", import.meta.url);
} catch (error) {
	// 有的发行版 Node 编译时关掉了 TypeScript 支持（ERR_NO_TYPESCRIPT）；原因说清楚，不吞退出码。
	if (error?.code === "ERR_NO_TYPESCRIPT" || /TypeScript support/.test(String(error?.message))) {
		console.error(
			"web-search-mcp: this Node build has no built-in TypeScript support (ERR_NO_TYPESCRIPT).\n" +
				"Run it with an official Node build (nodejs.org / fnm / pi's bundled node), or point the command at one.\n" +
				`current executable: ${process.execPath} (${process.version})`,
		);
		process.exit(1);
	}
	console.error(`web-search-mcp: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
const tools = await import(pathToFileURL(join(HERE, "src", "tools.ts")).href);

/** Session-level memory shared by every web_fetch call in this server process (tools.ts Plan C). */
const markedDomains = new Set();

const TOOLS = [
	{ name: "web_search", description: tools.WEB_SEARCH_DESCRIPTION, inputSchema: tools.WEB_SEARCH_PARAMETERS, run: tools.runWebSearch },
	{ name: "web_fetch", description: tools.WEB_FETCH_DESCRIPTION, inputSchema: tools.WEB_FETCH_PARAMETERS, run: tools.runWebFetch },
	{ name: "web_providers", description: tools.WEB_PROVIDERS_DESCRIPTION, inputSchema: tools.WEB_PROVIDERS_PARAMETERS, run: tools.runWebProviders },
];

/** MCP tool result: `content` is mandatory (clients reject a result without it); `isError` is a result, not a protocol error. */
const textResult = (text, structuredContent, isError = false) => ({
	content: [{ type: "text", text }],
	...(structuredContent ? { structuredContent } : {}),
	...(isError ? { isError: true } : {}),
});

async function callTool(name, args, { progressToken, emit, signal }) {
	const entry = TOOLS.find((tool) => tool.name === name);
	// Unknown tool is an `isError` result rather than -32602, same as the wechat gateway: a client that treats
	// JSON-RPC errors as transport failures would otherwise reconnect instead of telling the model.
	if (!entry) return textResult(`Unknown tool: ${name}. Known: ${TOOLS.map((tool) => tool.name).join(", ")}`, undefined, true);

	let progress = 0;
	const onProgress =
		progressToken === undefined
			? undefined
			: (message) => {
					progress += 1;
					emit({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress, message } });
				};

	try {
		// `signal` 来自骨架的 `notifications/cancelled`：透进工具层，让在途 curl / Firefox 真的停下来
		// （否则取消只是客户端不再等，服务端照旧把 60s 跑完）。
		const outcome = await entry.run({ exec: spawnExec, cwd: process.cwd(), onProgress, markedDomains, signal }, args);
		return textResult(outcome.text, outcome.details);
	} catch (error) {
		// Tool failures are results with isError, not protocol errors (MCP spec).
		return textResult(error instanceof Error ? error.message : String(error), undefined, true);
	}
}

await serveStdio({
	serverInfo: SERVER_INFO,
	protocolVersions: PROTOCOL_VERSIONS,
	// `run` is the dispatcher's business, not the client's: tools/list must not carry it.
	tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
	callTool,
	instructions:
		"Multi-provider web search and article extraction over curl (Firecrawl, Brave, Exa, Tavily, Bright Data, AnySearch, local Firefox). web_search finds articles, web_fetch reads one URL, web_providers lists or tests backends.",
	log: (message) => console.error(message),
});
