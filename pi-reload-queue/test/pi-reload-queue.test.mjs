// 装配层门禁：把扩展装到一份假 pi API 上，验证命令 / 快捷键 / 工具 / settled 的实际行为。
// 不连真 pi（真进程的注册可见性在 docs/verification.md 里用 RPC 验）。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import registerReloadQueue from "../extensions/pi-reload-queue.ts";
import { SHORTCUT } from "../src/queue.ts";

/**
 * 丟弃事件的审计会写 `<agent dir>/state/reload-queue/audit.log`：必须写进临时目录，
 * 否则每一条跑 `session_start` 的用例都会往开发者真实的 `<agent dir>/` 里落一行。
 */
const AUDIT_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-reload-queue-"));
process.env.PI_CODING_AGENT_DIR = AUDIT_AGENT_DIR;
process.on("exit", () => rmSync(AUDIT_AGENT_DIR, { recursive: true, force: true }));

const auditPath = () => join(AUDIT_AGENT_DIR, "state", "reload-queue", "audit.log");

const RELOAD_BUSY = new Error("Wait for the current response to finish before reloading.");
const RELOAD_COMPACTING = new Error("Wait for compaction to finish before reloading.");

/** 假宿主：记录命令表、状态段、通知、派发出的消息与 reload 次数。 */
function createHost(options = {}) {
	const statuses = [];
	const notices = [];
	const sent = [];
	const commands = new Map();
	const tools = [];
	const shortcuts = [];
	const events = new Map();
	const calls = { reloads: 0 };

	const pi = {
		on(type, handler) {
			if (!events.has(type)) events.set(type, []);
			events.get(type).push(handler);
		},
		registerCommand(name, opts) {
			commands.set(name, opts);
		},
		registerTool(tool) {
			tools.push(tool);
		},
		registerShortcut(key, opts) {
			shortcuts.push({ key, ...opts });
		},
		sendUserMessage(text, opts) {
			sent.push({ text, options: opts });
		},
	};

	registerReloadQueue(pi);

	/** 一份「看起来还活着」的扩展上下文；reload 按 options 抛错或记一次。 */
	const createCtx = (ctxOptions = {}) => ({
		isIdle: () => ctxOptions.idle ?? false,
		reload: async () => {
			if (ctxOptions.reloadError) throw ctxOptions.reloadError;
			calls.reloads++;
		},
		ui: {
			setStatus: (key, text) => statuses.push({ key, text }),
			notify: (message, level) => notices.push({ message, level }),
		},
	});

	const command = async (name, ctxOptions) => {
		const entry = commands.get(name);
		assert.ok(entry, `命令 ${name} 应已注册`);
		await entry.handler("", createCtx(ctxOptions));
	};

	const emit = async (type, event, ctxOptions) => {
		const handlers = events.get(type) ?? [];
		assert.ok(handlers.length > 0, `事件 ${type} 应已注册 handler`);
		for (const handler of handlers) await handler(event, createCtx(ctxOptions));
	};

	const tool = (name) => {
		const found = tools.find((t) => t.name === name);
		assert.ok(found, `工具 ${name} 应已注册`);
		return found;
	};

	return { pi, commands, statuses, notices, sent, tools, shortcuts, events, calls, createCtx, command, emit, tool };
}

test("注册面：/reload-later 与 /rl 指向同一 handler，快捷键与工具都在", () => {
	const host = createHost();
	assert.ok(host.commands.has("reload-later"));
	assert.ok(host.commands.has("rl"));
	assert.equal(host.commands.get("rl").handler, host.commands.get("reload-later").handler);
	assert.equal(host.shortcuts.length, 1);
	assert.equal(host.shortcuts[0].key, "ctrl+shift+r");
	assert.equal(SHORTCUT, "ctrl+shift+r", "快捷键字符串只在 src/queue.ts 定义一份（入口只引用）");
	assert.equal(host.tool("reload_runtime").label, "Reload Runtime");
	assert.equal(host.tool("reload_runtime").exposure, "deferred", "默认不进 tools 段，靠 tool_search 搜索激活");
});

test("空闲时 /reload-later 立即 reload，不排队也不提示", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: true });
	assert.equal(host.calls.reloads, 1);
	assert.deepEqual(host.statuses, []);
	assert.deepEqual(host.notices, []);
	// 没有待办 ⇒ settled 不派发
	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });
	assert.deepEqual(host.sent, []);
});

