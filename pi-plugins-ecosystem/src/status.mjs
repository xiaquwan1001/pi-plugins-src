/**
 * status —— compare the catalog against what this machine actually declares.
 *
 * Read-only: installation and activation belong to Pi.
 */
import fs from "node:fs";
import { findPackageJSON } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { installable } from "./catalog.mjs";
import { installedPackages, packageInfo } from "./settings.mjs";

// Directory names and repository tails are hints, never package identities.
const packageName = (p) => (p.kind === "npm" || p.hasManifestName) ? p.name : null;

/**
 * @returns {{catalog, installed: Array, missing: Array, libs: Array, others: Array, settingsFiles: string[]}}
 *   installed = catalog entries declared in settings, missing = installable entries not declared,
 *   libs = dependency-only packages (never installed by hand), others = declared packages outside this family.
 */
export function statusReport(catalog, options = {}) {
	const state = installedPackages(options);
	const byName = Map.groupBy(state.packages, packageName);
	const installed = [];
	const missing = [];
	const libs = [];
	const targets = new Set(installable(catalog, ["core", "optional"]));
	for (const entry of catalog.packages) {
		const hits = byName.get(entry.npm);
		if (hits) {
			for (const hit of hits) installed.push({ entry, installed: hit, version: installedVersion(hit) });
			byName.delete(entry.npm);
		} else if (entry.kind === "lib") {
			libs.push({ entry });
		} else if (targets.has(entry)) {
			missing.push({ entry });
		}
	}
	return {
		catalog,
		agentDir: state.agentDir,
		settingsFiles: state.settingsFiles,
		installed,
		missing,
		libs,
		others: [...byName.values()].flat(),
	};
}

/** Installed version when it can be read (local package, or the npm tree pi installed into). */
export function installedVersion(hit) {
	if (hit.version || !hit.path) return hit.version ?? null;
	const info = packageInfo(hit.path);
	return info?.name === hit.name ? info?.version ?? null : null;
}

const pad = (s, n) => (String(s).length >= n ? String(s) : String(s) + " ".repeat(n - String(s).length));

/** Human table of every package in the catalog. */
export function formatList(report) {
	const { catalog, installed, libs } = report;
	const lines = [];
	const count = (tier) => catalog.packages.filter((p) => p.tier === tier).length;
	lines.push(
		`pi-plugins ecosystem — ${catalog.packages.length} packages: ` +
			`${count("core")} core, ${count("optional")} optional, ${count("lib")} dependency-only, ` +
			`${count("entry")} entry, ${count("retired")} retired.`,
	);
	lines.push("");
	lines.push(`${pad("package", 26)}${pad("tier", 10)}${pad("state", 14)}what it does`);
	for (const p of catalog.packages) {
		const state = installed.some((i) => i.entry.npm === p.npm)
			? "installed"
			: p.kind === "lib"
				? "dependency"
				: "not installed";
		lines.push(`${pad(p.npm, 26)}${pad(p.tier, 10)}${pad(state, 14)}${p.summary}`);
		if (p.needs) lines.push(`${pad("", 26)}needs: ${p.needs}`);
	}
	if (libs.length > 0) {
		lines.push("");
		lines.push(
			`dependency-only (npm pulls them in, do not install by hand): ${libs.map((l) => l.entry.npm).join(", ")}`,
		);
	}
	return lines.join("\n");
}

/** Short "installed vs missing" view, the one `/ecosystem` shows. */
export function formatStatus(report) {
	const { catalog, installed, missing, others, settingsFiles } = report;
	const total = installable(catalog, ["core", "optional"]).length;
	const have = total - missing.length;
	const lines = [];
	lines.push(`pi-plugins ecosystem: ${have}/${total} installable packages declared`);
	const coreMissing = missing.filter((m) => m.entry.tier === "core").map((m) => m.entry.npm);
	const optionalMissing = missing.filter((m) => m.entry.tier === "optional").map((m) => m.entry.npm);
	if (coreMissing.length > 0) lines.push(`core not installed: ${coreMissing.join(", ")}`);
	if (optionalMissing.length > 0) lines.push(`optional not installed: ${optionalMissing.join(", ")}`);
	if (coreMissing.length === 0 && optionalMissing.length === 0) lines.push("every installable package is declared");
	const retired = installed.filter((i) => i.entry.tier === "retired").map((i) => i.entry.npm);
	if (retired.length) lines.push(`retired but still declared: ${retired.join(", ")}`);
	if (others.length > 0) lines.push(`other packages in settings: ${others.map((o) => o.name).join(", ")}`);
	lines.push(
		settingsFiles.length > 0
			? `read: ${settingsFiles.join(", ")}`
			: "no settings.json found — nothing of this family is declared yet",
	);
	lines.push("install one: pi install npm:<package>  |  full list: pi-ecosystem list  |  installed versions: pi list");
	return lines.join("\n");
}

