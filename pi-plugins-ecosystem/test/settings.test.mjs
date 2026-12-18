import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { agentDir, installedPackages, readSettings, resolveSource } from "../src/settings.mjs";

function tmpdir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-eco-settings-"));
}

test("agentDir honors PI_CODING_AGENT_DIR, a literal ~ and the default", () => {
	assert.equal(agentDir({ PI_CODING_AGENT_DIR: "/x/agent" }), "/x/agent");
	assert.equal(agentDir({ PI_CODING_AGENT_DIR: "  /x/agent  " }), "/x/agent");
	assert.equal(agentDir({ PI_CODING_AGENT_DIR: "~" }), os.homedir());
	assert.equal(agentDir({}), path.join(os.homedir(), ".pi", "agent"));
	assert.equal(agentDir({ PI_CODING_AGENT_DIR: "/ignored" }, "/override"), "/override");
});

test("readSettings accepts plain strings and object declarations, and survives broken JSON", () => {
	const dir = tmpdir();
	const file = path.join(dir, "settings.json");
	fs.writeFileSync(
		file,
		JSON.stringify({ packages: ["npm:a@1", { source: "npm:b@2", skills: [] }, { note: "no source" }] }),
	);
	assert.deepEqual(
		readSettings(file).packages.map((p) => p.source),
		["npm:a@1", "npm:b@2"],
	);
	fs.writeFileSync(file, "{ not json");
	assert.deepEqual(readSettings(file), { file, exists: false, packages: [] });
	assert.deepEqual(readSettings(path.join(dir, "absent.json")).packages, []);
});

test("resolveSource classifies npm, git and local sources", () => {
	assert.deepEqual(resolveSource("npm:pi-mailbox@0.10.5", "/tmp"), {
		source: "npm:pi-mailbox@0.10.5",
		kind: "npm",
		name: "pi-mailbox",
		version: null,
		path: null,
	});
	assert.equal(resolveSource("git:git@github.com:me/thing.git@v1", "/tmp").name, "thing");
	const dir = tmpdir();
	fs.mkdirSync(path.join(dir, "pkg"));
	fs.writeFileSync(path.join(dir, "pkg", "package.json"), JSON.stringify({ name: "local-pkg", version: "9.9.9" }));
	const local = resolveSource("./pkg", dir, () => true);
	assert.equal(local.kind, "local");
	assert.equal(local.name, "local-pkg");
	assert.equal(local.version, "9.9.9");
});

test("installedPackages merges personal and project settings, project wins on identity", () => {
	const root = tmpdir();
	const agent = path.join(root, "agent");
	const cwd = path.join(root, "proj");
	fs.mkdirSync(agent, { recursive: true });
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ packages: ["npm:pi-mailbox@0.10.4"] }));
	fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:pi-mailbox@0.10.5"] }));
	const state = installedPackages({ agentDir: agent, cwd });
	assert.equal(state.packages.length, 1);
	assert.equal(state.packages[0].scope, "project");
	assert.equal(state.settingsFiles.length, 2);
});

test("resolveSource 的 ~ 展开走 kit expandHome（env.HOME 优先；~user 不再当 ~ 展开）", () => {
	const dir = tmpdir();
	const env = { HOME: "/home/user" };
	assert.equal(resolveSource("~", dir, () => true, env).path, "/home/user");
	assert.equal(resolveSource("~/pkg", dir, () => true, env).path, path.resolve("/home/user/pkg"));
	// 行为变更（显式登记于 docs/capabilities.md §5）：kit expandHome 只认裸 ~ 与 ~/…，~user 原样按相对 baseDir 解析。
	assert.equal(resolveSource("~other/pkg", dir, () => true, env).path, path.resolve(dir, "~other/pkg"));
});

test("installedPackages 把 env 传给 resolveSource：项目里 ~/pkg 按 env.HOME 展开", () => {
	const root = tmpdir();
	const home = path.join(root, "home");
	const agent = path.join(root, "agent");
	const cwd = path.join(root, "proj");
	fs.mkdirSync(path.join(home, "pkg"), { recursive: true });
	fs.mkdirSync(agent, { recursive: true });
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(home, "pkg", "package.json"), JSON.stringify({ name: "tilde-pkg", version: "1.2.3" }));
	fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["~/pkg"] }));
	const state = installedPackages({ agentDir: agent, cwd, env: { HOME: home } });
	assert.equal(state.packages.length, 1);
	assert.equal(state.packages[0].name, "tilde-pkg");
	assert.equal(state.packages[0].path, path.join(home, "pkg"));
});
