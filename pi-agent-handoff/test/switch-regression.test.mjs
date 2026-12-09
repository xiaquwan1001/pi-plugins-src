// Regression: an unattended session switch while background subagents run must not wait for a human.
//
// The guard under test is *pi-subagents' own*: `<sessionSwitch.promptTimeoutMs>` closes the TUI select and answers
// `timeoutAnswer` (`take` = carry the work into the replacement session). pi-agent-handoff only configures it, so the
// honest test imports the installed copy and drives it with a fake TUI. A release that predates upstream #3383
// ignores both deps and leaves the select open forever — here that shows up as the fail-fast race below going red.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
const RACE_MS = 2000;
const PROMPT_TIMEOUT_MS = 50;

function agentDirPackages() {
	try {
		const settings = JSON.parse(readFileSync(join(AGENT_DIR, "settings.json"), "utf8"));
		return Array.isArray(settings.packages) ? settings.packages.filter((p) => typeof p === "string") : [];
	} catch {
		return [];
	}
}

function isPiSubagents(dir) {
	try {
		return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name === "pi-subagents";
	} catch {
		return false;
	}
}

/** Where `settings.packages` says Pi loads pi-subagents from; `npm:pi-subagents` is the unversioned npm slot. */
function settingsSubagentsRoot() {
	for (const entry of agentDirPackages()) {
		const dir = entry.startsWith("npm:")
			? join(AGENT_DIR, "npm", "node_modules", entry.slice("npm:".length).replace(/@[^@/]*$/, ""))
			: resolve(AGENT_DIR, entry);
		// The manifest name identifies the package: a checkout directory can be called anything.
		if (isPiSubagents(dir)) return dir;
	}
	return undefined;
}

/** A file of the install, `.ts` in a source checkout and `.js` in a packed one; `undefined` when it is absent. */
function installFile(root, ...rel) {
	for (const ext of [".ts", ".js"]) {
		const file = join(root, ...rel) + ext;
		if (existsSync(file)) return file;
	}
	return undefined;
}

const CANDIDATES = [
	...new Set([settingsSubagentsRoot(), join(AGENT_DIR, "npm", "node_modules", "pi-subagents")].filter(Boolean)),
];
const SOURCE = CANDIDATES.map((root) => ({
	root,
	switchFile: installFile(root, "src", "extension", "session-switch"),
	successionFile: installFile(root, "src", "shared", "session-succession"),
})).find((c) => c.switchFile && c.successionFile);

/**
 * A TUI select nobody answers: like the real dialog it only settles when the guard's own bound aborts it. A guard
 * that passes no bound (the 0.90.0 behaviour) therefore hangs here, and the race in `beforeSwitch` reports it.
 */
function unattendedTui(selects) {
	return {
		hasUI: true,
		mode: "tui",
		ui: {
			select(title, options, opts = {}) {
				selects.push({ title, options, signal: opts.signal, timeout: opts.timeout });
				return new Promise((settle) => {
					const { signal } = opts;
					if (!signal) return; // unbounded: the regression this test exists for
					if (signal.aborted) return settle(undefined);
					signal.addEventListener("abort", () => settle(undefined), { once: true });
					if (typeof opts.timeout === "number") setTimeout(() => settle(undefined), opts.timeout);
				});
			},
			notify(message) {
				selects.push({ notify: message });
			},
		},
	};
}

let loaded;

async function loadInstall() {
	if (loaded) return loaded;
	loaded = {
		switchModule: await import(pathToFileURL(SOURCE.switchFile).href),
		succession: await import(pathToFileURL(SOURCE.successionFile).href),
	};
	return loaded;
}

function guardDeps(dir, state, overrides = {}) {
	return {
		state,
		asyncDirRoot: join(dir, "async"),
		resultsDir: join(dir, "results"),
		hasPendingResults: () => false,
		hasPendingSupervisorRequest: () => false,
		...overrides,
	};
}

/** One active async run owned by the session: the exact situation that used to deadlock a handoff. */
function activeRunState(dir, sessionId = "switch-session") {
	return {
		currentSessionId: sessionId,
		asyncJobs: new Map([
			[
				"run-1",
				{
					asyncId: "run-1",
					sessionId,
					status: "running",
					nestedChildren: [],
					asyncDir: join(dir, "run-1"),
				},
			],
		]),
		foregroundControls: new Map(),
	};
}

async function switchAndShutdown({ file, timeoutAnswer, promptTimeoutMs = PROMPT_TIMEOUT_MS }) {
	const { switchModule, succession } = await loadInstall();
	const dir = mkdtempSync(join(tmpdir(), "pi-agent-handoff-switch-"));
	const state = activeRunState(dir);
	const selects = [];
	const guard = switchModule.createSessionSwitchGuard(
		guardDeps(dir, state, { promptTimeoutMs, timeoutAnswer }),
	);
	const sessionId = state.currentSessionId;
	const replacementId = `${sessionId}-replacement`;
	try {
		const result = await Promise.race([
			guard.beforeSwitch("new", unattendedTui(selects)),
			new Promise((settle) => setTimeout(() => settle("STILL_WAITING"), RACE_MS)),
		]);
		guard.sessionShutdown({ reason: "new" });
		succession.recordSessionReplacement(replacementId, sessionId);
		return { result, selects, inherits: succession.inheritedSessionIds(replacementId) };
	} finally {
		guard.dispose?.();
		rmSync(dir, { recursive: true, force: true });
	}
}

