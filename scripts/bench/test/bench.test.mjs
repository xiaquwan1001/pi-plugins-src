import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	UsageError,
	formatHuman,
	isPluginGlobal,
	measureEntry,
	parseArgs,
	REPO_ROOT,
	sanitizeText,
} from "../bench-plugins.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH = path.join(HERE, "..", "bench-plugins.mjs");
const FIXTURE = path.join(HERE, "fixtures", "leaky-failure.mjs");
const HEARTBEAT_FIXTURE = path.join(HERE, "fixtures", "resident-heartbeat.mjs");
const LEAK_FIXTURE = path.join(HERE, "fixtures", "resident-ref-leak.mjs");
const THROWING_START_FIXTURE = path.join(HERE, "fixtures", "resident-throwing-start.mjs");
const SECRET = "BENCH_FAKE_SECRET_DO_NOT_LEAK_123456";

function runCli(args, env = {}) {
	return spawnSync(process.execPath, [BENCH, ...args], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		env: { ...process.env, ...env },
		timeout: 120000,
		maxBuffer: 8 * 1024 * 1024,
	});
}

function makeIsolatedDirs() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bench-test-"));
	const home = path.join(root, "home");
	const agent = path.join(root, "agent");
	const tmp = path.join(root, "tmp");
	for (const dir of [home, agent, tmp]) fs.mkdirSync(dir, { recursive: true });
	return { root, home, agent, tmp };
}

function listAll(dir) {
	const out = [];
	const stack = [dir];
	while (stack.length > 0) {
		const cur = stack.pop();
		for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
			const full = path.join(cur, ent.name);
			out.push(path.relative(dir, full));
			if (ent.isDirectory()) stack.push(full);
		}
	}
	return out.sort();
}

function normalizeForRepeatability(report) {
	const copy = structuredClone(report);
	delete copy.generatedAt;
	delete copy.machine;
	delete copy.method;
	for (const entry of copy.entries) delete entry.timing;
	if (copy.summary) {
		delete copy.summary.slowestByImport;
		delete copy.summary.slowestByRegister;
	}
	return copy;
}

test("parseArgs defaults and rejects invalid input", () => {
	const defaults = parseArgs([]);
	assert.equal(defaults.format, "human");
	assert.equal(defaults.runs, 3);
	assert.equal(defaults.timeoutMs, 20000);
	assert.deepEqual(parseArgs(["--json", "--runs", "2", "--plugins", "a,b"]), {
		format: "json",
		plugins: ["a", "b"],
		runs: 2,
		timeoutMs: 20000,
		residencyWindowMs: 250,
		out: null,
		list: false,
		strict: false,
		help: false,
	});
	assert.throws(() => parseArgs(["--runs", "0"]), UsageError);
	assert.throws(() => parseArgs(["--residency-window-ms", "1"]), UsageError);
	assert.throws(() => parseArgs(["--plugins"]), UsageError);
	assert.throws(() => parseArgs(["--bogus"]), UsageError);
});

test("sanitizeText and isPluginGlobal follow the documented conventions", () => {
	const text = "fail at /tmp/abc/agent and /home/example/repo";
	assert.equal(
		sanitizeText(text, [
			["/tmp/abc", "<tmp>"],
			["/home/example", "<home>"],
		]),
		"fail at <tmp>/agent and <home>/repo",
	);
	assert.equal(sanitizeText("file:///home/other/linked/node_modules/pkg/src.ts"), "file://<home>/linked/node_modules/pkg/src.ts");
	assert.equal(isPluginGlobal("pi.handoff.provider"), true);
	assert.equal(isPluginGlobal("Symbol(pi.session.spawn.provider)"), true);
	assert.equal(isPluginGlobal("undici.globalDispatcher.1"), false);
});

test("measureEntry reports throwing extensions as n/a and redacts temp paths and env secrets", () => {
	const prevSecret = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = SECRET;
	try {
		const result = measureEntry(
			{
				packageDir: "fixture",
				npm: "fixture",
				tier: "n/a",
				kind: "fixture",
				entry: "leaky-failure.mjs",
				entryPath: FIXTURE,
			},
			{ runs: 1 },
		);
		assert.equal(result.status, "n/a");
		assert.match(result.reason, /register Error: boom at/);
		assert.match(result.reason, /<tmp>/);
		assert.equal(result.timing, null);
		assert.equal(result.registration, null);
		assert.equal(result.residency.status, "n/a");
		assert.match(result.residency.reason, /static import\/registration failed/);
		const serialized = JSON.stringify(result);
		assert.equal(serialized.includes(SECRET), false, "parent env secret must not leak");
		assert.equal(serialized.includes(os.homedir()), false, "home directory must not leak");
		assert.equal(/\/home\/[A-Za-z0-9._-]+/.test(serialized), false, "absolute home paths must not leak");
	} finally {
		if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = prevSecret;
	}
});

