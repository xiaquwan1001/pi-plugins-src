// 出站失败归因：iLink `ret=-2 prepare failed` = **context_token 过期**（不是账号凭据失效）。
//
// 现场（2026-12-13）：静默 6 天后的播报两次 `send-failed ret=-2`，`status` 里凭据与心跳全绿；
// 收到一条入站消息刷新 context_token 后同样的发送立刻成功。这些用例钉住三件事：
//   ① 归因函数只把 -2/prepare failed 认成 context-stale（其它失败不冒充）；
//   ② 失败落盘 context-stale.json 且保留重试（不放弃 outbox 件），成功则清掉标记；
//   ③ `status` 露 token 年龄与 stale 标记，人不用翻 log。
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
	const activeState = () => ({ syncBuf: "", contextTokens: {}, lastInboundAt: deps.now().getTime() });
	return { root, stateDir, cfg, deps, logs, add, activeState, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("归因：ret=-2 / prepare failed ⇒ context-stale 且带「发一条微信」的 hint；其它错误不冒充", () => {
	const stale = classifySendError(PREPARE_FAILED);
	assert.equal(stale.reason, "context-stale");
	assert.match(stale.hint, /发一条微信/);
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
		await drainOutbox(env.cfg, env.activeState(), env.deps);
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
		const st = env.activeState();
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
		await drainOutbox(env.cfg, env.activeState(), env.deps);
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
		const st = env.activeState();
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
		await drainOutbox(env.cfg, env.activeState(), env.deps);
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

test("status 露读数：token 年龄（context-tokens.json 的 mtime）+ stale 标记", () => {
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
	} finally {
		env.cleanup();
	}
});
