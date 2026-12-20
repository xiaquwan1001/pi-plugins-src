// Lets the bins load this package's .ts sources even when installed under node_modules:
// Node's built-in type stripping refuses .ts files inside node_modules
// (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so strip the types here through the official
// node:module API and Node no longer takes that internal path.
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

export async function load(url, context, nextLoad) {
	if (!url.endsWith(".ts")) return nextLoad(url, context);
	const source = await readFile(new URL(url), "utf8");
	return { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true };
}