test("CLI --json emits complete stable fields without touching the real home or leaking secrets", () => {
	const dirs = makeIsolatedDirs();
	try {
		const res = runCli(["--plugins", "pi-last-report,context-meter,pi-plugin-kit", "--runs", "1", "--json"], {
			HOME: dirs.home,
			PI_CODING_AGENT_DIR: dirs.agent,
			TMPDIR: dirs.tmp,
			TMP: dirs.tmp,
			TEMP: dirs.tmp,
			OPENAI_API_KEY: SECRET,
		});
		assert.equal(res.status, 0, res.stderr);
		const combined = `${res.stdout}\n${res.stderr}`;
		assert.equal(combined.includes(SECRET), false, "API key must not leak");
		assert.equal(combined.includes("Bearer"), false);
		assert.equal(/\/home\/[A-Za-z0-9._-]+/.test(combined), false, "no absolute home path in output");

		const report = JSON.parse(res.stdout);
		assert.equal(report.schemaVersion, 1);
		assert.equal(report.tool, "pi-plugins-bench");
		assert.equal(typeof report.generatedAt, "string");
		assert.equal(report.machine.node, process.version);
		assert.equal(report.machine.platform, process.platform);
		assert.equal(report.machine.cpuCount > 0, true);
		assert.match(report.machine.note, /machine-specific/);
		assert.equal(report.method.runsPerEntry, 1);
		assert.equal(report.method.scope.includes("session_start"), true);
		assert.equal(report.method.residencyWindowMs, 250);
		assert.equal(typeof report.method.metricDefinitions.importMs, "string");
		assert.equal(typeof report.method.metricDefinitions.residencyBlocksExit, "string");

		assert.equal(report.entries.length, 2);
		const lastReport = report.entries.find((e) => e.packageDir === "pi-last-report");
		const contextMeter = report.entries.find((e) => e.packageDir === "context-meter");
		assert.ok(lastReport && contextMeter);

		for (const entry of [lastReport, contextMeter]) {
			assert.equal(entry.status, "measured", entry.reason);
			assert.equal(entry.reason, null);
			assert.equal(entry.runs, 1);
			assert.equal(entry.registrationConsistent, true);
			for (const key of ["importMs", "registerMs", "totalMs"]) {
				const timing = entry.timing[key];
				for (const stat of ["min", "median", "max"]) {
					assert.equal(typeof timing[stat], "number", `${entry.packageDir}.${key}.${stat}`);
					assert.equal(timing[stat] >= 0, true);
				}
			}
			const reg = entry.registration;
			assert.equal(reg.toolCount, reg.tools.length);
			assert.equal(reg.toolDescriptionChars, reg.tools.reduce((s, t) => s + t.descriptionChars, 0));
			assert.equal(reg.toolParametersChars, reg.tools.reduce((s, t) => s + t.parametersChars, 0));
			assert.equal(typeof reg.toolDescriptionChars, "number");
			assert.equal(reg.toolDescriptionChars > 0, true);
			assert.equal(reg.eventListenerCount, reg.eventListeners.reduce((s, e) => s + e.handlers, 0));
			assert.equal(Array.isArray(reg.eventNames), true);
			const res = entry.resourceRegistrations;
			assert.equal(typeof res.timersAtLoad.setTimeout, "number");
			assert.equal(typeof res.timersAtLoad.setInterval, "number");
			assert.equal(typeof res.timersAtLoad.setImmediate, "number");
			assert.equal(
				res.timerCount,
				res.timersAtLoad.setTimeout + res.timersAtLoad.setInterval + res.timersAtLoad.setImmediate,
			);
			assert.equal(Array.isArray(res.pluginGlobals), true);
			assert.equal(res.globalRegistrations, res.pluginGlobals.length);
			assert.equal(res.networkAttempts, 0);
			assert.equal(typeof res.diskWrites.files, "number");
			assert.equal(typeof res.diskWrites.agentDirFiles, "number");
			const residency = entry.residency;
			assert.equal(residency.status, "measured", residency.reason);
			assert.equal(residency.measured, true);
			assert.equal(residency.reason, null);
			assert.equal(residency.windowMs, 250);
			assert.equal(typeof residency.static.eventListenerCount, "number");
			assert.equal(residency.static.eventListenerCount, entry.registration.eventListenerCount);
			assert.equal(typeof residency.static.activeTimersAtRegister, "number");
			assert.equal(typeof residency.static.timersCreatedAtLoad.total, "number");
			assert.equal(residency.static.activeResourcesAtRegister.available, true);
			assert.equal(typeof residency.runtime.sessionStartInvoked, "boolean");
			assert.equal(typeof residency.runtime.activeTimersAfterStart, "number");
			assert.equal(typeof residency.runtime.unrefedTimersAfterStart, "number");
			assert.equal(residency.runtime.activeResourcesAfterStart.available, true);
			assert.equal(residency.runtime.observation.windowMs, 250);
			assert.equal(typeof residency.runtime.observation.firedTotal, "number");
			assert.equal(typeof residency.runtime.observation.firedTimers, "number");
			assert.equal(typeof residency.cleanup.clearedByShutdown, "number");
			assert.equal(typeof residency.cleanup.activeTimersAfterShutdown, "number");
			assert.equal(typeof residency.cleanup.blocksExit, "boolean");
			assert.equal(typeof residency.cleanup.naturalExit, "boolean");
			assert.equal(Array.isArray(residency.cleanup.leakedTimers), true);
			assert.equal(residency.cleanup.leakedTimerCount, residency.cleanup.leakedTimers.length);
			assert.equal(residency.networkAttempts, 0);
			assert.equal(residency.execCalls, 0);
			assert.equal(typeof residency.eventListenersByEvent, "object");
			assert.equal(residency.cleanup.blocksExit, false);
			assert.equal(residency.cleanup.naturalExit, true);
		}

		assert.deepEqual(
			lastReport.registration.tools.map((t) => t.name),
			["last_report"],
		);
		assert.deepEqual(
			contextMeter.registration.tools.map((t) => t.name),
			["context_usage"],
		);
		assert.equal(contextMeter.registration.eventListenerCount >= 2, true);
		assert.equal(contextMeter.registration.commandCount >= 1, true);

		assert.equal(report.packagesWithoutExtension.length, 1);
		assert.equal(report.packagesWithoutExtension[0].packageDir, "pi-plugin-kit");
		assert.equal(report.packagesWithoutExtension[0].status, "n/a");
		assert.match(report.packagesWithoutExtension[0].reason, /no pi\.extensions/);

		assert.equal(report.summary.entriesTotal, 2);
		assert.equal(report.summary.measured, 2);
		assert.equal(report.summary.na, 0);
		assert.equal(report.summary.totals.tools, 2);
		assert.equal(report.summary.totals.networkAttempts, 0);
		assert.equal(report.summary.registrationConsistent, true);
		assert.equal(report.summary.residencyMeasured, 2);
		assert.equal(report.summary.residencyNa, 0);
		assert.equal(typeof report.summary.totals.residencyActiveTimersAfterStart, "number");
		assert.equal(typeof report.summary.totals.residencyFiredInWindow, "number");
		assert.equal(report.summary.totals.residencyBlocksExit, 0);

		// 隔离性：父进程给的 HOME/agentDir/TMPDIR 没有被写入，临时测量目录跑完即删。
		assert.deepEqual(listAll(dirs.agent), []);
		assert.deepEqual(listAll(dirs.home), []);
		assert.deepEqual(listAll(dirs.tmp), []);
	} finally {
		fs.rmSync(dirs.root, { recursive: true, force: true });
	}
});

