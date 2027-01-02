import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadCatalog } from "../src/catalog.mjs";
import {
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
		["pi-auto-core", "pi-bash-guard", "pi-notify-core", "pi-plugin-kit", "pi-presence-contract", "pi-session-inject", "pi-session-jsonl"],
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
	assert.match(text, /pi-undo-stack\s+optional\s+installed/);
	assert.match(text, /pi-plugin-kit\S*\s+dependency-only|dependency-only \(npm pulls them in/);
});

test("installedVersion reads a local package.json and reports null when unknown", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-eco-ver-"));
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", version: "1.2.3" }));
	assert.equal(installedVersion({ path: dir, version: null, kind: "local", name: "x" }), "1.2.3");
	assert.equal(installedVersion({ path: dir, kind: "npm", name: "nope" }), null);
	assert.equal(installedVersion({ path: null, kind: "npm", name: "nope" }), null);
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

test("doctor checks actual nested and hoisted dependencies, not the catalog or a different scope", (t) => {
	const { root, agent, cwd } = fixture(["npm:pi-mailbox", "npm:pi-plugin-kit"], ["npm:pi-mailbox"]);
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const personal = path.join(agent, "npm", "node_modules");
	const project = path.join(cwd, ".pi", "npm", "node_modules");
	const writePackage = (dir, name) => {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", exports: {} }));
	};
	writePackage(path.join(personal, "pi-plugin-kit"), "pi-plugin-kit");
	writePackage(path.join(personal, "pi-mailbox"), "pi-mailbox");
	const report = () => statusReport(catalog, { agentDir: agent, cwd });
	const checks = () => doctorReport(report()).checks.filter((c) => c.subject === "pi-mailbox");
	assert.equal(report().installed.find((i) => i.entry.npm === "pi-mailbox").version, null);
	assert.deepEqual(checks().map((c) => c.level), ["warn"]);
	const consumer = path.join(project, "pi-mailbox");
	writePackage(consumer, "pi-mailbox");
	writePackage(path.join(project, "pi-auto-core"), "pi-auto-core");
	writePackage(path.join(consumer, "node_modules", "pi-session-inject"), "pi-session-inject");
	writePackage(path.join(project, "pi-presence-contract"), "wrong-name");
	const byDep = (name) => checks().find((c) => c.message.includes(name))?.level;
	assert.equal(byDep("pi-auto-core"), "ok");
	assert.equal(byDep("pi-session-inject"), "ok");
	assert.equal(byDep("pi-plugin-kit"), "warn");
	assert.equal(byDep("pi-presence-contract"), "warn");
});

test("retired declarations are visible and warned, never counted or recommended", (t) => {
	const { root, agent, cwd } = fixture(["npm:pi-reload-queue"]);
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const report = statusReport(catalog, { agentDir: agent, cwd });
	assert.ok(!report.missing.some(({ entry }) => entry.tier === "retired"));
	assert.match(formatStatus(report), /0\/\d+ installable.*\n[\s\S]*retired but still declared: pi-reload-queue/);
	assert.ok(doctorReport(report).checks.some((c) => c.level === "warn" && c.message.includes("retired")));
});

test("doctor exposes distinct paths for the same package, not just the last version", (t) => {
	const { root, agent, cwd } = fixture(["./old"], ["./next"]);
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const name = "pi-web-search-local";
	for (const [dir, version] of [[path.join(agent, "old"), "0.6.7"], [path.join(cwd, ".pi", "next"), "1.0.0"]]) {
		fs.mkdirSync(dir);
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version }));
	}
	const report = () => statusReport(catalog, { agentDir: agent, cwd });
	const both = report();
	assert.deepEqual(both.installed.map((i) => [i.installed.scope, i.version]), [["personal", "0.6.7"], ["project", "1.0.0"]]);
	assert.match(formatStatus(both), /1\/\d+ installable/);
	const failures = doctorReport(both).checks.filter((c) => c.level === "fail");
	assert.equal(failures.length, 1);
	assert.match(failures[0].message, /personal.*0\.6\.7.*project.*1\.0\.0/);
	fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: [path.join(agent, "old")] }));
	assert.equal(doctorReport(report()).counts.fail, 0);
	assert.equal(report().installed.length, 1);
	fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:" + name] }));
	assert.equal(doctorReport(report()).counts.fail, 1);
});

test("manifest names, not git tails or a foreign local package name, establish identity", (t) => {
	const { root, agent, cwd } = fixture(["git:github.com/other/pi-mailbox", "./web-search"]);
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(agent, "web-search"));
	fs.writeFileSync(path.join(agent, "web-search", "package.json"), JSON.stringify({ name: "web-search" }));
	const report = statusReport(catalog, { agentDir: agent, cwd });
	assert.equal(report.installed.length, 0);
	assert.equal(report.others.length, 2);
	assert.equal(doctorReport(report).counts.fail, 0);
});

test("doctor reports empty settings as skip and counts match checks", () => {
	const { agent, cwd } = fixture([]);
	const doctor = doctorReport(statusReport(catalog, { agentDir: agent, cwd }));
	assert.ok(doctor.counts.skip >= 1);
	assert.deepEqual(countLevels(doctor.checks).ok + countLevels(doctor.checks).warn + countLevels(doctor.checks).fail + countLevels(doctor.checks).skip, doctor.checks.length);
});
