/**
 * Loads this package's TypeScript sources (providers/config/client/tools) from the plain-Node
 * entry points (bin/websearch.mjs, mcp-server.mjs) through jiti.
 *
 * jiti is this package's only runtime dependency, but when pi runs the package from a source
 * checkout nothing installs it locally. pi's own install tree ships jiti, so fall back to it,
 * located through the environment pi's launcher exports.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

/** Directories whose dependency trees are searched for jiti, in order. */
function piInstallDirs() {
	const dirs = [process.env.PI_PACKAGE_DIR, process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT];
	const root = process.env.PI_MANAGED_INSTALL_ROOT ?? join(homedir(), ".pi", "agent", "install");
	let version;
	try {
		version = readFileSync(join(root, "current-version"), "utf8").trim();
	} catch {
		/* fall through: the release dir is simply not searched */
	}
	if (version && existsSync(join(root, "releases", version))) dirs.push(join(root, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent"));
	return dirs.filter(Boolean);
}

/** Absolute path of jiti, or undefined when it is installed nowhere this process can see. */
export function resolveJiti() {
	try {
		return require.resolve("jiti");
	} catch {
		/* fall through */
	}
	for (const dir of piInstallDirs()) {
		try {
			return require.resolve("jiti", { paths: [dir] });
		} catch {
			/* try the next one */
		}
	}
	return undefined;
}

/** createJiti() bound to the resolved jiti, or a throw with an actionable message. */
export function loadSourceJiti(url) {
	const jitiPath = resolveJiti();
	if (!jitiPath) throw new Error("jiti is required to run this package from source. Install it with: npm install jiti");
	const { createJiti } = require(jitiPath);
	return createJiti(url);
}