test("忙时 /reload-later 只排队一次：setStatus + 一次通知，不 reload", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: false });
	assert.equal(host.calls.reloads, 0);
	assert.deepEqual(host.statuses, [{ key: "reload-queue", text: "reload queued" }]);
	assert.deepEqual(host.notices, [{ message: "已排队：本轮结束后自动 reload", level: "info" }]);

	// 第二次（换个别名打）不再重复提示
	await host.command("rl", { idle: false });
	assert.equal(host.statuses.length, 1);
	assert.equal(host.notices.length, 1);
});

test("settled 后恰好 fire 一次：pending 清空、status 清空、命令只派发一条", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: false });
	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });
	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });

	assert.equal(host.sent.length, 1);
	assert.deepEqual(host.sent[0], { text: "/reload-later", options: { expandPromptTemplates: true } });
	assert.deepEqual(host.statuses.at(-1), { key: "reload-queue", text: undefined });

	// 审计 A2-F1：`sendUserMessage` 返回 `void`（请求入 `_deferredSettledActions` 后由宿主执行），
	// 异步失败本包接不到 ⇒ 原来那句「派发失败就 notify」是空头承诺；同步抛错也只落一行审计，不假装能报给人。
	host.pi.sendUserMessage = () => {
		throw new Error("expand failed");
	};
	await host.command("reload-later", { idle: false });
	const noticesBefore = host.notices.length;
	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });
	assert.equal(host.notices.length, noticesBefore, "派发失败不弹提示（别给保障错觉）");
	const lines = readFileSync(auditPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(lines.at(-1).kind, "dispatch-failed");
	assert.equal(lines.at(-1).command, "/reload-later");
	assert.match(lines.at(-1).error, /expand failed/);
});

test("aborted 的 settle 照旧兑现（reload 与 abort 不冲突）", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: false });
	await host.emit("agent_settled", { type: "agent_settled", aborted: true }, { idle: true });
	assert.equal(host.sent.length, 1);
});

test("reload 抛 'Wait for the current response…' 时降级为排队，不向上抛", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: true, reloadError: RELOAD_BUSY });
	assert.equal(host.calls.reloads, 0);
	assert.deepEqual(host.statuses, [{ key: "reload-queue", text: "reload queued" }]);
	assert.equal(host.notices.length, 1);

	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });
	assert.equal(host.sent.length, 1);
});

test("reload 抛 'Wait for compaction…' 同样降级为排队", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: true, reloadError: RELOAD_COMPACTING });
	assert.equal(host.statuses.length, 1);
	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });
	assert.equal(host.sent.length, 1);
});

test("reload_runtime 工具：登记待办、terminate 本轮、不自己 reload", async () => {
	const host = createHost();
	const ctx = host.createCtx({ idle: false });
	const result = await host.tool("reload_runtime").execute("call-1", {}, undefined, undefined, ctx);

	assert.equal(result.terminate, true);
	assert.match(result.content[0].text, /Reload requested/);
	// 契约：本轮到此结束；重载后不会自动续轮（除非提前排了 auto_timer/auto_bg）。
	// 回归断言：idle 轻推自 pi-auto 6.0.0 废弃关闭，陈旧文案（idle / 5 分钟后轻推 / auto_switch）不许回来。
	assert.match(result.content[0].text, /本轮到此结束/);
	assert.match(result.content[0].text, /auto_timer\/auto_bg/);
	assert.doesNotMatch(result.content[0].text, /idle|5 分钟后轻推|auto_switch|直接续一轮/);
	const description = host.tool("reload_runtime").description;
	assert.match(description, /Nothing wakes the session automatically after reload/);
	assert.match(description, /auto_timer\/auto_bg/);
	assert.doesNotMatch(description, /idle|5 minutes by default|auto_switch|continues immediately/, "陈旧 idle / 旧假承诺不许回来");
	assert.equal(host.calls.reloads, 0);
	assert.deepEqual(host.statuses, [{ key: "reload-queue", text: "reload queued" }]);

	// 工具与命令共用同一份待办：只兑现一次
	await host.command("reload-later", { idle: false });
	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });
	assert.equal(host.sent.length, 1);
});

test("session_shutdown 清掉待办与底栏状态：之后 settle 不再派发", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: false });
	await host.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, { idle: true });
	assert.deepEqual(host.statuses.at(-1), { key: "reload-queue", text: undefined });

	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });
	assert.deepEqual(host.sent, []);
});

test("session_start 也归零（reload 后是新实例，别继承旧状态）", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: false });
	await host.emit("session_start", { type: "session_start", reason: "reload" }, { idle: true });
	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });
	assert.deepEqual(host.sent, []);
});

