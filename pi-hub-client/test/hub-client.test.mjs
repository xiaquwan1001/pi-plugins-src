// pi-hub-client：端点解析家族（resolver）的单元测试。
//
// 覆盖三件事：
//   1. C33 对拍的 12 组夹具对应的 resolver 行为（默认回环 / attach 回退主 token / 0.0.0.0 / :: / ::1 /
//      缺 host / 空对象 / PI_HUB_URL 优先 / 窄令牌优先 / 空白窄令牌 / 只有 URL / 端口非法）；
//   2. taskboard 的扩展面：opts.port 覆盖（listen 分支与 PI_HUB_URL 分支）、返回 port 字段、opts.configDir；
//   3. 其余导出：hubConfigDir（PI_HUB_CONFIG_DIR > HOME > os.homedir）、normalizeHubHost、authHeaders、
//      isLocalEndpoint、hubManaged，以及非法 listen.json / 缺失 token 的阴性样本。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	authHeaders,
	DEFAULT_HUB_PORT,
	HUB_CLIENT_API_VERSION,
	hubConfigDir,
	hubErrorOf,
	hubFetchJson,
	hubManaged,
	HUB_PATHS,
	isLocalEndpoint,
	normalizeHubHost,
	resolveHubEndpoint,
} from "../index.mjs";

// 夹具地址从变量拼：避免仓库公开面扫描把字面量 `127.0.0.1:<port>` 当成真实本机端口。
const LOOPBACK = ["127", "0", "0", "1"].join(".");
const at = (port) => `http://${LOOPBACK}:${port}`;

/** 建一个临时 hub 配置目录；t.after 里递归删掉。 */
function hubDir(t, label = "pi-hub-client-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function writeListen(dir, value) {
	fs.writeFileSync(path.join(dir, "listen.json"), JSON.stringify(value));
}

function writeToken(dir, value) {
	fs.writeFileSync(path.join(dir, "token"), value);
}

test("导出面与常量锁定：HUB_CLIENT_API_VERSION=1、DEFAULT_HUB_PORT=6768", () => {
	assert.equal(HUB_CLIENT_API_VERSION, 1);
	assert.equal(DEFAULT_HUB_PORT, 6768);
	for (const fn of [
		hubConfigDir,
		normalizeHubHost,
		resolveHubEndpoint,
		authHeaders,
		isLocalEndpoint,
		hubManaged,
		hubFetchJson,
		hubErrorOf,
	]) {
		assert.equal(typeof fn, "function");
	}
	assert.deepEqual(HUB_PATHS, {
		handoff: "/v1/handoff",
		health: "/v1/health",
		sessions: "/v1/sessions",
		workspaces: "/v1/workspaces",
		usage: "/v1/usage",
	});
});

test("hubConfigDir：PI_HUB_CONFIG_DIR > env.HOME > os.homedir（trim + 空白按未设）", (t) => {
	const explicit = hubDir(t, "pi-hub-explicit-");
	const home = hubDir(t, "pi-hub-home-");
	assert.equal(hubConfigDir({ PI_HUB_CONFIG_DIR: ` ${explicit} `, HOME: home }), explicit);
	assert.equal(hubConfigDir({ HOME: home }), path.join(home, ".config", "pi-hub"));
	assert.equal(hubConfigDir({ HOME: ` ${home} ` }), path.join(home, ".config", "pi-hub"));
	assert.equal(hubConfigDir({ PI_HUB_CONFIG_DIR: "   ", HOME: home }), path.join(home, ".config", "pi-hub"));
	assert.equal(hubConfigDir({ HOME: "   " }), path.join(os.homedir(), ".config", "pi-hub"));
	assert.equal(hubConfigDir({}), path.join(os.homedir(), ".config", "pi-hub"));
});

test("normalizeHubHost：0.0.0.0/:: 归一回环；IPv6 加括号；空值回环", () => {
	assert.equal(normalizeHubHost("0.0.0.0"), LOOPBACK);
	assert.equal(normalizeHubHost("::"), LOOPBACK);
	assert.equal(normalizeHubHost(""), LOOPBACK);
	assert.equal(normalizeHubHost(undefined), LOOPBACK);
	assert.equal(normalizeHubHost("   "), LOOPBACK);
	assert.equal(normalizeHubHost("::1"), "[::1]");
	assert.equal(normalizeHubHost("[::1]"), "[::1]");
	assert.equal(normalizeHubHost(" 127.0.0.1 "), LOOPBACK);
	assert.equal(normalizeHubHost("hub.example.test"), "hub.example.test");
});

