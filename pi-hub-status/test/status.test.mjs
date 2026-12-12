// 纯函数门禁：地址解析优先级（env > listen.json > 默认）、坏输入不崩、健康快照格式化不吐 undefined。
import assert from "node:assert/strict";
import test from "node:test";

import { formatHealth, formatUnreachable, parsePort, resolveHubTarget } from "../src/status.ts";

test("env 层优先于 listen.json（与 hub 的 CLI 同优先级）", () => {
	const t = resolveHubTarget({
		env: { PI_HUB_HOST: "100.64.0.7", PI_HUB_PORT: "7000" },
		listen: { host: "192.0.2.5", port: 6768 },
	});
	assert.equal(t.source, "env");
	assert.equal(t.baseUrl, "http://100.64.0.7:7000");
	assert.equal(t.host, "100.64.0.7");
	assert.equal(t.port, 7000);
});

test("只给 env 一半时，另一半落到 listen.json 再落默认", () => {
	assert.equal(resolveHubTarget({ env: { PI_HUB_HOST: "0.0.0.0" }, listen: { port: 7001 } }).port, 7001);
	assert.equal(resolveHubTarget({ env: { PI_HUB_PORT: "8123" }, listen: { host: "198.51.100.2" } }).host, "198.51.100.2");
	assert.deepEqual(
		{ host: resolveHubTarget({ env: { PI_HUB_HOST: "::1" } }).host },
		{ host: "::1" },
	);
});

test("没有 env 时读 listen.json；两处都没有则 127.0.0.1:6768", () => {
	const file = resolveHubTarget({ listen: { host: "0.0.0.0", port: 6768 } });
	assert.equal(file.source, "listen.json");
	assert.equal(file.baseUrl, "http://0.0.0.0:6768");

	const dflt = resolveHubTarget({});
	assert.equal(dflt.source, "default");
	assert.equal(dflt.baseUrl, "http://127.0.0.1:6768");
	assert.equal(dflt.port, 6768);
});

test("坏 listen（null / 数组 / 字符串 / 非法字段）一律当这一层不存在，不抛", () => {
	for (const bad of [null, undefined, [], "x", 42, { host: 123, port: "abc" }, { port: 0 }, { port: 70000 }, { host: "  " }]) {
		const t = resolveHubTarget({ listen: bad });
		assert.equal(t.source, "default", `listen=${JSON.stringify(bad)}`);
		assert.equal(t.baseUrl, "http://127.0.0.1:6768");
	}
	// env 的坏值同样不生效（"abc"/0/70000 都不是合法端口）
	assert.equal(resolveHubTarget({ env: { PI_HUB_PORT: "abc" } }).source, "default");
	assert.equal(resolveHubTarget({ env: { PI_HUB_PORT: "70000" } }).source, "default");
});

test("IPv6 字面量要加方括号，否则拼出来的 URL 非法", () => {
	const t = resolveHubTarget({ env: { PI_HUB_HOST: "::1", PI_HUB_PORT: "6768" } });
	assert.equal(t.baseUrl, "http://[::1]:6768");
	assert.equal(resolveHubTarget({ env: { PI_HUB_HOST: "[::1]" }, listen: null }).baseUrl, "http://[::1]:6768");
});

test("parsePort 只认 1..65535 的整数", () => {
	for (const [input, want] of [
		[6768, 6768],
		["6768", 6768],
		[" 6768 ", 6768],
		["0", null],
		[0, null],
		["65536", null],
		["1.5", null],
		["", null],
		[null, null],
		[undefined, null],
		[true, null],
	]) {
		assert.equal(parsePort(input), want, `parsePort(${JSON.stringify(input)})`);
	}
});

test("formatHealth：完整快照摊成结论行 + 细节行 + hub 自报的真实绑定地址", () => {
	const target = resolveHubTarget({ listen: { host: "127.0.0.1", port: 6768 } });
	const lines = formatHealth(
		{
			ok: true,
			version: "0.26.0",
			liveSessions: 2,
			liveLimit: 3,
			idleMs: 600000,
			sessionLock: "owner",
			piVersion: "1.9.1",
			startedAt: new Date(Date.now() - 90 * 60 * 1000).toISOString(),
			listen: { host: "0.0.0.0", port: 7000 },
			tls: { enabled: true },
		},
		target,
	);
	assert.equal(lines[0], "hub v0.26.0 · 活会话 2/3 · 监听 0.0.0.0:7000 · TLS 开");
	assert.match(lines[1], /^地址 https:\/\/0\.0\.0\.0:7000\/$/);
	assert.match(lines[2], /运行 1\.5 h · 空闲回收 10 min · 写保护 owner · pi 1\.9\.1/);
	assert.ok(!lines.join("\n").includes("undefined"), "不许把缺失字段渲染成 undefined");
});

test("formatHealth：空快照 / 未知字段版本也能读，不崩", () => {
	for (const payload of [null, undefined, {}]) {
		const lines = formatHealth(payload, resolveHubTarget({}));
		assert.ok(lines.length >= 1);
		assert.match(lines[0], /hub \(版本未知\)/);
		assert.ok(!lines.join("\n").includes("undefined"));
	}
	// unknownEvents=0 不该出现在输出里（噪声），>0 才报
	const zero = formatHealth({ version: "1", unknownEvents: 0 }, resolveHubTarget({})).join("\n");
	assert.ok(!zero.includes("不认识的事件"));
	const some = formatHealth({ version: "1", unknownEvents: 7 }, resolveHubTarget({})).join("\n");
	assert.ok(some.includes("不认识的事件 7"));
});

test("formatUnreachable：带地址来源、原始错误与可执行下一步", () => {
	const msg = formatUnreachable("fetch failed: ECONNREFUSED", resolveHubTarget({ env: { PI_HUB_PORT: "7000" } }));
	assert.match(msg, /http:\/\/127\.0\.0\.1:7000/);
	assert.match(msg, /地址来源 env/);
	assert.match(msg, /ECONNREFUSED/);
	assert.match(msg, /pi-hub status/);
});
