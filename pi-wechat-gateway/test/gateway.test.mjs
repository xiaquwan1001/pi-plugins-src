import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { assertSendResult, handleInbound, drainOutbox, realDeps, runGateway, bodyOf, quoteOf, sentAtOf } from "../src/gateway.ts";
import { listPresence } from "../src/presence.ts";
import { listOutbox, writeOutbox } from "../src/queue.ts";

const fixedNow = (iso) => () => new Date(iso);
// presence.cwd → slug 用的是「相对 $HOME」口径（与 pi-auto 同一份算法），所以夹具目录必须落在 $HOME 下
const dirOf = (slug) => join(homedir(), slug);

function makeEnv({ now = "2026-12-04T12:00:00+08:00", quietFrom = 23 * 60 + 40, quietTo = 7 * 60 + 30 } = {}) {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-gw-"));
	const stateDir = join(root, "state");
	const mailboxDir = join(root, "mailbox");
	const presenceDir = join(mailboxDir, "presence");
	mkdirSync(presenceDir, { recursive: true });
	const cfg = {
		baseUrl: "https://example.invalid",
		cdnBaseUrl: "https://cdn.example.invalid/c2c",
		token: "t",
		userId: "me",
		stateDir,
		credentialsFile: join(root, "creds.json"),
		presenceDir,
		quietFrom,
		quietTo,
		throttleMs: 0,
		rateLimitCooldownMs: 30 * 60_000,
		pollTimeoutMs: 1000,
		requireReplyTtlMs: 30 * 60_000,
		hubSlug: "hub",
	};
	const logs = [];
	const sent = [];
	const deps = {
		getUpdates: async () => ({ msgs: [] }),
		sendText: async (p) => {
			sent.push(p);
			return {};
		},
		sleep: async () => {},
		now: fixedNow(now),
		log: (kind, fields) => logs.push({ kind, ...(fields ?? {}) }),
	};
	const presence = (pid, cwd) => writeFileSync(join(presenceDir, `${pid}.json`), JSON.stringify({ pid, cwd, heartbeatAt: new Date().toISOString() }));
	const cleanup = () => rmSync(root, { recursive: true, force: true });
	return { root, stateDir, mailboxDir, presenceDir, cfg, deps, logs, sent, presence, cleanup };
}

const state = (over = {}) => ({ syncBuf: "", contextTokens: {}, ...over });
// 出站默认静音：当天收到过本人入站才发；测试用当前 deps.now() 落一个「今天」。
const activeToday = (env) => state({ lastInboundAt: env.deps.now().getTime() });

test("入站：带前缀 → 落进该 slug 的队列，并记录 context_token", () => {
	const env = makeEnv();
	try {
		const st = state();
		const out = handleInbound(env.cfg, { from_user_id: "me", context_token: "ctx-1", item_list: [{ type: 1, text_item: { text: "@proj-a 跑一下测试" } }] }, st, env.deps);
		assert.equal(out.slug, "proj-a");
		assert.equal(st.contextTokens.me, "ctx-1");
		const files = readdirSync(join(env.stateDir, "inbox-queue", "proj-a"));
		assert.equal(files.length, 1);
		const msg = JSON.parse(readFileSync(join(env.stateDir, "inbox-queue", "proj-a", files[0]), "utf8"));
		assert.equal(msg.text, "跑一下测试", "队列存原始正文，【pi:wechat:in】 前缀由 wechat_pull 在拉取时加");
		assert.equal(msg.slug, "proj-a");
		assert.equal(env.logs.find((l) => l.kind === "inbound").via, "queue");
		assert.equal(existsSync(join(env.mailboxDir, "inbox")), false, "入站不写 pi-mailbox 信箱（presence 名册与它无关）");
	} finally {
		env.cleanup();
	}
});

