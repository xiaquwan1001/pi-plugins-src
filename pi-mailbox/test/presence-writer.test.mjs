// 只加载 pi-mailbox 的第二入口，用假宿主验证真实名册与日志。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	DEAD_PRESENCE_AGE_MS,
	DEFAULT_HEARTBEAT_MS,
	DEFAULT_STALE_MS,
	listLivePresence,
	pidAlive,
	PRESENCE_GC_INTERVAL_MS,
	readProcStart,
} from "pi-presence-contract";
import { listPresence, readPresence } from "../src/addressing.mjs";

const ENV_KEYS = [
	"PI_MAILBOX_DIR",
	"PI_CODING_AGENT_DIR",
	"PI_SESSION_REGISTRY_OFF",
	"PI_RUNTIME_QUIET",
	"PI_MAILBOX_LABELS",
	"PI_MAILBOX_LABELS_MAX",
	"PI_MAILBOX_LABELS_FILE_MAX_BYTES",
	"PI_BOOT",
	"PI_HUB_BOOT",
	"PI_BOOT_SESSION",
	"PI_BOOT_SESSION_ID",
	"PI_AUTO_SESSION_ID",
	"PI_RUN_DIR",
	"PI_GUARD_DIR",
	"TMUX",
];

function findDeadPid() {
	for (let pid = 3_999_999; pid > 3_000_000; pid -= 1) {
		if (!pidAlive(pid)) return pid;
	}
	throw new Error("找不到死 pid 样本");
}

