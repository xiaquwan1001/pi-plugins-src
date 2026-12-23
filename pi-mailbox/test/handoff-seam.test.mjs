// 跨插件衔接（seam）：pi-auto 的 `auto_switch({action:"handoff"})` → settle → `/handoff-new` →
// pi-agent-handoff 的换会话，和 pi-mailbox 的「换会话扣旧交接件」。两边各自的单测都绿，但
// 它们之间的**协议**只有这里测：谁把命令名、brief 上限、状态回灌写错了，这条链路会静默断。
//
// 假 host：一个 ExtensionAPI 同时装两个扩展（真实宿主就是这样），`sendUserMessage` 把
// `expandPromptTemplates` 的 `/handoff-new …` 当命令派发（Pi 的宿主语义），`newSession` 只做记录。
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const CHILD_ENV = [
	"PI_SUBAGENT_CHILD",
	"PI_SUBAGENT_DEPTH",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_RUN_ID",
	"PI_SUBAGENT_INDEX",
	"PI_ASYNC_NATIVE_RUNNER",
	"PI_FABRIC_DEPTH",
	"PI_FABRIC_AGENT_NAME",
];

/** 两个扩展在子代理宿主里**故意不注册**；用例测的是人/编排会话形态，先把判据清掉再恢复。 */
function saveEnv(names) {
	return new Map(names.map((name) => [name, process.env[name]]));
}
function restoreEnv(saved) {
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}

const SEAM_ENV = [
	...CHILD_ENV,
	"PI_CODING_AGENT_DIR",
	"PI_AGENT_HANDOFF_CONFIG",
	"PI_AUTO_AGENT_STATE",
	"PI_AUTO_STATE_DIR",
	"PI_MAILBOX_DIR",
	"PI_AUTO_MAILBOX_DIR",
	"PI_AUTO_SESSION_ID",
	"PI_BOOT_SESSION_ID",
	"PI_RUN_DIR",
	"PI_GUARD_DIR",
	"PI_AUTO_HANDOFF",
	"PI_AUTO_SKIP_DAEMON_CHECK",
	"PI_AUTO_NUDGE_DELAY_MS",
	"PI_AUTO_DAEMON_STATE",
	"PI_SUBAGENTS_SWITCH_ANSWER",
	"PI_SUBAGENTS_SWITCH_POLICY",
	"PI_SUBAGENTS_SWITCH_PROMPT_TIMEOUT_MS",
	"PI_SUBAGENTS_SWITCH_TIMEOUT_ANSWER",
];

/**
 * 装一个两扩展共用的假 host。
 * - `sendUserMessage(text, {expandPromptTemplates:true})` 里以 `/handoff-new …` 开头的消息按命令派发
 *   （这是 Pi 的宿主语义，也是 pi-auto 交接的唯一出口）；返回的 promise 收进 `pending`，`emit` 等它跑完。
 * - `ctx.newSession` 只记调用次数与新会话首条消息，绝不真换会话。
 */
function createHost({ cwd }) {
	const events = {};
	const tools = {};
	const commands = {};
	const sent = [];
	const pending = [];
	const calls = { newSession: 0, replacementMessages: [] };
	const notes = [];

	const ctx = {
		cwd,
		mode: "tui",
		sessionManager: { getSessionId: () => "seam-session-1", getSessionFile: () => join(cwd, "s.jsonl"), getCwd: () => cwd },
		ui: { notify: (message, kind) => notes.push({ message: String(message), kind }), setStatus: () => undefined },
		isIdle: () => true,
		getContextUsage: () => ({ tokens: null, contextWindow: 200_000, percent: null }),
		waitForIdle: async () => true,
		newSession: async (opts) => {
			calls.newSession += 1;
			const replacement = {
				cwd,
				mode: "tui",
				ui: { notify: () => undefined },
				sessionManager: { getSessionId: () => "seam-session-2", getSessionFile: () => join(cwd, "s2.jsonl"), getCwd: () => cwd },
				sendUserMessage: async (text) => calls.replacementMessages.push(text),
			};
			await opts.withSession(replacement);
			return { cancelled: false };
		},
	};

	const api = {
		registerTool: (def) => (tools[def.name] = def),
		registerCommand: (name, def) => (commands[name] = def),
		on: (event, handler) => ((events[event] ??= []).push(handler), undefined),
		getSessionName: () => null,
		// pi-auto 2.0 用「命令表里有没有 /handoff-new」判交棒可用性（不再扫 settings.json 文本）
		getCommands: () => Object.keys(commands).map((name) => ({ name, description: "", source: "extension" })),
		sendUserMessage: (text, opts) => {
			sent.push({ text, opts });
			if (opts?.expandPromptTemplates) {
				const match = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text);
				if (match && commands[match[1]]) {
					const promise = Promise.resolve(commands[match[1]].handler(match[2] ?? "", ctx));
					pending.push(promise);
					return promise;
				}
			}
			return undefined;
		},
	};

	const emit = async (event, payload = {}) => {
		for (const handler of events[event] ?? []) await handler(payload, ctx);
		// 扩展内部的 `sendUserMessage` 不 await（Pi 的 API 也不要求），派发出来的命令在这里收口。
		while (pending.length) await Promise.all(pending.splice(0));
	};

	return { ctx, api, events, tools, commands, sent, calls, notes, emit };
}