test("source install is resolvable (skip with the reason when pi-subagents is not installed)", async (t) => {
	if (!SOURCE) return t.skip(`no pi-subagents session-switch source under ${CANDIDATES.join(", ") || "(no candidate)"}`);
	const { switchModule } = await loadInstall();
	assert.equal(typeof switchModule.createSessionSwitchGuard, "function", `${SOURCE.switchFile} must export the guard`);
});

/**
 * The hint is the only thing a user copies, so it must be something pi-subagents accepts verbatim: 7db673d4
 * validates `sessionSwitch` key by key and rejects `policy`, which #3383 carried in its first revision. A
 * snippet that fails here would take the whole subagent config down with it, not just the switch bound.
 */
test("the sessionSwitch snippet the hint prints loads in pi-subagents' own config", async (t) => {
	if (!SOURCE) return t.skip("no pi-subagents install to validate the snippet against");
	const configFile = installFile(SOURCE.root, "src", "extension", "config");
	if (!configFile) return t.skip(`${SOURCE.root} ships no src/extension/config`);
	const { switchBridgeHint } = await import("../extensions/pi-agent-handoff.ts");
	const hint = switchBridgeHint(
		{
			found: true,
			version: "0.90.0",
			supportsSessionSwitch: true,
			configPath: join(AGENT_DIR, "extensions", "subagent", "config.json"),
		},
		{ switchPolicy: "ask", switchPromptTimeoutMs: 5000, switchTimeoutAnswer: "take", minBriefChars: 40 },
	);
	assert.ok(hint, "supported but unanswered prints the snippet");
	const snippet = JSON.parse(hint.slice(hint.indexOf("{"), hint.lastIndexOf("}") + 1));
	assert.deepEqual(
		Object.keys(snippet.sessionSwitch).sort(),
		["promptTimeoutMs", "timeoutAnswer"],
		"only the keys 7db673d4 validates",
	);

	const { loadConfig } = await import(pathToFileURL(configFile).href);
	const dir = mkdtempSync(join(tmpdir(), "pi-agent-handoff-snippet-"));
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		mkdirSync(join(dir, "extensions", "subagent"), { recursive: true });
		writeFileSync(join(dir, "extensions", "subagent", "config.json"), JSON.stringify(snippet, null, "\t"));
		process.env.PI_CODING_AGENT_DIR = dir;
		const loaded = loadConfig({ strict: true });
		assert.deepEqual(loaded.sessionSwitch, { promptTimeoutMs: 5000, timeoutAnswer: "take" });
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("promptTimeoutMs + timeoutAnswer=take: no human needed, the work follows the session", async (t) => {
	if (!SOURCE) return t.skip("no pi-subagents install to drive");
	const { result, selects, inherits } = await switchAndShutdown({ timeoutAnswer: "take" });

	assert.notEqual(result, "STILL_WAITING", "the guard must not leave the select unanswered (0.90.0 regression)");
	assert.equal(result, undefined, "take proceeds with the switch instead of cancelling it");
	const [select] = selects.filter((s) => s.signal !== undefined);
	assert.ok(select, "the guard asked what to do with the running work");
	assert.deepEqual(select.options, ["Stay here", "Switch and take the work", "Switch and leave the work here"]);
	assert.equal(select.signal.aborted, true, "the deadline is what answered it, not a keypress");
	assert.deepEqual(selects.filter((s) => s.notify), [], "an unbounded prompt would have been cancelled with a warning");
	assert.deepEqual(inherits, ["switch-session"], "the replacement session inherits the running work");
});

test("the reverse timeoutAnswer=leave changes the outcome (the judgment has discriminating power)", async (t) => {
	if (!SOURCE) return t.skip("no pi-subagents install to drive");
	const { result, inherits } = await switchAndShutdown({ timeoutAnswer: "leave" });

	assert.notEqual(result, "STILL_WAITING", "a configured answer also bounds the select");
	assert.equal(result, undefined, "leave also completes the switch");
	assert.deepEqual(inherits, [], "leave keeps the work in the old session instead of carrying it over");
});

test("without promptTimeoutMs the same deps leave the select open — that is the regression shape", async (t) => {
	if (!SOURCE) return t.skip("no pi-subagents install to drive");
	const { result } = await switchAndShutdown({ timeoutAnswer: "take", promptTimeoutMs: 0 });

	assert.equal(result, "STILL_WAITING", "no bound means the TUI select waits for a human (0.90.0 and promptTimeoutMs: 0)");
});