test("session_start 兜底：tool_search 已注册但未激活时激活它；已激活 / 无 tool_search 都不动", async () => {
	const host = createHost();
	let active = ["read", "bash"];
	const calls = [];
	host.pi.getAllTools = () => [{ name: "tool_search" }, { name: "reload_runtime" }];
	host.pi.getActiveTools = () => active;
	host.pi.setActiveTools = (names) => {
		calls.push(names);
		active = names;
	};
	await host.emit("session_start", { type: "session_start", reason: "startup" }, { idle: true });
	assert.deepEqual(active, ["read", "bash", "tool_search"], "deferred reload_runtime 需要 tool_search 才能被发现");
	assert.equal(calls.length, 1);

	await host.emit("session_start", { type: "session_start", reason: "reload" }, { idle: true });
	assert.equal(calls.length, 1, "已在 active 时不重复 setActiveTools");

	// 注册表里没有 tool_search（如 --no-extensions）：不假装能激活，也不报错。
	const bare = createHost();
	let bareCalls = 0;
	bare.pi.getAllTools = () => [{ name: "reload_runtime" }];
	bare.pi.getActiveTools = () => ["read"];
	bare.pi.setActiveTools = () => {
		bareCalls += 1;
	};
	await bare.emit("session_start", { type: "session_start", reason: "startup" }, { idle: true });
	assert.equal(bareCalls, 0);

	// 宿主替身没有工具表 API：session_start 照常走完，不炸。
	const plain = createHost();
	await plain.emit("session_start", { type: "session_start", reason: "startup" }, { idle: true });
});

test("丢弃排期不再静默：notify(warning) + 审计 kind=pending-dropped（只真丢才提示）", async () => {
	const host = createHost();
	const before = host.notices.length;

	// 没有待办 ⇒ 归零不该弹任何提示
	await host.emit("session_start", { type: "session_start", reason: "startup" }, { idle: true });
	assert.equal(host.notices.length, before, "空队列不提示");

	await host.command("reload-later", { idle: false });
	await host.emit("session_start", { type: "session_start", reason: "reload" }, { idle: true });

	const dropped = host.notices.at(-1);
	assert.equal(dropped.level, "warning");
	assert.match(dropped.message, /排期已丢弃/);
	assert.match(dropped.message, /reload/, "说清是哪个事件丢的");
	assert.match(dropped.message, /\/reload-later/, "并告诉人怎么办");

	const lines = readFileSync(auditPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(lines.at(-1).kind, "pending-dropped", "审计里 kind 是固定字符串");
	assert.equal(lines.at(-1).event, "session_start");
	assert.equal(lines.at(-1).reason, "reload");
});

test("审计轮转用唯一名：旧 .1 被清，别的 pi 进程刚轮转出的 .<pid> 不被覆盖", async () => {
	// `<agent dir>/state/reload-queue/` 是所有会话共用的：单代 `.1` 轮转会让后一个进程把前一个刚搬出的
	// `.1` 直接覆盖（审计丢掉一半）。这里预置现场，验证轮转只动自己那一代。
	const dir = dirname(auditPath());
	mkdirSync(dir, { recursive: true });
	const foreign = `${auditPath()}.${process.pid + 1}`;
	writeFileSync(foreign, "another pi process's generation");
	writeFileSync(`${auditPath()}.1`, "left over from the old covering rotation");
	writeFileSync(auditPath(), "x".repeat(2 * 1024 * 1024 + 1));

	const host = createHost();
	await host.command("reload-later", { idle: false });
	await host.emit("session_start", { type: "session_start", reason: "reload" }, { idle: true });

	assert.equal(existsSync(`${auditPath()}.${process.pid}`), true, "超阈值的那一代轮转成带 pid 的唯一名");
	assert.equal(existsSync(`${auditPath()}.1`), false, "旧覆盖式的 .1 是残留，顺手清掉");
	assert.equal(existsSync(foreign), true, "别的进程新鲜的 .<otherpid> 仍在：唯一名轮转谁都不覆盖谁");
});

test("快捷键经命令管道委托：派发 /reload-later 而不是自己 reload", async () => {
	const host = createHost();
	await host.shortcuts[0].handler(host.createCtx({ idle: false }));
	assert.deepEqual(host.sent, [{ text: "/reload-later", options: { expandPromptTemplates: true } }]);
	assert.equal(host.calls.reloads, 0);
});

test("ctx 已失效（ui 抛错）时排队路径不炸", async () => {
	const host = createHost();
	const deadCtx = {
		isIdle: () => false,
		reload: async () => {},
		ui: {
			setStatus: () => {
				throw new Error("stale ctx");
			},
			notify: () => {
				throw new Error("stale ctx");
			},
		},
	};
	await host.commands.get("reload-later").handler("", deadCtx);
	// 状态仍登记成功，只是画不出来
	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });
	assert.equal(host.sent.length, 1);
});