test("入站：引用回复按被引用消息里的 [slug] 路由（不看在不在线）", () => {
	const env = makeEnv();
	try {
		env.presence(7, dirOf("other"));
		const out = handleInbound(
			env.cfg,
			{ from_user_id: "me", item_list: [{ type: 1, text_item: { text: "确认" }, ref_msg: { title: "[demo] 需要你确认" } }] },
			state(),
			env.deps,
		);
		assert.equal(out.slug, "demo");
		const queued = readdirSync(join(env.stateDir, "inbox-queue", "demo"));
		assert.equal(queued.length, 1);
		const item = JSON.parse(readFileSync(join(env.stateDir, "inbox-queue", "demo", queued[0]), "utf8"));
		// 队列存原始正文 + 发送时刻；前缀（含积压标记）在拉取时才生成
		assert.equal(item.slug, "demo");
		assert.equal(item.text, "确认");
		assert.equal(typeof item.sentAt, "string");
		assert.equal(existsSync(join(env.stateDir, "pending")), false, "不再有 pending 落点");
	} finally {
		env.cleanup();
	}
});

test("入站：非本人账号的消息忽略；空文本忽略", () => {
	const env = makeEnv();
	try {
		assert.equal(handleInbound(env.cfg, { from_user_id: "stranger", item_list: [{ type: 1, text_item: { text: "hi" } }] }, state(), env.deps), null);
		assert.equal(env.logs.some((l) => l.kind === "inbound-dropped" && l.reason === "from-mismatch"), true, "丢弃必须留痕");
		assert.equal(handleInbound(env.cfg, { from_user_id: "me", item_list: [{ type: 1, text_item: { text: "   " } }] }, state(), env.deps), null);
	} finally {
		env.cleanup();
	}
});

test("出站：urgent 免打扰也发；digest 在免打扰里留在 outbox", async () => {
	const env = makeEnv({ now: "2026-12-04T23:50:00+08:00" });
	try {
		writeOutbox(join(env.stateDir, "outbox"), { id: "1", slug: "a", text: "紧急", priority: "urgent", createdAt: "2026-12-04T15:50:00.000Z" });
		writeOutbox(join(env.stateDir, "outbox"), { id: "2", slug: "b", text: "日报", priority: "digest", createdAt: "2026-12-04T15:50:01.000Z" });
		const st = activeToday(env);
		const sentCount = await drainOutbox(env.cfg, st, env.deps);
		assert.equal(sentCount, 1);
		assert.equal(env.sent.length, 1);
		assert.match(env.sent[0].text, /^\[a\] 紧急/);
		assert.equal(listOutbox(join(env.stateDir, "outbox")).length, 1, "digest 必须留着等免打扰结束");
	} finally {
		env.cleanup();
	}
});

test("出站：多条 digest 合并成一条；requiresReply 记成 pendingReply", async () => {
	const env = makeEnv();
	try {
		writeOutbox(join(env.stateDir, "outbox"), { id: "1", slug: "a", text: "第一件", priority: "digest", requiresReply: true, createdAt: "2026-12-04T04:00:00.000Z" });
		writeOutbox(join(env.stateDir, "outbox"), { id: "2", slug: "b", text: "第二件", priority: "digest", createdAt: "2026-12-04T04:00:01.000Z" });
		const st = activeToday(env);
		await drainOutbox(env.cfg, st, env.deps);
		assert.equal(env.sent.length, 1, "合并后只发一条");
		assert.match(env.sent[0].text, /\[a\] 第一件/);
		assert.match(env.sent[0].text, /\[b\] 第二件/);
		assert.equal(st.pending.slug, "a");
	} finally {
		env.cleanup();
	}
});

test("出站：发送失败默认无限重试；设 PI_WECHAT_MAX_ATTEMPTS 才落 failed", async () => {
	const env = makeEnv();
	const prevCap = process.env.PI_WECHAT_MAX_ATTEMPTS;
	try {
		process.env.PI_WECHAT_MAX_ATTEMPTS = "3";
		env.deps.sendText = async () => {
			throw new Error("boom");
		};
		writeOutbox(join(env.stateDir, "outbox"), { id: "1", slug: "a", text: "x", priority: "now", createdAt: "2026-12-04T04:00:00.000Z" });
		const st = activeToday(env);
		for (let i = 0; i < 3; i += 1) await drainOutbox(env.cfg, st, env.deps);
		assert.equal(listOutbox(join(env.stateDir, "outbox")).length, 0);
		assert.equal(readdirSync(join(env.stateDir, "failed")).length, 1);
	} finally {
		if (prevCap === undefined) delete process.env.PI_WECHAT_MAX_ATTEMPTS;
		else process.env.PI_WECHAT_MAX_ATTEMPTS = prevCap;
		env.cleanup();
	}
});