test("Web Search loads in both probes without startup lookups or retained timers", () => {
	const dirs = makeIsolatedDirs();
	try {
		const res = runCli(["--plugins", "web-search", "--runs", "1", "--json", "--strict"], {
			HOME: dirs.home,
			PI_CODING_AGENT_DIR: dirs.agent,
			TMPDIR: dirs.tmp,
			PATH: dirs.root,
			FIRECRAWL_API_KEY: SECRET,
		});
		assert.equal(res.stdout.includes(SECRET), false);
		assert.equal(res.stdout.includes(dirs.root), false);
		assert.equal(res.stdout.includes(REPO_ROOT), false);
		assert.equal(res.status, 0, res.stderr);
		const [entry] = JSON.parse(res.stdout).entries;
		assert.equal(entry.status, "measured", entry.reason);
		assert.deepEqual(entry.registration.tools.map((t) => t.name), ["web_search", "web_fetch", "web_providers"]);
		assert.deepEqual(entry.registration.commands.map((c) => c.name), ["websearch"]);
		assert.equal(entry.residency.status, "measured", entry.residency.reason);
		for (const phase of [entry.resourceRegistrations, entry.residency]) {
			assert.equal(phase.execCalls, 0);
			assert.equal(phase.networkAttempts, 0);
		}
		assert.equal(entry.resourceRegistrations.diskWrites.files, 0);
		assert.equal(entry.residency.cleanup.leakedTimerCount, 0);
		assert.equal(entry.residency.cleanup.naturalExit, true);
		assert.deepEqual(listAll(dirs.root), ["agent", "home", "tmp"]);
	} finally {
		fs.rmSync(dirs.root, { recursive: true, force: true });
	}
});

