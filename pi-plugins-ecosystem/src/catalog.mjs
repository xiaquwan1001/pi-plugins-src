/**
 * catalog —— the package catalog shipped with this entry package.
 *
 * The catalog is curated. The monorepo checks package identity, dependencies and
 * retirement against its manifests and registry with `scripts/check-catalog.mjs`.
 * Versions are deliberately not recorded here (only git history / `npm view` /
 * `pi list` know them). Everything here is pure and offline so the CLI, the extension
 * and the tests share one reading of the same file.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CATALOG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "catalog.json");

export const KINDS = ["entry", "plugin", "tool", "lib"];
export const TIERS = ["entry", "core", "optional", "lib", "retired"];

/** Read and parse the catalog. A missing or broken file is an error, never an empty catalog. */
export function loadCatalog(file = CATALOG_PATH) {
	const raw = fs.readFileSync(file, "utf8");
	const catalog = JSON.parse(raw);
	const problems = catalogChecks(catalog);
	if (problems.length > 0) {
		throw new Error(`invalid catalog ${file}: ${problems.join("; ")}`);
	}
	return catalog;
}

/** Structural checks; returns a list of problems (empty = valid). */
export function catalogChecks(catalog) {
	const problems = [];
	if (catalog?.schemaVersion !== 1) problems.push("schemaVersion must be 1");
	if (typeof catalog?.entryPackage !== "string" || !catalog.entryPackage) problems.push("entryPackage missing");
	if (!Array.isArray(catalog?.packages) || catalog.packages.length === 0) {
		problems.push("packages must be a non-empty array");
		return problems;
	}
	const npmNames = new Set();
	const retired = new Set();
	const dirs = new Set();
	for (const [i, p] of catalog.packages.entries()) {
		const at = `packages[${i}]`;
		if (!p || typeof p !== "object") {
			problems.push(`${at} is not an object`);
			continue;
		}
		for (const key of ["dir", "npm", "summary"]) {
			if (typeof p[key] !== "string" || !p[key].trim()) problems.push(`${at}.${key} missing`);
		}
		if ("version" in p) problems.push(`${at}.version must not be recorded (versions live in git / npm view / pi list)`);
		if (!KINDS.includes(p.kind)) problems.push(`${at}.kind must be one of ${KINDS.join("/")}`);
		if (!TIERS.includes(p.tier)) problems.push(`${at}.tier must be one of ${TIERS.join("/")}`);
		if (!Array.isArray(p.loadsAs) || p.loadsAs.length === 0) problems.push(`${at}.loadsAs must be a non-empty array`);
		if (!Array.isArray(p.requires)) problems.push(`${at}.requires must be an array`);
		if ("conflictsWith" in p && (!Array.isArray(p.conflictsWith) || !p.conflictsWith.length ||
			p.conflictsWith.some((name) => typeof name !== "string" || !name.trim() || name === p.npm))) {
			problems.push(`${at}.conflictsWith must list other package names`);
		}
		if (npmNames.has(p.npm)) problems.push(`${at}.npm duplicated: ${p.npm}`);
		if (dirs.has(p.dir)) problems.push(`${at}.dir duplicated: ${p.dir}`);
		if (p.tier === "retired") retired.add(p.npm);
		npmNames.add(p.npm);
		dirs.add(p.dir);
	}
	for (const [i, p] of catalog.packages.entries()) {
		if (!Array.isArray(p?.requires)) continue;
		for (const dep of p.requires) {
			if (retired.has(dep)) problems.push(`packages[${i}].requires names a retired package: ${dep}`);
			if (!npmNames.has(dep)) problems.push(`packages[${i}].requires names an unknown package: ${dep}`);
		}
	}
	const entry = catalog.packages.find((p) => p?.npm === catalog.entryPackage);
	if (!entry) problems.push(`entryPackage ${catalog.entryPackage} is not in packages`);
	return problems;
}

/** Resolve an entry by npm name, directory name or a loose case-insensitive match. */
export function findEntry(catalog, name) {
	const want = String(name).trim().toLowerCase();
	return (
		catalog.packages.find((p) => p.npm.toLowerCase() === want) ??
		catalog.packages.find((p) => p.dir.toLowerCase() === want) ??
		catalog.packages.find((p) => p.npm.toLowerCase().includes(want) || p.dir.toLowerCase().includes(want)) ??
		null
	);
}

/** Bulk targets only. Packages with conflicts require a deliberate, named selection. */
export function installable(catalog, tiers = TIERS) {
	return catalog.packages.filter((p) => p.kind !== "lib" && p.tier !== "retired" && !p.conflictsWith && tiers.includes(p.tier));
}

/** `npm:<name>` for one entry (version is deliberately not bound). */
export function installSpec(entry) {
	if (entry.tier === "retired") throw new Error(`${entry.npm} is retired; do not enable it`);
	return `npm:${entry.npm}`;
}

/** npm name out of a settings source string, or null when the source is not an npm spec. */
export function npmNameFromSource(source) {
	const s = String(source ?? "").trim();
	if (!s.startsWith("npm:")) return null;
	const rest = s.slice(4);
	const at = rest.startsWith("@") ? rest.indexOf("@", 1) : rest.indexOf("@");
	return (at === -1 ? rest : rest.slice(0, at)).trim() || null;
}
