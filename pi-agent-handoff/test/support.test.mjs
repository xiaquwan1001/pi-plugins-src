// The read-only pi-subagents probe: it may look at an install, never touch it — and it must not confuse
// the `sessionSwitch` config key with the unrelated `sessionSwitchGuard` symbol.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	agentDirFromEnv,
	detectSubagentsSupport,
	resetSubagentsSupportCache,
	subagentsConfigPath,
} from "../extensions/pi-subagents-support.ts";

const GUARD = "export function createSessionSwitchGuard(deps) { return deps; }\n";
const OPTION = 'export const DEFAULTS = { sessionSwitch: { policy: "ask", promptTimeoutMs: 0, timeoutAnswer: "take" } };\n';
// What upstream 7db673d4 actually ships: the section is validated key by key and everything but these two
// throws. `policy` in the defaults above is a mention, so it must not be mistaken for support.
const VALIDATOR =
	'export function validateSessionSwitchConfig(value) {\n' +
	'\tfor (const key of Object.keys(value)) {\n' +
	'\t\tif (key !== "promptTimeoutMs" && key !== "timeoutAnswer") throw new Error("config.sessionSwitch." + key + " is not supported");\n' +
	'\t}\n' +
	'}\n';
// A fork that still honours #3383's first revision: it dereferences the key, so `policy` is an answer there.
const POLICY_FORK = 'export function resolveSessionSwitch(config) { return config.sessionSwitch?.policy ?? "ask"; }\n';

function fixture({ version = "0.90.0", configSource = GUARD, bundle } = {}) {
	const root = mkdtempSync(join(tmpdir(), "pi-agent-handoff-support-"));
	const pkg = join(root, "pi-subagents");
	mkdirSync(join(pkg, "src", "extension"), { recursive: true });
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "pi-subagents", version }));
	writeFileSync(join(pkg, "src", "extension", "config.ts"), configSource);
	if (bundle) {
		mkdirSync(join(pkg, "bundle"), { recursive: true });
		for (const [name, body] of Object.entries(bundle)) writeFileSync(join(pkg, "bundle", name), body);
	}
	return {
		root,
		agentDir: join(root, "agent"),
		packageJson: join(pkg, "package.json"),
		pkg,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

function snapshot(dir) {
	const entries = [];
	const walk = (current) => {
		for (const name of readdirSync(current).sort()) {
			const full = join(current, name);
			const stat = statSync(full);
			if (stat.isDirectory()) walk(full);
			else entries.push([full.slice(dir.length), readFileSync(full, "utf8"), stat.mtimeMs]);
		}
	};
	walk(dir);
	return entries;
}

test("no install anywhere: found=false, no support, config path still follows pi-subagents' convention", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-handoff-agent-"));
	try {
		const support = detectSubagentsSupport({ agentDir });
		assert.deepEqual(support, {
			found: false,
			supportsSessionSwitch: false,
			configPath: join(agentDir, "extensions", "subagent", "config.json"),
		});
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("an install that only has the guard symbol does not count as sessionSwitch support", () => {
	const f = fixture();
	try {
		const support = detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson });
		assert.equal(support.found, true);
		assert.equal(support.version, "0.90.0");
		assert.equal(support.supportsSessionSwitch, false, "sessionSwitchGuard is not the config key");
		assert.equal(support.configuredPolicy, undefined);
	} finally {
		f.cleanup();
	}
});

test("an install whose config source carries the sessionSwitch key supports it", () => {
	const f = fixture({ version: "0.91.0", configSource: GUARD + OPTION });
	try {
		const support = detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson });
		assert.equal(support.version, "0.91.0");
		assert.equal(support.supportsSessionSwitch, true);
	} finally {
		f.cleanup();
	}
});

test("bundle-only installs are detected through their chunks", () => {
	const f = fixture({ configSource: "", bundle: { "index.js": "export const x = 1;\n", "chunk-config.js": OPTION } });
	try {
		const support = detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson });
		assert.equal(support.supportsSessionSwitch, true, "the option is read from the shipped bundle");
	} finally {
		f.cleanup();
	}
});

test("configuredPolicy is read from pi-subagents' own config, fresh on every probe", () => {
	const f = fixture({ version: "0.91.0", configSource: GUARD + OPTION + VALIDATOR });
	const configFile = subagentsConfigPath(f.agentDir);
	const answer = () =>
		detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson }).configuredPolicy;
	try {
		mkdirSync(join(f.agentDir, "extensions", "subagent"), { recursive: true });
		// The regression this guards: the config *has* a policy, the loaded install rejects the key ⇒ the whole
		// config is thrown away (fail-closed) and the select waits again. That is needs-config, not an answer.
		writeFileSync(configFile, JSON.stringify({ sessionSwitch: { policy: "TAKE" } }));
		assert.equal(answer(), undefined, "configured but ineffective: the install never reads `policy`");

		writeFileSync(configFile, JSON.stringify({ sessionSwitch: { promptTimeoutMs: 1000 } }));
		assert.equal(
			detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson }).configuredPolicy,
			undefined,
			"a missing timeoutAnswer is not an answer",
		);

		writeFileSync(configFile, JSON.stringify({ sessionSwitch: "take" }));
		assert.equal(
			detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson }).configuredPolicy,
			undefined,
			"a malformed section is ignored",
		);
	} finally {
		f.cleanup();
	}
});