test("出站默认静音：当天没有本人入站 ⇒ 不 claim、不发送、不记 send-failed，outbox 留队", async () => {
	const env = makeEnv();
	try {
		writeOutbox(join(env.stateDir, "outbox"), { id: "1", slug: "a", text: "还没人说话", priority: "now", createdAt: "2026-12-04T04:00:00.000Z" });
		const st = state();
		const sentCount = await drainOutbox(env.cfg, st, env.deps);
		assert.equal(sentCount, 0);
		assert.equal(env.sent.length, 0);
		assert.equal(listOutbox(join(env.stateDir, "outbox")).length, 1, "保守留队，等当天有入站再发");
		assert.equal(existsSync(join(env.stateDir, "working")) ? readdirSync(join(env.stateDir, "working")).length : 0, 0);
		assert.equal(env.logs.some((l) => l.kind === "send-failed"), false, "静音期间不得产生 send-failed 日志");
	} finally {
		env.cleanup();
	}
});

test("出站默认静音：当天 handleInbound（from 匹配）之后放行发送", async () => {
	const env = makeEnv();
	try {
		const st = state();
		handleInbound(env.cfg, { from_user_id: "me", context_token: "ctx-1", item_list: [{ type: 1, text_item: { text: "@proj-a 回来了" } }] }, st, env.deps);
		assert.equal(st.lastInboundAt, env.deps.now().getTime(), "本人入站必须记 lastInboundAt");
		writeOutbox(join(env.stateDir, "outbox"), { id: "1", slug: "a", text: "回了", priority: "now", createdAt: "2026-12-04T04:00:00.000Z" });
		const sentCount = await drainOutbox(env.cfg, st, env.deps);
		assert.equal(sentCount, 1);
		assert.equal(env.sent.length, 1);
		assert.match(env.sent[0].text, /^\[a\] 回了/);
	} finally {
		env.cleanup();
	}
});

test("出站默认静音：本人入站在昨天（跨本地日历日）⇒ 不发送", async () => {
	const env = makeEnv();
	try {
		const now = env.deps.now();
		const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12, 0, 0).getTime();
		writeOutbox(join(env.stateDir, "outbox"), { id: "1", slug: "a", text: "昨天说过今天不发", priority: "urgent", createdAt: "2026-12-04T04:00:00.000Z" });
		const sentCount = await drainOutbox(env.cfg, state({ lastInboundAt: yesterday }), env.deps);
		assert.equal(sentCount, 0);
		assert.equal(env.sent.length, 0);
		assert.equal(listOutbox(join(env.stateDir, "outbox")).length, 1);
	} finally {
		env.cleanup();
	}
});

test("入站：from 不匹配时不得更新 lastInboundAt（不能替别人解锁出站）", () => {
	const env = makeEnv();
	try {
		const st = state();
		handleInbound(env.cfg, { from_user_id: "stranger", item_list: [{ type: 1, text_item: { text: "@proj-a hi" } }] }, st, env.deps);
		assert.equal(st.lastInboundAt, undefined);
	} finally {
		env.cleanup();
	}
});

test("解析：bodyOf 支持文本/语音转写/媒体占位；quoteOf 取 ref_msg", () => {
	assert.equal(bodyOf({ item_list: [{ type: 1, text_item: { text: "hi" } }] }), "hi");
	assert.equal(bodyOf({ item_list: [{ type: 3, voice_item: { text: "语音转写" } }] }), "语音转写");
	assert.equal(bodyOf({ item_list: [{ type: 2 }] }), "[图片]");
	assert.equal(bodyOf({}), "");
	assert.equal(quoteOf({ item_list: [{ type: 1, text_item: { text: "x" }, ref_msg: { title: "[a] 原消息" } }] }), "[a] 原消息");
	assert.equal(quoteOf({ item_list: [{ type: 1, text_item: { text: "x" } }] }), null);
});

