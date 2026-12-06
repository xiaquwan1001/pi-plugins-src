// keyring 结果缓存的接受口径（2026-12-06 审计 §2.2）：命中永久缓存；**miss 也缓存 30s**，
// 否则无 key 的机器上一次 `web_search` 最坏要走 12 次同步 `secret-tool`（6 provider × key+zone × 5s 超时）。
// 用注入的假 lookup + 注入时钟，不碰真 keyring、也不 sleep。
process.env.WEBSEARCH_KEYRING = ""; // 本文件内显式打开 keyring 路径，假 lookup 不会真起子进程

import assert from "node:assert/strict";
import test from "node:test";

import { KEYRING_MISS_TTL_MS, keyringLookup } from "../config.ts";

/** 唯一的 provider id，避免和别的用例共用进程内的缓存条目。 */
const MISS_PROBE = "__misscache_probe__";
const TTL_PROBE = "__misscache_ttl_probe__";

test("miss 也缓存：同进程第二次 lookup 不再调 fake lookup", () => {
	const calls = [];
	const lookup = () => {
		calls.push(1);
		return undefined;
	};

	assert.equal(keyringLookup(MISS_PROBE, "key", lookup), undefined, "第一次：真查一次，没有条目");
	assert.equal(calls.length, 1);
	assert.equal(keyringLookup(MISS_PROBE, "key", lookup), undefined, "第二次：负结果命中缓存");
	assert.equal(keyringLookup(MISS_PROBE, "key", lookup), undefined, "第三次：同上");
	assert.equal(calls.length, 1, "TTL 内负缓存生效，不再起子进程");
});

test("miss 缓存有 30s TTL：过期后重查，keyring 解锁即可生效；命中值不受 TTL 限制", () => {
	let clock = 1_000;
	const now = () => clock;
	const calls = [];
	const lookup = () => {
		calls.push(1);
		return calls.length >= 2 ? "sk-after-ttl" : undefined;
	};

	assert.equal(keyringLookup(TTL_PROBE, "key", lookup, now), undefined, "第一次：没有条目");
	assert.equal(calls.length, 1);

	clock += KEYRING_MISS_TTL_MS - 1;
	assert.equal(keyringLookup(TTL_PROBE, "key", lookup, now), undefined);
	assert.equal(calls.length, 1, "TTL 内仍是负缓存");

	clock += 1;
	assert.equal(keyringLookup(TTL_PROBE, "key", lookup, now), "sk-after-ttl", "过期后重查，这次 keyring 已有条目");
	assert.equal(calls.length, 2);

	clock += 10 * KEYRING_MISS_TTL_MS;
	assert.equal(keyringLookup(TTL_PROBE, "key", lookup, now), "sk-after-ttl");
	assert.equal(calls.length, 2, "命中值一直有效，不因 TTL 重查");
});

test("WEBSEARCH_KEYRING=0 时完全不查 keyring", () => {
	const previous = process.env.WEBSEARCH_KEYRING;
	process.env.WEBSEARCH_KEYRING = "0";
	const calls = [];
	try {
		assert.equal(keyringLookup("__disabled_probe__", "zone", () => calls.push(1) ?? "unused"), undefined);
		assert.equal(calls.length, 0);
	} finally {
		process.env.WEBSEARCH_KEYRING = previous;
	}
});
