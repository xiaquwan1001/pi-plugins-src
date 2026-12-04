// pi-auto 门禁：开关语义（agent 自己关）、续轮不丢别人的草稿、无轮次上限、上下文只提醒一次、收工删状态。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import register, { continuationText, isBootSession, parseMarks, slugFor, statePath } from "../extensions/pi-auto.ts";

function createHost({ boot = true, cwd = "/tmp/proj-a", sessionId = "sess-1", contextPct = null } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-auto-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_AUTO_STATE_DIR = join(dir, "state", "auto");
	if (boot) process.env.PI_BOOT_SESSION_ID = "boot-1";
	else delete process.env.PI_BOOT_SESSION_ID;

	const events = {};
	const tools = {};
	const commands = {};
	const sent = [];
	const status = {};
	const api = {
		registerTool: (def) => (tools[def.name] = def),
		registerCommand: (name, def) => (commands[name] = def),
		on: (event, handler) => ((events[event] ??= []).push(handler), undefined),
		sendUserMessage: (text, options) => (sent.push({ text, options }), Promise.resolve()),
	};
	const ctx = {
		cwd,
		mode: "tui",
		sessionManager: { getSessionId: () => sessionId, getCwd: () => cwd },
		getContextUsage: () => (contextPct === null ? null : { tokens: contextPct * 1000, contextWindow: 100_000 }),
		ui: { setStatus: (k, v) => (status[k] = v), notify: () => undefined },
		isIdle: () => true,
	};
	register(api);

	const emit = async (event, payload = {}) => {
		const results = [];
		for (const h of events[event] ?? []) results.push(await h(payload, ctx));
		return results[0];
	};

	return {
		dir,
		ctx,
		tools,
		commands,
		sent,
		status,
		emit,
		callTool: (name, args) => tools[name].execute("call-1", args, undefined, undefined, ctx),
		boot: () => emit("session_start", {}),
		settle: (entries = []) => emit("agent_before_settle", { entries }),
		settled: () => emit("agent_settled", { aborted: false }),
		shutdown: () => emit("session_shutdown", {}),
		state: () => JSON.parse(readFileSync(statePath(process.pid), "utf8")),
		audit: () => (existsSync(join(dir, "state", "auto", "audit.log")) ? readFileSync(join(dir, "state", "auto", "audit.log"), "utf8") : ""),
		cleanup: () => {
			delete process.env.PI_CODING_AGENT_DIR;
			delete process.env.PI_AUTO_STATE_DIR;
			delete process.env.PI_BOOT_SESSION_ID;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test("子代理 / async runner 进程不参与（PI_SUBAGENT_PARENT_SESSION、PI_ASYNC_NATIVE_RUNNER）", async () => {
	const saved = { ...process.env };
	process.env.PI_SUBAGENT_PARENT_SESSION = "parent-1";
	const host = createHost();
	try {
		// 已有实例已注册；这里直接验证判定函数，避免同一进程里重复注册
		const mod = await import("../extensions/pi-auto.ts");
		assert.equal(mod.inChildProcess(), true, "async runner 必须被判为子代理进程");
		process.env.PI_ASYNC_NATIVE_RUNNER = "1";
		assert.equal(mod.inChildProcess(), true);
	} finally {
		delete process.env.PI_SUBAGENT_PARENT_SESSION;
		delete process.env.PI_ASYNC_NATIVE_RUNNER;
		host.cleanup();
		void saved;
	}
});

test("默认开关：无人值守会话 on，手开会话 off（不许静默自己续轮）", async () => {
	assert.equal(isBootSession({}), false);
	assert.equal(isBootSession({ PI_BOOT_SESSION_ID: "x" }), true);

	const dst = createHost({ boot: true });
	try {
		await dst.boot();
		assert.equal(dst.state().keepAlive, true);
		assert.equal(dst.status["pi-auto"], "auto on");
	} finally {
		dst.cleanup();
	}

	const manual = createHost({ boot: false, cwd: "/tmp/manual" });
	try {
		await manual.boot();
		assert.equal(manual.state().keepAlive, false);
		assert.equal(await manual.settle(), undefined, "off 时不得续轮（handler 不返回 continuation）");
	} finally {
		manual.cleanup();
	}
});

test("续轮：开关 on 就 continue 且无轮次上限；草稿保留别人已追加的 entries", async () => {
	const host = createHost();
	try {
		await host.boot();
		const other = { type: "custom_message", customType: "other-ext", content: "别的扩展的草稿", display: false };
		const first = await host.settle([other]);
		assert.equal(first.continue, true);
		assert.equal(first.entries.length, 2);
		assert.equal(first.entries[0], other, "必须先保留别人追加的草稿");
		assert.match(first.entries[1].content, /续轮 #1/);
		assert.equal(host.state().rounds, 1);

		// 没有上限：连做 50 轮仍然继续（收工只由 agent 关开关决定）
		for (let i = 0; i < 50; i += 1) await host.settle();
		assert.equal(host.state().rounds, 51);
		assert.equal((await host.settle()).continue, true);
		assert.match(host.audit(), /"kind":"continue"/);
	} finally {
		host.cleanup();
	}
});

test("agent 自己关开关即收工：off 之后不再续轮，且退出时删状态文件（服务才会重新拉起）", async () => {
	const host = createHost();
	try {
		await host.boot();
		assert.equal((await host.settle()).continue, true);
		const off = await host.callTool("auto_switch", { action: "off", note: "做完了" });
		assert.match(off.content[0].text, /keepAlive=false/);
		assert.equal(host.state().keepAlive, false);
		assert.equal(await host.settle(), undefined);
		assert.match(host.audit(), /"by":"agent"/);
		host.shutdown();
		assert.equal(existsSync(statePath(process.pid)), false, "收工要删状态文件");
	} finally {
		host.cleanup();
	}
});

test("保持 on 的会话退出时保留状态文件：服务据此判「该 nudge / 该拉起」", async () => {
	const host = createHost();
	try {
		await host.boot();
		host.shutdown();
		assert.equal(existsSync(statePath(process.pid)), true);
		const st = host.state();
		assert.equal(st.keepAlive, true);
		assert.equal(st.boot, true);
		assert.equal(st.slug, "proj-a");
		assert.ok(st.sessionId && st.startedAt && st.updatedAt);
	} finally {
		host.cleanup();
	}
});

test("上下文提醒：37%/60% 各提醒一次；on 时把最高那档并进续轮草稿", async () => {
	const offHost = createHost({ boot: false, contextPct: 40 });
	try {
		await offHost.boot();
		await offHost.settled(); // 40% → 跨过 37%
		await offHost.settled(); // 同一阈值不重复
		assert.equal(offHost.sent.length, 1, "37% 只提醒一次");
		assert.match(offHost.sent[0].text, /≥37%/);
		assert.equal(offHost.sent[0].options.deliverAs, "followUp");
	} finally {
		offHost.cleanup();
	}

	const twoHost = createHost({ boot: false, contextPct: 40 });
	try {
		await twoHost.boot();
		await twoHost.settled();
		// 上下文涨到 62%：再提醒一次 60%
		twoHost.ctx.getContextUsage = () => ({ tokens: 62_000, contextWindow: 100_000 });
		await twoHost.settled();
		assert.equal(twoHost.sent.length, 2, "37% 与 60% 各一次");
		assert.match(twoHost.sent[1].text, /≥60%/);
		assert.match(twoHost.sent[1].text, /handoff/);
		await twoHost.settled();
		assert.equal(twoHost.sent.length, 2, "两个阈值都不再重复");
	} finally {
		twoHost.cleanup();
	}

	const onHost = createHost({ boot: true, contextPct: 65 });
	try {
		await onHost.boot();
		const res = await onHost.settle();
		assert.match(res.entries.at(-1).content, /≥60%/);
		assert.equal(onHost.sent.length, 0, "续轮草稿里已带提示，不再单独发 user 轮");
	} finally {
		onHost.cleanup();
	}
});

test("/auto 命令与 status：人也能看/改开关", async () => {
	const host = createHost({ boot: false });
	try {
		await host.boot();
		await host.commands.auto.handler("on", host.ctx);
		assert.equal(host.state().keepAlive, true);
		const status = await host.callTool("auto_switch", { action: "status" });
		assert.match(status.content[0].text, /keepAlive=true/);
	} finally {
		host.cleanup();
	}
});

test("纯函数：slugFor / continuationText 文案", () => {
	assert.equal(slugFor("/tmp/proj-a"), "proj-a");
	assert.match(continuationText(3, { contextPct: null }), /续轮 #3/);
	assert.equal(continuationText(3, { contextPct: 10 }).includes("上下文已用"), false);
	assert.equal(continuationText(3, { contextPct: 38 }).includes("≥37%"), true);
	assert.equal(continuationText(3, { contextPct: 80 }).includes("≥60%"), true);
	assert.deepEqual(parseMarks(undefined), [37, 60]);
	assert.deepEqual(parseMarks("20,40,20"), [20, 40]);
});