test("入站：同一会话连发多条按到达顺序排队，不互相覆盖", () => {
	const env = makeEnv();
	try {
		for (const t of ["第一条", "第二条", "第三条"]) {
			handleInbound(env.cfg, { from_user_id: "me", item_list: [{ type: 1, text_item: { text: `@late ${t}` } }] }, state(), env.deps);
		}
		const files = readdirSync(join(env.stateDir, "inbox-queue", "late")).sort();
		assert.equal(files.length, 3, "旧版按 slug 存名，第二条会顶掉第一条");
		const texts = files.map((f) => JSON.parse(readFileSync(join(env.stateDir, "inbox-queue", "late", f), "utf8")).text);
		assert.deepEqual(texts, ["第一条", "第二条", "第三条"], "文件名以到达毫秒开头，按名排序即投递顺序");
	} finally {
		env.cleanup();
	}
});

test("presence：陈旧心跳不算在线", () => {
	const env = makeEnv();
	try {
		writeFileSync(join(env.presenceDir, "1.json"), JSON.stringify({ pid: 1, cwd: "/tmp/a", heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() }));
		assert.deepEqual(listPresence(env.presenceDir), []);
	} finally {
		env.cleanup();
	}
});

test("启动握手：notifyStart → 轮询 → 退出 notifyStop（顺序固定）", async () => {
	const env = makeEnv();
	try {
		const calls = [];
		const ac = new AbortController();
		const deps = {
			...env.deps,
			notifyStart: async () => calls.push("start"),
			notifyStop: async () => calls.push("stop"),
			getUpdates: async () => {
				calls.push("poll");
				ac.abort();
				return { msgs: [] };
			},
			sleep: async () => {},
		};
		await runGateway(env.cfg, deps, ac.signal);
		assert.deepEqual(calls, ["start", "poll", "stop"]);
		assert.equal(env.logs.some((l) => l.kind === "notify-start"), true);
	} finally {
		env.cleanup();
	}
});

test("启动首轮 poll 吃 fetch failed：按 1s/2s 退避重试，第 3 次成功不记终态失败", async () => {
	// 审计 A3-P2-3：开机时网络未就绪，/updates 连吃几条 `TypeError: fetch failed`。
	const env = makeEnv();
	try {
		const ac = new AbortController();
		const waits = [];
		let polls = 0;
		const deps = {
			...env.deps,
			notifyStart: async () => {},
			sleep: async (ms) => {
				waits.push(ms);
			},
			getUpdates: async () => {
				polls += 1;
				if (polls <= 2) throw new TypeError("fetch failed");
				ac.abort();
				return { msgs: [] };
			},
		};
		await runGateway(env.cfg, deps, ac.signal);

		assert.equal(polls, 3, "前两次失败后仍继续轮询（自愈）");
		assert.deepEqual(waits.slice(0, 2), [1000, 2000], "启动阶段指数退避 1s → 2s");
		const retries = env.logs.filter((l) => l.kind === "poll-retry");
		assert.deepEqual(retries.map((l) => [l.attempt, l.backoffMs]), [[1, 1000], [2, 2000]]);
		assert.equal(env.logs.filter((l) => l.kind === "poll-failed").length, 2);
		assert.equal(env.logs.some((l) => l.kind === "notify-start-failed"), false, "轮询失败不得讲成上线握手失败（终态）");

		const hb = JSON.parse(readFileSync(join(env.stateDir, "heartbeat.json"), "utf8"));
		assert.equal(hb.pollFailStreak, 0, "成功一次后连续失败数归零");
		assert.notEqual(hb.pollOkAt, null);
	} finally {
		env.cleanup();
	}
});

