// 读方语义 P1-6（2026-12-09 审计）：`send` 返回 thenable 时，投递结果不再是同步可判的。
// 背景：宿主的 `pi.sendUserMessage()` 返回 void，内部把 reject 吞成 emitError
// （agent-session.js:2909-2917）⇒ 只靠同步 try/catch 的话，「压缩期拒绝提交」这类异步失败
// 会照样删件 + delivered++，消息静默丢失且盘上无件可重试。
// 现在：thenable ⇒ 先不删件；resolve 才删件 + delivered++；reject ⇒ **死信** `<name>.json.rejected`
// （不放回：宿主可能「已入队后又 reject」，放回就是再投一遍）+ error.log + `onRejected` 通知。
// 直接对 `DrainDeps.onRejected` 的断言与 gc 保留期见 async-reject-deadletter.test.mjs。
import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const ctxOf = {
	mode: "tui",
	hasUI: true,
	cwd: "/tmp/project",
	sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" },
	isIdle: () => true,
	ui: { notify: () => undefined },
};

/** 同一份 ctx 形状，但 `ui.notify` 把消息记进数组（`onRejected` 的唯一用户可见通道）。 */
function recordingCtx(notices) {
	return { ...ctxOf, ui: { notify: (text, level) => notices.push({ text, level }) } };
}

/**
 * 装一份全新模块实例（MAILBOX 在加载时确定）+ 假宿主。
 * `sendUserMessage` 的返回值由用例给定：`"undefined"`（当前宿主的 void 口径）/ `"reject"` / `"resolve"` / `"throw"`。
 */
async function boot({ behavior = "undefined", notices = [] } = {}) {
	const home = mkdtempSync(join(tmpdir(), "pi-mailbox-async-"));
	process.env.HOME = home;
	delete process.env.PI_MAILBOX_DIR;
	const mod = await import(`../index.ts?t=${Math.random()}`);
	const handlers = {};
	const commands = {};
	const sent = [];
	const pi = {
		on: (event, cb) => ((handlers[event] = cb), undefined),
		getSessionName: () => null,
		sendMessage: (message, options) => pi.sendUserMessage(message.content, options),
		sendUserMessage: (text) => {
			sent.push(text);
			if (behavior === "reject") return Promise.reject(new Error("host refused"));
			if (behavior === "resolve") return Promise.resolve();
			if (behavior === "throw") throw new Error("sendUserMessage exploded");
			return undefined;
		},
		registerCommand: (name, def) => ((commands[name] = def), undefined),
	};
	mod.default(pi);
	const root = join(home, ".pi", "agent", "mailbox");
	return { home, handlers, commands, sent, notices, root, inboxDir: join(root, "inbox", String(process.pid)) };
}

function seed(inboxDir, name, payload) {
	fs.mkdirSync(inboxDir, { recursive: true });
	fs.writeFileSync(join(inboxDir, name), JSON.stringify({ ts: new Date().toISOString(), ...payload }));
}

/** `/mailbox` 的输出里带着「本进程已投递 N 条」—— 这就是 `delivered` 计数的可观测面。 */
async function deliveredCount(ctx) {
	let notice = "";
	await ctx.commands.mailbox.handler("", { ...ctxOf, ui: { notify: (text) => (notice = text) } });
	const m = /已投递 (\d+) 条/.exec(notice);
	assert.ok(m, `「/mailbox」输出里应有投递计数：${notice}`);
	return Number(m[1]);
}

/** thenable 的 settle 在微任务里；让出一拍 setImmediate 再断言。 */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const timer = { text: "【pi-auto 计时器】到点（19:07）", from: "pi-auto", kind: "timer" };