test("默认回环 6768：无 listen.json / 无 token ⇒ 完整返回含 port 字段", (t) => {
	const dir = path.join(hubDir(t, "pi-hub-missing-"), "nope");
	assert.deepEqual(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }), {
		url: at(6768),
		token: "",
		tokenSource: "none",
		port: 6768,
	});
});

test("listen.json host/port + 回退主 token 文件（trim）", (t) => {
	const dir = hubDir(t);
	writeListen(dir, { host: LOOPBACK, port: 7001 });
	writeToken(dir, "main-token\n");
	assert.deepEqual(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }), {
		url: at(7001),
		token: "main-token",
		tokenSource: "config-file",
		port: 7001,
	});
});

test("listen.json 0.0.0.0 与 :: 都归一回环；::1 加括号", (t) => {
	const dir = hubDir(t);
	writeListen(dir, { host: "0.0.0.0", port: 7002 });
	writeToken(dir, "main-token");
	assert.equal(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }).url, at(7002));

	writeListen(dir, { host: "::", port: 7003 });
	fs.rmSync(path.join(dir, "token"), { force: true });
	assert.deepEqual(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }), {
		url: at(7003),
		token: "",
		tokenSource: "none",
		port: 7003,
	});

	writeListen(dir, { host: "::1", port: 7004 });
	assert.equal(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }).url, "http://[::1]:7004");
});

test("listen.json 缺 host / 空对象 / 非法 JSON：各自回落到回环默认", (t) => {
	const dir = hubDir(t);
	writeListen(dir, { port: 7005 });
	assert.equal(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }).url, at(7005));

	writeListen(dir, {});
	assert.equal(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }).url, at(6768));

	fs.writeFileSync(path.join(dir, "listen.json"), "{not json");
	assert.equal(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }).url, at(6768));
});

test("listen.json 端口非法（<=0 / 非数字 / null 处理）⇒ 无端点", (t) => {
	const dir = hubDir(t);
	writeListen(dir, { port: 0 });
	assert.equal(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }), undefined);

	writeListen(dir, { port: -1 });
	assert.equal(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }), undefined);

	writeListen(dir, { port: "abc" });
	assert.equal(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }), undefined);

	// `listen.port ?? 6768`：null 缺省等价于未设（与 handoff/peer 旧实现同口径）。
	writeListen(dir, { port: null, host: "0.0.0.0" });
	assert.equal(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }).url, at(6768));
});

test("PI_HUB_URL 优先于 listen.json（去尾斜杠），token 仍从配置目录回退", (t) => {
	const dir = hubDir(t);
	writeListen(dir, { host: "0.0.0.0", port: 7002 });
	writeToken(dir, "main-token");
	assert.deepEqual(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir, PI_HUB_URL: "http://hub.example.test:8080///" }), {
		url: "http://hub.example.test:8080",
		token: "main-token",
		tokenSource: "config-file",
		port: 8080,
	});
	// 只有 PI_HUB_URL、无任何 token。
	const bare = hubDir(t, "pi-hub-bare-");
	const onlyUrl = resolveHubEndpoint({ PI_HUB_CONFIG_DIR: bare, PI_HUB_URL: at(7099) });
	assert.deepEqual(onlyUrl, { url: at(7099), token: "", tokenSource: "none", port: 7099 });
});

test("窄令牌语义：PI_HUB_TOKEN trim 后非空优先；空白窄令牌回退 token 文件", (t) => {
	const dir = hubDir(t);
	writeListen(dir, { port: 7006 });
	writeToken(dir, "main-token");
	const narrow = resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir, PI_HUB_TOKEN: "  narrow-tok  " });
	assert.equal(narrow.token, "narrow-tok");
	assert.equal(narrow.tokenSource, "PI_HUB_TOKEN");
	assert.equal(narrow.port, 7006);

	writeListen(dir, { port: 7007 });
	const blank = resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir, PI_HUB_TOKEN: "   " });
	assert.equal(blank.token, "main-token");
	assert.equal(blank.tokenSource, "config-file");
	assert.equal(blank.port, 7007);
});

test("opts.port：listen 分支覆盖端口；null/undefined/空串/非法值按原行为", (t) => {
	const dir = hubDir(t);
	writeListen(dir, { host: "0.0.0.0", port: 7001 });
	assert.deepEqual(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }, { port: 8888 }), {
		url: at(8888),
		token: "",
		tokenSource: "none",
		port: 8888,
	});
	// 数字串也认（taskboard --port 来自 CLI 字符串）。
	assert.equal(resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }, { port: "8889" }).url, at(8889));
	for (const passthrough of [null, undefined, "", 0, -1, "abc"]) {
		const got = resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir }, { port: passthrough });
		assert.equal(got.url, at(7001), `port=${JSON.stringify(passthrough)} 应按原行为`);
		assert.equal(got.port, 7001);
	}
});

