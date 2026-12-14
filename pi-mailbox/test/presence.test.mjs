// pi-mailbox 名册门禁：pi-web 走 `--mode rpc`，若只在 tui 注册，网关就永远找不到会话（2026-12-04 微信入站停在 pending 的原因）。
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CONTRACT_VERSION } from "../index.ts";

/** 信箱投递面的来源标签（未带标签的件由 pi-mailbox 添加）。 */
const M = (t) => `【pi:mailbox】 ${t}`;

async function boot({ mode, hasUI, throwStale = false, send, seedPresence }) {
	const home = mkdtempSync(join(tmpdir(), "pi-mailbox-test-"));
	process.env.HOME = home;
	const mod = await import(`../index.ts?t=${Math.random()}`); // 拿一份全新模块实例（PRESENCE_DIR 在加载时确定）
	const handlers = {};
	const sent = [];
	const sentOptions = [];
	const notified = [];
	const pi = {
		on: (event, cb) => ((handlers[event] = cb), undefined),
		getSessionName: () => null,
		sendUserMessage: (text, options) => {
			sentOptions.push(options);
			if (send) return send(text, sent);
			sent.push(text);
		},
		registerCommand: () => undefined,
	};
	const ctx = {
		mode,
		hasUI,
		cwd: "/tmp/project",
		sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" },
		isIdle: () => {
			if (throwStale) throw new Error("This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx");
			return true;
		},
		ui: { notify: (text) => notified.push(text) },
	};
	mod.default(pi);
	// 契约自检在 session_start 里跑，预置的名册必须在这之前落盘
	if (seedPresence) {
		mkdirSync(join(home, ".pi", "agent", "mailbox", "presence"), { recursive: true });
		writeFileSync(join(home, ".pi", "agent", "mailbox", "presence", `${seedPresence.pid ?? process.pid}.json`), JSON.stringify(seedPresence));
	}
	await handlers.session_start?.({}, ctx);
	const presenceDir = join(home, ".pi", "agent", "mailbox", "presence");
	const presence = join(presenceDir, `${process.pid}.json`);
	return { home, handlers, presence, presenceDir, sent, sentOptions, notified };
}

test("rpc 会话（pi-web）必须进名册：网关的 presence 路由依赖它", async () => {
	const { home, presence, handlers } = await boot({ mode: "rpc", hasUI: true });
	assert.equal(existsSync(presence), true, "rpc 会话应写入 presence");
	const p = JSON.parse(readFileSync(presence, "utf8"));
	assert.equal(p.mode, "rpc");
	assert.equal(p.cwd, "/tmp/project");
	handlers.session_shutdown();
	assert.equal(existsSync(presence), false, "退出时要删名册");
	rmSync(home, { recursive: true, force: true });
});

test("无 UI 的会话（print/json）不进名册", async () => {
	const { home, presence } = await boot({ mode: "print", hasUI: false });
	assert.equal(existsSync(presence), false);
	rmSync(home, { recursive: true, force: true });
});

