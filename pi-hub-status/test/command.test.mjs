// 装配层门禁：把扩展装到一份假 pi API 上，验证 `/hub` 的实际行为 ——
// 读哪个 listen.json、打哪个 URL、hub 挂掉时说什么、以及「只读」这条边界（不写盘、不建会话）。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import registerHubStatus from "../extensions/pi-hub-status.ts";

/** 假 pi：只实现本包用到的一个入口；多注册一个命令会被「只有一个命令」那条断言抓住。 */
function fakePi() {
	const commands = {};
	const api = {
		registerCommand: (name, opts) => {
			commands[name] = opts;
		},
	};
	registerHubStatus(api);
	return { commands, api };
}

function fakeCtx() {
	const notes = [];
	return { notes, ui: { notify: (message, level) => notes.push({ message, level }) } };
}

/**
 * 造一个临时 config 目录（`PI_HUB_CONFIG_DIR` 指向它），隔离真机 `~/.config/pi-hub`。
 *
 * 同时清掉宿主的 env 层（`PI_HUB_HOST`/`PI_HUB_PORT`）：本套件可能就跑在 hub 代管会话里
 * （hub spawn 时注入最外层 `PI_HUB_HOST=0.0.0.0`），不隔离的话「没有 listen.json ⇒ 默认回环」这类
 * 用例会读到宿主地址 —— 在终端绿、在 hub 会话里红。env 层本身由 `resolveHubTarget` 单测覆盖。
 */
const HOST_ENV = ["PI_HUB_CONFIG_DIR", "PI_HUB_HOST", "PI_HUB_PORT"];