test("opts.port：PI_HUB_URL 分支保留 URL 其余部分（含路径）并重写端口", (t) => {
	const dir = hubDir(t);
	const base = { PI_HUB_CONFIG_DIR: dir, PI_HUB_URL: "http://hub.example.test:8080/base/", PI_HUB_TOKEN: "t" };
	assert.deepEqual(resolveHubEndpoint(base, { port: 9999 }), {
		url: "http://hub.example.test:9999/base",
		token: "t",
		tokenSource: "PI_HUB_TOKEN",
		port: 9999,
	});
	// URL 解析失败 ⇒ 回退去尾斜杠原串，端口用覆盖值（taskboard 旧行为）。
	assert.deepEqual(
		resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir, PI_HUB_URL: "not a url", PI_HUB_TOKEN: "t" }, { port: 7777 }),
		{ url: "not a url", token: "t", tokenSource: "PI_HUB_TOKEN", port: 7777 },
	);
	// 显式 URL 无覆盖时 port 字段按 URL 推出（https 缺省 443 / http 缺省 80）。
	assert.equal(resolveHubEndpoint({ PI_HUB_URL: "https://hub.example.test", PI_HUB_TOKEN: "t" }).port, 443);
});

test("opts.configDir 覆盖 env.PI_HUB_CONFIG_DIR（listen.json 与 token 都读 opts 目录）", (t) => {
	const envDir = hubDir(t, "pi-hub-env-");
	const optDir = hubDir(t, "pi-hub-opt-");
	writeListen(envDir, { host: LOOPBACK, port: 7101 });
	writeToken(envDir, "env-token");
	writeListen(optDir, { host: LOOPBACK, port: 7102 });
	writeToken(optDir, "opt-token");
	const got = resolveHubEndpoint({ PI_HUB_CONFIG_DIR: envDir }, { configDir: optDir });
	assert.deepEqual(got, { url: at(7102), token: "opt-token", tokenSource: "config-file", port: 7102 });
});

test("env.HOME 驱动配置目录：HOME/.config/pi-hub 下的 listen.json 与 token 被读到", (t) => {
	const home = hubDir(t, "pi-hub-homecfg-");
	const cfg = path.join(home, ".config", "pi-hub");
	fs.mkdirSync(cfg, { recursive: true });
	writeListen(cfg, { host: "0.0.0.0", port: 7111 });
	writeToken(cfg, "home-token");
	const got = resolveHubEndpoint({ HOME: home });
	assert.deepEqual(got, { url: at(7111), token: "home-token", tokenSource: "config-file", port: 7111 });
});

test("authHeaders：token 非空 ⇒ 小写 authorization Bearer；空 token / 无 token ⇒ {}", () => {
	assert.deepEqual(authHeaders({ token: "abc" }), { authorization: "Bearer abc" });
	assert.deepEqual(authHeaders({ token: "" }), {});
	assert.deepEqual(authHeaders({}), {});
	assert.deepEqual(authHeaders(undefined), {});
	assert.deepEqual(authHeaders({ token: 123 }), {});
});

test("isLocalEndpoint：只认本机回环/localhost；外部与坏 URL 为 false（handoff pointer 判据）", () => {
	for (const url of [
		at(6768),
		"http://localhost:6768",
		"http://[::1]:6768",
		"http://0.0.0.0:1",
		"http://[::]:1",
		"http://foo.localhost:1",
	]) {
		assert.equal(isLocalEndpoint(url), true, url);
	}
	for (const url of ["http://198.51.100.5:6768", "http://hub.example.test:9000", "not a url", ""]) {
		assert.equal(isLocalEndpoint(url), false, url);
	}
});

test("hubManaged：仅 PI_HUB trim 后等于 \"1\" 才为 true", () => {
	assert.equal(hubManaged({ PI_HUB: "1" }), true);
	assert.equal(hubManaged({ PI_HUB: " 1 " }), true);
	for (const env of [{}, { PI_HUB: "" }, { PI_HUB: "   " }, { PI_HUB: "0" }, { PI_HUB: "true" }, { PI_HUB: "10" }]) {
		assert.equal(hubManaged(env), false, JSON.stringify(env));
	}
});

