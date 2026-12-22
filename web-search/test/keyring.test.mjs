// keyring 结果缓存的接受口径（2026-12-06 审计 §2.2 / §2.6）：命中永久缓存；**miss 也缓存 30s**，
// 否则无 key 的机器上一次 `web_search` 最坏要起 12 次 `secret-tool`（6 provider × key+zone × 5s 超时）。
// keyring 访问现在是异步的（runner 可注入），所以用例全用 await；用注入的假 lookup + 注入时钟，
// 不碰真 keyring、也不 sleep。
process.env.WEBSEARCH_KEYRING = ""; // 本文件内显式打开 keyring 路径，假 lookup 不会真起子进程

import assert from "node:assert/strict";
import test from "node:test";

import { KEYRING_MISS_TTL_MS, KEYRING_TIMEOUT_MS, keyringLookup, keyringTimeoutMs } from "web-search-core/config";

/** 唯一的 provider id，避免和别的用例共用进程内的缓存条目。 */
const MISS_PROBE = "__misscache_probe__";
const TTL_PROBE = "__misscache_ttl_probe__";

test("miss 也缓存：同进程第二次 lookup 不再调 fake lookup", async () => {
	const calls = [];
	const lookup = () => {
		calls.push(1);
		return undefined;
	};

	assert.equal(await keyringLookup(MISS_PROBE, "key", lookup), undefined, "第一次：真查一次，没有条目");
	assert.equal(calls.length, 1);
	assert.equal(await keyringLookup(MISS_PROBE, "key", lookup), undefined, "第二次：负结果命中缓存");
	assert.equal(await keyringLookup(MISS_PROBE, "key", lookup), undefined, "第三次：同上");
	assert.equal(calls.length, 1, "TTL 内负缓存生效，不再起子进程");
});

test("miss 缓存有 30s TTL：过期后重查，keyring 解锁即可生效；命中值不受 TTL 限制", async () => {
	let clock = 1_000;
	const now = () => clock;
	const calls = [];
	const lookup = () => {
		calls.push(1);
		return calls.length >= 2 ? "sk-after-ttl" : undefined;
	};

	assert.equal(await keyringLookup(TTL_PROBE, "key", lookup, now), undefined, "第一次：没有条目");
	assert.equal(calls.length, 1);

	clock += KEYRING_MISS_TTL_MS - 1;
	assert.equal(await keyringLookup(TTL_PROBE, "key", lookup, now), undefined);
	assert.equal(calls.length, 1, "TTL 内仍是负缓存");

	clock += 1;
	assert.equal(await keyringLookup(TTL_PROBE, "key", lookup, now), "sk-after-ttl", "过期后重查，这次 keyring 已有条目");
	assert.equal(calls.length, 2);

	clock += 10 * KEYRING_MISS_TTL_MS;
	assert.equal(await keyringLookup(TTL_PROBE, "key", lookup, now), "sk-after-ttl");
	assert.equal(calls.length, 2, "命中值一直有效，不因 TTL 重查");
});

test("WEBSEARCH_KEYRING=0 时完全不查 keyring", async () => {
	const previous = process.env.WEBSEARCH_KEYRING;
	process.env.WEBSEARCH_KEYRING = "0";
	const calls = [];
	try {
		assert.equal(await keyringLookup("__disabled_probe__", "zone", () => calls.push(1) ?? "unused"), undefined);
		assert.equal(calls.length, 0);
	} finally {
		process.env.WEBSEARCH_KEYRING = previous;
	}
});

test("并发解析同一凭据只起一次 secret-tool（in-flight 合并）", async () => {
	const calls = [];
	const lookup = async () => {
		calls.push(1);
		await Promise.resolve();
		return "sk-concurrent";
	};
	const [a, b, c] = await Promise.all([
		keyringLookup("__inflight_probe__", "key", lookup),
		keyringLookup("__inflight_probe__", "key", lookup),
		keyringLookup("__inflight_probe__", "key", lookup),
	]);
	assert.deepEqual([a, b, c], ["sk-concurrent", "sk-concurrent", "sk-concurrent"]);
	assert.equal(calls.length, 1, "三个并发调用共用一次查寻");
});

test("runner 抛错按 miss 处理，不把异常漏给调用方", async () => {
	const boom = async () => {
		throw new Error("secret-tool exploded");
	};
	assert.equal(await keyringLookup("__boom_probe__", "key", boom), undefined);
});

test("超时默认 5s，PI_WEBSEARCH_KEYRING_TIMEOUT_MS 可覆盖（非法值回退默认）", () => {
	const previous = process.env.PI_WEBSEARCH_KEYRING_TIMEOUT_MS;
	try {
		delete process.env.PI_WEBSEARCH_KEYRING_TIMEOUT_MS;
		assert.equal(keyringTimeoutMs(), KEYRING_TIMEOUT_MS);
		assert.ok(KEYRING_TIMEOUT_MS <= 5_000, "默认超时不超过 5s");

		process.env.PI_WEBSEARCH_KEYRING_TIMEOUT_MS = "750";
		assert.equal(keyringTimeoutMs(), 750);

		process.env.PI_WEBSEARCH_KEYRING_TIMEOUT_MS = "not-a-number";
		assert.equal(keyringTimeoutMs(), KEYRING_TIMEOUT_MS);
	} finally {
		if (previous === undefined) delete process.env.PI_WEBSEARCH_KEYRING_TIMEOUT_MS;
		else process.env.PI_WEBSEARCH_KEYRING_TIMEOUT_MS = previous;
	}
});

// 回归门（§2.6）：旧实现是同步 execFileSync，keyring 挂起时整条事件循环被钉住。改回同步版本这句话就不成立。
test("lookup 挂起时事件循环不被阻塞", async () => {
	let release;
	const gate = new Promise((resolve) => (release = resolve));
	const lookup = async () => {
		await gate;
		return "sk-late";
	};
	const pending = keyringLookup("__blocking_probe__", "key", lookup);
	let ticked = false;
	await new Promise((resolve) =>
		setTimeout(() => {
			ticked = true;
			resolve();
		}, 1),
	);
	assert.equal(ticked, true, "lookup 未返回时定时器仍能执行 ⇒ 事件循环没被同步子进程阻塞");
	release();
	assert.equal(await pending, "sk-late");
});
