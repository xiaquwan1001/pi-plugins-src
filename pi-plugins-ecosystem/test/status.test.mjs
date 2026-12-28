import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadCatalog } from "../src/catalog.mjs";
import {
	addCommands,
	countLevels,
	doctorReport,
	formatList,
	formatStatus,
	installedVersion,
	statusReport,
} from "../src/status.mjs";

const catalog = loadCatalog();

/** Build an agent dir with the given package declarations. */
function fixture(packages, cwdPackages = null) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-eco-status-"));
	const agent = path.join(root, "agent");
	const cwd = path.join(root, "proj");
	fs.mkdirSync(agent, { recursive: true });
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ packages }));
	if (cwdPackages) fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: cwdPackages }));
	return { root, agent, cwd };
}

test("statusReport separates installed, missing, dependency-only and foreign packages", () => {
	const { agent, cwd } = fixture(["npm:pi-mailbox@0.14.0", "npm:pi-subagents@0.90.0"]);
	const report = statusReport(catalog, { agentDir: agent, cwd });
	assert.deepEqual(
		report.installed.map((i) => i.entry.npm),
		["pi-mailbox"],
	);
	assert.ok(report.missing.some((m) => m.entry.npm === "pi-agent-handoff"));
	assert.deepEqual(
		report.libs.map((l) => l.entry.npm).sort(),
		["pi-auto-boot", "pi-auto-core", "pi-auto-lease", "pi-bash-guard", "pi-notify-core", "pi-plugin-kit", "pi-plugins-ecosystem", "pi-presence-contract", "pi-session-inject", "pi-session-jsonl", "pi-session-registry", "pi-source-gate"],
	);
	assert.deepEqual(
		report.others.map((o) => o.name),
		["pi-subagents"],
	);
});

test("formatStatus names the missing core packages and how to add them", () => {
	const { agent, cwd } = fixture([]);
	const text = formatStatus(statusReport(catalog, { agentDir: agent, cwd }));
	assert.match(text, /0\/\d+ installable packages declared/);
	assert.match(text, /core not installed: .*pi-mailbox/);
	assert.match(text, /pi install npm:/);
});

test("formatList prints every package with its tier and install state", () => {
	const { agent, cwd } = fixture(["npm:pi-undo-stack@0.1.9"]);
	const report = statusReport(catalog, { agentDir: agent, cwd });
	const text = formatList(report);
	for (const p of catalog.packages) assert.ok(text.includes(p.npm), `${p.npm} missing from list`);
	assert.match(text, /pi-undo-stack\s+core\s+installed/);
	assert.match(text, /pi-plugin-kit\S*\s+dependency-only|dependency-only \(npm pulls them in/);
});

test("installedVersion reads a local package.json and reports null when unknown", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-eco-ver-"));
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", version: "1.2.3" }));
	assert.equal(installedVersion({ path: dir, version: null, kind: "local" }, null), "1.2.3");
	assert.equal(installedVersion({ path: null, version: null, kind: "npm", name: "nope" }, dir), null);
});

test("doctor fails a declared local path that does not exist (versions are not compared)", () => {
	const { agent, cwd } = fixture([]);
	const report = statusReport(catalog, { agentDir: agent, cwd });
	report.installed.push({
		entry: catalog.packages.find((p) => p.npm === "pi-mailbox"),
		installed: { source: "/gone/pi-mailbox", kind: "local", name: "pi-mailbox", path: "/gone/pi-mailbox" },
		version: "0.9.0",
	});
	const doctor = doctorReport(report, { exists: () => false });
	assert.equal(doctor.counts.fail, 1);
	assert.equal(doctor.checks.some((c) => /!= catalog/.test(c.message)), false, "不拿本地 catalog 版本比已装版本");
});

test("doctor reports empty settings as skip and counts match checks", () => {
	const { agent, cwd } = fixture([]);
	const doctor = doctorReport(statusReport(catalog, { agentDir: agent, cwd }));
	assert.ok(doctor.counts.skip >= 1);
	assert.deepEqual(countLevels(doctor.checks).ok + countLevels(doctor.checks).warn + countLevels(doctor.checks).fail + countLevels(doctor.checks).skip, doctor.checks.length);
});

test("addCommands selects by tier and never returns a lib", () => {
	const core = addCommands(catalog, { tier: "core" });
	assert.ok(core.length > 0);
	assert.ok(core.every((c) => c.npm !== "pi-plugin-kit"));
	assert.ok(core.every((c) => c.command[0] === "pi" && c.command[1] === "install" && c.command[2].startsWith("npm:")));
	assert.ok(core.every((c) => /^npm:(?:@[^/]+\/)?[^@]+$/.test(c.command[2])), "install spec must not pin a version");
	const optional = addCommands(catalog, { tier: "optional" }).map((c) => c.npm).sort();
	assert.deepEqual(optional, ["pi-last-report", "pi-peer-agent", "pi-project-rules", "pi-taskboard"]);
});