test("CLI output is repeatable outside timing/machine fields", () => {
	const first = runCli(["--plugins", "pi-last-report,pi-reload-queue", "--runs", "1", "--json"]);
	const second = runCli(["--plugins", "pi-last-report,pi-reload-queue", "--runs", "1", "--json"]);
	assert.equal(first.status, 0, first.stderr);
	assert.equal(second.status, 0, second.stderr);
	const a = normalizeForRepeatability(JSON.parse(first.stdout));
	const b = normalizeForRepeatability(JSON.parse(second.stdout));
	assert.deepEqual(a, b);
});

test("CLI human summary, --list, --out and usage errors", () => {
	const dirs = makeIsolatedDirs();
	try {
		const human = runCli(["--plugins", "pi-last-report,pi-plugin-kit", "--runs", "1"]);
		assert.equal(human.status, 0, human.stderr);
		assert.match(human.stdout, /pi-plugin-bench \(static load \+ registration \+ real residency\)/);
		assert.match(human.stdout, /pi-last-report/);
		assert.match(human.stdout, /measured/);
		assert.match(human.stdout, /SUMMARY entries=1 measured=1 na=0 packages_without_extension=1/);
		assert.match(human.stdout, /residency_measured=1/);
		assert.match(human.stdout, /NOTE residency: real timers/);

		const list = runCli(["--list"]);
		assert.equal(list.status, 0, list.stderr);
		assert.match(list.stdout, /pi-last-report\tpi-last-report\textensions\/pi-last-report\.ts/);
		assert.match(list.stdout, /packages without pi\.extensions/);

		const outFile = path.join(dirs.root, "bench-out.json");
		const withOut = runCli(["--plugins", "pi-last-report", "--runs", "1", "--json", "--out", outFile]);
		assert.equal(withOut.status, 0, withOut.stderr);
		assert.deepEqual(JSON.parse(fs.readFileSync(outFile, "utf8")), JSON.parse(withOut.stdout));

		const strictOk = runCli(["--plugins", "pi-last-report", "--runs", "1", "--strict", "--json"]);
		assert.equal(strictOk.status, 0, strictOk.stderr);

		const badPlugin = runCli(["--plugins", "no-such-plugin", "--json"]);
		assert.equal(badPlugin.status, 2);
		assert.match(badPlugin.stderr, /未知包/);

		const badFlag = runCli(["--definitely-not-a-flag"]);
		assert.equal(badFlag.status, 2);
		assert.match(badFlag.stderr, /未知参数/);
	} finally {
		fs.rmSync(dirs.root, { recursive: true, force: true });
	}
});

function fixtureEntry(name, entryPath) {
	return {
		packageDir: "fixture",
		npm: "fixture",
		tier: "n/a",
		kind: "fixture",
		entry: name,
		entryPath,
	};
}

test("residency probe observes real heartbeat ticks, shutdown cleanup and natural exit", () => {
	const result = measureEntry(fixtureEntry("resident-heartbeat.mjs", HEARTBEAT_FIXTURE), {
		runs: 1,
		residencyWindowMs: 120,
		residencyExitGraceMs: 250,
	});
	assert.equal(result.status, "measured", result.reason);
	const residency = result.residency;
	assert.equal(residency.status, "measured", residency.reason);
	assert.equal(residency.measured, true);
	assert.equal(residency.runtime.sessionStartInvoked, true);
	assert.equal(residency.static.sessionStartHandlers, 1);
	assert.equal(residency.static.sessionShutdownHandlers, 1);
	assert.equal(residency.static.eventListenerCount, 3);
	assert.equal(residency.runtime.timersCreatedDuringSessionStart, 2);
	assert.equal(residency.runtime.activeTimersAfterStart, 2);
	assert.equal(residency.runtime.refdTimersAfterStart, 1);
	assert.equal(residency.runtime.unrefedTimersAfterStart, 1);
	assert.deepEqual(residency.runtime.timerDelaysAfterStartMs, [20, 60000]);
	assert.equal(residency.runtime.observation.windowMs, 120);
	assert.equal(residency.runtime.observation.firedTotal >= 2, true);
	assert.equal(residency.runtime.observation.firedTimers, 1);
	assert.equal(residency.runtime.observation.firedByKind.setInterval >= 2, true);
	assert.equal(residency.runtime.observation.firedByKind.setTimeout, 0);
	assert.equal(residency.cleanup.sessionShutdownInvoked, true);
	assert.equal(residency.cleanup.clearedByShutdown, 2);
	assert.equal(residency.cleanup.activeTimersAfterShutdown, 0);
	assert.equal(residency.cleanup.refdTimersAfterShutdown, 0);
	assert.equal(residency.cleanup.leakedTimerCount, 0);
	assert.deepEqual(residency.cleanup.leakedTimers, []);
	assert.equal(residency.cleanup.blocksExit, false);
	assert.equal(residency.cleanup.naturalExit, true);
	assert.equal(residency.cleanup.forcedExit, false);
	assert.equal(residency.cleanup.timedOut, false);
	assert.equal(residency.networkAttempts, 0);
	assert.equal(residency.execCalls, 0);
});

