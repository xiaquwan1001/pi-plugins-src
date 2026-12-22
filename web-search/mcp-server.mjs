#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * Thin MCP stdio entry for pi-web-search-local.
 *
 * Transport/dispatch live in `web-search-core` (+ `mcp-stdio-server`); this wrapper keeps the
 * exported bin `pi-web-search-mcp`, the `web-search` server identity, and the protocol version
 * list that `tests/contracts/contract-check.mjs` (C18) compares verbatim with pi-mcp.
 */
import { createRequire } from "node:module";

import { isTypeScriptUnsupported, registerTsStrip } from "web-search-core/ts-strip";

const require = createRequire(import.meta.url);

/** Protocol revisions the handshake implements (same shapes across initialize/tools/list). */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "web-search", version: require("./package.json").version };

try {
	registerTsStrip(import.meta.url);
} catch (error) {
	if (isTypeScriptUnsupported(error)) {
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

const { serveWebSearchMcp } = await import("web-search-core/mcp");
await serveWebSearchMcp({
	protocolVersions: PROTOCOL_VERSIONS,
	serverInfo: SERVER_INFO,
	log: (message) => console.error(message),
});
