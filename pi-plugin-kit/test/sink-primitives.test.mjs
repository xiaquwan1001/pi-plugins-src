// 下沉基元自测：globToRegExp / sha256Hex / canonicalJson / sessionIdOf / countSpawnsThisHour。
import assert from "node:assert/strict";
import test from "node:test";

import {
	canonicalJson,
	countSpawnsThisHour,
	globToRegExp,
	sessionIdOf,
	sha256Hex,
} from "../index.mjs";

test("globToRegExp：** 跨点目录、可消费 0 段；单段 * / ? 不跨 /；字面量转义", () => {
	// 与 file-write-guard 旧用例（** 不吃隐藏段是 node:path.matchesGlob 的 bug，这里必须吃）
	assert.equal(globToRegExp("**/generated/**").test("/home/u/.cache/x/generated/a.ts"), true);
	assert.equal(globToRegExp("**/vendor/**").test("/home/u/.config/x/vendor/b.js"), true);
	assert.equal(globToRegExp("**/a/**").test("/x/a/y/z"), true);
	assert.equal(globToRegExp("**/a").test("/a"), true);
	assert.equal(globToRegExp("**/a").test("a"), true);
	assert.equal(globToRegExp("a/?/c").test("/a/b/c"), true);
	assert.equal(globToRegExp("a/*/c").test("/a/b/d/c"), false);
	// 反斜杠先归一成 /（Windows 路径）
	assert.equal(globToRegExp("a\\*\\c").test("/a/b/c"), true);
	// 点号是字面量，不是任意字符
	assert.equal(globToRegExp("**/*.lock").test("/repo/a.lock"), true);
	assert.equal(globToRegExp("**/a.b").test("/repo/axb"), false);
});

test("sha256Hex：string 按 UTF-8，Uint8Array 按原始字节，结果与 node:crypto 一致", () => {
	assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
	assert.equal(sha256Hex(new TextEncoder().encode("abc")), sha256Hex("abc"));
});

test("canonicalJson：键排序、数组保序、循环引用写成 null", () => {
	assert.equal(canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
	assert.equal(canonicalJson({ b: { d: 4, c: [3, { z: 1, y: 2 }] }, a: 1 }), '{"a":1,"b":{"c":[3,{"y":2,"z":1}],"d":4}}');
	const cycle = { ok: true };
	cycle.self = cycle;
	assert.equal(canonicalJson(cycle), '{"ok":true,"self":null}');
});

test("sessionIdOf：sessionManager 优先，其次 ctx.sessionId；缺失/抛错一律返回空串不抛", () => {
	assert.equal(sessionIdOf({ sessionManager: { getSessionId: () => "sess-1" } }), "sess-1");
	assert.equal(sessionIdOf({ sessionId: "direct" }), "direct");
	// getSessionId 存在但返回空串：按旧 gate 口径不回落 ctx.sessionId
	assert.equal(sessionIdOf({ sessionManager: { getSessionId: () => "" }, sessionId: "direct" }), "");
	assert.equal(sessionIdOf({}), "");
	assert.equal(sessionIdOf(null), "");
	// 失效 ctx：属性访问一碰就抛
	const throwing = new Proxy(
		{},
		{
			get() {
				throw new Error("stale ctx");
			},
		},
	);
	assert.equal(sessionIdOf(throwing), "");
	assert.equal(
		sessionIdOf({
			sessionManager: {
				getSessionId() {
					throw new Error("stale sessionManager");
				},
			},
		}),
		"",
	);
});

test("countSpawnsThisHour：跳过 reused===true，at ∈ [now-1h, now] 才计；坏项/非数组不抛", () => {
	const now = 10_000_000;
	const hour = 60 * 60 * 1000;
	const records = [
		{ sessionId: "fresh", at: now - 60_000 },
		{ sessionId: "reused", at: now - 60_000, reused: true },
		{ sessionId: "edge-from", at: now - hour },
		{ sessionId: "edge-now", at: now },
		{ sessionId: "old", at: now - hour - 1 },
		{ sessionId: "future", at: now + 1 },
		null,
		"bad",
		[1, 2],
		{},
	];
	assert.equal(countSpawnsThisHour(records, now), 3);
	assert.equal(countSpawnsThisHour([], now), 0);
	assert.equal(countSpawnsThisHour(null, now), 0);
	assert.equal(countSpawnsThisHour({ at: now }, now), 0);
	// 纯函数：不改入参顺序/内容
	const snapshot = JSON.stringify(records);
	countSpawnsThisHour(records, now);
	assert.equal(JSON.stringify(records), snapshot);
});
