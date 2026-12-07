// 入站投递门禁：只有队列一条路，且**绝不**顺手写 pi-mailbox 信箱（那是另一个进程的事）。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { claimQueuedInbound, listQueuedInbound, queueDepth, writeQueuedInbound } from "../src/deliver.ts";
import { handleInbound, runGateway } from "../src/gateway.ts";

const NOW = new Date("2026-12-06T12:00:00+08:00");

function makeEnv() {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-deliver-"));
	const stateDir = join(root, "state");
	const mailboxDir = join(root, "mailbox");
	const presenceDir = join(mailboxDir, "presence");
	mkdirSync(presenceDir, { recursive: true });
	const cfg = {
		baseUrl: "https://example.invalid",
		token: "t",
		userId: "me",
		accountId: "",
		stateDir,
		credentialsFile: join(root, "creds.json"),
		credentialCleared: false,
		presenceDir,
		quietFrom: 0,
		quietTo: 0,
		throttleMs: 0,
		pollTimeoutMs: 1000,
		requireReplyTtlMs: 30 * 60_000,
		staleAfterMs: 10 * 60_000,
		hubSlug: "hub",
	};
	const logs = [];
	const deps = { getUpdates: async () => ({ msgs: [] }), sendText: async () => ({}), sleep: async () => {}, now: () => NOW, log: (kind, fields) => logs.push({ kind, ...fields }) };
	const cleanup = () => rmSync(root, { recursive: true, force: true });
	return { root, stateDir, mailboxDir, presenceDir, cfg, deps, logs, cleanup };
}

test("入站：没有 presence 也能收，落在 stateDir/inbox-queue/<slug>/ 且带 slug/正文/到达时间", () => {
	const env = makeEnv();
	try {
		const out = handleInbound(env.cfg, { from_user_id: "me", item_list: [{ type: 1, text_item: { text: "@proj-a 跑一下测试" } }] }, { syncBuf: "", contextTokens: {} }, env.deps);
		assert.equal(out.slug, "proj-a");
		const files = readdirSync(join(env.stateDir, "inbox-queue", "proj-a"));
		assert.equal(files.length, 1);
		const item = JSON.parse(readFileSync(join(env.stateDir, "inbox-queue", "proj-a", files[0]), "utf8"));
		assert.equal(item.slug, "proj-a");
		assert.equal(item.text, "跑一下测试", "queue 存原始正文，前缀在拉取时算");
		assert.equal(item.arrivedAt, NOW.toISOString());
		assert.equal(typeof item.sentAt, "string");
		assert.equal(env.logs.find((l) => l.kind === "inbound").via, "queue");
		// 绝不能顺手写 pi-mailbox（入站只有队列一条路）
		assert.equal(existsSync(join(env.mailboxDir, "inbox")), false);
		assert.equal(existsSync(join(env.stateDir, "pending")), false, "不再落 pending（补投路径已删）");
	} finally {
		env.cleanup();
	}
});

test("queueDepth：条数 + 每个 slug 最老一条等了多久（压着没人拉要看得出来）", () => {
	const env = makeEnv();
	try {
		const queueDir = join(env.stateDir, "inbox-queue");
		writeQueuedInbound(queueDir, { slug: "a", text: "旧", sentAt: "2026-12-06T03:00:00.000Z", arrivedAt: "2026-12-06T03:00:00.000Z" });
		writeQueuedInbound(queueDir, { slug: "a", text: "新", sentAt: "2026-12-06T03:50:00.000Z", arrivedAt: "2026-12-06T03:50:00.000Z" });
		writeQueuedInbound(queueDir, { slug: "b", text: "别的", sentAt: "2026-12-06T03:30:00.000Z", arrivedAt: "2026-12-06T03:30:00.000Z" });
		const depth = queueDepth(queueDir, Date.parse("2026-12-06T04:00:00.000Z"));
		assert.equal(depth.depth, 3);
		assert.deepEqual(
			depth.slugs.map((s) => [s.slug, s.count, s.oldestAgeSec]),
			[
				["a", 2, 3600],
				["b", 1, 1800],
			],
		);
		assert.equal(queueDepth(join(env.stateDir, "nope")).depth, 0, "目录不存在算空队列，不抛");
	} finally {
		env.cleanup();
	}
});

test("listQueuedInbound：跨 slug 按到达时间升序，坏文件跳过", () => {
	const env = makeEnv();
	try {
		const queueDir = join(env.stateDir, "inbox-queue");
		writeQueuedInbound(queueDir, { slug: "b", text: "第二", sentAt: NOW.toISOString(), arrivedAt: "2026-12-06T04:00:00.000Z" });
		writeQueuedInbound(queueDir, { slug: "a", text: "第一", sentAt: NOW.toISOString(), arrivedAt: "2026-12-06T03:00:00.000Z" });
		writeFileSync(join(queueDir, "a", "broken.json"), "{not json");
		assert.deepEqual(
			listQueuedInbound(queueDir).map((e) => e.item.text),
			["第一", "第二"],
		);
	} finally {
		env.cleanup();
	}
});

test("claimQueuedInbound：rename 是原子的，同一条只能被拉走一次", () => {
	const env = makeEnv();
	try {
		const queueDir = join(env.stateDir, "inbox-queue");
		const readDir = join(env.stateDir, "inbox-queue-read");
		writeQueuedInbound(queueDir, { slug: "a", text: "唯一一条", sentAt: NOW.toISOString(), arrivedAt: NOW.toISOString() });
		const [entry] = listQueuedInbound(queueDir);
		const first = claimQueuedInbound(entry, readDir);
		assert.ok(first, "第一个消费者拿到");
		assert.equal(claimQueuedInbound(entry, readDir), null, "第二个消费者不能重复拿到");
		assert.equal(listQueuedInbound(queueDir).length, 0);
		assert.equal(JSON.parse(readFileSync(first, "utf8")).text, "唯一一条");
		assert.equal(existsSync(join(readDir, "a")), true, "已读按 slug 归档，便于审计");
	} finally {
		env.cleanup();
	}
});

test("主循环收消息不需要 presence（跑一轮 runGateway 就落队列）", async () => {
	const env = makeEnv();
	try {
		const ac = new AbortController();
		let polls = 0;
		const deps = {
			...env.deps,
			getUpdates: async () => {
				polls += 1;
				if (polls > 1) {
					ac.abort();
					return { msgs: [] };
				}
				return { msgs: [{ from_user_id: "me", item_list: [{ type: 1, text_item: { text: "@proj-x 队列里见" } }] }] };
			},
			sleep: async () => {},
		};
		await runGateway(env.cfg, deps, ac.signal);
		const queued = listQueuedInbound(join(env.stateDir, "inbox-queue"));
		assert.deepEqual(
			queued.map((e) => [e.slug, e.item.text]),
			[["proj-x", "队列里见"]],
			"没有 presence 也必须收下",
		);
		assert.equal(existsSync(join(env.mailboxDir, "inbox")), false, "不写 pi-mailbox 信箱");
		assert.equal(readdirSync(join(env.stateDir, "pending")).length, 0, "也不落 pending（空目录是 runGateway 的 ensureDirs）");
	} finally {
		env.cleanup();
	}
});
