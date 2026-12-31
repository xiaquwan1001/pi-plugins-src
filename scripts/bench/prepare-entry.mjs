import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// Child-only setup, before timing or wrapping timers. Never install a loader for unrelated entries.
export async function prepareEntry({ npm, entryPath }) {
	if (npm !== "pi-web-search-local") return;
	// Even a lookup before the host injects its fake pi.exec cannot reach the user's secret-tool.
	process.env.PATH = fileURLToPath(new URL("./shims/", import.meta.url));
	// Resolve from the extension, not the bench package: the core need not be hoisted.
	const loader = createRequire(entryPath).resolve("web-search-core/ts-strip");
	const { registerTsStrip } = await import(pathToFileURL(loader).href);
	registerTsStrip(import.meta.url);
}
