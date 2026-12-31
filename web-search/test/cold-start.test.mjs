import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerTsStrip } from "web-search-core/ts-strip";

test("cold startup never probes credentials; named use, test and list resolve on demand", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "web-search-cold-"));
	const originalEnv = process.env;
	const cwd = process.cwd();
	t.after(() => {
		process.chdir(cwd);
		process.env = originalEnv;
		rmSync(home, { recursive: true, force: true });
	});
	// Catch the core's default spawn runner too, before the extension can inject pi.exec.
	process.env = { HOME: home, PI_CODING_AGENT_DIR: home, PATH: home, WEBSEARCH_KEYRING: "1" };
	process.chdir(home);
	writeFileSync(join(home, "secret-tool"), '#!/bin/sh\n: > "$HOME/unexpected-spawn"\nexit 1\n', { mode: 0o700 });
	registerTsStrip(import.meta.url);
	const { default: plugin } = await import("../src/index.ts");
	const tools = new Map();
	const commands = new Map();
	const starts = [];
	const lookups = [];
	const requests = [];
	const messages = [];
	const ctx = { cwd: home, ui: { notify: (message) => messages.push(message) } };
	await plugin({
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: (name, command) => commands.set(name, command),
		on(event, handler) {
			if (event === "session_start") starts.push(handler);
		},
		async exec(command, args) {
			if (command === "secret-tool") {
				const provider = args[args.indexOf("provider") + 1];
				lookups.push(provider);
				if (provider === "firecrawl" && args.includes("apiKey")) return { code: 0, stdout: "fixture-key\n" };
				return { code: 1, stdout: "" };
			}
			assert.equal(command, "curl");
			requests.push(args);
			const hit = { title: "Fixture", url: "https://example.invalid/" };
			const data = { web: [hit], metadata: hit, markdown: "offline article" };
			return { code: 0, stdout: `${JSON.stringify({ success: true, data })}\n--HTTP_STATUS--200`, stderr: "" };
		},
	});
	for (const start of starts) await start({ type: "session_start", reason: "startup" }, ctx);
	const command = (args) => commands.get("websearch").handler(args, ctx);
	const run = (name, params) => tools.get(name).execute("test", params, undefined, undefined, ctx);
	await command("help");
	assert.deepEqual(lookups, []);
	assert.deepEqual(requests, []);
	assert.equal(existsSync(join(home, "unexpected-spawn")), false);

	const result = await run("web_search", { provider: "firecrawl", query: "offline" });
	assert.deepEqual([...new Set(lookups)], ["firecrawl"]);
	assert.equal(result.details.provider, "firecrawl");
	assert.ok(requests[0].includes("Authorization: Bearer fixture-key"));
	const fetched = await run("web_fetch", { provider: "firecrawl", url: "https://example.invalid/" });
	assert.match(fetched.content[0].text, /offline article/);
	const probe = await run("web_providers", { action: "test", provider: "brave" });
	assert.deepEqual(probe.details.tested, ["brave"]);
	assert.match(probe.details.results[0], /not configured/);
	assert.deepEqual([...new Set(lookups)], ["firecrawl", "brave"]);
	assert.equal(requests.length, 2);

	const list = await run("web_providers", { action: "list" });
	assert.ok(lookups.includes("exa"));
	assert.ok(list.details.providers.find((p) => p.id === "firecrawl").configured);
	assert.equal(requests.length, 2);
	await command("status");
	assert.match(messages.at(-1), /keyring:secret-tool/);
	await command("test firecrawl");
	assert.match(messages.at(-1), /firecrawl: OK/);
	assert.equal(requests.length, 3);
	assert.equal(existsSync(join(home, "unexpected-spawn")), false);
});