test("the shipped shape (`promptTimeoutMs` + `timeoutAnswer`) counts as an answer, an unbounded one does not", () => {
	const f = fixture({ version: "0.91.0", configSource: GUARD + OPTION });
	const configFile = subagentsConfigPath(f.agentDir);
	const answer = () => detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson }).configuredPolicy;
	try {
		mkdirSync(join(f.agentDir, "extensions", "subagent"), { recursive: true });

		writeFileSync(configFile, JSON.stringify({ sessionSwitch: { promptTimeoutMs: 5000, timeoutAnswer: "take" } }));
		assert.equal(answer(), "take", "the deadline answers with timeoutAnswer");

		writeFileSync(configFile, JSON.stringify({ sessionSwitch: { timeoutAnswer: "take" } }));
		assert.equal(answer(), undefined, "without a deadline the select still waits for a human");

		writeFileSync(configFile, JSON.stringify({ sessionSwitch: { promptTimeoutMs: 0, timeoutAnswer: "take" } }));
		assert.equal(answer(), undefined, "0 is pi-subagents' spelling of unbounded");

		writeFileSync(configFile, JSON.stringify({ sessionSwitch: { promptTimeoutMs: 5000, timeoutAnswer: "LEAVE" } }));
		assert.equal(answer(), "leave", "normalized like `policy`");

		// Upstream's validator accepts these three spellings only; anything else makes it refuse the file.
		writeFileSync(configFile, JSON.stringify({ sessionSwitch: { promptTimeoutMs: 5000, timeoutAnswer: "ask" } }));
		assert.equal(answer(), undefined, "`ask` is not one of the answers upstream accepts");
	} finally {
		f.cleanup();
	}
});

test("`policy` is an answer only on a fork that dereferences the key", () => {
	const f = fixture({ version: "0.91.0", configSource: GUARD + POLICY_FORK });
	try {
		mkdirSync(join(f.agentDir, "extensions", "subagent"), { recursive: true });
		writeFileSync(subagentsConfigPath(f.agentDir), JSON.stringify({ sessionSwitch: { policy: "TAKE" } }));
		assert.equal(
			detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson }).configuredPolicy,
			"take",
			"normalized, so the caller can compare against \"ask\"",
		);
	} finally {
		f.cleanup();
	}
});

test("the checkout pinned in settings.json packages is the install that gets probed", () => {
	const f = fixture({ version: "0.91.0", configSource: GUARD + OPTION });
	try {
		mkdirSync(f.agentDir, { recursive: true });
		// A checkout whose directory name says nothing: the manifest name is what identifies it.
		writeFileSync(
			join(f.agentDir, "settings.json"),
			JSON.stringify({ packages: ["../../pi-plugins/pi-auto", f.pkg] }),
		);
		const support = detectSubagentsSupport({ agentDir: f.agentDir });
		assert.equal(support.found, true, "the source install is found without any packageJsonPath seam");
		assert.equal(support.version, "0.91.0");
		assert.equal(support.supportsSessionSwitch, true);
	} finally {
		f.cleanup();
	}
});

// A `git:` entry lives at `<agentDir>/git/<host>/<path>`, not at `path.resolve(agentDir, entry)`; reading it as a
// plain path made an installed + configured checkout report `found: false` and nag on every session_start.
test("a git: entry in settings.json packages resolves to pi's git install root", () => {
	const f = fixture({ version: "0.92.0", configSource: GUARD + OPTION });
	try {
		const checkout = join(f.agentDir, "git", "github.com", "nicobailon", "pi-subagents");
		mkdirSync(join(f.agentDir, "extensions", "subagent"), { recursive: true });
		mkdirSync(checkout, { recursive: true });
		writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "pi-subagents", version: "0.92.0" }));
		mkdirSync(join(checkout, "src", "extension"), { recursive: true });
		writeFileSync(join(checkout, "src", "extension", "config.ts"), GUARD + VALIDATOR);
		writeFileSync(
			join(f.agentDir, "extensions", "subagent", "config.json"),
			JSON.stringify({ sessionSwitch: { promptTimeoutMs: 5000, timeoutAnswer: "take" } }),
		);
		for (const entry of [
			"git:git@github.com:nicobailon/pi-subagents",
			"git:https://github.com/nicobailon/pi-subagents.git",
			"git:ssh://git@github.com/nicobailon/pi-subagents#main",
		]) {
			resetSubagentsSupportCache();
			writeFileSync(join(f.agentDir, "settings.json"), JSON.stringify({ packages: [entry] }));
			const support = detectSubagentsSupport({ agentDir: f.agentDir });
			assert.equal(support.found, true, `${entry} is the installed copy`);
			assert.equal(support.version, "0.92.0");
			assert.equal(support.supportsSessionSwitch, true);
			assert.equal(support.configuredPolicy, "take", `${entry}: the config answers, so the hint stays silent`);
		}
	} finally {
		f.cleanup();
	}
});

