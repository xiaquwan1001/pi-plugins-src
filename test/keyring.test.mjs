// keyring 负结果的缓存口径（2026-12-05 审计 §2.6）：`secret-tool lookup` 失败不应毒化整个进程。
// 用注入的假 lookup，不碰真 keyring（也没有会话总线）。
process.env.WEBSEARCH_KEYRING = ""; // 本文件内显式打开 keyring 路径，假 lookup 不会真起子进程

import assert from "node:assert/strict";
import test from "node:test";

import { keyringLookup } from "../config.ts";

/** 唯一的 provider id，避免和别的用例共用进程内的命中缓存。 */
const PROBE = "__negcache_probe__";

test("lookup 失败不写缓存：第二次仍会再查，成功后才命中缓存", () => {
	const calls = [];
	const lookup = () => {
		calls.push(1);
		return calls.length >= 2 ? "sk-second-try" : undefined;
	};

	assert.equal(keyringLookup(PROBE, "key", lookup), undefined, "第一次：keyring 被锁 / 没条目");
	assert.equal(calls.length, 1);

	assert.equal(keyringLookup(PROBE, "key", lookup), "sk-second-try", "第二次：仍然重查，且这次拿到值");
	assert.equal(calls.length, 2);

	assert.equal(keyringLookup(PROBE, "key", lookup), "sk-second-try", "命中值照旧缓存");
	assert.equal(calls.length, 2, "命中后不再起子进程");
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
