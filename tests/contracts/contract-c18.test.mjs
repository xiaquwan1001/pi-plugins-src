import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { probeWechatMcp } from "./contract-c18.mjs";

function workspace(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "c18-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

// Negative controls only. The success path in contract-check requires an actual installed CLI.
function brokenBin(dir, body = "process.exit(1)") {
	fs.mkdirSync(dir, { recursive: true });
	const bin = path.join(dir, "wechat-gateway");
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
		name: "wechat-gateway-cli", version: "0.0.0-broken", bin: { "wechat-gateway": "wechat-gateway" },
	}));
	fs.writeFileSync(bin, `#!/usr/bin/env node\n${body}\n`, { mode: 0o700 });
	return bin;
}

const isolated = { PATH: "", PI_MCP_TEST_ENTRY: process.env.PI_MCP_TEST_ENTRY };

test("C18: sibling source fixture is not an install, even with bin metadata", async t => {
	const root = workspace(t);
	const checkout = path.join(root, "pi-plugins/self");
	const sample = brokenBin(path.join(root, "npm-packages/wechat-gateway-cli"));
	const { missing } = await probeWechatMcp(checkout, isolated);
	assert(["PI_MCP_TEST_ENTRY", "WECHAT_MCP_TEST_BIN"].includes(missing));
	await assert.rejects(probeWechatMcp(checkout, { ...isolated, WECHAT_MCP_TEST_BIN: sample }), /expected installed/);
});

test("C18: invalid overrides never fall through to PATH or the workspace client", async t => {
	const root = workspace(t);
	const bin = brokenBin(path.join(root, "node_modules/wechat-gateway-cli"));
	const env = { PATH: path.dirname(bin) };
	for (const key of ["WECHAT_MCP_TEST_BIN", "PI_MCP_TEST_ENTRY"]) {
		for (const file of ["", "relative"]) {
			await assert.rejects(probeWechatMcp(root, { ...env, [key]: file }), /must be an absolute path/);
		}
		await assert.rejects(probeWechatMcp(root, { ...env, [key]: path.join(root, "missing") }), { code: "ENOENT" });
	}
	await assert.rejects(probeWechatMcp(root, { WECHAT_MCP_TEST_BIN: process.execPath }), /expected installed/);
});

test("C18: Pi sees a failed handshake; the isolated child and queue are cleaned up", async t => {
	const root = workspace(t);
	const marker = path.join(root, "started.json");
	const bin = brokenBin(path.join(root, "node_modules/wechat-gateway-cli"), `
		const fs = require("node:fs");
		process.stdin.once("data", () => {
			fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({
				args: process.argv.slice(2), cwd: process.cwd(), home: process.env.HOME,
				state: process.env.WECHAT_GATEWAY_STATE, systemd: process.env.WECHAT_GATEWAY_SYSTEMD,
				keys: Object.keys(process.env).sort(),
			}));
			process.exit(1);
		});
	`);
	if ((await probeWechatMcp(root, isolated)).missing === "PI_MCP_TEST_ENTRY") return t.skip("pi-mcp not installed");
	await assert.rejects(probeWechatMcp(root, { ...isolated, WECHAT_MCP_TEST_BIN: bin }), /default:/);
	const child = JSON.parse(fs.readFileSync(marker, "utf8"));
	assert.deepEqual(child.args, ["mcp"]);
	assert.deepEqual(child.keys, ["HOME", "PATH", "TMPDIR", "WECHAT_GATEWAY_STATE", "WECHAT_GATEWAY_SYSTEMD"]);
	assert.equal(child.systemd, "off");
	assert.equal(child.cwd, child.home);
	assert.equal(child.state, path.join(child.home, "state"));
	assert(!fs.existsSync(child.home));
});
