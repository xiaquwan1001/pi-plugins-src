// 读方语义 7（docs/contract-mailbox.md §2.7）：换会话（`/new`、`/fork`）时扣下上一会话残留的 pi-auto 交接件。
// 信箱按 `inbox/<pid>/` 分箱，而换会话是同进程换实例（pid 不变）⇒ 上一会话的「别再开新活、去写 brief」
// 会投给新会话，诱发第二次交棒。其余 kind（timer/bg/idle/nudge/null）是给新会话的合法唤醒，一律不动。
import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { dropStaleHandoffs } from "../index.ts";

const ctxOf = {
	mode: "tui",
	hasUI: true,
	cwd: "/tmp/project",
	sessionManager: { getSessionId: () => "sid-2", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" },
	isIdle: () => true,
	ui: { notify: () => undefined },
};

/** 装一份全新模块实例（MAILBOX 在加载时确定）+ 假 host；HOME 指到临时目录。 */
async function boot({ sendFails = false } = {}) {
	const home = mkdtempSync(join(tmpdir(), "pi-mailbox-session-"));
	process.env.HOME = home;
	const mod = await import(`../index.ts?t=${Math.random()}`);
	const handlers = {};
	const sent = [];
	const pi = {
		on: (event, cb) => ((handlers[event] = cb), undefined),
		getSessionName: () => null,
		sendMessage: (message, options) => pi.sendUserMessage(message.content, options),
		sendUserMessage: (text) => {
			if (sendFails) throw new Error("sendUserMessage exploded");
			sent.push(text);
		},
		registerCommand: () => undefined,
	};
	mod.default(pi);
	const root = join(home, ".pi", "agent", "mailbox");
	return { home, handlers, sent, root, inboxDir: join(root, "inbox", String(process.pid)) };
}

function seed(inboxDir, name, payload) {
	fs.mkdirSync(inboxDir, { recursive: true });
	fs.writeFileSync(join(inboxDir, name), JSON.stringify({ ts: new Date().toISOString(), ...payload }));
}

const handoff = { text: "【pi:auto:handoff】 交接：本会话别再开新活，去写 brief", from: "pi-auto", kind: "handoff", deliverAs: "followUp" };

test("reason=new：pi-auto 的 handoff 件被扣下（改名 .stale + dropped.log），同批 timer 照常投递", async () => {
	const { home, handlers, sent, root, inboxDir } = await boot();
	seed(inboxDir, "100-pi-auto-handoff.json", handoff);
	seed(inboxDir, "200-pi-auto-timer.json", { text: "【pi:auto:timer】 计时器到点（19:07）", from: "pi-auto", kind: "timer" });
	await handlers.session_start?.({ reason: "new" }, ctxOf);

	assert.deepEqual(sent, ["【pi:auto:timer】 计时器到点（19:07）"], "只有 timer 该进上下文");
	assert.deepEqual(readdirSync(inboxDir), ["100-pi-auto-handoff.json.stale"], "交接件改名留证，timer 投完不留文件");
	const dropped = readFileSync(join(root, "logs", "dropped.log"), "utf8");
	assert.match(dropped, /stale-after-session-replacement/);
	assert.match(dropped, /100-pi-auto-handoff\.json/, "日志要指出是哪一件");
	assert.doesNotMatch(dropped, /200-pi-auto-timer/, "合法唤醒不得记成扣下");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("reason=new：认领到一半的 `*.json.delivering` 也扣（否则 10 分钟后放回 `*.json` 再投给新会话）", async () => {
	const { home, handlers, sent, root, inboxDir } = await boot();
	seed(inboxDir, "900-pi-auto-handoff.json.delivering", handoff);
	await handlers.session_start?.({ reason: "new" }, ctxOf);

	assert.deepEqual(sent, [], "认领方死掉的旧 handoff 不许投给新会话");
	assert.deepEqual(readdirSync(inboxDir), ["900-pi-auto-handoff.json.stale"], ".delivering 也要归一到 .stale 留证");
	const dropped = readFileSync(join(root, "logs", "dropped.log"), "utf8");
	assert.match(dropped, /stale-after-session-replacement/);
	assert.match(dropped, /900-pi-auto-handoff\.json\.delivering/, "日志要记原文件名（含 .delivering）");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("reason=fork：同样扣下（fork 也是换会话实例）", async () => {
	const { home, handlers, sent, inboxDir } = await boot();
	seed(inboxDir, "300-pi-auto-handoff.json", handoff);
	await handlers.session_start?.({ reason: "fork" }, ctxOf);
	assert.deepEqual(sent, []);
	assert.deepEqual(readdirSync(inboxDir), ["300-pi-auto-handoff.json.stale"]);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("kind=null（bg-done 一类）照常投递：只有 handoff 被扣", async () => {
	const { home, handlers, sent, inboxDir } = await boot();
	seed(inboxDir, "400-pi-auto-bg.json", { text: "【pi:auto:bg-done】 后台命令结束：rc=0", from: "pi-auto", kind: null });
	await handlers.session_start?.({ reason: "new" }, ctxOf);
	assert.deepEqual(sent, ["【pi:auto:bg-done】 后台命令结束：rc=0"]);
	assert.deepEqual(readdirSync(inboxDir), []);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("reason=resume：不是换会话，交接件照常投递（同进程续同一个会话）", async () => {
	const { home, handlers, sent, inboxDir } = await boot();
	seed(inboxDir, "500-pi-auto-handoff.json", handoff);
	await handlers.session_start?.({ reason: "resume" }, ctxOf);
	assert.deepEqual(sent, [handoff.text], "resume 不扣");
	assert.deepEqual(readdirSync(inboxDir), [], "投完不留文件");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("非 pi-auto 来源的 handoff 风格消息不动：不按 kind 字面量误伤", async () => {
	const { home, handlers, sent, inboxDir } = await boot();
	seed(inboxDir, "600-session-lock-handoff.json", { text: "/follow 转发：先写 brief 再停", from: "session-lock", kind: "handoff" });
	await handlers.session_start?.({ reason: "new" }, ctxOf);
	assert.deepEqual(sent, ["【pi:mailbox】 /follow 转发：先写 brief 再停"], "非插件写的件由信箱加来源标签");
	assert.deepEqual(readdirSync(inboxDir), []);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("没有收件箱 / 解析失败：不抛，也不误删", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-stale-handoff-"));
	try {
		assert.equal(dropStaleHandoffs(join(root, "does-not-exist"), "new"), 0, "没有收件箱就是 0，不抛");
		const dir = join(root, "inbox");
		fs.mkdirSync(dir);
		fs.writeFileSync(join(dir, "700-broken.json"), "{not json");
		fs.writeFileSync(join(dir, "710-pi-auto-handoff.json"), JSON.stringify(handoff));
		assert.equal(dropStaleHandoffs(dir, "new"), 1, "只扣合法的那一件");
		assert.deepEqual(readdirSync(dir).sort(), ["700-broken.json", "710-pi-auto-handoff.json.stale"], "坏件留给 drainInbox 记 .bad");
		assert.equal(dropStaleHandoffs(dir, "startup"), 0, "startup 不是换会话");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// 扣下的件不能被无界堆积：`.stale` 与 .bad/.expired/.dropped 同待遇（同一保留期清理）。
test("收件箱卫生：超过保留期的 .stale 证据文件会被清掉", async () => {
	const { collectInboxGarbage } = await import(`../index.ts?t=${Math.random()}`);
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-stale-gc-"));
	try {
		const live = join(root, String(process.pid));
		fs.mkdirSync(live, { recursive: true });
		const stale = join(live, "800-pi-auto-handoff.json.stale");
		fs.writeFileSync(stale, "{}");
		const weekAgo = (Date.now() - 8 * 86_400_000) / 1000;
		fs.utimesSync(stale, weekAgo, weekAgo);
		const r = collectInboxGarbage(root, Date.now(), () => true);
		assert.equal(r.removedFiles, 1);
		assert.equal(existsSync(stale), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------- 内容级守卫（与文件名/认领状态无关）
// 场景：`dropStaleHandoffs()` 跑完之后，上一进程认领到一半的件（`.json.delivering`）被
// `requeueClaimed()` 放回 `x.json`。文件名已经恢复成「没投过」，只剩 `ts` 能说明它是上一会话的。

/** 预写一条「上一会话的交接件」，模拟 requeue：先落 `.json.delivering`，再改名回 `.json`。 */
function seedRequeued(inboxDir, name, payload) {
	fs.mkdirSync(inboxDir, { recursive: true });
	const delivering = join(inboxDir, `${name}.delivering`);
	fs.writeFileSync(delivering, JSON.stringify({ ts: new Date().toISOString(), ...payload }));
	fs.renameSync(delivering, join(inboxDir, name));
}

const oldTs = () => new Date(Date.now() - 5 * 60_000).toISOString();

test("换会话后：requeue 回来的 handoff 件仍被扣（内容级守卫，按 ts 而非文件名）", async () => {
	const { home, handlers, sent, root, inboxDir } = await boot();
	// 先让 session_start 记下「换会话时刻」（此时收件箱是空的：dropStaleHandoffs 没有机会按文件名扣）
	await handlers.session_start?.({ reason: "new" }, ctxOf);
	assert.equal(sent.length, 0);
	// 认领方死掉 → 10 分钟后 requeue 放回 `x.json`：names 恢复原状，只有 ts 还是上一会话的
	seedRequeued(inboxDir, "100-pi-auto-handoff.json", { ...handoff, ts: oldTs() });
	// 下一次 drain（ticker / 任意 session_start 都会跑一次 drainInbox）
	await handlers.session_start?.({ reason: "resume" }, ctxOf);

	assert.deepEqual(sent, [], "换会话之前的交接件不许投给新会话");
	assert.deepEqual(readdirSync(inboxDir), ["100-pi-auto-handoff.json.stale"], "扣下并改名留证");
	const dropped = readFileSync(join(root, "logs", "dropped.log"), "utf8");
	assert.match(dropped, /stale-after-session-replacement/);
	assert.match(dropped, /100-pi-auto-handoff\.json/);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("换会话后：同样时序下的 timer 件照投（内容级守卫只认 handoff）", async () => {
	const { home, handlers, sent, inboxDir } = await boot();
	await handlers.session_start?.({ reason: "new" }, ctxOf);
	seedRequeued(inboxDir, "200-pi-auto-timer.json", { text: "【pi:auto:timer】 计时器到点（19:07）", from: "pi-auto", kind: "timer", ts: oldTs() });
	await handlers.session_start?.({ reason: "resume" }, ctxOf);

	assert.deepEqual(sent, ["【pi:auto:timer】 计时器到点（19:07）"], "timer 是给新会话的合法唤醒，照样投");
	assert.deepEqual(readdirSync(inboxDir), [], "投完不留文件");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("没发生换会话：同一条 handoff 件照投（replacedAt 为空 ⇒ 守卫不生效）", async () => {
	const { home, handlers, sent, inboxDir } = await boot();
	seedRequeued(inboxDir, "300-pi-auto-handoff.json", { ...handoff, ts: oldTs() });
	// startup 不是换会话：既没扣件、也没内容级守卫
	await handlers.session_start?.({ reason: "startup" }, ctxOf);

	assert.deepEqual(sent, [handoff.text], "没换会话就没有「上一会话」可言，照常投");
	assert.deepEqual(readdirSync(inboxDir), []);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("内容级守卫的纯函数口径：ts 晚于 replacedAt 不算旧件", async () => {
	const { isHandoffFromBeforeReplacement } = await import(`../index.ts?t=${Math.random()}`);
	const replacedAt = "2026-12-06T10:00:00.000Z";
	const before = "2026-12-06T09:59:00.000Z";
	const after = "2026-12-06T10:01:00.000Z";
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, ts: before }, replacedAt), true, "更早 ⇒ 扣");
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, ts: after }, replacedAt), false, "换会话之后写的 ⇒ 放行");
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, ts: before }, undefined), false, "没换过会话 ⇒ 放行");
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, kind: "timer", ts: before }, replacedAt), false, "非 handoff ⇒ 放行");
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, from: "wechat:x", ts: before }, replacedAt), false, "非 pi-auto ⇒ 放行");
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, ts: undefined }, replacedAt), false, "没有 ts ⇒ 不扣（不误伤）");
});

// ------------------------------------------- requeue 路径（认领之后 send 失败）
/**
 * 认领后 `send` 抛错 ⇒ `drainInbox()` 的失败分支把认领的件放回收件箱（`requeueClaimed()`）。
 * 换会话之前写的 handoff 件在这条路上**不许被放回** `*.json`：它在认领阶段就已经被内容级守卫命中
 * （`isHandoffFromBeforeReplacement()`），放回只会让它在收件箱里多躺一轮、还要等下一次 drain 再扣一次。
 * 同批的 `timer` 是给新会话的合法唤醒，照常放回。
 */
test("认领后 send 失败：已命中的 handoff 件直接 .stale，不放回 inbox；同批 timer 照常放回", async () => {
	const { home, handlers, sent, root, inboxDir } = await boot({ sendFails: true });
	try {
		// 1) 先记下「换会话时刻」（此时收件箱是空的：dropStaleHandoffs 没有机会按文件名扣）
		await handlers.session_start?.({ reason: "new" }, ctxOf);
		// 2) 上一会话写的交接件（ts < replacedAt）+ 一条给新会话的 timer，同一批到
		seed(inboxDir, "100-pi-auto-handoff.json", { ...handoff, ts: oldTs() });
		seed(inboxDir, "200-pi-auto-timer.json", { text: "【pi:auto:timer】 计时器到点（19:07）", from: "pi-auto", kind: "timer" });
		// 3) 下一次 drain：send 抛错 ⇒ 走 requeue 分支
		await handlers.session_start?.({ reason: "resume" }, ctxOf);

		assert.deepEqual(sent, [], "send 一直失败 ⇒ 一条都没进上下文");
		assert.equal(existsSync(join(inboxDir, "100-pi-auto-handoff.json")), false, "命中的交接件不许被放回 *.json");
		assert.deepEqual(
			readdirSync(inboxDir).sort(),
			["100-pi-auto-handoff.json.stale", "200-pi-auto-timer.json"],
			"命中的交接件留证 .stale；timer 放回下一轮",
		);
		const dropped = readFileSync(join(root, "logs", "dropped.log"), "utf8");
		assert.match(dropped, /stale-after-session-replacement/, "扣件理由沿用同一口径");
		assert.match(dropped, /100-pi-auto-handoff\.json/, "日志要指出是哪一件");
		assert.doesNotMatch(dropped, /200-pi-auto-timer/, "合法唤醒不得记成扣下");
	} finally {
		handlers.session_shutdown();
		rmSync(home, { recursive: true, force: true });
	}
});
