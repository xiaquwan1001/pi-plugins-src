#!/usr/bin/env node
/**
 * pi-ecosystem —— the one entry to the pi-plugins family.
 *
 *   pi-ecosystem list              every package in the catalog, with tier and install state
 *   pi-ecosystem status            installed vs missing (what `/ecosystem` shows in a session)
 *   pi-ecosystem add [names...]    preview native `pi install` commands
 *   pi-ecosystem doctor            check declared paths and missing dependencies
 *   pi-ecosystem json              the same data for scripts
 *
 * Options: --agent-dir <dir>, --cwd <dir>, --json, --tier core|optional, --all
 * Exit codes: 0 ok, 1 doctor found a failure, 2 usage error.
 */
import { installSpec, loadCatalog } from "../src/catalog.mjs";
import {
	declaredConflict,
	doctorReport,
	formatDoctor,
	formatList,
	formatStatus,
	statusReport,
} from "../src/status.mjs";

function usage() {
	return [
		"pi-ecosystem — one entry to the pi-plugins family",
		"",
		"usage: pi-ecosystem <list|status|add|doctor|json> [options]",
		"",
		"  list                 all packages: tier, declaration state, one-liner",
		"  status               installed vs missing (same as the /ecosystem command)",
		"  add [names...]       preview missing core packages or exact npm names",
		"                       skips existing declarations; install separately with pi install",
		"  doctor               check local paths, required libs",
		"  json                 machine-readable status",
		"",
		"options:",
		"  --agent-dir <dir>    agent dir to read (default: $PI_CODING_AGENT_DIR or ~/.pi/agent)",
		"  --cwd <dir>          project dir whose .pi/settings.json is read too",
		"  --all                only missing core and optional packages",
		"  --tier <t>           core (default) | optional; use names, --tier or --all separately",
		"  --json               JSON output for list/status/doctor",
	].join("\n");
}

function parseArgs(argv) {
	const opts = { command: argv[0] ?? "status", names: [], agentDir: undefined, cwd: process.cwd(), tier: undefined, json: false };
	for (let i = 1; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--agent-dir" || a === "--cwd") {
			const dir = argv[++i];
			if (!dir?.trim() || dir.startsWith("--")) throw new Error(`${a} requires a directory`);
			opts[a === "--agent-dir" ? "agentDir" : "cwd"] = dir;
		} else if (a === "--tier" || a === "--all") {
			if (opts.tier) throw new Error("choose only one of --tier or --all");
			opts.tier = a === "--all" ? "all" : argv[++i];
			if (a === "--tier" && !["core", "optional"].includes(opts.tier)) throw new Error("--tier requires core or optional");
		} else if (a === "--run") throw new Error("--run was removed; review add output and use pi install directly");
		else if (a === "--json") opts.json = true;
		else if (a === "-h" || a === "--help") opts.command = "help";
		else if (a.startsWith("--")) throw new Error(`unknown option: ${a}`);
		else if (!a.trim()) throw new Error("empty package name");
		else opts.names.push(a);
	}
	return opts;
}

function main(argv) {
	const opts = parseArgs(argv);
	if (opts.command === "help") {
		process.stdout.write(`${usage()}\n`);
		return 0;
	}
	const catalog = loadCatalog();
	const report = statusReport(catalog, { agentDir: opts.agentDir, cwd: opts.cwd, strict: opts.command === "add" });

	switch (opts.command) {
		case "list": {
			process.stdout.write(`${opts.json ? JSON.stringify(catalog, null, 2) : formatList(report)}\n`);
			return 0;
		}
		case "status":
		case "json": {
			const json = opts.json || opts.command === "json";
			process.stdout.write(`${json ? JSON.stringify(jsonStatus(report), null, 2) : formatStatus(report)}\n`);
			return 0;
		}
		case "doctor": {
			const doctor = doctorReport(report);
			process.stdout.write(
				`${opts.json ? JSON.stringify({ ...jsonStatus(report), checks: doctor.checks, counts: doctor.counts }, null, 2) : formatDoctor(doctor)}\n`,
			);
			return doctor.counts.fail > 0 ? 1 : 0;
		}
		case "add": {
			const specs = selectEntries(report, opts).map(installSpec);
			for (const spec of specs) process.stdout.write(`pi install ${spec}\n`);
			return 0;
		}
		default: {
			process.stderr.write(`unknown command: ${opts.command}\n\n${usage()}\n`);
			return 2;
		}
	}
}

function selectEntries(report, { names, tier }) {
	if (!names.length) {
		return report.missing
			.filter(({ entry }) => tier === "all" || entry.tier === (tier ?? "core"))
			.map(({ entry }) => entry);
	}
	if (tier) throw new Error("use package names without --tier or --all");
	return [...new Set(names)].map((name) => {
		const entry = report.catalog.packages.find((p) => p.npm === name);
		if (!entry) throw new Error(`unknown package: ${name} (use the exact npm name from pi-ecosystem list)`);
		if (entry.tier === "retired") throw new Error(`${entry.npm} is retired; do not enable it`);
		if (entry.kind === "lib") throw new Error(`${entry.npm} is dependency-only; installing it by hand is not needed`);
		const conflict = declaredConflict(entry, report);
		if (conflict) throw new Error(`${entry.npm} conflicts with declared package ${conflict}; choose only one provider`);
		return entry;
	}).filter((entry) => !report.installed.some((item) => item.entry === entry));
}

function jsonStatus(report) {
	return {
		agentDir: report.agentDir,
		settingsFiles: report.settingsFiles,
		installed: report.installed.map((i) => ({
			npm: i.entry.npm,
			version: i.version,
			tier: i.entry.tier,
			source: i.installed.source,
			scope: i.installed.scope,
		})),
		missing: report.missing.map((m) => ({ npm: m.entry.npm, tier: m.entry.tier })),
		dependencyOnly: report.libs.map((l) => l.entry.npm),
		otherPackages: report.others.map((o) => ({ name: o.name, source: o.source, scope: o.scope })),
	};
}

try {
	process.exitCode = main(process.argv.slice(2));
} catch (error) {
	process.stderr.write(`pi-ecosystem: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 2;
}
