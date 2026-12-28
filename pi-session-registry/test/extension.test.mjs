// pi-session-registry writer 扩展（extensions/pi-session-registry.ts）生命周期与加固判据。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DEAD_PRESENCE_AGE_MS, pidAlive, readProcStart } from "../src/registry.mjs";

const ENV_KEYS = [
	"PI_MAILBOX_DIR",
	"PI_CODING_AGENT_DIR",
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
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-registry-ext-"));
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
	const workCwd = cwd ?? mkdtempSync(path.join(os.tmpdir(), "pi-registry-cwd-"));
	if (seed) await seed(root, workCwd);

	const ctxState = { cwd: workCwd, sessionId: "sid-1", sessionFile: "/tmp/s.jsonl", name, idle: true, stale: throwStale };
	const mod = await import(`../extensions/pi-session-registry.ts?t=${Math.random()}`);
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
	// 日志落本包自己的 state 根（`<agentDir>/state/session-registry/logs`），不再借用 mailbox 根的 `logs/`。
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
		assert.equal("delivered" in p, false, "delivered 不再由 registry 计算（省略，读方按可选）");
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

test("print / json（无 UI）会话不写名册", async () => {
	for (const mode of ["print", "json"]) {
		const b = await boot({ mode, hasUI: false });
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
		assert.equal(existsSync(path.join(b.logsDir, "teardown.log")), true, "teardown 落本包 state 根日志目录");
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
	const cwd = mkdtempSync(path.join(os.tmpdir(), "pi-registry-ext-labels-"));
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

	const cwd2 = mkdtempSync(path.join(os.tmpdir(), "pi-registry-ext-labels2-"));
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
		b.ctxState.cwd = "/tmp/renamed-project";
		b.ctxState.name = "renamed";
		b.handlers.session_info_changed({}, b.ctx);
		const after = b.read();
		assert.equal(after.sessionId, "sid-2");
		assert.equal(after.sessionFile, "/tmp/s2.jsonl");
		assert.equal(after.cwd, "/tmp/renamed-project");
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
