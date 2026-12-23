import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "pi-ecosystem.mjs");

function run(args, agentDir) {
	const env = { ...process.env };
	if (agentDir) env.PI_CODING_AGENT_DIR = agentDir;
	return spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env });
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
	assert.match(ok.stdout, /^pi install npm:pi-mailbox(?:\s|$)/m);
	assert.match(ok.stdout, /add --run to execute/);

	const lib = run(["add", "pi-plugin-kit"], agent);
	assert.equal(lib.status, 2);
	assert.match(lib.stderr, /dependency-only/);

	const unknown = run(["add", "no-such-thing"], agent);
	assert.equal(unknown.status, 2);
	assert.match(unknown.stderr, /unknown package/);
});

test("doctor exits 0 on a healthy-ish machine, 1 when a declared path is gone", () => {
	const agent = emptyAgent();
	const healthy = run(["doctor"], agent);
	assert.ok(healthy.status === 0 || healthy.status === 1, healthy.stderr);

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
