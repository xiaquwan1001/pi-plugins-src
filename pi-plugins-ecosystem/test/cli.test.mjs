import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "pi-ecosystem.mjs");

function run(args, agentDir) {
	// Never run a real installer, even if a preview regresses.
	const env = { HOME: agentDir, PATH: agentDir, PI_CODING_AGENT_DIR: agentDir };
	return spawnSync(process.execPath, [BIN, ...args], { cwd: agentDir, encoding: "utf8", env });
}

function emptyAgent() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-eco-cli-"));
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ packages: [] }));
	return dir;
}

test("status --json reports the agent dir and the missing core packages", () => {
	const agent = emptyAgent();
	const res = run(["status", "--json"], agent);
	assert.equal(res.status, 0, res.stderr);
	const parsed = JSON.parse(res.stdout);
	assert.equal(parsed.agentDir, agent);
	assert.ok(parsed.missing.some((m) => m.tier === "core"));
});

test("add prints pi install lines and refuses a dependency-only package", () => {
	const agent = emptyAgent();
	const ok = run(["add", "pi-mailbox"], agent);
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(ok.stdout, "pi install npm:pi-mailbox\n");

	const lib = run(["add", "pi-plugin-kit"], agent);
	assert.equal(lib.status, 2);
	assert.match(lib.stderr, /dependency-only/);

	const unknown = run(["add", "no-such-thing"], agent);
	assert.equal(unknown.status, 2);
	assert.match(unknown.stderr, /unknown package/);
});

test("add excludes retired packages by name, tier and --all; --all uses the selected settings", () => {
	const agent = emptyAgent();
	const other = emptyAgent();
	fs.writeFileSync(path.join(other, "settings.json"), JSON.stringify({ packages: ["npm:pi-mailbox"] }));
	fs.mkdirSync(path.join(other, ".pi"));
	fs.writeFileSync(path.join(other, ".pi", "settings.json"), JSON.stringify({ packages: [{ source: "npm:pi-taskboard" }] }));
	const all = run(["add", "--all", "--agent-dir", other, "--cwd", other], agent);
	assert.equal(all.status, 0, all.stderr);
	assert.doesNotMatch(all.stdout, /pi-mailbox|pi-taskboard|pi-reload-queue|pi-plugins-ecosystem/);
	assert.match(all.stdout, /npm:pi-agent-handoff/);
	assert.doesNotMatch(run(["add", "--tier", "core"], agent).stdout, /pi-reload-queue/);
	const named = run(["add", "pi-mailbox", "pi-reload-queue"], agent);
	assert.equal(named.status, 2);
	assert.match(named.stderr, /retired/);
	assert.equal(named.stdout, "");
});

test("add defaults to missing core, with explicit opt-in for other packages", (t) => {
	const agent = emptyAgent();
	t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
	const preview = (...args) => {
		const result = run(["add", ...args], agent);
		assert.equal(result.status, 0, result.stderr);
		return [...result.stdout.matchAll(/^pi install npm:(\S+)$/gm)].map((m) => m[1]).sort();
	};
	const core = preview();
	assert.deepEqual(core, [
		"pi-agent-handoff", "pi-auto-unattended", "pi-bash-timeout-guard",
		"pi-file-write-guard", "pi-mailbox", "pi-session-integrity",
	]);
	assert.deepEqual(preview("--tier", "core"), core);
	const optional = preview("--tier", "optional");
	assert.deepEqual(preview("--all"), [...core, ...optional].sort());
	const tools = ["pi-context-readout", "pi-pool-signal", "pi-undo-stack"];
	assert.deepEqual(preview(...tools), tools);
	const doctor = run(["doctor"], agent);
	assert.equal(doctor.status, 0, doctor.stderr);
	for (const name of tools) {
		assert.ok(optional.includes(name));
		assert.ok(!doctor.stdout.includes(name));
	}

	const declare = (names) => JSON.stringify({ packages: names.map((name) => "npm:" + name) });
	fs.writeFileSync(path.join(agent, "settings.json"), declare([core[0], tools[0]]));
	fs.mkdirSync(path.join(agent, ".pi"));
	const project = path.join(agent, ".pi", "settings.json");
	fs.writeFileSync(project, declare(core.slice(1, -1)));
	assert.deepEqual(preview(), [core.at(-1)]);
	assert.deepEqual(preview("--tier", "core"), [core.at(-1)]);
	assert.deepEqual(preview("--tier", "optional"), optional.filter((name) => name !== tools[0]));
	assert.deepEqual(preview(tools[0]), []);

	fs.writeFileSync(project, declare(core.slice(1)));
	assert.deepEqual(preview(), []);
	fs.writeFileSync(project, declare([...core, ...optional]));
	assert.deepEqual(preview("--all"), []);
});

test("installation belongs to pi: no subprocess, alias selection, or unpinning by name", (t) => {
	const agent = emptyAgent();
	t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
	fs.writeFileSync(path.join(agent, "pi"), '#!/bin/sh\necho called >> calls\n', { mode: 0o700 });
	const pinned = JSON.stringify({ packages: ["npm:pi-mailbox@0.22.2"] });
	fs.writeFileSync(path.join(agent, "settings.json"), pinned);
	for (const args of [["--run"], ["--all", "--run"], ["pi-mailbox", "--run"], ["pi-undo"], ["pi-mailbox", "auto"]]) {
		const res = run(["add", ...args], agent);
		assert.equal(res.status, 2, args.join(" "));
		assert.equal(res.stdout, "");
		if (args.includes("--run")) assert.match(res.stderr, /pi install/);
	}
	const named = run(["add", "pi-mailbox", "pi-undo-stack", "pi-undo-stack"], agent);
	assert.equal(named.status, 0, named.stderr);
	assert.equal(named.stdout, "pi install npm:pi-undo-stack\n");
	assert.equal(fs.readFileSync(path.join(agent, "settings.json"), "utf8"), pinned);
	assert.ok(!fs.existsSync(path.join(agent, "calls")));
});