// Check manifests from the consumer, not from this CLI. Node follows nested and
// hoisted packages, including packages that do not export ./package.json. Never import code.
function hasManifest(file, name) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"))?.name === name;
	} catch {
		return false;
	}
}

function dependencyPresent(dir, name) {
	try {
		const base = pathToFileURL(path.join(fs.realpathSync(dir), "package.json"));
		return hasManifest(findPackageJSON(name, base), name);
	} catch {
		return false;
	}
}

/** Check declarations, including providers outside the catalog, without loading them. */
export function declaredConflict(entry, report) {
	return entry.conflictsWith?.find((name) =>
		report.others.some((p) => packageName(p) === name) || report.installed.some((p) => p.entry.npm === name));
}

/**
 * Doctor: check the things that actually break on another machine — a declared local path that
 * no longer exists, a required lib that is not next to the package. Unknown is reported as skip,
 * never as ok.
 */
export function doctorReport(report, { exists = fs.existsSync } = {}) {
	const checks = [];
	const level = (lvl, subject, message) => checks.push({ level: lvl, subject, message });
	for (const p of report.others) {
		if (p.kind !== "local" || p.hasManifestName) continue;
		const entry = report.catalog.packages.find((e) => e.dir === p.name || e.npm === p.name);
		if (!entry) continue;
		const reason = p.exists ? "missing or unreadable package.json" : "declared local path does not exist";
		level("fail", entry.npm, `${reason}: ${p.path}`);
	}
	for (const [entry, hits] of Map.groupBy(report.installed, (i) => i.entry)) {
		if (hits.length > 1) {
			const sources = hits.map(({ installed: p, version }) => `${p.scope} ${p.path} (${version ?? "unknown"})`);
			level("fail", entry.npm, `multiple sources; check pi list before migrating: ${sources.join("; ")}`);
		}
	}
	for (const { entry, installed } of report.installed) {
		const conflict = declaredConflict(entry, report);
		if (conflict) {
			const advice = entry.tier === "retired" ? "remove the retired declaration" : "choose only one provider";
			level("warn", entry.npm, `conflicts with declared package ${conflict}; ${advice}`);
		}
		if (entry.tier === "retired") level("warn", entry.npm, "retired package still declared");
		if (!installed.path) {
			level("skip", entry.npm, `cannot verify dependencies of a ${installed.kind} source without an install path`);
			continue;
		}
		if (!exists(installed.path)) {
			if (installed.kind === "local") level("fail", entry.npm, `declared local path does not exist: ${installed.path}`);
			else level("warn", entry.npm, "not found in the managed npm tree; legacy global installs not checked");
			continue;
		}
		if (!hasManifest(path.join(installed.path, "package.json"), entry.npm)) {
			level("fail", entry.npm, "missing, unreadable or mismatched package.json");
			continue;
		}
		level("ok", entry.npm, `verified ${installed.kind} package manifest`);
		for (const dep of entry.requires) {
			if (dependencyPresent(installed.path, dep)) level("ok", entry.npm, `dependency ${dep} found`);
			else level("warn", entry.npm, `dependency ${dep} not found from the package`);
		}
	}
	for (const { entry } of report.missing.filter((m) => m.entry.tier === "core")) {
		level("warn", entry.npm, "core package not installed");
	}
	if (report.installed.length === 0) level("skip", "settings", "nothing of this family is declared on this machine");
	return { checks, counts: countLevels(checks) };
}

export function countLevels(checks) {
	const counts = { ok: 0, warn: 0, fail: 0, skip: 0 };
	for (const c of checks) counts[c.level] += 1;
	return counts;
}

export function formatDoctor(report) {
	const { checks, counts } = report;
	return [
		`doctor: ${counts.ok} ok, ${counts.warn} warn, ${counts.fail} fail, ${counts.skip} skip`,
		...checks.filter((c) => c.level !== "ok").map((c) => `  ${c.level.padEnd(4)} ${c.subject}: ${c.message}`),
	].join("\n");
}