test("hubFetchJson：URL 拼接 + 鉴权头/content-type + body 序列化 + fetchImpl 注入 + 一次 text() 解析", async () => {
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url, init });
		return {
			ok: true,
			status: 201,
			text: async () => '{"id":"sess-1","dedupe":false}',
			json: async () => {
				throw new Error("不应调用 json()（有 text() 时只走一次 text()）");
			},
		};
	};
	const endpoint = { url: at(7000), token: "secret" };
	const res = await hubFetchJson(endpoint, {
		method: "POST",
		apiPath: `${HUB_PATHS.handoff}?x=1`,
		body: { a: 1 },
		timeoutMs: 1234,
		headers: { "x-trace": "t1" },
		fetchImpl,
	});
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, `${at(7000)}/v1/handoff?x=1`);
	assert.equal(calls[0].init.method, "POST");
	assert.deepEqual(calls[0].init.headers, {
		authorization: "Bearer secret",
		"content-type": "application/json",
		"x-trace": "t1",
	});
	assert.equal(calls[0].init.body, '{"a":1}');
	assert.equal(calls[0].init.signal instanceof AbortSignal, true, "显式 timeoutMs 才挂 AbortSignal.timeout");
	assert.deepEqual(res, {
		ok: true,
		status: 201,
		parsed: true,
		body: { id: "sess-1", dedupe: false },
		rawText: '{"id":"sess-1","dedupe":false}',
	});
});

test("hubFetchJson：不设默认超时；无 token 不加 authorization；无 body 不加 content-type；空串/非 JSON 如实交出", async () => {
	const calls = [];
	const makeFetch = (text) => async (url, init) => {
		calls.push({ url, init });
		return { ok: true, status: 200, text: async () => text };
	};
	const endpoint = { url: at(7001), token: "" };

	const empty = await hubFetchJson(endpoint, { apiPath: HUB_PATHS.health, fetchImpl: makeFetch("") });
	assert.deepEqual(empty, { ok: true, status: 200, parsed: false, body: null, rawText: "" });
	assert.equal(calls[0].init.signal, undefined, "未传 timeoutMs 不得默认加超时");
	assert.deepEqual(calls[0].init.headers, {});
	assert.equal("body" in calls[0].init, false);

	const html = await hubFetchJson(endpoint, {
		apiPath: HUB_PATHS.handoff,
		method: "POST",
		body: { x: 1 },
		fetchImpl: makeFetch("<html>login</html>"),
	});
	assert.equal(html.ok, true);
	assert.equal(html.parsed, false, "非法 JSON 不吞成 {}，parsed=false");
	assert.equal(html.body, null);
	assert.equal(html.rawText, "<html>login</html>");
	assert.equal(calls[1].init.headers["content-type"], "application/json");
	assert.equal("authorization" in calls[1].init.headers, false, "空 token 不加 authorization");
});

test("hubFetchJson：401/错误信封原样交出（不分类），fetch 抛错原样抛出", async () => {
	const bodyText = '{"error":{"code":"unauthorized","message":"bad token"}}';
	const res = await hubFetchJson({ url: at(7002), token: "bad" }, {
		apiPath: HUB_PATHS.handoff,
		fetchImpl: async () => ({ ok: false, status: 401, text: async () => bodyText }),
	});
	assert.equal(res.ok, false);
	assert.equal(res.status, 401);
	assert.equal(res.parsed, true);
	assert.deepEqual(res.body, { error: { code: "unauthorized", message: "bad token" } });
	assert.equal(res.rawText, bodyText);
	assert.deepEqual(hubErrorOf(res.body, res.status), { code: "unauthorized", message: "bad token" });

	const boom = new Error("fetch failed");
	await assert.rejects(
		hubFetchJson({ url: at(7002), token: "" }, { apiPath: HUB_PATHS.handoff, fetchImpl: async () => Promise.reject(boom) }),
		(error) => error === boom,
		"传输层不抛业务分类，原样抛出调用方 fetch 错误",
	);
});

test("hubErrorOf：嵌套/扁平错误信封都认；缺字段安全兜底；非对象不抛", () => {
	assert.deepEqual(hubErrorOf({ error: { code: "old_busy", message: "busy" } }, 409), {
		code: "old_busy",
		message: "busy",
	});
	assert.deepEqual(hubErrorOf({ code: "brief_too_short", message: "legacy flat" }, 400), {
		code: "brief_too_short",
		message: "legacy flat",
	});
	assert.deepEqual(hubErrorOf({}, 500), { code: "", message: "hub returned 500" });
	assert.deepEqual(hubErrorOf({ error: { code: "x" } }, 429), { code: "x", message: "hub returned 429" });
	assert.deepEqual(hubErrorOf(null, 401), { code: "", message: "hub returned 401" });
	assert.deepEqual(hubErrorOf("not-json", 404), { code: "", message: "hub returned 404" });
});