/** 假 agent 目录：settings.json 里有 pi-agent-handoff（pi-auto 的已装判据）+ 已打过 switch-policy 补丁的 bundle。 */
function seedAgentDir(agentDir) {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: ["pi-agent-handoff"] }));
	const bundleDir = join(agentDir, "npm", "node_modules", "pi-subagents", "bundle");
	mkdirSync(bundleDir, { recursive: true });
	writeFileSync(join(bundleDir, "guard.js"), "export const createSessionSwitchGuard = () => {}; // pi-switch-policy patch\n");
}

test("seam：auto_switch handoff → settle → /handoff-new 被另一扩展消费，newSession 恰好 1 次且新会话拿得到 brief（指针或全文）", async () => {
	const saved = saveEnv(SEAM_ENV);
	const tmp = mkdtempSync(join(tmpdir(), "pi-mailbox-seam-"));
	try {
		const agentDir = join(tmp, "agent");
		const cwd = join(tmp, "proj");
		for (const dir of [cwd, join(tmp, "state", "auto"), join(tmp, "mailbox"), join(tmp, "xdg")]) mkdirSync(dir, { recursive: true });
		seedAgentDir(agentDir);
		for (const name of CHILD_ENV) delete process.env[name];
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.PI_AUTO_AGENT_STATE = join(tmp, "state", "auto");
		process.env.PI_AUTO_STATE_DIR = join(tmp, "xdg");
		process.env.PI_MAILBOX_DIR = join(tmp, "mailbox");
		process.env.PI_AUTO_SESSION_ID = "seam-boot-1";
		process.env.PI_AUTO_SKIP_DAEMON_CHECK = "1";
		delete process.env.PI_AGENT_HANDOFF_CONFIG;
		delete process.env.PI_AUTO_HANDOFF;
		delete process.env.PI_AUTO_MAILBOX_DIR;

		const host = createHost({ cwd });
		// 模块级目录常量在 import 时求值 ⇒ 带 cache-busting 串、按上面的 env 现装一份。
		const stamp = `${Date.now()}-${Math.random()}`;
		const auto = await import(`../../pi-auto-unified/pi-auto/extensions/pi-auto.ts?seam=${stamp}`);
		const handoff = await import(`../../pi-agent-handoff/extensions/pi-agent-handoff.ts?seam=${stamp}`);
		auto.default(host.api);
		handoff.default(host.api);

		await host.emit("session_start", { reason: "startup" });
		assert.equal(host.tools.auto_switch?.name, "auto_switch", "pi-auto 的 auto_switch 必须注册在同一个 host 上");

		const res = await host.tools.auto_switch.execute(
			"call-1",
			{ action: "handoff", done: "SEAM-DONE-标记：批次 A 已落地", todo: "SEAM-TODO-标记：接着做批次 B" },
			undefined,
			undefined,
			host.ctx,
		);
		assert.doesNotMatch(res.content[0].text, /没有自动交接|degraded/i, `handoff 不该退化: ${res.content[0].text}`);

		await host.emit("agent_before_settle", { outcome: "completed" });
		await host.emit("agent_settled", { aborted: false });

		// 3.0 起 pi-auto 不再自己派发：交接实现（provider）在 settle 时发**裸** `/handoff-new`，
		// brief 由它自己持有（不再走「命令里塞 32 KiB 文本」那条字符串协议）。
		const dispatched = host.sent.find((m) => m.text === "/handoff-new");
		assert.ok(dispatched, "交接实现必须在 settle 后派发裸 /handoff-new（brief 留在 provider 里）");
		assert.equal(dispatched.opts?.expandPromptTemplates, true, "派发要靠 expandPromptTemplates 才走命令通道");
		assert.equal(host.calls.newSession, 1, "两个扩展都监听 agent_settled，换会话只许发生一次");
		assert.equal(host.calls.replacementMessages.length, 1, "新会话只该收到一条 kickoff");
		const kickoff = host.calls.replacementMessages[0];
		// pi-agent-handoff 0.11.0 起 kickoff 默认是**指针**（`kickoffMode:"pointer"`）：正文在落盘文件里。
		// seam 判据是「事实真的到了新会话手里」，所以两种形态都接受 —— 指针时必须能在被指向的文件里读到。
		const pointer = kickoff.match(/^  (\/.+)$/m)?.[1];
		const delivered = pointer && fs.existsSync(pointer) ? kickoff + readFileSync(pointer, "utf8") : kickoff;
		if (pointer) assert.ok(fs.existsSync(pointer), `指针必须指向真实文件：${pointer}`);
		assert.match(delivered, /SEAM-DONE-标记/, "新会话必须拿到 brief 的「已完成」内容（kickoff 或它指向的文件）");
		assert.match(delivered, /SEAM-TODO-标记/, "新会话必须拿到 brief 的待办指针（kickoff 或它指向的文件）");
		assert.match(kickoff, /后台计时器\/后台命令随本进程存活/, "kickoff 要带 LOOP_HINT 口径（盘上计时器存活）");

		await host.emit("session_shutdown", { reason: "quit" });
	} finally {
		restoreEnv(saved);
		rmSync(tmp, { recursive: true, force: true });
	}
});