test("成功过后再失败：heartbeat 记 pollFailStreak 与 state=poll-failing，pollOkAt 保留上次成功时刻", async () => {
	const env = makeEnv();
	try {
		const ac = new AbortController();
		let polls = 0;
		const deps = {
			...env.deps,
			notifyStart: async () => {},
			getUpdates: async () => {
				polls += 1;
				if (polls === 1) return { msgs: [] };
				// 第 2 次失败后，第 3 次先 abort 再抛 ⇒ catch 里写完失败心跳就退出循环
				if (polls >= 3) ac.abort();
				throw new TypeError("fetch failed");
			},
		};
		await runGateway(env.cfg, deps, ac.signal);

		const hb = JSON.parse(readFileSync(join(env.stateDir, "heartbeat.json"), "utf8"));
		assert.equal(hb.state, "poll-failing", "失败心跳要让 status 看得出正在失败");
		assert.equal(hb.pollFailStreak, 2);
		assert.notEqual(hb.pollOkAt, null, "pollOkAt 保留上一次成功时刻（heartbeatFresh 据此变旧，不被骗绿）");
	} finally {
		env.cleanup();
	}
});

test("轮询被服务端拒绝（ret!=0）不得当作成功", async () => {
	const env = makeEnv();
	try {
		const ac = new AbortController();
		let polls = 0;
		const deps = {
			...env.deps,
			getUpdates: async () => {
				polls += 1;
				if (polls >= 2) ac.abort();
				return { msgs: [], ret: -14, errmsg: "session expired" };
			},
			sleep: async () => {},
		};
		await runGateway(env.cfg, deps, ac.signal);
		assert.equal(env.logs.filter((l) => l.kind === "poll-rejected").length >= 1, true, "ret!=0 必须记 poll-rejected");
		assert.equal(env.logs.filter((l) => l.kind === "poll-failed").length, 0);
	} finally {
		env.cleanup();
	}
});

test("sentAtOf：消息级缺失时退回 item 级 create_time_ms", () => {
	const now = new Date("2026-12-04T12:00:00+08:00");
	const nowMs = now.getTime();
	assert.equal(sentAtOf({ create_time_ms: nowMs - 1000 }, now), nowMs - 1000);
	assert.equal(sentAtOf({ item_list: [{ create_time_ms: nowMs - 5000 }] }, now), nowMs - 5000);
	assert.equal(sentAtOf({ create_time_ms: 0, item_list: [{ create_time_ms: nowMs - 2000 }] }, now), nowMs - 2000);
	assert.equal(sentAtOf({}, now), null);
});

test("sendMessageWeixin 返回体形状校验：缺 messageId 当失败，不当成功", () => {
	assert.doesNotThrow(() => assertSendResult({ messageId: "c-1" }));
	assert.doesNotThrow(() => assertSendResult({ messageId: "c-1", serverMessageId: "s-1" }));
	assert.throws(() => assertSendResult({}), /缺 messageId/);
	assert.throws(() => assertSendResult(null), /缺 messageId/);
	assert.throws(() => assertSendResult({ messageId: 42 }), /缺 messageId/);
});

