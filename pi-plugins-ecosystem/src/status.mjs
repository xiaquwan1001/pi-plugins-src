/**
 * status —— compare the catalog against what this machine actually declares.
 *
 * Read-only by construction: this module never writes a settings file, never runs `pi install`
 * and never touches the agent dir. `addCommands()` only *composes* the commands; running them
 * is the CLI's explicit `--run` choice.
 */
import fs from "node:fs";
import path from "node:path";

import { installSpec, installable } from "./catalog.mjs";
import { installedPackages } from "./settings.mjs";

/**
 * @returns {{catalog, installed: Array, missing: Array, libs: Array, others: Array, settingsFiles: string[]}}
 *   installed = catalog entries declared in settings, missing = installable entries not declared,
 *   libs = dependency-only packages (never installed by hand), others = declared packages outside this family.
 */
export function statusReport(catalog, options = {}) {
	const state = installedPackages(options);
	const byName = new Map(state.packages.map((p) => [p.name, p]));
	const installed = [];
	const missing = [];
	const libs = [];
	for (const entry of catalog.packages) {
		const hit = byName.get(entry.npm) ?? byName.get(entry.dir);
		if (hit) {
			installed.push({ entry, installed: hit, version: installedVersion(hit, state.agentDir) });
			byName.delete(entry.npm);
			byName.delete(entry.dir);
		} else if (entry.kind === "lib") {
			libs.push({ entry });
		} else if (entry.kind === "entry") {
			libs.push({ entry });
		} else {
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
		others: [...byName.values()],
	};
}

/** Installed version when it can be read (local package, or the npm tree pi installed into). */
export function installedVersion(hit, agentDir) {
	if (hit.version) return hit.version;
	const candidates = [];
	if (hit.path) candidates.push(hit.path);
	if (agentDir && hit.kind === "npm") candidates.push(path.join(agentDir, "npm", "node_modules", hit.name));
	for (const dir of candidates) {
		try {
			const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
			if (manifest?.version) return manifest.version;
		} catch {
			/* not readable: report unknown rather than guessing */
		}
	}
	return null;
}

const pad = (s, n) => (String(s).length >= n ? String(s) : String(s) + " ".repeat(n - String(s).length));

/** Human table of every package in the catalog. */
export function formatList(report) {
	const { catalog, installed, missing, libs } = report;
	const lines = [];
	const count = (tier) => catalog.packages.filter((p) => p.tier === tier).length;
	lines.push(
		`pi-plugins ecosystem — ${catalog.packages.length} packages: ` +
			`${count("core")} core, ${count("optional")} optional, ${count("lib")} dependency-only.`,
	);
	lines.push("");
	lines.push(`${pad("package", 26)}${pad("version", 10)}${pad("tier", 10)}${pad("state", 14)}what it does`);
	for (const p of catalog.packages) {
		const state = installed.some((i) => i.entry.npm === p.npm)
			? "installed"
			: p.kind === "lib"
				? "dependency"
				: "not installed";
		lines.push(`${pad(p.npm, 26)}${pad(p.version, 10)}${pad(p.tier, 10)}${pad(state, 14)}${p.summary}`);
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
	const total = catalog.packages.filter((p) => p.kind !== "lib" && p.kind !== "entry").length;
	const have = installed.filter((i) => i.entry.kind !== "lib" && i.entry.kind !== "entry").length;
	const lines = [];
	lines.push(`pi-plugins ecosystem: ${have}/${total} installable packages declared`);
	const coreMissing = missing.filter((m) => m.entry.tier === "core").map((m) => m.entry.npm);
	const optionalMissing = missing.filter((m) => m.entry.tier === "optional").map((m) => m.entry.npm);
	if (coreMissing.length > 0) lines.push(`core not installed: ${coreMissing.join(", ")}`);
	if (optionalMissing.length > 0) lines.push(`optional (needs a service): ${optionalMissing.join(", ")}`);
	if (coreMissing.length === 0 && optionalMissing.length === 0) lines.push("every package in the catalog is declared");
	if (others.length > 0) lines.push(`other packages in settings: ${others.map((o) => o.name).join(", ")}`);
	lines.push(
		settingsFiles.length > 0
			? `read: ${settingsFiles.join(", ")}`
			: "no settings.json found — nothing of this family is declared yet",
	);
	lines.push("install one: pi install npm:<package>@<version>  |  full list: pi-ecosystem list");
	return lines.join("\n");
}

/**
 * Doctor: check the things that actually break on another machine — a declared local path that
 * no longer exists, a version that drifted from the catalog, a required lib that is not next to
 * the package. Unknown is reported as skip, never as ok.
 */
export function doctorReport(report, { exists = fs.existsSync } = {}) {
	const checks = [];
	const level = (lvl, subject, message) => checks.push({ level: lvl, subject, message });
	for (const { entry, installed, version } of report.installed) {
		if (installed.kind === "local") {
			if (!exists(installed.path)) {
				level("fail", entry.npm, `declared local path does not exist: ${installed.path}`);
			} else {
				level("ok", entry.npm, `local package at ${installed.path}`);
			}
		} else {
			level("ok", entry.npm, `${installed.kind} source ${installed.source}`);
		}
		if (version && version !== entry.version) {
			level("warn", entry.npm, `installed ${version} != catalog ${entry.version}`);
		} else if (!version) {
			level("skip", entry.npm, "installed version unknown (pi manages this tree)");
		}
		for (const dep of entry.requires) {
			const declared = report.installed.some((i) => i.entry.npm === dep) || report.libs.some((l) => l.entry.npm === dep);
			if (declared) {
				level("ok", entry.npm, `dependency ${dep} is in the catalog`);
				continue;
			}
			const nextTo = installed.path ? path.join(installed.path, "node_modules", dep) : null;
			if (nextTo && exists(nextTo)) {
				level("ok", entry.npm, `dependency ${dep} resolves next to the package`);
			} else {
				level("warn", entry.npm, `dependency ${dep} is neither declared nor resolvable next to the package`);
			}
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

/** The exact `pi install` commands for a selection; nothing is executed here. */
export function addCommands(catalog, { tier } = {}) {
	const tiers = tier ? [tier] : undefined;
	return installable(catalog, tiers ?? ["core", "optional"]).map((p) => ({
		npm: p.npm,
		command: ["pi", "install", installSpec(p)],
	}));
}
