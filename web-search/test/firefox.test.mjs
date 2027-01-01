import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import plugin from "../src/index.ts";
import manifest from "../package.json" with { type: "json" };

const helper = fileURLToPath(new URL("../bin/browserfetch.mjs", import.meta.url));
const url = "https://example.com/";
function load(exec) {
	const tools = new Map();
	plugin({ registerTool(tool) { tools.set(tool.name, tool); }, exec });
	return tools;
}

test("no credential probe, public tool, command, CLI, MCP or runtime dependency", () => {
	const tools = load(() => assert.fail("unexpected execution"));
	assert.deepEqual([...tools.keys()], ["firefox_search", "firefox_fetch"]);
	for (const tool of tools.values()) assert.equal(tool.executionMode, "sequential");
	assert.deepEqual(manifest.pi, { extensions: ["./src/index.ts"] });
	assert.ok(manifest.files.includes("bin/browserfetch.mjs"));
	assert.equal(manifest.bin, undefined);
	assert.deepEqual(manifest.dependencies ?? {}, {});
});

test("real helper fails closed without the dedicated headed profile; no launch or profile creation", t => {
	const home = mkdtempSync(join(tmpdir(), "firefox-guard-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const expected = { PI_FIREFOX_HEADED: "1", PI_FIREFOX_PROFILE: join(home, "pi-firefox", "profile") };
	function reject(args, env, match) {
		const result = spawnSync(process.execPath, [helper, ...args], {
			env: { HOME: home, PI_FIREFOX_BIN: join(home, "never"), ...env }, cwd: home, encoding: "utf8", timeout: 3000,
		});
		assert.equal(result.status, 1, result.stderr);
		assert.match(JSON.parse(result.stdout).error, match);
		assert.deepEqual(readdirSync(home), []);
	}
	for (const env of [{}, { ...expected, PI_FIREFOX_HEADED: "0" }, { ...expected, MOZ_HEADLESS: "1" }, { ...expected, PI_FIREFOX_PROFILE: home }]) {
		reject(["fetch", url], env, /Require PI_FIREFOX_HEADED/);
	}
	reject(["search", "--headless", "--limit", "1"], expected, /profile unavailable/);
	reject(["fetch", url, "--headless"], expected, /Usage/);
	reject(["search", "中文", "--limit", "100"], expected, /Usage/);
	for (const bad of ["file:///page", "https://user@example.com/", "not a URL"]) {
		reject(["fetch", bad], expected, /HTTP/);
	}
});

test("one helper invocation, literal query, explicit limit and bounded text", async () => {
	const query = "中文 & --headless";
	const signal = new AbortController().signal;
	const calls = [];
	const tools = load(async (command, args, opts) => {
		assert.equal(command, process.execPath);
		assert.equal(opts.signal, signal);
		assert.equal(opts.timeout, 35_000);
		assert.equal(opts.maxBuffer, 4 * 1024 * 1024);
		calls.push(args);
		const page = args[1] === "search" ? { hits: [{ title: "结果", url, snippet: "摘要" }] }
			: { title: "标题", url, content: "文".repeat(15_000) + "TAIL" };
		return { code: 0, stdout: JSON.stringify(page) };
	});
	const found = await tools.get("firefox_search").execute("s", { query, limit: 2 }, signal);
	assert.equal(found.content[0].text, ["结果", url, "摘要"].join("\n"));
	const page = await tools.get("firefox_fetch").execute("f", { url }, signal);
	assert.ok(page.content[0].text.length <= 12_000);
	assert.equal(page.details.truncated, true);
	assert.doesNotMatch(JSON.stringify(page), /TAIL/);
	assert.deepEqual(calls, [[helper, "search", query, "--limit", "2"], [helper, "fetch", url]]);
});

test("empty hits are success; incomplete output, timeout and cancellation never fall back", async () => {
	const success = { code: 0, stdout: '{"hits":[]}' };
	const run = (exec, signal) => load(exec).get("firefox_search").execute("s", { query: "test" }, signal);
	assert.equal((await run(async () => success)).content[0].text, "No results.");
	for (const result of [{ ...success, killed: true }, { ...success, truncated: true }, { code: 1, stdout: '{"error":"busy"}' }, { code: 0, stdout: "{" }]) {
		let calls = 0;
		await assert.rejects(run(async () => { calls++; return result; }), /budget|busy|complete response/);
		assert.equal(calls, 1);
	}
	const controller = new AbortController();
	await assert.rejects(run(async () => { controller.abort(); return success; }, controller.signal), { name: "AbortError" });
	await assert.rejects(run(() => assert.fail("cancelled before launch"), controller.signal), { name: "AbortError" });
});
