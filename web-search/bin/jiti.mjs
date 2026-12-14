/**
 * Loads this package's TypeScript sources (providers/config/client/tools) from the plain-Node
 * entry points (bin/websearch.mjs, mcp-server.mjs) through jiti.
 *
 * jiti is this package's declared dependency and the only lookup performed here. It stays
 * necessary: the MCP server's `bin` is installed under node_modules, where Node refuses to strip
 * TypeScript types, so the sources must be compiled by jiti. There is no fallback to another
 * package's dependencies — an installed package has its own node_modules next to it, and a source
 * checkout gets jiti from `npm install`.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** Absolute path of the declared jiti dependency, or undefined when it is not installed here. */
export function resolveJiti() {
	try {
		return require.resolve("jiti");
	} catch {
		return undefined;
	}
}

/** createJiti() bound to the resolved jiti, or a throw with an actionable message. */
export function loadSourceJiti(url) {
	const jitiPath = resolveJiti();
	if (!jitiPath) {
		throw new Error("jiti is required to load this package's TypeScript sources. Install it with: npm i jiti");
	}
	const { createJiti } = require(jitiPath);
	return createJiti(url);
}