test("realDeps.log → kit appendAuditLine：JSONL 字段序 {ts, kind, ...fields}、建目录、不轮转、失败吞错", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-log-"));
	try {
		const logFile = join(root, "deep", "gateway.log");
		const deps = realDeps(logFile);
		deps.log("sent", { slug: "s", chars: 3 });
		const lines = readFileSync(logFile, "utf8").trimEnd().split("\n");
		assert.equal(lines.length, 1);
		const obj = JSON.parse(lines[0]);
		assert.equal(typeof obj.ts, "string");
		assert.equal(Number.isNaN(Date.parse(obj.ts)), false, "ts 必须是 ISO 时间");
		assert.deepEqual(Object.keys(obj), ["ts", "kind", "slug", "chars"], "字段顺序必须是 ts 首、kind 次之、其余按传入序");
		assert.equal(obj.kind, "sent");
		assert.equal(obj.slug, "s");
		assert.equal(obj.chars, 3);

		// 现状「不轮转」：超过 kit 默认 2 MiB 阈值也不轮转（maxBytes=MAX_SAFE_INTEGER）
		appendFileSync(logFile, "x".repeat(2 * 1024 * 1024 + 1));
		deps.log("stopped", {});
		assert.deepEqual(readdirSync(join(root, "deep")), ["gateway.log"], "不得不出现 .1 或 .<pid> 轮转历史");
		assert.equal(readFileSync(logFile, "utf8").includes("\"kind\":\"stopped\""), true);

		// 写失败（父路径是文件）静默吞错，不抛
		const blocker = join(root, "blocker");
		writeFileSync(blocker, "not a dir");
		assert.doesNotThrow(() => realDeps(join(blocker, "gateway.log")).log("sent", {}));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("出站附件：file 走 sendMedia（caption 带 [slug]），成功后 sent 里留 file 路径", async () => {
	const env = makeEnv();
	try {
		const attachment = join(env.root, "report.zip");
		writeFileSync(attachment, "zip-bytes");
		const media = [];
		env.deps.sendMedia = async (p) => {
			media.push(p);
			return { messageId: "m-file" };
		};
		writeOutbox(join(env.stateDir, "outbox"), {
			id: "f1",
			slug: "proj-a",
			text: "附件到了",
			file: attachment,
			priority: "now",
			createdAt: "2026-12-04T04:00:00.000Z",
		});
		const st = activeToday(env);
		const sentCount = await drainOutbox(env.cfg, st, env.deps);
		assert.equal(sentCount, 1);
		assert.equal(env.sent.length, 0, "附件不冒充文本发送");
		assert.equal(media.length, 1);
		assert.equal(media[0].filePath, attachment);
		assert.match(media[0].text, /^\[proj-a\] 附件到了/);
		assert.equal(media[0].cdnBaseUrl, env.cfg.cdnBaseUrl);
		const sentFiles = readdirSync(join(env.stateDir, "sent"));
		assert.equal(sentFiles.length, 1);
		assert.equal(JSON.parse(readFileSync(join(env.stateDir, "sent", sentFiles[0]), "utf8")).file, attachment);
	} finally {
		env.cleanup();
	}
});

test("出站附件：无正文时 caption 用文件名；digest 附件不参与文本合并", async () => {
	const env = makeEnv();
	try {
		const attachment = join(env.root, "notes.pdf");
		writeFileSync(attachment, "pdf-bytes");
		const media = [];
		env.deps.sendMedia = async (p) => {
			media.push(p);
			return { messageId: "m-file" };
		};
		writeOutbox(join(env.stateDir, "outbox"), {
			id: "f2",
			slug: "proj-a",
			text: "",
			file: attachment,
			priority: "digest",
			createdAt: "2026-12-04T04:00:00.000Z",
		});
		writeOutbox(join(env.stateDir, "outbox"), {
			id: "d1",
			slug: "proj-b",
			text: "纯文本日报",
			priority: "digest",
			createdAt: "2026-12-04T04:00:01.000Z",
		});
		const st = activeToday(env);
		await drainOutbox(env.cfg, st, env.deps);
		assert.equal(media.length, 1, "附件单独走 sendMedia");
		assert.match(media[0].text, /^\[proj-a\] notes\.pdf$/);
		assert.equal(env.sent.length, 1, "纯文本 digest 仍合并成文本发送");
		assert.match(env.sent[0].text, /\[proj-b\] 纯文本日报/);
	} finally {
		env.cleanup();
	}
});

test("出站附件：文件不存在时按 send-failed 留队重试（不丢件）", async () => {
	const env = makeEnv();
	try {
		writeOutbox(join(env.stateDir, "outbox"), {
			id: "f3",
			slug: "proj-a",
			text: "丢了",
			file: join(env.root, "missing.zip"),
			priority: "now",
			createdAt: "2026-12-04T04:00:00.000Z",
		});
		const st = activeToday(env);
		const sentCount = await drainOutbox(env.cfg, st, env.deps);
		assert.equal(sentCount, 0);
		assert.equal(listOutbox(join(env.stateDir, "outbox")).length, 1);
		const failure = env.logs.find((l) => l.kind === "send-failed");
		assert.equal(failure.reason, "send-failed");
	} finally {
		env.cleanup();
	}
});
