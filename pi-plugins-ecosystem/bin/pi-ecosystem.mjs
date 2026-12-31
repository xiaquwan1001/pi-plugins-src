#!/usr/bin/env node
/**
 * pi-ecosystem —— the one entry to the pi-plugins family.
 *
 *   pi-ecosystem list              every package in the catalog, with tier and install state
 *   pi-ecosystem status            installed vs missing (what `/ecosystem` shows in a session)
 *   pi-ecosystem add [names...]    print the `pi install` lines (--run executes them)
 *   pi-ecosystem doctor            check declared paths and missing dependencies
 *   pi-ecosystem json              the same data for scripts
 *
 * Options: --agent-dir <dir>, --cwd <dir>, --json, --tier core|optional, --run, --all
 * Exit codes: 0 ok, 1 doctor found a failure, 2 usage error.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

import { findEntry, installSpec, loadCatalog } from "../src/catalog.mjs";
import {
	addCommands,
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
		"  add [names...]       print `pi install npm:<pkg>` lines for names,",
		"                       or for --tier core|optional (bulk skips packages with conflicts)",
		"  doctor               check local paths, required libs",
		"  json                 machine-readable status",
		"",
		"options:",
		"  --agent-dir <dir>    agent dir to read (default: $PI_CODING_AGENT_DIR or ~/.pi/agent)",
		"  --cwd <dir>          project dir whose .pi/settings.json is read too",
		"  --all                only missing core and optional packages",
		"  --tier <t>           core | optional",
		"  --run                actually run the printed install commands",
		"  --json               JSON output for list/status/doctor",
	].join("\n");
}

function parseArgs(argv) {
	const opts = { command: argv[0] ?? "status", names: [], agentDir: undefined, cwd: process.cwd(), tier: undefined, run: false, json: false };
	for (let i = 1; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--agent-dir") opts.agentDir = argv[++i];
		else if (a === "--cwd") opts.cwd = argv[++i];
		else if (a === "--tier") opts.tier = argv[++i];
		else if (a === "--run") opts.run = true;
		else if (a === "--json") opts.json = true;
		else if (a === "--all") opts.names.push("--all");
		else if (a === "-h" || a === "--help") opts.command = "help";
		else if (a.startsWith("--")) throw new Error(`unknown option: ${a}`);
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
	const report = statusReport(catalog, { agentDir: opts.agentDir, cwd: opts.cwd });

	switch (opts.command) {
		case "list": {
			process.stdout.write(`${opts.json ? JSON.stringify(catalog, null, 2) : formatList(report)}\n`);
			return 0;
		}
		case "status": {
			if (opts.json) {
				process.stdout.write(`${JSON.stringify(jsonStatus(report), null, 2)}\n`);
			} else {
				process.stdout.write(`${formatStatus(report)}\n`);
			}
			return 0;
		}
		case "json": {
			process.stdout.write(`${JSON.stringify(jsonStatus(report), null, 2)}\n`);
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
			const all = opts.names.includes("--all");
			if (all && (opts.names.length !== 1 || opts.tier)) throw new Error("use --all without names or --tier");
			const selection = all
				? report.missing.map(({ entry }) => commandFor(entry))
				: selectNames(report, opts.names, opts.tier);
			if (selection.length === 0) {
				process.stderr.write(`nothing selected; pass package names or --tier core|optional\n`);
				return 2;
			}
			for (const run of selection) {
				process.stdout.write(`${run.command.join(" ")}\n`);
				if (opts.run) {
					execFileSync(run.command[0], run.command.slice(1), {
						stdio: "inherit", cwd: opts.cwd,
						env: { ...process.env, PI_CODING_AGENT_DIR: path.resolve(report.agentDir) },
					});
				}
			}
			if (!opts.run) {
				process.stdout.write(`\n# ${selection.length} command(s); add --run to execute them\n`);
			}
			return 0;
		}
		default: {
			process.stderr.write(`unknown command: ${opts.command}\n\n${usage()}\n`);
			return 2;
		}
	}
}

function commandFor(entry) {
	if (entry.tier === "retired") throw new Error(`${entry.npm} is retired; do not enable it`);
	if (entry.kind === "lib") throw new Error(`${entry.npm} is dependency-only; installing it by hand is not needed`);
	return { npm: entry.npm, command: ["pi", "install", installSpec(entry)] };
}

function selectNames(report, names, tier) {
	const { catalog } = report;
	if (names.length === 0) return addCommands(catalog, { tier });
	return names.map((name) => {
		const entry = findEntry(catalog, name);
		if (!entry) throw new Error(`unknown package: ${name} (run: pi-ecosystem list)`);
		if (entry.conflictsWith && name !== entry.npm) throw new Error(`use the exact package name: ${entry.npm}`);
		const conflict = declaredConflict(entry, report);
		if (conflict) throw new Error(`${entry.npm} conflicts with declared package ${conflict}; choose only one provider`);
		return commandFor(entry);
	});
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