/** 现装一份 pi-mailbox（MAILBOX 目录常量在 import 时求值）并指到临时根。 */
async function loadMailbox(root) {
	process.env.PI_MAILBOX_DIR = root;
	return import(`../index.ts?seam=${Date.now()}-${Math.random()}`);
}

function seed(inboxDir, name, payload) {
	mkdirSync(inboxDir, { recursive: true });
	writeFileSync(join(inboxDir, name), JSON.stringify({ ts: new Date().toISOString(), ...payload }));
}

const HANDOFF = { text: "【pi-auto 交接】本会话别再开新活，去写 brief", from: "pi-auto", kind: "handoff", deliverAs: "followUp" };
const TIMER = { text: "【pi-auto 计时器】到点", from: "pi-auto", kind: "timer" };

test("seam：换会话（reason=new）时 pi-auto 的 kind:handoff 件被扣下、kind:timer 保留；reason=resume 不扣", async () => {
	const saved = saveEnv(SEAM_ENV);
	const tmp = mkdtempSync(join(tmpdir(), "pi-mailbox-seam-drop-"));
	try {
		const { dropStaleHandoffs } = await loadMailbox(join(tmp, "mailbox"));
		const inboxDir = join(tmp, "mailbox", "inbox", String(process.pid));
		seed(inboxDir, "100-pi-auto-handoff.json", HANDOFF);
		seed(inboxDir, "200-pi-auto-timer.json", TIMER);

		assert.equal(dropStaleHandoffs(inboxDir, "new"), 1, "reason=new 只该扣下那一件 handoff");
		assert.deepEqual(readdirSync(inboxDir).sort(), ["100-pi-auto-handoff.json.stale", "200-pi-auto-timer.json"], "timer 件原样保留");
		const dropped = readFileSync(join(tmp, "mailbox", "logs", "dropped.log"), "utf8");
		assert.match(dropped, /stale-after-session-replacement/);
		assert.match(dropped, /100-pi-auto-handoff\.json/, "日志要指出是哪一件");
		assert.doesNotMatch(dropped, /200-pi-auto-timer/, "合法唤醒不得记成扣下");

		// resume 不是换会话：同一份 handoff 件不动。
		seed(inboxDir, "300-pi-auto-handoff.json", HANDOFF);
		assert.equal(dropStaleHandoffs(inboxDir, "resume"), 0, "reason=resume 不扣");
		assert.ok(fs.existsSync(join(inboxDir, "300-pi-auto-handoff.json")), "resume 后交接件仍是待投递的 .json");
	} finally {
		restoreEnv(saved);
		rmSync(tmp, { recursive: true, force: true });
	}
});