test("unrelated npm names that match workspace directories do not hide missing plugins", (t) => {
	const agent = emptyAgent();
	t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ packages: ["npm:pi-bash-timeout", "npm:pi-undo"] }));
	fs.mkdirSync(path.join(agent, ".pi"));
	fs.writeFileSync(path.join(agent, ".pi", "settings.json"), JSON.stringify({ packages: [{ source: "npm:web-search@1.0.0" }] }));
	const status = JSON.parse(run(["json"], agent).stdout);
	assert.deepEqual(status.installed, []);
	assert.equal(status.otherPackages.length, 3);
	assert.match(run(["add"], agent).stdout, /npm:pi-bash-timeout-guard/);
	const optional = run(["add", "--tier", "optional"], agent).stdout;
	assert.match(optional, /npm:pi-web-search-local/);
	assert.match(optional, /npm:pi-undo-stack/);
});

test("add never treats broken personal or project settings as an empty install", (t) => {
	const agent = emptyAgent();
	t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
	fs.mkdirSync(path.join(agent, ".pi"));
	fs.writeFileSync(path.join(agent, "pi"), '#!/bin/sh\necho called >> calls\n', { mode: 0o700 });
	for (const file of [path.join(agent, "settings.json"), path.join(agent, ".pi", "settings.json")]) {
		for (const invalid of ['{bad', 'null', '{"packages":{}}', '{"packages":[{}]}']) {
			fs.writeFileSync(file, invalid);
			for (const args of [[], ["--all"], ["pi-mailbox"]]) {
				const result = run(["add", ...args], agent);
				assert.equal(result.status, 2);
				assert.equal(result.stdout, "");
				assert.match(result.stderr, /settings\.json/);
			}
		}
		fs.unlinkSync(file);
		fs.symlinkSync("absent.json", file);
		const broken = run(["add", "--all"], agent);
		assert.equal(broken.status, 2);
		assert.equal(broken.stdout, "");
		assert.match(broken.stderr, /settings\.json/);
		fs.unlinkSync(file);
		assert.equal(run(["add"], agent).status, 0);
	}
	assert.ok(!fs.existsSync(path.join(agent, "calls")));
	assert.equal(run(["add"], agent).status, 0);
});

test("add rejects invalid or ambiguous selections before running any command", (t) => {
	const agent = emptyAgent();
	t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
	for (const args of [
		["--tier"], ["--tier", ""], ["--tier", "entry"], ["--tier", "all"], ["--tier", "core", "--tier", "optional"],
		["--tier", "core", "pi-undo-stack"], ["--all", "pi-mailbox"], ["--all", "--tier", "core"], ["--agent-dir"], ["--cwd", "--all"],
	]) {
		const result = run(["add", ...args], agent);
		assert.equal(result.status, 2, args.join(" "));
		assert.equal(result.stdout, "");
	}
});

test("retired sudo cannot be added even by name; doctor still detects old declarations across scopes", (t) => {
	const agent = emptyAgent();
	t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
	const cli = (...args) => run([...args, "--cwd", agent], agent);
	for (const args of [[], ["--all"], ["--tier", "core"], ["--tier", "optional"]]) {
		const result = cli("add", ...args);
		assert.equal(result.status, 0, result.stderr);
		assert.doesNotMatch(result.stdout, /pi-sudo-gate/);
	}
	const rejectsRetired = (...names) => {
		const result = cli("add", ...names);
		assert.equal(result.status, 2);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /pi-sudo-gate is retired/);
	};
	assert.match(cli("add", "sudo").stderr, /exact npm name/);
	rejectsRetired("pi-sudo-gate");
	fs.mkdirSync(path.join(agent, ".pi"));
	fs.writeFileSync(path.join(agent, ".pi", "settings.json"), JSON.stringify({ packages: [{ source: "npm:@pi-archimedes/sudo@1.0.0" }] }));
	rejectsRetired("pi-mailbox", "pi-sudo-gate");
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ packages: ["npm:pi-sudo-gate@0.3.0"] }));
	assert.match(cli("status").stdout, /retired but still declared: pi-sudo-gate/);
	const doctor = cli("doctor");
	assert.match(doctor.stdout, /warn +pi-sudo-gate: retired package still declared/);
	assert.match(doctor.stdout, /warn +pi-sudo-gate: conflicts with declared package @pi-archimedes\/sudo/);
});

test("doctor exits 0 on a healthy-ish machine, 1 when a declared path is gone", () => {
	const agent = emptyAgent();
	const healthy = run(["doctor"], agent);
	assert.equal(healthy.status, 0, healthy.stderr);

	fs.writeFileSync(
		path.join(agent, "settings.json"),
		JSON.stringify({ packages: [path.join(agent, "gone", "pi-mailbox")] }),
	);
	const broken = run(["doctor"], agent);
	assert.equal(broken.status, 1);
	assert.match(broken.stdout, /does not exist/);
});

test("unknown command and unknown option exit 2", () => {
	const agent = emptyAgent();
	assert.equal(run(["nope"], agent).status, 2);
	assert.equal(run(["list", "--bogus"], agent).status, 2);
	assert.equal(run(["help"], agent).status, 0);
});