test("旧 ctx 失效：不得每 tick 刷错误日志，且立刻摘掉名册", async () => {
	const { home, presence, presenceDir } = await boot({ mode: "tui", hasUI: true, throwStale: true });
	// session_start 时 writePresence 已经踩到 stale → 应已 teardown（无名册、无 timer 刷屏）
	assert.equal(existsSync(presence), false, "stale ctx 不能留下名册");
	const logDir = join(home, ".pi", "agent", "mailbox", "logs");
	const errorLog = join(logDir, "error.log");
	const teardown = join(logDir, "teardown.log");
	assert.equal(existsSync(errorLog), false, "stale 不应写成 error（否则 2.5s 一条，日志能涨到百 MB）");
	assert.equal(existsSync(teardown), true, "应留下 teardown 记录");
	rmSync(presenceDir, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
});

test("过期消息（expiresAt 已过）不注入：进程被杀后 pid 复用不得把旧指令当新消息", async () => {
	const { home, handlers, sent } = await boot({ mode: "tui", hasUI: true });
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const inboxDir = join(home, ".pi", "agent", "mailbox", "inbox", String(process.pid));
	mkdirSync(inboxDir, { recursive: true });
	writeFileSync(join(inboxDir, "old.json"), JSON.stringify({ text: "昨天的指令", from: "wechat:x", ts: new Date(Date.now() - 86_400_000).toISOString(), expiresAt: new Date(Date.now() - 3600_000).toISOString() }));
	writeFileSync(join(inboxDir, "fresh.json"), JSON.stringify({ text: "刚收到", from: "wechat:x", ts: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString() }));
	await handlers.session_start?.({}, {
		mode: "tui",
		hasUI: true,
		cwd: "/tmp/project",
		sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" },
		isIdle: () => true,
		ui: { notify: () => undefined },
	});
	assert.deepEqual(sent, [M("刚收到")], "只投未过期的（未带标签的件由信箱加上来源标签）");
	const logs = join(home, ".pi", "agent", "mailbox", "logs", "expired.log");
	assert.equal(existsSync(logs), true, "过期必须留痕");
	assert.match(readFileSync(logs, "utf8"), /昨天的指令/);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 投递时机（2026-12-05 用户反馈）
// 全口径 followUp 会等「本轮所有工具调用跑完、agent 正式收尾」才插，一条后台命令结束的通知
// 排在一整轮长活后面 ⇒ 信箱积压 + 失去时效性。默认改成 steer（下一个窗口）。
const { resolveDeliverAs } = await import(`../index.ts?t=${Math.random()}`);

function writeOne(home, payload) {
	const inboxDir = join(home, ".pi", "agent", "mailbox", "inbox", String(process.pid));
	fs.mkdirSync(inboxDir, { recursive: true });
	fs.writeFileSync(join(inboxDir, "m.json"), JSON.stringify({ from: "pi-auto", ts: new Date().toISOString(), ...payload }));
	return inboxDir;
}

test("默认投递时机是 steer（下一个窗口），不是等收尾的 followUp", async () => {
	const { home, handlers, sent, sentOptions } = await boot({ mode: "tui", hasUI: true });
	writeOne(home, { text: "【pi:auto:bg-done】 后台命令结束：rc=0", kind: null });
	await handlers.session_start?.({}, ctxOf);
	assert.deepEqual(sent, ["【pi:auto:bg-done】 后台命令结束：rc=0"]);
	assert.equal(sentOptions[0]?.deliverAs, "steer");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("消息自带 deliverAs 优先：handoff 这类必须等本轮收尾的写 followUp", async () => {
	const { home, handlers, sentOptions } = await boot({ mode: "tui", hasUI: true });
	writeOne(home, { text: "交接提醒", kind: "handoff", deliverAs: "followUp" });
	await handlers.session_start?.({}, ctxOf);
	assert.equal(sentOptions[0]?.deliverAs, "followUp");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("PI_MAILBOX_DELIVER 可整体回退旧口径；写错的值当没写（不能因为读方升级就吞消息）", async () => {
	assert.equal(resolveDeliverAs({}, { PI_MAILBOX_DELIVER: "followUp" }), "followUp");
	assert.equal(resolveDeliverAs({}, { PI_MAILBOX_DELIVER: "followup" }), "followUp");
	assert.equal(resolveDeliverAs({}, { PI_MAILBOX_DELIVER: "steer" }), "steer");
	assert.equal(resolveDeliverAs({}, { PI_MAILBOX_DELIVER: "乱写" }), "steer");
	assert.equal(resolveDeliverAs({ deliverAs: "steer" }, { PI_MAILBOX_DELIVER: "followUp" }), "steer", "消息自带优先于环境变量");
	assert.equal(resolveDeliverAs({ deliverAs: "？？" }, { PI_MAILBOX_DELIVER: "followUp" }), "followUp", "写错就落到下一级");
});

// ---------------------------------------------------------------- 防丢消息 / 收件箱卫生（2026-12-05 审计）
const { collectInboxGarbage } = await import(`../index.ts?t=${Math.random()}`);

const ctxOf = { mode: "tui", hasUI: true, cwd: "/tmp/project", sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" }, isIdle: () => true, ui: { notify: () => undefined } };

/** 两只「微信」单发件（不同来源 ⇒ 不合并，逐条投） */
function writeSingles(home) {
	const { mkdirSync, writeFileSync } = fs;
	const inboxDir = join(home, ".pi", "agent", "mailbox", "inbox", String(process.pid));
	mkdirSync(inboxDir, { recursive: true });
	for (const [name, text] of [
		["1-a.json", "A"],
		["2-b.json", "B"],
	]) {
		writeFileSync(join(inboxDir, name), JSON.stringify({ text, from: "wechat:x", ts: new Date().toISOString() }));
	}
	return inboxDir;
}

test("一条投递失败不得让同批其它消息卡死：剩余件必须放回收件箱，下一轮还能投", async () => {
	let failA = true;
	const { home, handlers, sent } = await boot({
		mode: "tui",
		hasUI: true,
		send: (text) => {
			if (text === M("A") && failA) throw new Error("host refused followUp");
			sent.push(text);
		},
	});
	const inboxDir = writeSingles(home);
	await handlers.session_start?.({}, ctxOf); // 第一轮：A 抛错 ⇒ break
	assert.deepEqual(sent, [], "A 失败时同批不应有其他投递");
	const left = fs.readdirSync(inboxDir).sort();
	assert.deepEqual(left, ["1-a.json", "2-b.json"], "A/B 都必须放回收件箱（不得留成 .delivering）");
	failA = false;
	await handlers.session_start?.({}, ctxOf); // 第二轮：都投出去
	assert.deepEqual(sent, [M("A"), M("B")]);
	assert.deepEqual(fs.readdirSync(inboxDir), [], "投完不留文件");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("认领后进程被杀：过期 .delivering 放回重投，证据文件与死 pid 目录按保留期清理", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-gc-"));
	const live = join(root, String(process.pid));
	const dead = join(root, "999999");
	for (const d of [live, dead]) fs.mkdirSync(d, { recursive: true });
	const stale = join(live, "m.json.delivering");
	const fresh = join(live, "n.json.delivering");
	fs.writeFileSync(stale, JSON.stringify({ text: "被杀前的件", from: "wechat:x" }));
	fs.writeFileSync(fresh, JSON.stringify({ text: "别的进程正在投", from: "wechat:x" }));
	const old = Date.now() - 3600_000; // 1h 前：超过 DELIVERING_STALE_MS(10m)，不到 7 天
	fs.utimesSync(stale, old / 1000, old / 1000);
	fs.writeFileSync(join(live, "x.json.bad"), "{}");
	fs.writeFileSync(join(live, "y.json.expired"), "{}");
	fs.writeFileSync(join(dead, "z.json.dropped"), "{}");
	const weekAgo = (Date.now() - 8 * 86_400_000) / 1000;
	for (const f of [join(live, "x.json.bad"), join(live, "y.json.expired"), join(dead, "z.json.dropped")]) fs.utimesSync(f, weekAgo, weekAgo);
	const oldDir = (Date.now() - 8 * 86_400_000) / 1000;
	fs.utimesSync(dead, oldDir, oldDir);
	const r = collectInboxGarbage(root, Date.now(), (pid) => pid === process.pid);
	assert.equal(r.requeued, 1, "只放回超时的那个");
	assert.equal(existsSync(join(live, "m.json")), true, "过期认领要变回可投的 .json");
	assert.equal(existsSync(fresh), true, "新鲜认领不能被抢");
	assert.equal(r.removedFiles, 3, "超过保留期的证据文件都清掉（含随后整个删掉的死 pid 目录里的那份）");
	assert.equal(r.removedDirs, 1, "死 pid 目录整体清掉");
	assert.equal(existsSync(dead), false);
	rmSync(root, { recursive: true, force: true });
});

test("空死目录按 EMPTY_INBOX_DIR_AGE_MS 早删；有件的死 pid 目录仍等 1 天保留期", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-empty-dir-"));
	const emptyDead = join(root, "999997");
	const deadWithFile = join(root, "999998");
	const emptyAlive = join(root, String(process.pid));
	for (const d of [emptyDead, deadWithFile, emptyAlive]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(join(deadWithFile, "m.json"), JSON.stringify({ text: "现场", from: "wechat:x" }));
	const sixMinAgo = (Date.now() - 6 * 60_000) / 1000;
	for (const d of [emptyDead, deadWithFile, emptyAlive]) fs.utimesSync(d, sixMinAgo, sixMinAgo);
	try {
		const r = collectInboxGarbage(root, Date.now(), (pid) => pid === process.pid);
		assert.equal(existsSync(emptyDead), false, "空目录 + 死 pid + 超过 5 分钟 ⇒ 删（fanout 空壳没有现场可留）");
		assert.equal(existsSync(deadWithFile), true, "有件的死 pid 目录不能在 5 分钟阈值上删（还有现场要看）");
		assert.equal(existsSync(emptyAlive), true, "活 pid 的空目录一律不动");
		assert.equal(r.removedDirs, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("放回可观测：超时 .delivering 放回时记 logs/requeued.log（文件名 + 原认领 pid）", () => {
	// 审阅口径（2026-12-09 P2）：「放回」本身没有别的观测通道 —— 不记日志就查不出「这条为什么晚投了十分钟」。
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-requeue-"));
	const prevRoot = process.env.PI_MAILBOX_DIR;
	process.env.PI_MAILBOX_DIR = root; // logLine() 的默认根现取 mailboxRoot()（logsDir()），所以这里能换根
	try {
		const claimedPid = 424242;
		const dir = join(root, "inbox", String(claimedPid));
		fs.mkdirSync(dir, { recursive: true });
		const stale = join(dir, "1700000000000-m.json.delivering");
		const fresh = join(dir, "1700000000001-n.json.delivering");
		fs.writeFileSync(stale, JSON.stringify({ text: "被杀前的件", from: "wechat:x" }));
		fs.writeFileSync(fresh, JSON.stringify({ text: "正在投", from: "wechat:x" }));
		const old = (Date.now() - 3600_000) / 1000;
		fs.utimesSync(stale, old, old);

		const r = collectInboxGarbage(join(root, "inbox"), Date.now(), () => true);
		assert.equal(r.requeued, 1);
		const logged = readFileSync(join(root, "logs", "requeued.log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.equal(logged.length, 1, "新鲜的认领不放回、也就不该有日志");
		assert.equal(logged[0].file, "1700000000000-m.json.delivering", "记原文件名（含 .delivering）");
		assert.equal(logged[0].claimedPid, claimedPid, "原认领 pid = inbox 目录名");
		assert.ok(logged[0].ageMs >= 3600_000 - 5_000, `ageMs 是躺了多久，实际 ${logged[0].ageMs}`);
		assert.equal(logged[0].staleMs, 10 * 60_000, "阈值口径写进日志，改阈值时要能对账");
	} finally {
		if (prevRoot === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prevRoot;
		rmSync(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 投递计划（planDelivery）
// 2026-12-05：一轮忙完信箱里躺着 6 条 pi-auto 计时器消息 ⇒ 同一件事被叫 4 次。
// 规则：同批到达的 pi-auto 消息合成一条；其他来源原样单发；同 dedupeKey 只留最新。
const { planDelivery } = await import(`../index.ts?t=${Math.random()}`);

test("同批 3 条 pi-auto 消息合成一条（只起一轮），原文按序保留", () => {
	const items = [1, 2, 3].map((i) => ({
		file: `17000000000${i}-pi-auto-aa.json`,
		message: { from: "pi-auto", kind: "timer", cwd: "/tmp/project", text: `到点事项 ${i}`, ts: `2026-12-05T11:0${i}:00.000Z` },
	}));
	const plan = planDelivery(items);
	assert.equal(plan.singles.length, 0);
	assert.ok(plan.merged);
	assert.equal(plan.merged.files.length, 3);
	assert.match(plan.merged.text, /^【pi:batch】/);
	assert.match(plan.merged.text, /同批 3 条/);
	assert.match(plan.merged.text, /1\) 到点事项 1[\s\S]*2\) 到点事项 2[\s\S]*3\) 到点事项 3/);
});

test("单条 pi-auto 消息不包装：原文直投（兼容老断言/老日志）", () => {
	const plan = planDelivery([{ file: "a.json", message: { from: "pi-auto", text: "到点看读数", kind: "timer" } }]);
	assert.equal(plan.merged, null);
	assert.deepEqual(plan.singles.map((i) => i.message.text), ["到点看读数"]);
});

test("微信网关消息不被合并：与 pi-auto 混在同一批也各投各的", () => {
	const plan = planDelivery([
		{ file: "1-pi-auto.json", message: { from: "pi-auto", text: "auto-A" } },
		{ file: "2-wechat.json", message: { from: "wechat-gateway", text: "微信问题" } },
		{ file: "3-pi-auto.json", message: { from: "pi-auto", text: "auto-B" } },
	]);
	assert.deepEqual(plan.singles.map((i) => i.message.text), ["微信问题"]);
	assert.equal(plan.merged.files.length, 2);
});

test("同 dedupeKey 只留最新，其余扣下并留痕", () => {
	const plan = planDelivery([
		{ file: "100-pi-auto.json", message: { from: "pi-auto", dedupeKey: "timer:/tmp/project", text: "旧", ts: "2026-12-05T11:00:00.000Z" } },
		{ file: "200-pi-auto.json", message: { from: "pi-auto", dedupeKey: "timer:/tmp/project", text: "新", ts: "2026-12-05T11:05:00.000Z" } },
	]);
	assert.equal(plan.merged, null);
	assert.deepEqual(plan.singles.map((i) => i.message.text), ["新"]);
	assert.deepEqual(plan.dropped, [{ file: "100-pi-auto.json", reason: "dedupe:timer:/tmp/project", attachments: 0 }]);
});

test("落选件的附件并进合并条（按 path 去重），扣件日志带附件数", async () => {
	const { home, handlers, sent } = await boot({ mode: "tui", hasUI: true });
	const root = join(home, ".pi", "agent", "mailbox");
	const inboxDir = join(root, "inbox", String(process.pid));
	mkdirSync(join(root, "att"), { recursive: true });
	mkdirSync(inboxDir, { recursive: true });
	const a = join(root, "att", "a.png");
	const b = join(root, "att", "b.png");
	for (const f of [a, b]) fs.writeFileSync(f, "png");
	const now = Date.now();
	const older = {
		text: "旧件",
		from: "pi-auto",
		kind: "timer",
		dedupeKey: "k-att",
		ts: new Date(now - 60_000).toISOString(),
		attachments: [{ path: a }, { path: b }],
	};
	const newer = {
		text: "新件",
		from: "pi-auto",
		kind: "timer",
		dedupeKey: "k-att",
		ts: new Date(now).toISOString(),
		attachments: [{ path: a }],
	};
	const other = { text: "另一件", from: "pi-auto", kind: "timer", dedupeKey: "k-other", ts: new Date(now).toISOString() };
	fs.writeFileSync(join(inboxDir, "100-pi-auto-old.json"), JSON.stringify(older));
	fs.writeFileSync(join(inboxDir, "200-pi-auto-new.json"), JSON.stringify(newer));
	fs.writeFileSync(join(inboxDir, "300-pi-auto-other.json"), JSON.stringify(other));
	await handlers.session_start?.({}, ctxOf);
	assert.deepEqual(sent.length, 1, "合并后只起一轮");
	const delivered = readFileSync(join(root, "logs", "delivered.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(delivered[0].attachments, 2, "合并条 1 张 + 落选件的 b（a 重复按 path 去重）");
	const dropped = readFileSync(join(root, "logs", "dropped.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(dropped[0].attachments, 2, "扣件日志记落选件带的附件数");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 契约自检（contract.md，contractVersion: 2）
// 版本漂移不是失败：滚动升级期活着的旧/新进程会一直写版本不同的名册（每 15s 重写），
// 按失败处理就是每次 reload 弹一次且永不消失 —— 只记 note 日志，不打扰用户。
test("契约自检：presence 版本漂移（更新版本）⇒ 不弹窗、只记 note 日志，绝不抛", async () => {
	const { home, handlers, notified, presence } = await boot({
		mode: "tui",
		hasUI: true,
		seedPresence: { pid: process.pid, cwd: "/tmp/project", heartbeatAt: new Date().toISOString(), contractVersion: CONTRACT_VERSION + 1 },
	});
	assert.deepEqual(notified, [], "版本漂移不弹窗（响亮失败不能退化成噪声）");
	const logs = join(home, ".pi", "agent", "mailbox", "logs");
	assert.match(readFileSync(join(logs, "contract-selfcheck-note.log"), "utf8"), /更新版本的插件/, "提示要留档");
	assert.equal(existsSync(join(logs, "error.log")), false, "版本漂移不得写 error.log");
	assert.equal(JSON.parse(readFileSync(presence, "utf8")).contractVersion, CONTRACT_VERSION, "本进程名册用当前版本覆盖");
	assert.ok(handlers.session_shutdown, "session_start 没有抛（否则连处理器都注册不上）");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

// P1 现场：本机 3 个活着的旧 pi 进程写的名册没有 contractVersion —— 每次启动都误报过。
test("契约自检：活着的旧进程名册缺 contractVersion ⇒ 不弹窗、不写 error.log", async () => {
	const { home, handlers, notified } = await boot({
		mode: "tui",
		hasUI: true,
		seedPresence: { pid: process.pid, cwd: "/tmp/project", heartbeatAt: new Date().toISOString() },
	});
	assert.deepEqual(notified, [], "兼容期旧名册不是失败");
	assert.equal(existsSync(join(home, ".pi", "agent", "mailbox", "logs", "error.log")), false);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("契约自检：名册干净 ⇒ 一次都不打扰", async () => {
	const { home, handlers, notified } = await boot({ mode: "tui", hasUI: true });
	assert.deepEqual(notified, []);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 合并批的 deliverAs（2026-12-07 保守口径）
// 旧口径「取最新一条」会把 handoff 的 followUp 抬成 steer：同批晚到的一条 timer 就改写了整批时机，
// 于是「等这一轮干完再交接」变成「插进当前轮」，agent 半途扔下手上的活去写 brief。
// 新口径：批里只要有一条 followUp，整批 followUp；全是 steer 才 steer（单条行为不变）。

/** 同批若干条 pi-auto 自动件：文件名即投递顺序（`100-…` 先于 `200-…`）。 */
function writeAutos(home, entries) {
	const inboxDir = join(home, ".pi", "agent", "mailbox", "inbox", String(process.pid));
	fs.mkdirSync(inboxDir, { recursive: true });
	for (const [name, payload] of entries) {
		fs.writeFileSync(join(inboxDir, name), JSON.stringify({ from: "pi-auto", ts: new Date().toISOString(), ...payload }));
	}
	return inboxDir;
}

const HANDOFF_FOLLOWUP = { kind: "handoff", deliverAs: "followUp", text: "交接：本会话别再开新活，去写 brief" };
const TIMER_STEER = { kind: "timer", text: "【pi-auto】到点看读数" };

/** 合并批的时机只看消息本身（不受本机 PI_MAILBOX_DELIVER 干扰）。 */
async function bootWithoutDeliverEnv() {
	const saved = process.env.PI_MAILBOX_DELIVER;
	delete process.env.PI_MAILBOX_DELIVER;
	const booted = await boot({ mode: "tui", hasUI: true });
	return { ...booted, restore: () => (saved === undefined ? delete process.env.PI_MAILBOX_DELIVER : (process.env.PI_MAILBOX_DELIVER = saved)) };
}

test("(a) 同批 handoff(followUp) 在前 + 晚到 timer(steer) ⇒ 整批 followUp（真实 session_start 投递）", async () => {
	const { home, handlers, sent, sentOptions, restore } = await bootWithoutDeliverEnv();
	try {
		writeAutos(home, [
			["100-pi-auto-handoff.json", HANDOFF_FOLLOWUP],
			["200-pi-auto-timer.json", TIMER_STEER],
		]);
		await handlers.session_start?.({}, ctxOf);
		assert.equal(sent.length, 1, "同批 pi-auto 合并成一条，只起一轮");
		assert.match(sent[0], /^【pi:batch】[\s\S]*交接[\s\S]*到点看读数/);
		assert.equal(sentOptions[0]?.deliverAs, "followUp", "晚到的 timer(steer) 不得把 handoff 的「等收尾」抬成「插当前轮」");
		handlers.session_shutdown();
	} finally {
		restore();
		rmSync(home, { recursive: true, force: true });
	}
});

test("(c) 反向文件顺序（steer 先、followUp 后）⇒ 仍整批 followUp", async () => {
	const { home, handlers, sent, sentOptions, restore } = await bootWithoutDeliverEnv();
	try {
		writeAutos(home, [
			["100-pi-auto-timer.json", TIMER_STEER],
			["200-pi-auto-handoff.json", HANDOFF_FOLLOWUP],
		]);
		await handlers.session_start?.({}, ctxOf);
		assert.equal(sent.length, 1);
		assert.equal(sentOptions[0]?.deliverAs, "followUp", "结论与文件顺序无关");
		handlers.session_shutdown();
	} finally {
		restore();
		rmSync(home, { recursive: true, force: true });
	}
});

test("(b) 同批全是 steer ⇒ 整批 steer（保守口径不把后台通知排到整轮后面）", async () => {
	const { home, handlers, sentOptions, restore } = await bootWithoutDeliverEnv();
	try {
		writeAutos(home, [
			["100-pi-auto-timer.json", TIMER_STEER],
			["200-pi-auto-idle.json", { kind: "idle", text: "【pi-auto】空闲轻推" }],
		]);
		await handlers.session_start?.({}, ctxOf);
		assert.equal(sentOptions[0]?.deliverAs, "steer");
		handlers.session_shutdown();
	} finally {
		restore();
		rmSync(home, { recursive: true, force: true });
	}
});

test("合并批 deliverAs 是 planDelivery() 的纯函数输出（环境变量回退也在批级生效）", () => {
	const handoff = { file: "100-pi-auto-handoff.json", message: { from: "pi-auto", ts: "2026-12-07T00:00:00.000Z", ...HANDOFF_FOLLOWUP } };
	const timer = { file: "200-pi-auto-timer.json", message: { from: "pi-auto", ts: "2026-12-07T00:00:01.000Z", ...TIMER_STEER } };
	const idle = { file: "300-pi-auto-idle.json", message: { from: "pi-auto", ts: "2026-12-07T00:00:02.000Z", text: "空闲轻推" } };
	assert.equal(planDelivery([handoff, timer], {}).merged?.deliverAs, "followUp");
	assert.equal(planDelivery([timer, handoff], {}).merged?.deliverAs, "followUp", "文件顺序不能改变结论");
	assert.equal(planDelivery([timer, idle], {}).merged?.deliverAs, "steer", "全 steer 才 steer");
	assert.equal(planDelivery([timer, idle], { PI_MAILBOX_DELIVER: "followUp" }).merged?.deliverAs, "followUp", "PI_MAILBOX_DELIVER 对整批生效");
	assert.equal(planDelivery([handoff], {}).merged, null, "单条不合并（时机按单条 resolveDeliverAs）");
});

test("(d) 单条消息的时机不受合并口径影响", async () => {
	const { home, handlers, sentOptions, restore } = await bootWithoutDeliverEnv();
	try {
		writeAutos(home, [["100-pi-auto-handoff.json", HANDOFF_FOLLOWUP]]);
		await handlers.session_start?.({}, ctxOf);
		assert.equal(sentOptions[0]?.deliverAs, "followUp", "单条 followUp 仍 followUp");
		handlers.session_shutdown();
	} finally {
		restore();
	}
	const second = await bootWithoutDeliverEnv();
	try {
		writeAutos(second.home, [["100-pi-auto-timer.json", TIMER_STEER]]);
		await second.handlers.session_start?.({}, ctxOf);
		assert.equal(second.sentOptions[0]?.deliverAs, "steer", "单条 steer 仍 steer");
		second.handlers.session_shutdown();
	} finally {
		second.restore();
		rmSync(home, { recursive: true, force: true });
		rmSync(second.home, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 名册卫生（2026-12-07 审计 §presence 泄漏）
// 实测：<agent dir>/mailbox/presence 138 份文件里只有 8 个 pid 活着（含 0 字节半截文件）。
// 判据：死 pid + 过宽限期 ⇒ 删；活 pid（哪怕心跳很旧）与自己的 pid 一律不动。
const { collectPresenceGarbage, maybeCollectPresenceGarbage, DEAD_PRESENCE_AGE_MS } = await import(`../index.ts?t=${Math.random()}`);

test("名册清扫：死 pid 文件按宽限期清理，活 pid 与自己的名字永不动", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-mailbox-presence-gc-"));
	try {
		const now = Date.now();
		const past = (Date.now() - DEAD_PRESENCE_AGE_MS - 1000) / 1000;
		const write = (name, body = "{}") => writeFileSync(join(dir, name), body);
		write("111111.json", JSON.stringify({ pid: 111111, cwd: "/tmp/a", heartbeatAt: new Date(now).toISOString() }));
		write("222222.json", ""); // 0 字节半截文件（实测存在）
		write("333333.json", JSON.stringify({ pid: 333333, cwd: "/tmp/c", heartbeatAt: new Date(now).toISOString() }));
		write("444444.json", JSON.stringify({ pid: 444444, cwd: "/tmp/d", heartbeatAt: new Date(now).toISOString() }));
		write("555555.json", JSON.stringify({ pid: 555555, cwd: "/tmp/e", heartbeatAt: new Date(now).toISOString() }));
		for (const f of ["111111.json", "222222.json", "444444.json", "555555.json"]) fs.utimesSync(join(dir, f), past, past);
		// 444444 = 自己（哪怕 isAlive 说不活也不许删）；555555 = pid 活着但心跳旧（休眠/长阻塞）
		const r = collectPresenceGarbage(dir, now, (pid) => pid === 555555, 444444);
		assert.deepEqual(r.removed, [111111, 222222], "只删死 pid 且过了宽限期的");
		assert.equal(r.inspected, 5);
		assert.deepEqual(fs.readdirSync(dir).sort(), ["333333.json", "444444.json", "555555.json"], "333333 是新鲜死件，宽限期内不删");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("名册清扫：60s 节流（每 4s 的 tick 不会每次都扫目录），force 可绕过", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-mailbox-presence-throttle-"));
	const saved = process.env.PI_MAILBOX_DIR;
	try {
		const now = Date.now();
		process.env.PI_MAILBOX_DIR = dir;
		mkdirSync(join(dir, "presence"), { recursive: true });
		const dead = join(dir, "presence", "999999.json");
		writeFileSync(dead, "{}");
		const past = (now - DEAD_PRESENCE_AGE_MS - 1000) / 1000;
		fs.utimesSync(dead, past, past);
		// 用未来的钟：同一模块实例在这一条之前已经被别的用例的 tick 摸过，节流窗口要绕开
		const later = now + 3_600_000;
		assert.equal(maybeCollectPresenceGarbage(later), 1, "第一次跑：删掉死件");
		writeFileSync(join(dir, "presence", "999998.json"), "{}");
		fs.utimesSync(join(dir, "presence", "999998.json"), past, past);
		assert.equal(maybeCollectPresenceGarbage(later + 1000), 0, "60s 内第二次调用直接返回（节流）");
		assert.equal(existsSync(join(dir, "presence", "999998.json")), true);
		assert.equal(maybeCollectPresenceGarbage(later + 2000, true), 1, "force 绕过节流");
	} finally {
		if (saved === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});

// boot 标记（contract.md §2 presence 表）：`PI_HUB_BOOT=1` 是唯一有生产者的 boot 标记，
// `bootSession` 落固定名 `hub-boot`；显式 `PI_BOOT_SESSION_ID`（历史读侧兼容名）优先于它。
test("boot 标记：PI_HUB_BOOT=1 ⇒ boot:true + bootSession='hub-boot'；PI_BOOT_SESSION_ID 优先；都没有 ⇒ false/null", async () => {
	const saved = { hub: process.env.PI_HUB_BOOT, sid: process.env.PI_BOOT_SESSION_ID };
	const restore = () => {
		if (saved.hub === undefined) delete process.env.PI_HUB_BOOT;
		else process.env.PI_HUB_BOOT = saved.hub;
		if (saved.sid === undefined) delete process.env.PI_BOOT_SESSION_ID;
		else process.env.PI_BOOT_SESSION_ID = saved.sid;
	};
	delete process.env.PI_HUB_BOOT;
	delete process.env.PI_BOOT_SESSION_ID;
	try {
		const plain = await boot({ mode: "tui", hasUI: true });
		const entry = JSON.parse(readFileSync(plain.presence, "utf8"));
		assert.equal(entry.boot, false, "没有 boot 标记 ⇒ boot:false");
		assert.equal(entry.bootSession, null, "没有 boot 标记 ⇒ bootSession:null");
		plain.handlers.session_shutdown();
		rmSync(plain.home, { recursive: true, force: true });

		process.env.PI_HUB_BOOT = "1";
		const hub = await boot({ mode: "tui", hasUI: true });
		const hubEntry = JSON.parse(readFileSync(hub.presence, "utf8"));
		assert.equal(hubEntry.boot, true, "PI_HUB_BOOT=1 ⇒ boot:true");
		assert.equal(hubEntry.bootSession, "hub-boot", "PI_HUB_BOOT=1 没有 id ⇒ 固定名 hub-boot");
		hub.handlers.session_shutdown();
		rmSync(hub.home, { recursive: true, force: true });

		process.env.PI_BOOT_SESSION_ID = "sess-explicit-1";
		const explicit = await boot({ mode: "tui", hasUI: true });
		const explicitEntry = JSON.parse(readFileSync(explicit.presence, "utf8"));
		assert.equal(explicitEntry.bootSession, "sess-explicit-1", "显式 id 优先于 hub-boot");
		explicit.handlers.session_shutdown();
		rmSync(explicit.home, { recursive: true, force: true });
	} finally {
		restore();
	}
});

// ── 读方名册扫描（`pi-mailbox/addressing` 的 listPresence）：契约面，wechat 有一份独立实现（C27 对拍） ──
test("listPresence：只收 pid+cwd 齐、心跳未过期的条目；坏件与非 json 静默跳过", async () => {
	const { listPresence } = await import("../src/addressing.mjs");
	const dir = mkdtempSync(join(tmpdir(), "pi-mailbox-list-"));
	try {
		const now = Date.now();
		const write = (name, value) =>
			writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
		write("201.json", { pid: 201, cwd: "/p/a", heartbeatAt: new Date(now - 1_000).toISOString() });
		write("202.json", { pid: 202, cwd: "/p/b", heartbeatAt: new Date(now - 10 * 60_000).toISOString() }); // 过期
		write("203.json", { pid: 203, cwd: "/p/c" }); // 没心跳：ts=0 不算过期
		write("204.json", { cwd: "/p/d" }); // 缺 pid
		write("205.json", "{坏"); // 坏件
		write("notes.txt", "ignored");
		const pids = listPresence(dir).map((entry) => entry.pid).sort((a, b) => a - b);
		assert.deepEqual(pids, [201, 203]);
		assert.deepEqual(listPresence(join(dir, "nope")), [], "目录读不了 ⇒ 空数组（fail-open）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("listPresence：staleMs 可调（判据不吃死 90s），目录由 presenceDir() 算", async () => {
	const { listPresence, presenceDir } = await import("../src/addressing.mjs");
	const dir = mkdtempSync(join(tmpdir(), "pi-mailbox-list2-"));
	try {
		writeFileSync(join(dir, "301.json"), JSON.stringify({ pid: 301, cwd: "/p", heartbeatAt: new Date(Date.now() - 120_000).toISOString() }));
		assert.deepEqual(listPresence(dir).map((e) => e.pid), [], "默认 90s：120s 前的心跳算过期");
		assert.deepEqual(listPresence(dir, { staleMs: 600_000 }).map((e) => e.pid), [301], "放宽到 10min 就能看到");
		process.env.PI_MAILBOX_DIR = dir;
		assert.equal(presenceDir(), join(dir, "presence"), "根换掉，子目录跟着换（同一口径）");
	} finally {
		delete process.env.PI_MAILBOX_DIR;
		rmSync(dir, { recursive: true, force: true });
	}
});
