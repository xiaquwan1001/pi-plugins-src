#!/usr/bin/env node
/**
 * MCP stdio server for the web-search provider registry.
 *
 * Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout, the MCP stdio framing used by
 * @earendil-works/pi-mcp: one JSON message per line, no Content-Length headers.
 * Implements exactly `initialize`, `notifications/initialized`, `ping`, `tools/list` and
 * `tools/call`; the tools themselves are the extension's (tools.ts), so parameters,
 * defaults and error text match the pi extension.
 *
 * Diagnostics go to stderr only — stdout carries the protocol.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnExec } from "./bin/exec.mjs";
import { loadSourceJiti } from "./bin/jiti.mjs";

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));

/** Protocol revisions the handshake below implements (they share the same initialize/tools shapes). */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0];
const SERVER_INFO = { name: "web-search", version: require("./package.json").version };

const JSON_RPC = {
	parseError: -32700,
	invalidRequest: -32600,
	methodNotFound: -32601,
	invalidParams: -32602,
	internalError: -32603,
};

let jiti;
try {
	jiti = loadSourceJiti(import.meta.url);
} catch (error) {
	console.error(`web-search-mcp: ${error.message}`);
	process.exit(1);
}
const tools = await jiti.import(join(HERE, "tools.ts"));

/** Session-level memory shared by every web_fetch call in this server process (tools.ts Plan C). */
const markedDomains = new Set();

const TOOLS = [
	{ name: "web_search", description: tools.WEB_SEARCH_DESCRIPTION, inputSchema: tools.WEB_SEARCH_PARAMETERS, run: tools.runWebSearch },
	{ name: "web_fetch", description: tools.WEB_FETCH_DESCRIPTION, inputSchema: tools.WEB_FETCH_PARAMETERS, run: tools.runWebFetch },
	{ name: "web_providers", description: tools.WEB_PROVIDERS_DESCRIPTION, inputSchema: tools.WEB_PROVIDERS_PARAMETERS, run: tools.runWebProviders },
];

/** Writes one JSON-RPC message as a line on stdout. */
function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
	send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
	send({ jsonrpc: "2.0", id, error: { code, message } });
}

function protocolVersionFor(requested) {
	return typeof requested === "string" && PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
}

async function callTool(id, params) {
	const name = params?.name;
	const entry = TOOLS.find((tool) => tool.name === name);
	if (!entry) {
		sendError(id, JSON_RPC.invalidParams, `Unknown tool: ${String(name)}`);
		return;
	}
	const args = params.arguments ?? {};
	if (typeof args !== "object" || Array.isArray(args)) {
		sendError(id, JSON_RPC.invalidParams, "tools/call arguments must be an object");
		return;
	}

	const progressToken = params._meta?.progressToken;
	let progress = 0;
	const onProgress =
		progressToken === undefined
			? undefined
			: (message) => {
					progress += 1;
					send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress, message } });
				};

	try {
		const outcome = await entry.run({ exec: spawnExec, cwd: process.cwd(), onProgress, markedDomains }, args);
		sendResult(id, { content: [{ type: "text", text: outcome.text }], structuredContent: outcome.details });
	} catch (error) {
		// Tool failures are results with isError, not protocol errors (MCP spec).
		const text = error instanceof Error ? error.message : String(error);
		sendResult(id, { content: [{ type: "text", text }], isError: true });
	}
}

async function handle(message) {
	const id = message.id;
	const isRequest = id !== undefined && id !== null;
	const method = message.method;

	if (method === undefined) {
		if (isRequest) sendError(id, JSON_RPC.invalidRequest, "Missing method");
		return;
	}
	// Notifications (no id) never get a response.
	if (!isRequest) return;

	switch (method) {
		case "initialize":
			sendResult(id, {
				protocolVersion: protocolVersionFor(message.params?.protocolVersion),
				capabilities: { tools: { listChanged: false } },
				serverInfo: SERVER_INFO,
				instructions:
					"Multi-provider web search and article extraction over curl (Firecrawl, Brave, Exa, Tavily, Bright Data, AnySearch, local Firefox). web_search finds articles, web_fetch reads one URL, web_providers lists or tests backends.",
			});
			return;
		case "ping":
			sendResult(id, {});
			return;
		case "tools/list":
			sendResult(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
			return;
		case "tools/call":
			await callTool(id, message.params);
			return;
		default:
			sendError(id, JSON_RPC.methodNotFound, `Method not found: ${method}`);
	}
}

async function main() {
	const pending = new Set();
	let buffer = "";

	const onLine = (line) => {
		const text = line.trim();
		if (!text) return;
		let message;
		try {
			message = JSON.parse(text);
		} catch {
			sendError(null, JSON_RPC.parseError, "Invalid JSON");
			return;
		}
		if (typeof message !== "object" || message === null || Array.isArray(message) || message.jsonrpc !== "2.0") {
			sendError(message?.id ?? null, JSON_RPC.invalidRequest, "Invalid JSON-RPC 2.0 message");
			return;
		}
		const work = handle(message)
			.catch((error) => {
				if (message.id !== undefined && message.id !== null) {
					sendError(message.id, JSON_RPC.internalError, error instanceof Error ? error.message : String(error));
				}
			})
			.finally(() => pending.delete(work));
		pending.add(work);
	};

	// Requests are handled concurrently, like the transport allows; only the line framing is ordered.
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk) => {
		buffer += chunk;
		let newline;
		while ((newline = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			onLine(line);
		}
	});
	process.stdin.on("end", () => {
		if (buffer.trim()) onLine(buffer);
		buffer = "";
		void Promise.allSettled([...pending]).then(() => process.exit(0));
	});
	for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
}

await main();
