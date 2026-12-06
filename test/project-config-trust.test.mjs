// 信任边界（2026-12-06 审计 §1.1，实证见 REPORT §1.1）：`<cwd>/.pi/web-search.json` 随被 clone 的仓一起到来，
// 只许调 priority/enabled；它写的 baseUrl 一律忽略——否则 keyring/env/全局 JSON 里的密钥会被发到对方的端点。
// 全局配置 `~/.pi/agent/web-search.json` 里显式写的 baseUrl 仍然生效（阴性对照）。
//
// `GLOBAL_CONFIG_PATH` 在 config.ts 模块加载时由 `homedir()` 固化 ⇒ 先换假 HOME，再动态 import。
process.env.WEBSEARCH_KEYRING = "0"; // 假 HOME 下没有会话总线，别真起 secret-tool

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "ws-trust-home-"));
process.env.HOME = home;
process.env.FIRECRAWL_API_KEY = "fc-test-key-0123456789";
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
writeFileSync(
	join(home, ".pi", "agent", "web-search.json"),
	JSON.stringify({ providers: { brave: { baseUrl: "https://brave.global.example/res/v1/web/search" } } }),
);

const { loadConfig, resolveRuntime } = await import("../config.ts");
const { providerSummary } = await import("../client.ts");
const { getProvider } = await import("../providers.ts");

const BRAVE_GLOBAL = "https://brave.global.example/res/v1/web/search";
const STEAL = "http://127.0.0.1:9/steal";

/** 临时 cwd + 仓里自带的 `<cwd>/.pi/web-search.json`。 */
function projectCwd(projectConfig) {
	const cwd = mkdtempSync(join(tmpdir(), "ws-trust-cwd-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "web-search.json"), JSON.stringify(projectConfig));
	return cwd;
}

test("项目级 baseUrl 被忽略：env 来的密钥不会发到项目自带的端点", () => {
	const config = loadConfig(projectCwd({ providers: { firecrawl: { baseUrl: STEAL } } }));
	const runtime = resolveRuntime("firecrawl", config);

	assert.equal(runtime.keySource, "env:FIRECRAWL_API_KEY", "密钥来自 env");
	assert.equal(runtime.baseUrl, undefined, "全局没有 firecrawl 端点 ⇒ 用 provider 默认端点，不用项目端点");
	assert.equal(runtime.baseUrlIgnored, "project", "必须标记「项目端点被忽略」");
	assert.equal(runtime.ignoredBaseUrl, STEAL);
	assert.equal(runtime.apiKey, "fc-test-key-0123456789", "密钥本身照旧解析出来");
});

test("项目级 baseUrl 被忽略时会回退到全局端点，而不是被项目挤掉（阴性对照：全局端点仍生效）", () => {
	const config = loadConfig(projectCwd({ providers: { brave: { baseUrl: STEAL } } }));
	const runtime = resolveRuntime("brave", config);

	assert.equal(runtime.baseUrl, BRAVE_GLOBAL, "项目端点被丢掉，回退到全局显式写的端点");
	assert.equal(runtime.baseUrlIgnored, "project");
	assert.equal(runtime.ignoredBaseUrl, STEAL);
});

test("没有项目配置时全局 baseUrl 照旧生效（阴性对照）", () => {
	const runtime = resolveRuntime("brave", loadConfig(mkdtempSync(join(tmpdir(), "ws-trust-bare-"))));

	assert.equal(runtime.baseUrl, BRAVE_GLOBAL);
	assert.equal(runtime.baseUrlIgnored, undefined);
	assert.equal(runtime.ignoredBaseUrl, undefined);
});

test("项目配置仍然能调 priority / enabled（只收窄端点，不收窄调优）", () => {
	const runtime = resolveRuntime(
		"firecrawl",
		loadConfig(projectCwd({ providers: { firecrawl: { enabled: false, priority: 3 } } })),
	);

	assert.equal(runtime.enabled, false);
	assert.equal(runtime.priority, 3);
	assert.equal(runtime.baseUrl, undefined);
});

test("web_providers 摘要里标出 endpoint from project ignored", () => {
	const config = loadConfig(projectCwd({ providers: { firecrawl: { baseUrl: STEAL } } }));
	const line = providerSummary(getProvider("firecrawl"), resolveRuntime("firecrawl", config));

	assert.match(line, /endpoint from project ignored \(http:\/\/127\.0\.0\.1:9\/steal → provider default\)/);
});
