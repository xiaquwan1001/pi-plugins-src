// 出站失败归因：iLink `ret=-2 prepare failed` 有两种原因，不能都算成凭据或都算成 token 过期：
//   - 静默太久（2026-12-13 现场：6 天无入站）⇒ context_token 过期 ⇒ context-stale；
//   - 入站刚刷新过 token（2026-12-21 现场：18s 前入站，连发 10 条后第 11 条起）⇒ 频控/会话回复配额 ⇒ rate-limited。
// 用例钉住：① 两种归因区分清楚、其它失败不冒充；② 标记与重试策略（stale 有界 3 次、频控不丢）；③ status 读数。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { gwPaths } from "../src/config.ts";
import { classifySendError, contextTokenAgeSec, drainOutbox } from "../src/gateway.ts";
import { writeOutbox } from "../src/queue.ts";
import { buildStatus } from "../src/status.ts";

const PREPARE_FAILED = new Error("Error: sendMessage ret=-2 errmsg=prepare failed");

function makeEnv() {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-stale-"));
	const stateDir = join(root, "state");
	mkdirSync(join(stateDir, "outbox"), { recursive: true });
	const cfg = {
		baseUrl: "https://example.invalid",
		token: "t",
		userId: "me",
		stateDir,
		credentialsFile: join(root, "creds.json"),
		presenceDir: join(root, "presence"),
		quietFrom: 23 * 60 + 40,
		quietTo: 7 * 60 + 30,
		throttleMs: 0,
		pollTimeoutMs: 1000,
		requireReplyTtlMs: 30 * 60_000,
		hubSlug: "hub",
	};
	const logs = [];
	const deps = {
		getUpdates: async () => ({ msgs: [] }),
		sendText: async () => ({}),
		sleep: async () => {},
		now: () => new Date("2026-12-13T12:00:00+08:00"),
		log: (kind, fields) => logs.push({ kind, ...(fields ?? {}) }),
	};
	const add = (over = {}) =>
		writeOutbox(join(stateDir, "outbox"), {
			id: `id-${Math.random().toString(36).slice(2, 8)}`,
			slug: "home",
			text: "播报",
			priority: "now",
			createdAt: "2026-12-13T04:00:00.000Z",
			...over,
		});
	// 刚有入站刷新过 token（2 小时内）⇒ ret=-2 应归因为频控，不是 context_token 过期
	const activeState = () => ({ syncBuf: "", contextTokens: {}, lastInboundAt: deps.now().getTime() });
	// 静默超过 2 小时且仍在当天（现场实测 6.8h–6 天）⇒ ret=-2 归因为 context-stale
	const staleState = () => ({ syncBuf: "", contextTokens: {}, lastInboundAt: deps.now().getTime() - 3 * 3600_000 });
	return { root, stateDir, cfg, deps, logs, add, activeState, staleState, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("归因：ret=-2 分 context-stale（静默太久）与 rate-limited（刚入站后频控）；其它错误不冒充", () => {
	const stale = classifySendError(PREPARE_FAILED);
	assert.equal(stale.reason, "context-stale");
	assert.match(stale.hint, /发一条微信/);
	const now = Date.parse("2026-12-21T09:49:28.617Z");
	const fresh = classifySendError(PREPARE_FAILED, { lastInboundAt: now - 18_000, now });
	assert.equal(fresh.reason, "rate-limited", "18s 前刚入站刷新 token，ret=-2 不是 token 过期");
	assert.match(fresh.hint, /频控|配额/);
	assert.doesNotMatch(fresh.hint, /^context_token 过期/);
	const old = classifySendError(PREPARE_FAILED, { lastInboundAt: now - 7 * 3600_000, now });
	assert.equal(old.reason, "context-stale");
	assert.equal(classifySendError(new Error("boom")).reason, "send-failed");
	assert.equal(classifySendError(new Error("fetch failed")).hint, undefined);
	assert.equal(classifySendError("ret=-2 errmsg=prepare failed").reason, "context-stale");
});

test("失败落标记 + 保留重试：outbox 件仍在（attempts=1），日志带 reason/hint", async () => {
	const env = makeEnv();
	try {
		env.deps.sendText = async () => {
			throw PREPARE_FAILED;
		};
		env.add();
		await drainOutbox(env.cfg, env.staleState(), env.deps);
		const p = gwPaths(env.stateDir);
		assert.ok(existsSync(p.contextStale), "context-stale.json 必须落盘（status 靠它）");
		const marker = JSON.parse(readFileSync(p.contextStale, "utf8"));
		assert.equal(marker.slug, "home");
		assert.match(marker.hint, /发一条微信/);
		const files = readdirSync(p.outbox);
		assert.equal(files.length, 1, "context 过期是可自愈的，不许把件丢进 failed");
		assert.equal(JSON.parse(readFileSync(join(p.outbox, files[0]), "utf8")).attempts, 1);
		const failure = env.logs.find((l) => l.kind === "send-failed");
		assert.equal(failure.reason, "context-stale");
		assert.match(failure.hint, /context_token 过期/);
	} finally {
		env.cleanup();
	}
});

test("恢复：下一条发送成功 ⇒ 标记清掉（不留过期的「发不出去」状态）", async () => {
	const env = makeEnv();
	try {
		env.deps.sendText = async () => {
			throw PREPARE_FAILED;
		};
		env.add();
		const st = env.staleState();
		await drainOutbox(env.cfg, st, env.deps);
		assert.ok(existsSync(gwPaths(env.stateDir).contextStale));
		env.deps.sendText = async () => ({ messageId: "m1" });
		await drainOutbox(env.cfg, st, env.deps);
		assert.equal(existsSync(gwPaths(env.stateDir).contextStale), false);
		assert.ok(env.logs.some((l) => l.kind === "sent"));
	} finally {
		env.cleanup();
	}
});

test("阴性控制：普通失败不写 context-stale（不许把网络抖动说成 context 过期）", async () => {
	const env = makeEnv();
	try {
		env.deps.sendText = async () => {
			throw new Error("fetch failed");
		};
		env.add();
		await drainOutbox(env.cfg, env.staleState(), env.deps);
		assert.equal(existsSync(gwPaths(env.stateDir).contextStale), false);
		const failure = env.logs.find((l) => l.kind === "send-failed");
		assert.equal(failure.reason, "send-failed");
		assert.equal(failure.hint, undefined);
	} finally {
		env.cleanup();
	}
});

test("context-stale 默认有界尝试：连跑多轮不再无限重试/刷日志（3 次后落 failed）", async () => {
	const env = makeEnv();
	try {
		let calls = 0;
		env.deps.sendText = async () => {
			calls += 1;
			throw PREPARE_FAILED;
		};
		env.add();
		const st = env.staleState();
		for (let i = 0; i < 10; i += 1) await drainOutbox(env.cfg, st, env.deps);
		const p = gwPaths(env.stateDir);
		assert.equal(calls, 3, "默认最多试 3 次，不再无限重试");
		assert.equal(env.logs.filter((l) => l.kind === "send-failed").length, 3, "日志随尝试次数有界，不风暴");
		assert.equal(readdirSync(p.outbox).length, 0);
		const failed = readdirSync(p.failed);
		assert.equal(failed.length, 1);
		const item = JSON.parse(readFileSync(join(p.failed, failed[0]), "utf8"));
		assert.equal(item.attempts, 3);
		assert.equal(item.reason, "context-stale");
	} finally {
		env.cleanup();
	}
});

test("context-stale 同轮多件：撞到第一件后本轮停手，不逐件刷 send-failed", async () => {
	const env = makeEnv();
	try {
		env.deps.sendText = async () => {
			throw PREPARE_FAILED;
		};
		for (let i = 0; i < 4; i += 1) env.add();
		const before = env.logs.filter((l) => l.kind === "send-failed").length;
		await drainOutbox(env.cfg, env.staleState(), env.deps);
		const added = env.logs.slice(before).filter((l) => l.kind === "send-failed");
		assert.equal(added.length, 1, "一轮最多落一条 context-stale send-failed");
		const outbox = gwPaths(env.stateDir).outbox;
		const items = readdirSync(outbox).map((f) => JSON.parse(readFileSync(join(outbox, f), "utf8")));
		assert.equal(items.length, 4, "失败那件放回队列，其余件原样留队");
		assert.equal(items.filter((item) => item.attempts === 1).length, 1, "只有撞墙的第一件记了 attempts");
		assert.equal(items.filter((item) => item.attempts === undefined).length, 3, "其余件本轮未被 claim");
	} finally {
		env.cleanup();
	}
});

test("频控归因：刚入站后 ret=-2 ⇒ rate-limited（不写 context-stale、不丢件、不累计 attempts）", async () => {
	const env = makeEnv();
	try {
		let calls = 0;
		env.deps.sendText = async () => {
			calls += 1;
			throw PREPARE_FAILED;
		};
		env.add();
		const st = env.activeState();
		const before = env.logs.length;
		await drainOutbox(env.cfg, st, env.deps);
		const p = gwPaths(env.stateDir);
		assert.equal(calls, 1);
		assert.ok(existsSync(p.rateLimited), "rate-limited.json 必须落盘");
		assert.equal(existsSync(p.contextStale), false, "不能把频控写成 context_token 过期");
		const marker = JSON.parse(readFileSync(p.rateLimited, "utf8"));
		assert.match(marker.hint, /频控|配额/);
		assert.doesNotMatch(marker.hint, /凭据失效）/);
		const failure = env.logs.slice(before).find((l) => l.kind === "send-failed");
		assert.equal(failure.reason, "rate-limited");
		const files = readdirSync(p.outbox);
		assert.equal(files.length, 1, "频控是暂时的，不许把件丢进 failed");
		const item = JSON.parse(readFileSync(join(p.outbox, files[0]), "utf8"));
		assert.equal(item.attempts, undefined, "频控不累计 attempts（不会 3 次后被丢弃）");
		// 冷却窗口内（且无新入站）不再锤接口
		await drainOutbox(env.cfg, st, env.deps);
		assert.equal(calls, 1, "冷却窗口内整批停发");
		// 入站刷新会话后立刻放行重试
		st.lastInboundAt = env.deps.now().getTime() + 1000;
		env.deps.sendText = async () => {
			calls += 1;
			return { messageId: "m1" };
		};
		await drainOutbox(env.cfg, st, env.deps);
		assert.equal(calls, 2);
		assert.equal(existsSync(p.rateLimited), false, "发送成功后清掉频控标记");
	} finally {
		env.cleanup();
	}
});

test("频控 10 轮也不丢件：attempts 不累计、不落 failed", async () => {
	const env = makeEnv();
	try {
		env.deps.sendText = async () => {
			throw PREPARE_FAILED;
		};
		env.add();
		const st = env.activeState();
		for (let i = 0; i < 10; i += 1) await drainOutbox(env.cfg, st, env.deps);
		const p = gwPaths(env.stateDir);
		assert.equal(readdirSync(p.failed).length, 0);
		assert.equal(readdirSync(p.outbox).length, 1);
	} finally {
		env.cleanup();
	}
});

test("status 露读数：token 年龄（sync.contextTokenAt 优先，旧状态退回 mtime）+ stale/rateLimited 标记", () => {
	const env = makeEnv();
	try {
		const p = gwPaths(env.stateDir);
		writeFileSync(p.context, JSON.stringify({ me: "ctx" }));
		const old = new Date("2026-12-06T13:38:00+08:00");
		utimesSync(p.context, old, old);
		const before = buildStatus(env.cfg);
		assert.equal(typeof before.context.tokenAgeSec, "number");
		assert.ok(before.context.tokenAgeSec > 5 * 24 * 3600, `年龄 ${before.context.tokenAgeSec}s 应超过 5 天`);
		assert.equal(before.context.stale, null);
		assert.equal(contextTokenAgeSec(p, Date.now()) !== null, true);

		writeFileSync(p.contextStale, JSON.stringify({ at: "2026-12-13T04:00:00.000Z", slug: "home", hint: "给 bot 发一条微信" }));
		const after = buildStatus(env.cfg);
		assert.equal(after.context.stale.slug, "home");
		assert.match(after.context.stale.hint, /发一条微信/);
		writeFileSync(p.rateLimited, JSON.stringify({ at: "2026-12-21T09:49:28.617Z", slug: "home", hint: "发送频控" }));
		const limited = buildStatus(env.cfg);
		assert.equal(limited.context.rateLimited.slug, "home");
		// sync.json 记了最近入站刷新时刻时优先用它（context-tokens.json 会被 saveState 每轮重写，mtime 不可信）
		const now = Date.parse("2026-12-21T09:50:00.000Z");
		writeFileSync(p.sync, JSON.stringify({ buf: "", contextTokenAt: now - 30_000 }));
		assert.equal(contextTokenAgeSec(p, now), 30);
	} finally {
		env.cleanup();
	}
});