test("residency probe detects a ref'd timer leak that blocks natural exit", () => {
	const result = measureEntry(fixtureEntry("resident-ref-leak.mjs", LEAK_FIXTURE), {
		runs: 1,
		residencyWindowMs: 60,
		residencyExitGraceMs: 120,
	});
	assert.equal(result.status, "measured", result.reason);
	const residency = result.residency;
	assert.equal(residency.status, "measured", residency.reason);
	assert.equal(residency.runtime.sessionStartInvoked, true);
	assert.equal(residency.runtime.activeTimersAfterStart, 1);
	assert.equal(residency.runtime.refdTimersAfterStart, 1);
	assert.equal(residency.runtime.observation.firedTotal >= 1, true);
	assert.equal(residency.cleanup.clearedByShutdown, 0);
	assert.equal(residency.cleanup.activeTimersAfterShutdown, 1);
	assert.equal(residency.cleanup.refdTimersAfterShutdown, 1);
	assert.equal(residency.cleanup.leakedTimerCount, 1);
	assert.equal(residency.cleanup.leakedTimers[0].kind, "setInterval");
	assert.equal(residency.cleanup.leakedTimers[0].delayMs, 20);
	assert.equal(residency.cleanup.leakedTimers[0].refed, true);
	assert.equal(residency.cleanup.blocksExit, true);
	assert.equal(residency.cleanup.naturalExit, false);
	assert.equal(residency.cleanup.forcedExit, true);
});

test("residency probe reports n/a with reason when session_start throws", () => {
	const result = measureEntry(fixtureEntry("resident-throwing-start.mjs", THROWING_START_FIXTURE), {
		runs: 1,
		residencyWindowMs: 50,
		residencyExitGraceMs: 100,
	});
	assert.equal(result.status, "measured", result.reason);
	assert.equal(result.residency.status, "n/a");
	assert.equal(result.residency.measured, false);
	assert.match(result.residency.reason, /session_start Error: residency-fake-start-boom/);
	assert.equal(result.residency.runtime.sessionStartInvoked, true);
	assert.equal(result.residency.runtime.sessionStartErrors.length, 1);
});

test("formatHuman renders n/a rows with reasons", () => {
	const report = {
		machine: { node: "v0.0.0", platform: "test", arch: "test", cpuCount: 1, note: "machine-specific" },
		method: { runsPerEntry: 1 },
		entries: [
			{
				packageDir: "demo",
				entry: "extensions/demo.ts",
				status: "n/a",
				reason: "register Error: boom",
			},
		],
		packagesWithoutExtension: [],
		summary: {
			entriesTotal: 1,
			measured: 0,
			na: 1,
			packagesWithoutExtension: 0,
			totals: {
				tools: 0,
				commands: 0,
				shortcuts: 0,
				eventListeners: 0,
				toolDescriptionChars: 0,
				timersAtLoad: 0,
				globalRegistrations: 0,
				networkAttempts: 0,
				diskWritesFiles: 0,
				residencyActiveTimersAfterStart: 0,
				residencyFiredInWindow: 0,
				residencyLeakedTimers: 0,
				residencyBlocksExit: 0,
			},
			residencyMeasured: 0,
			residencyNa: 1,
		},
	};
	const text = formatHuman(report);
	assert.match(text, /demo/);
	assert.match(text, /register Error: boom/);
	assert.match(text, /SUMMARY entries=1 measured=0 na=1/);
});
