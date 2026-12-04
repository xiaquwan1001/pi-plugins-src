// pi-auto 门禁：开关语义、续轮不丢别人的草稿、无轮次上限、abort/error 走 mailbox 轻推、
// retired 当天不再拉起、正常退出才删状态。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import register, {
	continuationText,
	inChildProcess,
	isBootSession,
	retire,
	retiredFile,
	retiredToday,
	slugFor,
	statePath,
} from "../extensions/pi-auto.ts";

function createHost({ boot = true, cwd = "/tmp/proj-a", sessionId = "sess-1" } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-auto-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_AUTO_STATE_DIR = join(dir, "state", "auto");
	process.env.PI_AUTO_MAILBOX_DIR = join(dir, "mailbox");
	process.env.PI_AUTO_NUDGE_DELAY_MS = "5";
	if (boot) process.env.PI_AUTO_SESSION_ID = "pi-auto-proj-a-1";
	else {
		delete process.env.PI_AUTO_SESSION_ID;
		delete process.env.PI_BOOT_SESSION_ID;
		delete process.env.PI_RUN_DIR;
	}

	const events = {};
	const tools = {};
	const commands = {};
	const status = {};
	const api = {
		registerTool: (def) => (tools[def.name] = def),
		registerCommand: (name, def) => (commands[name] = def),
		on: (event, handler) => ((events[event] ??= []).push(handler), undefined),
		sendUserMessage: () => Promise.resolve(),
	};
	const ctx = {
		cwd,
		mode: "tui",
		sessionManager: { getSessionId: () => sessionId, getCwd: () => cwd },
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
		status,
		emit,
		callTool: (name, args) => tools[name].execute("call-1", args, undefined, undefined, ctx),
		boot: () => emit("session_start", {}),
		settle: (outcome = "completed", entries = []) => emit("agent_before_settle", { outcome, entries }),
		settled: (aborted = false) => emit("agent_settled", { aborted }),
		turnEnd: (outcome = "completed") => emit("turn_end", { outcome }),
		shutdown: (reason = "quit") => emit("session_shutdown", { reason }),
		state: () => JSON.parse(readFileSync(statePath(process.pid), "utf8")),
		audit: () => (existsSync(join(dir, "state", "auto", "audit.log")) ? readFileSync(join(dir, "state", "auto", "audit.log"), "utf8") : ""),
		inbox: () => {
			const real = join(process.env.PI_AUTO_MAILBOX_DIR ?? "", "inbox", String(process.pid));
			return existsSync(real) ? readdirSync(real).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(real, f), "utf8"))) : [];
		},
		cleanup: () => {
			delete process.env.PI_CODING_AGENT_DIR;
			delete process.env.PI_AUTO_STATE_DIR;
			delete process.env.PI_AUTO_MAILBOX_DIR;
			delete process.env.PI_AUTO_SESSION_ID;
			delete process.env.PI_AUTO_NUDGE_DELAY_MS;
			delete process.env.PI_BOOT_SESSION_ID;
			delete process.env.PI_RUN_DIR;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("子代理 / async runner 进程不参与", () => {
	const saved = { ...process.env };
	try {
		process.env.PI_SUBAGENT_PARENT_SESSION = "parent-1";
		assert.equal(inChildProcess(), true);
		delete process.env.PI_SUBAGENT_PARENT_SESSION;
		process.env.PI_ASYNC_NATIVE_RUNNER = "1";
		assert.equal(inChildProcess(), true);
	} finally {
		process.env = saved;
	}
});

test("默认开关：无人值守会话 on，手开会话 off", async () => {
	assert.equal(isBootSession({}), false);
	assert.equal(isBootSession({ PI_AUTO_SESSION_ID: "x" }), true);
	assert.equal(isBootSession({ PI_BOOT_SESSION_ID: "x" }), true);

	const booted = createHost({ boot: true });
	try {
		await booted.boot();
		assert.equal(booted.state().keepAlive, true);
		assert.equal(booted.status["pi-auto"], "auto on");
	} finally {
		booted.cleanup();
	}

	const manual = createHost({ boot: false, cwd: "/tmp/manual" });
	try {
		await manual.boot();
		assert.equal(manual.state().keepAlive, false);
		assert.equal(await manual.settle("completed"), undefined, "off 时不得续轮");
	} finally {
		manual.cleanup();
	}
});

test("续轮：开关 on 就 continue、无轮次上限、保留别人追加的 entries", async () => {
	const host = createHost();
	try {
		await host.boot();
		const other = { type: "custom_message", customType: "other-ext", content: "别的扩展的草稿", display: false };
		const first = await host.settle("completed", [other]);
		assert.equal(first.continue, true);
		assert.equal(first.entries.length, 2);
		assert.equal(first.entries[0], other);
		assert.match(first.entries[1].content, /续轮 #1/);
		assert.equal(host.state().rounds, 1);

		for (let i = 0; i < 50; i += 1) await host.settle("completed");
		assert.equal(host.state().rounds, 51);
		assert.equal((await host.settle("completed")).continue, true);
		assert.match(host.audit(), /"kind":"continue"/);
	} finally {
		host.cleanup();
	}
});

test("agent 自己 off = 收工：写 retired、不再续轮、退出删状态（服务当天不再拉起）", async () => {
	const host = createHost({ cwd: "/tmp/proj-off" });
	try {
		await host.boot();
		assert.equal((await host.settle("completed")).continue, true);
		const off = await host.callTool("auto_switch", { action: "off", note: "做完了" });
		assert.match(off.content[0].text, /keepAlive=false/);
		assert.equal(host.state().keepAlive, false);
		assert.equal(await host.settle("completed"), undefined);
		assert.equal(retiredToday("/tmp/proj-off"), true);
		assert.match(readFileSync(retiredFile("/tmp/proj-off"), "utf8"), /做完了/);
		host.shutdown("quit");
		assert.equal(existsSync(statePath(process.pid)), false);
	} finally {
		host.cleanup();
	}
});

test("retired 文件会让会话在下一轮自动 off（服务外部收工不靠 kill）", async () => {
	const host = createHost({ cwd: "/tmp/proj-retired" });
	try {
		await host.boot();
		retire("/tmp/proj-retired", "pi-auto done");
		assert.equal(await host.settle("completed"), undefined, "retired 后不得续轮");
		assert.equal(host.state().keepAlive, false);
		assert.match(host.audit(), /"by":"retired"/);
	} finally {
		host.cleanup();
	}
});

test("aborted 且 before_settle 被跳过时，agent_settled 仍会发 mailbox 轻推", async () => {
	const host = createHost({ cwd: "/tmp/proj-aborted" });
	try {
		await host.boot();
		const before = host.inbox().length;
		// 模拟宿主直接进 agent_settled（aborted run 跳过 before_settle）
		await host.settled(true);
		await sleep(60);
		const after = host.inbox();
		assert.ok(after.length > before, "aborted 也应轻推");
		assert.match(after.at(-1).text, /被中断/);
	} finally {
		host.cleanup();
	}
});

test("保持 on 的会话退出时保留状态文件（服务据此判崩溃重启）", async () => {
	const host = createHost({ cwd: "/tmp/proj-crash" });
	try {
		await host.boot();
		host.shutdown("quit");
		assert.equal(existsSync(statePath(process.pid)), true);
		const st = host.state();
		assert.equal(st.keepAlive, true);
		assert.equal(st.boot, true);
		assert.equal(st.slug, "tmp-proj-crash");
	} finally {
		host.cleanup();
	}
});

test("error / aborted 不在 settle 里硬续轮，改走 pi-mailbox 文件轻推（有界退避）", async () => {
	const host = createHost({ cwd: "/tmp/proj-flaky" });
	try {
		await host.boot();
		const before = host.inbox().length;
		assert.equal(await host.settle("error"), undefined, "error 不直接 continue");
		await host.settled(false);
		await sleep(60);
		const after = host.inbox();
		assert.ok(after.length > before, "应通过 mailbox inbox 留下一条轻推");
		assert.match(after.at(-1).text, /轻推/);
		assert.match(after.at(-1).text, /上游\/工具错误/);
		assert.match(host.audit(), /"kind":"nudge-enqueued"/);

		// completed 轮会重置退避计数
		await host.turnEnd("completed");
		await host.settle("completed");
	} finally {
		host.cleanup();
	}
});

test("/auto 命令与 status", async () => {
	const host = createHost({ boot: false, cwd: "/tmp/manual-2" });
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

test("纯函数：slugFor / continuationText", () => {
	assert.equal(slugFor("/tmp/proj-a"), "tmp-proj-a");
	assert.equal(slugFor("/tmp/a.b@c"), "tmp-a-b-c");
	assert.match(continuationText(3), /续轮 #3/);
});