test("agentDirFromEnv honours PI_CODING_AGENT_DIR (pi-subagents' own resolution)", () => {
	assert.equal(agentDirFromEnv({ PI_CODING_AGENT_DIR: "/tmp/agent-x" }), "/tmp/agent-x");
	assert.equal(subagentsConfigPath("/tmp/agent-x"), join("/tmp/agent-x", "extensions", "subagent", "config.json"));
	assert.match(agentDirFromEnv({}), /\.pi[\\/]agent$/, "default is <home>/.pi/agent");
	// `~` 与 `<home>/.pi/agent` 的展开都在 pi-plugin-kit（expandHome / agentDir）；这两行手抄过、漂移过。
	assert.equal(agentDirFromEnv({ PI_CODING_AGENT_DIR: "~", HOME: "/tmp/home-x" }), "/tmp/home-x", "`~` is the home dir itself, not <home>/.pi/agent");
	assert.equal(agentDirFromEnv({ HOME: "/tmp/home-x" }), join("/tmp/home-x", ".pi", "agent"), "the default is <home>/.pi/agent");
	assert.equal(agentDirFromEnv({ PI_CODING_AGENT_DIR: "~/agent-x" }), "~/agent-x", "unchanged behaviour: only a bare `~` resolves");
});

// 单源纪律：扩展入口不能自己再拼一遍 `PI_CODING_AGENT_DIR`（手抄那份曾把 `"~"` 解析成字面量目录，
// 同一次启动里 AGENT_DIR 与 detectSubagentsSupport 会对着两个家目录）。改回手抄 ⇒ 本用例必红。
test("扩展入口的 agent 目录只走 agentDirFromEnv，不手抄 env 判据", () => {
	// 入口已拆 parts（extensions/parts/*.ts）：AGENT_DIR 仍在入口定义；env 判据扫描面 = 入口 + parts。
	const entry = readFileSync(new URL("../extensions/pi-agent-handoff.ts", import.meta.url), "utf8");
	const partsDir = new URL("../extensions/parts/", import.meta.url);
	const parts = readdirSync(partsDir)
		.filter((name) => name.endsWith(".ts"))
		.sort()
		.map((name) => readFileSync(new URL(name, partsDir), "utf8"));
	const source = [entry, ...parts].join("\n");
	assert.ok(!/process\.env\.PI_CODING_AGENT_DIR/.test(source), "`PI_CODING_AGENT_DIR` 的解析只在 agentDirFromEnv（kit agentDir/expandHome）一处");
	assert.match(entry, /const AGENT_DIR = agentDirFromEnv\(\)/, "AGENT_DIR 必须由 agentDirFromEnv() 给出");
});

test("install facts are cached per package root; the config is not", () => {
	const f = fixture({ version: "0.90.0" });
	try {
		const first = detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson });
		assert.equal(first.version, "0.90.0");

		writeFileSync(f.packageJson, JSON.stringify({ name: "pi-subagents", version: "9.9.9" }));
		assert.equal(
			detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson }).version,
			"0.90.0",
			"a running session does not re-read the install",
		);
		resetSubagentsSupportCache();
		assert.equal(
			detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson }).version,
			"9.9.9",
			"the cache can be dropped (tests / one-shot CLIs)",
		);
	} finally {
		f.cleanup();
	}
});

test("the probe is read-only: no file in the install or agent dir is created, changed or touched", () => {
	const f = fixture({ version: "0.91.0", configSource: GUARD + OPTION });
	mkdirSync(f.agentDir, { recursive: true });
	try {
		const packages = snapshot(f.pkg);
		const agent = snapshot(f.agentDir);
		detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: f.packageJson });
		assert.deepEqual(snapshot(f.pkg), packages, "installed package untouched");
		assert.deepEqual(snapshot(f.agentDir), agent, "no config/log written into the agent dir");
	} finally {
		f.cleanup();
	}
});

test("a decoy package.json that is not pi-subagents is ignored", () => {
	const f = fixture({ version: "0.91.0", configSource: GUARD + OPTION });
	try {
		const decoy = join(f.root, "decoy", "package.json");
		mkdirSync(join(f.root, "decoy"), { recursive: true });
		writeFileSync(decoy, JSON.stringify({ name: "not-pi-subagents", version: "9.9.9" }));
		const support = detectSubagentsSupport({ agentDir: f.agentDir, packageJsonPath: decoy });
		assert.equal(support.found, false, "the manifest name must match");
	} finally {
		f.cleanup();
	}
});