function withConfigDir(t, listen) {
	const dir = mkdtempSync(join(tmpdir(), "pi-hub-status-"));
	if (listen !== undefined) {
		writeFileSync(join(dir, "listen.json"), typeof listen === "string" ? listen : JSON.stringify(listen));
	}
	const saved = new Map(HOST_ENV.map((name) => [name, process.env[name]]));
	for (const name of HOST_ENV) delete process.env[name];
	process.env.PI_HUB_CONFIG_DIR = dir;
	t.after(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

function stubFetch(t, impl) {
	const prev = globalThis.fetch;
	globalThis.fetch = impl;
	t.after(() => {
		globalThis.fetch = prev;
	});
}

test("注册了 /hub，且只有一个命令（薄：不加别的入口）", () => {
	const { commands } = fakePi();
	assert.deepEqual(Object.keys(commands), ["hub"]);
	assert.match(commands.hub.description, /read-only/);
});

test("hub 在线：打 listen.json 里的地址，渲染 health 的版本/活会话/地址", async (t) => {
	const dir = withConfigDir(t, { host: "192.0.2.9", port: 7009 });
	const calls = [];
	stubFetch(t, async (url) => {
		calls.push(String(url));
		return new Response(
			JSON.stringify({ ok: true, version: "0.26.1", liveSessions: 1, liveLimit: 3, listen: { host: "0.0.0.0", port: 7009 } }),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	});

	const { commands } = fakePi();
	const ctx = fakeCtx();
	await commands.hub.handler("", ctx);

	assert.deepEqual(calls, ["http://192.0.2.9:7009/v1/health"]);
	assert.equal(ctx.notes.length, 1);
	assert.equal(ctx.notes[0].level, "info");
	assert.match(ctx.notes[0].message, /hub v0\.26\.1/);
	assert.match(ctx.notes[0].message, /活会话 1\/3/);
	assert.match(ctx.notes[0].message, /地址 http:\/\/0\.0\.0\.0:7009\//);
	// 只读边界：除 listen.json 外这个目录不许长出新文件（无状态文件、无缓存）
	assert.deepEqual(readdirSync(dir), ["listen.json"]);
});

test("hub 挂掉（连接失败）：warning + 可执行下一步，不抛", async (t) => {
	withConfigDir(t, { host: "127.0.0.1", port: 7010 });
	stubFetch(t, async () => {
		throw new TypeError("fetch failed: ECONNREFUSED");
	});

	const { commands } = fakePi();
	const ctx = fakeCtx();
	await commands.hub.handler("", ctx);
	assert.equal(ctx.notes.length, 1);
	assert.equal(ctx.notes[0].level, "warning");
	assert.match(ctx.notes[0].message, /ECONNREFUSED/);
	assert.match(ctx.notes[0].message, /systemctl --user status pi-hub/);
});

test("hub 回非 200：报状态码而不是假装成功", async (t) => {
	withConfigDir(t, { host: "127.0.0.1", port: 7011 });
	stubFetch(t, async () => new Response("nope", { status: 503 }));

	const { commands } = fakePi();
	const ctx = fakeCtx();
	await commands.hub.handler("", ctx);
	assert.equal(ctx.notes[0].level, "warning");
	assert.match(ctx.notes[0].message, /HTTP 503/);
});

test("没有 listen.json（hub 没装/没起过）：退回默认地址并给出安装提示", async (t) => {
	const dir = withConfigDir(t, undefined);
	const calls = [];
	stubFetch(t, async (url) => {
		calls.push(String(url));
		throw new TypeError("fetch failed");
	});

	const { commands } = fakePi();
	const ctx = fakeCtx();
	await commands.hub.handler("", ctx);
	assert.deepEqual(calls, ["http://127.0.0.1:6768/v1/health"]);
	assert.match(ctx.notes[0].message, /地址来源 default/);
	assert.match(ctx.notes[0].message, /npm i -g pi-hub-server/);
	assert.deepEqual(readdirSync(dir), []);
});

test("listen.json 是坏 JSON：不崩，按默认地址继续", async (t) => {
	withConfigDir(t, "{ not json");
	const calls = [];
	stubFetch(t, async (url) => {
		calls.push(String(url));
		return new Response(JSON.stringify({ ok: true, version: "1.0.0" }), { status: 200 });
	});

	const { commands } = fakePi();
	const ctx = fakeCtx();
	await commands.hub.handler("", ctx);
	assert.deepEqual(calls, ["http://127.0.0.1:6768/v1/health"]);
	assert.equal(ctx.notes[0].level, "info");
});

test("PI_HUB_CONFIG_DIR 去空白后优先（走 pi-hub-client hubConfigDir）", async (t) => {
	const dir = withConfigDir(t, { host: "192.0.2.10", port: 7012 });
	process.env.PI_HUB_CONFIG_DIR = `  ${dir}  `;
	const calls = [];
	stubFetch(t, async (url) => {
		calls.push(String(url));
		return new Response(JSON.stringify({ ok: true, version: "1.0.0" }), { status: 200 });
	});

	const { commands } = fakePi();
	const ctx = fakeCtx();
	await commands.hub.handler("", ctx);
	assert.deepEqual(calls, ["http://192.0.2.10:7012/v1/health"]);
});

test("未设 PI_HUB_CONFIG_DIR 时读 env.HOME 下的 .config/pi-hub/listen.json", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pi-hub-status-home-"));
	const dir = join(home, ".config", "pi-hub");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "listen.json"), JSON.stringify({ host: "192.0.2.11", port: 7013 }));
	const savedHome = process.env.HOME;
	const saved = new Map(HOST_ENV.map((name) => [name, process.env[name]]));
	for (const name of HOST_ENV) delete process.env[name];
	process.env.HOME = home;
	t.after(() => {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(home, { recursive: true, force: true });
	});
	const calls = [];
	stubFetch(t, async (url) => {
		calls.push(String(url));
		return new Response(JSON.stringify({ ok: true, version: "1.0.0" }), { status: 200 });
	});
	const { commands } = fakePi();
	const ctx = fakeCtx();
	await commands.hub.handler("", ctx);
	assert.deepEqual(calls, ["http://192.0.2.11:7013/v1/health"]);
});