/** 启动一个假宿主 + 全新模块实例（模块级 state/token 每实例独立），名册落到临时根。 */
async function boot({ mode = "tui", hasUI = true, throwStale = false, cwd, name = null, env = {}, seed } = {}) {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-writer-ext-"));
	const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
	for (const k of ENV_KEYS) delete process.env[k];
	process.env.PI_MAILBOX_DIR = root;
	const agentRoot = path.join(root, "agent");
	mkdirSync(agentRoot, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentRoot;
	for (const [k, v] of Object.entries(env)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	const workCwd = cwd ?? mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-writer-cwd-"));
	if (seed) await seed(root, workCwd);

	const ctxState = { cwd: workCwd, sessionId: "sid-1", sessionFile: "/tmp/s.jsonl", name, idle: true, stale: throwStale };
	const mod = await import(`../extensions/presence-writer.ts?t=${Math.random()}`);
	const handlers = {};
	const unexpected = [];
	const pi = {
		on: (event, cb) => ((handlers[event] = cb), undefined),
		getSessionName: () => ctxState.name,
		registerTool: () => unexpected.push("registerTool"),
		registerCommand: () => unexpected.push("registerCommand"),
		sendUserMessage: () => unexpected.push("sendUserMessage"),
		sendMessage: () => unexpected.push("sendMessage"),
	};
	const ctx = {
		mode,
		hasUI,
		cwd: workCwd,
		sessionManager: {
			getSessionId: () => ctxState.sessionId,
			getSessionFile: () => ctxState.sessionFile,
			getCwd: () => ctxState.cwd,
		},
		isIdle: () => {
			if (ctxState.stale) {
				throw new Error("This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx");
			}
			return ctxState.idle;
		},
		ui: { notify: () => undefined },
	};
	mod.default(pi);
	await handlers.session_start?.({ reason: "startup" }, ctx);

	const presenceDir = path.join(root, "presence");
	const presence = path.join(presenceDir, `${process.pid}.json`);
	const read = () => JSON.parse(readFileSync(presence, "utf8"));
	// 保留原 writer 日志路径，与投递日志隔离。
	const logsDir = path.join(agentRoot, "state", "session-registry", "logs");
	const readLog = (name) => {
		const file = path.join(logsDir, name);
		return existsSync(file)
			? readFileSync(file, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line))
			: [];
	};
	const close = () => {
		try {
			handlers.session_shutdown?.({ reason: "test-close" });
		} catch {
			/* ignore */
		}
		for (const k of ENV_KEYS) {
			if (prevEnv[k] === undefined) delete process.env[k];
			else process.env[k] = prevEnv[k];
		}
		rmSync(root, { recursive: true, force: true });
		if (cwd === undefined && workCwd !== root) rmSync(workCwd, { recursive: true, force: true });
	};
	return { root, agentRoot, logsDir, presenceDir, presence, handlers, pi, ctx, ctxState, unexpected, read, readLog, close, workCwd };
}

test("rpc 会话写入完整名册（含 token/procStart）；退出时删名册；不注册 tool/command、不发消息", async () => {
	const b = await boot({ mode: "rpc", hasUI: true, name: "proj" });
	try {
		assert.equal(existsSync(b.presence), true, "rpc 会话必须进名册");
		const p = b.read();
		assert.equal(p.pid, process.pid);
		assert.equal(p.contractVersion, 2);
		assert.equal(p.sessionId, "sid-1");
		assert.equal(p.sessionFile, "/tmp/s.jsonl");
		assert.equal(p.cwd, b.workCwd);
		assert.equal(p.name, "proj");
		assert.equal(p.mode, "rpc");
		assert.equal(p.boot, false);
		assert.equal(p.bootSession, null);
		assert.equal(typeof p.tmux, "boolean");
		assert.equal(p.busy, false);
		assert.equal(typeof p.startedAt, "string");
		assert.ok(Number.isFinite(Date.parse(p.heartbeatAt)));
		assert.equal(typeof p.token, "string");
		assert.ok(p.token.length >= 16, "token 是每实例随机串");
		assert.equal("delivered" in p, false, "名册不统计投递条数");
		assert.equal("labels" in p, false, "没有标签就不写 labels 字段");
		const actualStart = readProcStart(process.pid);
		if (actualStart !== undefined) assert.equal(p.procStart, actualStart, "procStart 与 kit 同口径");
		assert.deepEqual(b.unexpected, [], "不注册 tool/command、不发送任何消息");

		b.handlers.session_shutdown({ reason: "quit" });
		assert.equal(existsSync(b.presence), false, "退出时要删名册（token 匹配）");
	} finally {
		b.close();
	}
});

test("无 UI 或模式不是 tui/rpc 的会话不写名册", async () => {
	for (const [mode, hasUI] of [["print", false], ["json", false], ["print", true], ["json", true], ["rpc", false], ["tui", false]]) {
		const b = await boot({ mode, hasUI });
		try {
			assert.equal(existsSync(b.presence), false, `${mode} 模式不写 presence`);
			assert.deepEqual(b.unexpected, []);
		} finally {
			b.close();
		}
	}
});

test("stale ctx 不抛：立刻 teardown、不写 error.log、留 teardown 记录、不留名册", async () => {
	const b = await boot({ mode: "tui", hasUI: true, throwStale: true });
	try {
		assert.equal(existsSync(b.presence), false, "stale ctx 不能留下名册");
		assert.equal(existsSync(path.join(b.logsDir, "error.log")), false, "stale 不得写成 error（否则每拍一条刷屏）");
		assert.equal(existsSync(path.join(b.logsDir, "teardown.log")), true, "teardown 落原 writer 日志目录");
		assert.equal(existsSync(path.join(b.root, "logs")), false, "不再写 mailbox 根的 logs/");
		const teardown = b.readLog("teardown.log");
		assert.equal(teardown.length, 1);
		assert.match(String(teardown[0].reason), /stale-ctx/);
		assert.ok(b.handlers.session_shutdown, "session_start 没有抛（处理器都注册上了）");
	} finally {
		b.close();
	}
});

test("token 不符不删（异常退出/乱序样本）：盘上 token 属于别的实例时 session_shutdown 不动文件", async () => {
	const b = await boot({ mode: "tui", hasUI: true });
	try {
		const original = b.read();
		const foreign = { ...original, token: "other-instance-token" };
		writeFileSync(b.presence, `${JSON.stringify(foreign)}\n`);
		b.handlers.session_shutdown({ reason: "quit" });
		assert.equal(existsSync(b.presence), true, "token 不匹配（新实例已覆盖）时不得误删");
		assert.equal(JSON.parse(readFileSync(b.presence, "utf8")).token, "other-instance-token");
	} finally {
		b.close();
	}
});

test("boot 标记：PI_HUB_BOOT=1 ⇒ boot:true + bootSession='hub-boot'；PI_BOOT_SESSION_ID 优先；空/空白当没写", async () => {
	const plain = await boot({ mode: "tui", hasUI: true });
	try {
		const entry = plain.read();
		assert.equal(entry.boot, false);
		assert.equal(entry.bootSession, null);
	} finally {
		plain.close();
	}

	const hub = await boot({ mode: "tui", hasUI: true, env: { PI_HUB_BOOT: "1" } });
	try {
		const entry = hub.read();
		assert.equal(entry.boot, true);
		assert.equal(entry.bootSession, "hub-boot");
	} finally {
		hub.close();
	}

	const explicit = await boot({
		mode: "tui",
		hasUI: true,
		env: { PI_HUB_BOOT: "1", PI_BOOT_SESSION_ID: "sess-explicit-1" },
	});
	try {
		const entry = explicit.read();
		assert.equal(entry.boot, true);
		assert.equal(entry.bootSession, "sess-explicit-1", "显式 id 优先于 hub-boot");
	} finally {
		explicit.close();
	}

	const blank = await boot({ mode: "tui", hasUI: true, env: { PI_HUB_BOOT: "   ", PI_BOOT_SESSION_ID: "  " } });
	try {
		const entry = blank.read();
		assert.equal(entry.boot, false, "空白串当没写（避免 boot:false 却带 bootSession 的自相矛盾）");
		assert.equal(entry.bootSession, null);
	} finally {
		blank.close();
	}
});

test("labels：env 覆盖文件且规范化小写；丢弃/截断告警落 error.log（where:'labels'，重复刷新不刷屏）", async () => {
	const cwd = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-writer-ext-labels-"));
	mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	writeFileSync(path.join(cwd, ".pi", "mailbox-target"), "repo:from-file\n");
	const b = await boot({
		mode: "tui",
		hasUI: true,
		cwd,
		env: { PI_MAILBOX_LABELS: " Lane:L1 , repo:PI-Plugins, lane:L1 " },
	});
	try {
		const p = b.read();
		assert.deepEqual(p.labels, ["lane:l1", "repo:pi-plugins"], "env 整体覆盖文件 + 小写 + 去重");
		assert.equal(p.labelSource, "env");
		assert.equal(existsSync(path.join(b.logsDir, "error.log")), false, "全部合法且没截断 ⇒ 不写 error.log");
		assert.equal(existsSync(path.join(b.root, "logs")), false, "不再往 mailbox 根 logs/ 落日志");
	} finally {
		b.close();
		rmSync(cwd, { recursive: true, force: true });
	}

	const cwd2 = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-writer-ext-labels2-"));
	mkdirSync(path.join(cwd2, ".pi"), { recursive: true });
	writeFileSync(
		path.join(cwd2, ".pi", "mailbox-target"),
		["repo:pi-plugins", "lane:L1", "not a label", "role:reviewer", "boot:hub-boot", "lane:L2"].join("\n"),
	);
	const b2 = await boot({
		mode: "tui",
		hasUI: true,
		cwd: cwd2,
		env: { PI_MAILBOX_LABELS_MAX: "4" },
	});
	try {
		assert.deepEqual(b2.read().labels, ["repo:pi-plugins", "lane:l1", "role:reviewer", "boot:hub-boot"]);
		assert.equal(b2.read().labelSource, "file");
		const errors = () => b2.readLog("error.log").filter((line) => line.where === "labels");
		assert.equal(errors().length, 1, "非法/超限汇总成一行");
		assert.deepEqual(errors()[0].dropped, ["not a label", "lane:l2"]);
		assert.equal(errors()[0].source, "file");
		// 刷新事件（agent_start）走同一条写名册路径：同一份标签不得再刷一行
		b2.handlers.agent_start({}, b2.ctx);
		assert.equal(errors().length, 1, "15s 心跳/刷新不得重复刷标签日志");
	} finally {
		b2.close();
		rmSync(cwd2, { recursive: true, force: true });
	}
});

test("session_info_changed / agent_start / agent_settled 刷新字段（不发消息）", async () => {
	const b = await boot({ mode: "tui", hasUI: true });
	try {
		const before = b.read();
		b.ctxState.sessionId = "sid-2";
		b.ctxState.sessionFile = "/tmp/s2.jsonl";
		b.ctxState.cwd = path.join(b.root, "renamed-project");
		b.ctxState.name = "renamed";
		b.handlers.session_info_changed({}, b.ctx);
		const after = b.read();
		assert.equal(after.sessionId, "sid-2");
		assert.equal(after.sessionFile, "/tmp/s2.jsonl");
		assert.equal(after.cwd, b.ctxState.cwd);
		assert.equal(after.name, "renamed");
		assert.equal(after.token, before.token, "同一实例 token 不变");

		b.ctxState.idle = false;
		b.handlers.agent_start({}, b.ctx);
		assert.equal(b.read().busy, true, "agent_start 刷新 busy=true");
		assert.equal(b.read().startedAt, before.startedAt, "startedAt 不因刷新改变");
		b.ctxState.idle = true;
		b.handlers.agent_settled({}, b.ctx);
		assert.equal(b.read().busy, false, "agent_settled 刷新 busy=false");
		assert.deepEqual(b.unexpected, [], "刷新事件不发送任何消息");
	} finally {
		b.close();
	}
});

test("启动自愈：session_start 清掉死 pid 且过 5min 宽限的残留，宽限期内的死件保留", async () => {
	const deadOld = findDeadPid();
	const deadFresh = deadOld - 1;
	const b = await boot({
		mode: "tui",
		hasUI: true,
		seed: (root) => {
			const dir = path.join(root, "presence");
			mkdirSync(dir, { recursive: true });
			const oldFile = path.join(dir, `${deadOld}.json`);
			const freshFile = path.join(dir, `${deadFresh}.json`);
			writeFileSync(oldFile, JSON.stringify({ pid: deadOld, cwd: "/tmp/x", heartbeatAt: new Date().toISOString() }));
			writeFileSync(freshFile, JSON.stringify({ pid: deadFresh, cwd: "/tmp/x", heartbeatAt: new Date().toISOString() }));
			const past = (Date.now() - DEAD_PRESENCE_AGE_MS - 1000) / 1000;
			utimesSync(oldFile, past, past);
		},
	});
	try {
		assert.equal(existsSync(path.join(b.presenceDir, `${deadOld}.json`)), false, "过期死件被自愈清掉");
		assert.equal(existsSync(path.join(b.presenceDir, `${deadFresh}.json`)), true, "宽限期内的死件先不删");
		assert.equal(existsSync(b.presence), true, "本进程名册已写入");
		const gc = b.readLog("presence-gc.log");
		assert.equal(gc.length, 1);
		assert.deepEqual(gc[0].removed, [deadOld]);
		assert.equal(existsSync(path.join(b.root, "logs")), false, "GC 日志也不落 mailbox 根");
	} finally {
		b.close();
	}
});

test("writer 名册可从寻址面和活会话契约读回；过期或残缺时不误读、不误删", async () => {
	const b = await boot();
	try {
		const entry = b.read();
		assert.deepEqual(readPresence(process.pid, b.root), entry);
		assert.deepEqual(listLivePresence({ root: b.root }), [entry]);
		const now = Date.parse(entry.heartbeatAt) + DEFAULT_STALE_MS + 1;
		assert.deepEqual(listPresence(b.presenceDir, { now }), []);
		assert.deepEqual(listLivePresence({ root: b.root, now }), []);
		if (entry.procStart) {
			writeFileSync(b.presence, JSON.stringify({ ...entry, procStart: entry.procStart + "9" }));
			assert.deepEqual(listLivePresence({ root: b.root }), [], "pid 复用时不算在线");
		}
		writeFileSync(b.presence, '{"pid":');
		assert.equal(readPresence(process.pid, b.root), null);
		b.handlers.session_shutdown({ reason: "reload" });
		assert.equal(existsSync(b.presence), true, "坏件无法证明所有权");
	} finally {
		b.close();
	}
});

test("15s 心跳刷新 busy，60s 才清扫死件；stale 后撤销心跳且不再写入", async (t) => {
	const start = Date.now();
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
	const b = await boot();
	try {
		const original = b.read();
		const dead = path.join(b.presenceDir, findDeadPid() + ".json");
		writeFileSync(dead, "{}");
		const past = (start - DEAD_PRESENCE_AGE_MS - 1000) / 1000;
		utimesSync(dead, past, past);
		b.ctxState.idle = false;
		t.mock.timers.tick(DEFAULT_HEARTBEAT_MS - 1);
		assert.deepEqual(b.read(), original);
		t.mock.timers.tick(1);
		assert.equal(b.read().busy, true);
		assert.equal(Date.parse(b.read().heartbeatAt), start + DEFAULT_HEARTBEAT_MS);
		assert.equal(b.read().token, original.token);
		assert.equal(existsSync(dead), true);
		for (let elapsed = DEFAULT_HEARTBEAT_MS; elapsed < PRESENCE_GC_INTERVAL_MS; elapsed += DEFAULT_HEARTBEAT_MS) {
			t.mock.timers.tick(DEFAULT_HEARTBEAT_MS);
			assert.equal(existsSync(dead), elapsed + DEFAULT_HEARTBEAT_MS < PRESENCE_GC_INTERVAL_MS);
		}
		b.ctxState.stale = true;
		t.mock.timers.tick(DEFAULT_HEARTBEAT_MS);
		assert.equal(existsSync(b.presence), false);
		b.ctxState.stale = false;
		b.handlers.session_info_changed({}, b.ctx);
		writeFileSync(dead, "{}");
		utimesSync(dead, past, past);
		t.mock.timers.tick(PRESENCE_GC_INTERVAL_MS);
		assert.equal(existsSync(dead), true, "teardown 后不再定时清扫");
		assert.equal(existsSync(b.presence), false);
		assert.equal(b.readLog("teardown.log").length, 1);
		assert.deepEqual(b.readLog("error.log"), []);
	} finally {
		b.close();
	}
});

test("重复 session_start 复用一个不阻塞退出的心跳，停用轮询时撤销", async (t) => {
	const timer = t.mock.method(globalThis, "setInterval");
	const clear = t.mock.method(globalThis, "clearInterval");
	const b = await boot();
	try {
		await b.handlers.session_start({ reason: "resume" }, b.ctx);
		assert.equal(timer.mock.callCount(), 1);
		const handle = timer.mock.calls[0].result;
		assert.equal(handle.hasRef(), false);
		process.env.PI_SESSION_REGISTRY_OFF = "0";
		await b.handlers.session_start({ reason: "resume" }, b.ctx);
		assert.equal(clear.mock.callCount(), 1);
		assert.equal(clear.mock.calls[0].arguments[0], handle);
		assert.equal(timer.mock.callCount(), 1);
		assert.equal(existsSync(b.presence), true);
	} finally {
		b.close();
	}
});

test("历史开关与统一静默只关定时器，保留启动清扫和事件写入", async (t) => {
	const timer = t.mock.method(globalThis, "setInterval");
	for (const env of [{ PI_SESSION_REGISTRY_OFF: " OFF " }, { PI_RUNTIME_QUIET: "1" }]) {
		const dead = findDeadPid();
		const b = await boot({
			env,
			seed(root) {
				const dir = path.join(root, "presence");
				mkdirSync(dir);
				const file = path.join(dir, dead + ".json");
				writeFileSync(file, "{}");
				utimesSync(file, 1, 1);
			},
		});
		try {
			assert.equal(timer.mock.callCount(), 0);
			assert.deepEqual(b.readLog("presence-gc.log")[0].removed, [dead]);
			assert.equal(b.read().busy, false);
			b.ctxState.idle = false;
			b.handlers.agent_start({}, b.ctx);
			assert.equal(b.read().busy, true);
		} finally {
			b.close();
		}
	}
});
