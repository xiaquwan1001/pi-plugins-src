// 退出码口径（2026-12-06 审计 §2.10）：0 成功 / 2 用法 / 3 前置不满足（没有可用 provider）/
// 4 环境不可用（网络不通、全部后端失败）/ 78 配置非法（JSON 解析失败）。
// 这里跑真实的 bin 子进程，用假 `curl` 与假 HOME 隔离开发机的 key/配置，断言的是进程退出码本身。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/websearch.mjs", import.meta.url));

/** 一个假 `curl`：立刻以 7 退出（curl 的「连接失败」码），不发网络请求。 */
function fakeCurlBin() {
	const dir = mkdtempSync(join(tmpdir(), "ws-cli-bin-"));
	const path = join(dir, "curl");
	writeFileSync(path, "#!/bin/sh\nexit 7\n", { mode: 0o755 });
	chmodSync(path, 0o755);
	return dir;
}

/**
 * 跑一次 CLI。`cwd` 决定项目级配置（`<cwd>/.pi/web-search.json`）；HOME 指向空目录，
 * 连带把全局配置与 `.env` 也隔离掉，环境里只留 PATH（含假 curl）与关掉 keyring 的开关。
 */
function run(args, { cwd, env = {} } = {}) {
	const home = mkdtempSync(join(tmpdir(), "ws-cli-home-"));
	const workdir = cwd ?? mkdtempSync(join(tmpdir(), "ws-cli-cwd-"));
	const child = spawn(process.execPath, [BIN, ...args], {
		cwd: workdir,
		env: {
			PATH: `${fakeCurlBin()}:${dirname(process.execPath)}:/usr/bin:/bin`,
			HOME: home,
			WEBSEARCH_KEYRING: "0",
			...env,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => (stdout += chunk));
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const done = new Promise((resolve) => child.on("close", (code) => resolve(code)));
	return { done, stdout: () => stdout, stderr: () => stderr };
}

/** 临时 cwd + 项目级 JSON 配置（原文写入，允许故意写坏）。 */
function cwdWithProjectConfig(text) {
	const cwd = mkdtempSync(join(tmpdir(), "ws-cli-cwd-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "web-search.json"), text);
	return cwd;
}

test("退出码 0：providers 在空环境下也能列出来", async () => {
	const run1 = run(["providers"]);
	assert.equal(await run1.done, 0, run1.stderr());
	assert.match(run1.stdout(), /default:/);
});

test("退出码 2：未知命令 / 缺参数 / 非 http(s) URL / 不存在的 provider", async () => {
	for (const args of [
		["bogus-command"],
		["search"],
		["fetch", "ftp://example.com/x"],
		["search", "q", "--provider", "nope"],
		["default"],
		["key"],
	]) {
		const result = run(args);
		assert.equal(await result.done, 2, `${args.join(" ")} → 2；stderr: ${result.stderr()}`);
	}
});

test("退出码 3：没有可用 provider（前置不满足）", async () => {
	// anysearch + browser 是仅有的两个不需要 key 的后端；在项目配置里关掉它们，候选就空了。
	const cwd = cwdWithProjectConfig(
		JSON.stringify({ providers: { anysearch: { enabled: false }, browser: { enabled: false } } }),
	);
	const result = run(["search", "hello"], { cwd });
	assert.equal(await result.done, 3, result.stderr());
	assert.match(result.stderr(), /No provider configured/);
});

test("退出码 78：JSON 配置无法解析", async () => {
	const cwd = cwdWithProjectConfig("{ this is not json");
	const result = run(["providers"], { cwd });
	assert.equal(await result.done, 78, result.stderr());
	assert.match(result.stderr(), /invalid JSON config/);
});

test("退出码 4：全部后端失败（网络不可用）", async () => {
	// 只留 anonymous anysearch（走假 curl ⇒ 连接失败）；browser 关掉，免得测试去起真 Firefox。
	const cwd = cwdWithProjectConfig(JSON.stringify({ providers: { browser: { enabled: false } } }));
	const result = run(["search", "hello", "--no-content"], { cwd });
	assert.equal(await result.done, 4, result.stderr());
	assert.match(result.stderr(), /All providers failed/);
});
