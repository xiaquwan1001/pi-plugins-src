// 退出码口径（2026-12-06 审计 §2.10）：0 成功 / 2 用法 / 3 前置不满足（没有可用 provider）/
// 4 环境不可用（网络不通、全部后端失败）/ 78 配置非法（JSON 解析失败）。
// 这里跑真实的 bin 子进程，用假 `curl` 与假 HOME 隔离开发机的 key/配置，断言的是进程退出码本身。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
 * 返回 `home` 是为了断言「用法错误时一个文件都没写」。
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
	return { done, home, stdout: () => stdout, stderr: () => stderr };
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
		["zone", "brightdata"],
	]) {
		const result = run(args);
		assert.equal(await result.done, 2, `${args.join(" ")} → 2；stderr: ${result.stderr()}`);
	}
});

test("退出码 2：`key` 写未知 provider 不吐栈，也不建 env 文件", async () => {
	const result = run(["key", "nosuchprovider", "abc123"]);
	assert.equal(await result.done, 2, result.stderr());
	const stderr = result.stderr().trimEnd();
	assert.match(stderr, /^Unknown provider "nosuchprovider"/);
	assert.equal(stderr.split("\n").length, 1, `只该有一行错误：\n${stderr}`);
	assert.equal(result.stdout(), "", "失败时不该打印 Saved");
	assert.equal(existsSync(join(result.home, ".pi", "agent", "web-search.env")), false, "用法错误不能先把文件写坏");
});

test("退出码 2：`default` 写未知 provider 不吐栈，也不建 env 文件", async () => {
	const result = run(["default", "bogus"]);
	assert.equal(await result.done, 2, result.stderr());
	const stderr = result.stderr().trimEnd();
	assert.match(stderr, /^Unknown provider "bogus"/);
	assert.equal(stderr.split("\n").length, 1, `只该有一行错误：\n${stderr}`);
	assert.equal(existsSync(join(result.home, ".pi", "agent", "web-search.env")), false);
});

test("退出码 0：`zone` 写 BRIGHTDATA_ZONE（原子写：0600、不留 .tmp）", async () => {
	const result = run(["zone", "brightdata", "serp_api1"]);
	assert.equal(await result.done, 0, result.stderr());
	const envPath = join(result.home, ".pi", "agent", "web-search.env");
	assert.match(readFileSync(envPath, "utf8"), /^BRIGHTDATA_ZONE=serp_api1$/m);
	assert.equal(statSync(envPath).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(dirname(envPath)).filter((name) => name.endsWith(".tmp")), [], "tmp 不能留在目录里");
	assert.match(result.stdout(), /Saved BRIGHTDATA_ZONE to/);
});

test("PI_CODING_AGENT_DIR：全局 env 文件跟着 agent dir 走（不是写死 <agent dir>/）", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "ws-cli-agent-"));
	const result = run(["default", "auto"], { env: { PI_CODING_AGENT_DIR: agentDir } });
	assert.equal(await result.done, 0, result.stderr());
	assert.match(readFileSync(join(agentDir, "web-search.env"), "utf8"), /^WEBSEARCH_DEFAULT_PROVIDER=auto$/m);
	assert.equal(existsSync(join(result.home, ".pi", "agent", "web-search.env")), false, "默认目录下不该再写一份");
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