test("同一 settle 周期被别人抢先（pi-agent-handoff 已占仲裁）⇒ 这条不派发、也不丢排期，下一个周期照常兑现", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: false });
	const { claimSettleDispatch } = await import("pi-plugin-kit");
	// 与宿主行为一致：同一次 settle 的所有 handler 拿到同一个 event 引用
	const cycle = { type: "agent_settled", aborted: false };
	assert.equal(claimSettleDispatch(cycle, "handoff").ok, true, "模拟交接包抢先");
	await host.emit("agent_settled", cycle, { idle: true });
	assert.deepEqual(host.sent, [], "拿不到仲裁就不许派发");
	assert.deepEqual(host.statuses.at(-1), { key: "reload-queue", text: "reload queued" }, "排期必须留在原地（不 take）");
	const audit = readFileSync(auditPath(), "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));
	assert.ok(
		audit.some((l) => l.kind === "dispatch-deferred" && l.winner === "handoff"),
		"被拒要落审计（一行 dispatch-deferred + winner），否则「我排的 reload 怎么晚了一轮」只能靠猜",
	);
	// 下一个 settle 周期（宿主给的是新 event 对象）⇒ 正常兑现
	await host.emit("agent_settled", { type: "agent_settled", aborted: false }, { idle: true });
	assert.deepEqual(host.sent, [{ text: "/reload-later", options: { expandPromptTemplates: true } }]);
});

// —— 正常路径遥测：同一份 audit.log 上按 kind 落盘，评审可统计（不只是异常事件） ——

const readAuditLines = () =>
	existsSync(auditPath())
		? readFileSync(auditPath(), "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line))
		: [];

test("正常路径遥测：空闲立即 reload 落 kind=immediate 且带 ts/command", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: true });
	assert.equal(host.calls.reloads, 1);
	const last = readAuditLines().at(-1);
	assert.equal(last.kind, "immediate");
	assert.equal(last.command, "/reload-later");
	assert.match(last.ts, /^\d{4}-\d{2}-\d{2}T/);
});

test("正常路径遥测：忙时 /reload-later 与 /rl 都落 kind=queued，去重结果带 outcome", async () => {
	const host = createHost();
	const before = readAuditLines().length;
	await host.command("reload-later", { idle: false });
	await host.command("rl", { idle: false });
	const added = readAuditLines().slice(before);
	assert.equal(added.length, 2);
	assert.deepEqual(
		added.map((line) => ({ kind: line.kind, reason: line.reason, outcome: line.outcome, command: line.command })),
		[
			{ kind: "queued", reason: "busy", outcome: "queued", command: "/reload-later" },
			{ kind: "queued", reason: "busy", outcome: "already-queued", command: "/reload-later" },
		],
	);
});

test("正常路径遥测：settled 成功派发落 kind=dispatched（保留 aborted 口径）", async () => {
	const host = createHost();
	await host.command("reload-later", { idle: false });
	await host.emit("agent_settled", { type: "agent_settled", aborted: true }, { idle: true });
	assert.equal(host.sent.length, 1);
	const last = readAuditLines().at(-1);
	assert.equal(last.kind, "dispatched");
	assert.equal(last.command, "/reload-later");
	assert.equal(last.aborted, true);
});

test("正常路径遥测：reload_runtime 工具调用落 kind=tool，重复调用记 already-queued", async () => {
	const host = createHost();
	const before = readAuditLines().length;
	const ctx = host.createCtx({ idle: false });
	await host.tool("reload_runtime").execute("call-1", {}, undefined, undefined, ctx);
	await host.tool("reload_runtime").execute("call-2", {}, undefined, undefined, ctx);
	const added = readAuditLines().slice(before);
	assert.deepEqual(
		added.map((line) => ({ kind: line.kind, tool: line.tool, outcome: line.outcome })),
		[
			{ kind: "tool", tool: "reload_runtime", outcome: "queued" },
			{ kind: "tool", tool: "reload_runtime", outcome: "already-queued" },
		],
	);
});