test("send 返回 reject：件改名 .json.rejected（不放回）、error.log 带 file/message、onRejected 通知 UI、delivered 不增", async () => {
	const notices = [];
	const ctx = await boot({ behavior: "reject", notices });
	try {
		seed(ctx.inboxDir, "100-pi-auto-timer.json", timer);
		await ctx.handlers.session_start?.({ reason: "startup" }, recordingCtx(notices));
		await settle();

		assert.equal(
			existsSync(join(ctx.inboxDir, "100-pi-auto-timer.json")),
			false,
			"死信不放回：盘上不能再有原名（否则下一轮又投一遍）",
		);
		assert.deepEqual(
			readdirSync(ctx.inboxDir),
			["100-pi-auto-timer.json.rejected"],
			"只留死信证据；不能留 `.delivering` 半截状态",
		);
		const errors = readFileSync(join(ctx.root, "logs", "error.log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((line) => line.where === "sendMessage-async");
		assert.equal(errors.length, 1);
		assert.equal(errors[0].file, "100-pi-auto-timer.json", "日志要能定位是哪份文件");
		assert.match(errors[0].message, /host refused/, "message = 宿主给的拒绝原因");
		assert.equal(errors[0].text, undefined, "日志不写正文（只写指纹/文件名）");
		assert.equal(notices.length, 1, "onRejected 每件一次");
		assert.match(notices[0].text, /已留证 \.rejected：100-pi-auto-timer\.json/);
		assert.equal(notices[0].level, "error");
		assert.equal(await deliveredCount(ctx), 0, "reject 不算投出去");
	} finally {
		ctx.handlers.session_shutdown();
		rmSync(ctx.home, { recursive: true, force: true });
	}
});

test("send 返回 resolve：件被删且 delivered+1", async () => {
	const ctx = await boot({ behavior: "resolve" });
	try {
		seed(ctx.inboxDir, "200-pi-auto-timer.json", timer);
		await ctx.handlers.session_start?.({ reason: "startup" }, ctxOf);
		await settle();

		assert.deepEqual(readdirSync(ctx.inboxDir), [], "resolve 之后才删件");
		assert.equal(await deliveredCount(ctx), 1, "delivered 只在实际 resolve 后 +1");
		const delivered = readFileSync(join(ctx.root, "logs", "delivered.log"), "utf8");
		assert.match(delivered, /【pi-auto 计时器】/, "resolve 之后才落 delivered 日志");
	} finally {
		ctx.handlers.session_shutdown();
		rmSync(ctx.home, { recursive: true, force: true });
	}
});

// 同步口径零回归：宿主返回 void（当前实现）⇒ 删件与计数照旧，不等任何 microtask。
test("send 同步返回 undefined：件立即删、delivered+1（现行行为不变）", async () => {
	const ctx = await boot({ behavior: "undefined" });
	try {
		seed(ctx.inboxDir, "300-pi-auto-timer.json", timer);
		await ctx.handlers.session_start?.({ reason: "startup" }, ctxOf);
		assert.deepEqual(readdirSync(ctx.inboxDir), []);
		assert.equal(await deliveredCount(ctx), 1);
	} finally {
		ctx.handlers.session_shutdown();
		rmSync(ctx.home, { recursive: true, force: true });
	}
});

// 同步抛仍是同步抛（老路径，见 session-replacement.test.mjs 的 sendFails 用例）；这里只钉住「同步失败
// 不会被异步分支改变」：立刻放回，不等 microtask。
test("send 同步抛错：立刻放回 inbox，delivered 不增", async () => {
	const ctx = await boot({ behavior: "throw" });
	try {
		seed(ctx.inboxDir, "400-pi-auto-timer.json", timer);
		await ctx.handlers.session_start?.({ reason: "startup" }, ctxOf);
		assert.deepEqual(readdirSync(ctx.inboxDir), ["400-pi-auto-timer.json"]);
		const errors = readFileSync(join(ctx.root, "logs", "error.log"), "utf8");
		assert.match(errors, /sendUserMessage exploded/);
		assert.equal(await deliveredCount(ctx), 0);
	} finally {
		ctx.handlers.session_shutdown();
		rmSync(ctx.home, { recursive: true, force: true });
	}
});
