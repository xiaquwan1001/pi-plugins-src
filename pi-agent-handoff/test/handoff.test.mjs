import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";

import { join } from "node:path";

import { BOOT_ENV, clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"Ship the release notes for pi-agent-handoff 0.1.0: read /home/me/pi-agent-handoff/CHANGELOG.md, " +
	"add the 0.1.0 section, then verify with `npm run validate` and report the exit code.";

async function setup({ config, bundle, ...options } = {}) {
	const agent = makeAgentDir();
	if (config) agent.writeConfig(config);
	if (bundle) agent.writeBundle("chunk-test.js", bundle);
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), options);
	return { agent, mod, host };
}

test("registers the tool, the command and the session hooks", async () => {
	const { agent, host } = await setup();
	try {
		assert.deepEqual(Object.keys(host.registrations.tools), ["session_handoff"]);
		assert.ok(host.registrations.commands["handoff-new"]);
		for (const event of ["agent_settled", "before_agent_start", "session_start"]) {
			assert.equal(host.registrations.events[event]?.length, 1, `${event} handler`);
		}
		const tool = host.registrations.tools.session_handoff;
		assert.ok(tool.promptSnippet && tool.promptGuidelines.length >= 2, "model-visible discovery fields");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- brief validation

test("rejects a brief that is too short", async () => {
	const { agent, host } = await setup();
	try {
		const result = await host.tool({ brief: "do the thing" });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /too short/);
		assert.equal(host.sent.length, 0);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("rejects a brief above 32 KiB and points at the file escape hatch", async () => {
	const { agent, host } = await setup();
	try {
		const result = await host.tool({ brief: "x".repeat(40 * 1024) });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /too large/);
		assert.match(result.content[0].text, /reference its path/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("refuses non-interactive modes (session replacement is TUI-only)", async () => {
	const { agent, host } = await setup({ mode: "rpc" });
	try {
		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /interactive session/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- happy path

test("records the brief, ends the run, and dispatches the command once settled", async () => {
	const { agent, host } = await setup({ sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
	try {
		const result = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		assert.equal(result.isError, undefined);
		assert.equal(result.terminate, true);

		const briefFile = result.details.briefFile;
		assert.ok(briefFile && existsSync(briefFile), "brief persisted for audit");
		const saved = readFileSync(briefFile, "utf8");
		assert.match(saved, /from-session: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/);
		assert.match(saved, /goal: ship 0\.1\.0/);
		assert.ok(saved.includes(BRIEF));

		// Nothing happens until the run settles; then the command is dispatched, not model input.
		assert.equal(host.calls.newSession.length, 0);
		await host.emit("agent_settled", {});
		assert.deepEqual(host.sent, [{ text: "/handoff-new", opts: { expandPromptTemplates: true } }]);
		assert.equal(host.calls.newSession.length, 0, "dispatching the command does not itself switch");

		// The command performs the swap and kicks the replacement session.
		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.equal(host.calls.newSession[0].parentSession, "/tmp/parent-session.jsonl");
		assert.equal(host.calls.newSession[0].duringAnswer, "take", "handoff always travels as take");
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_ANSWER, undefined, "one-shot answer restored");

		assert.equal(host.calls.sendUserMessage.length, 1);
		const kickoff = host.calls.sendUserMessage[0].text;
		assert.ok(kickoff.startsWith("# ship 0.1.0\n\n"), "goal becomes the kickoff title");
		assert.ok(kickoff.includes(BRIEF));
		assert.match(kickoff, /handoff from the previous session/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("one handoff per run; a new user turn re-arms the per-run budget (debounce still applies)", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		const second = await host.tool({ brief: BRIEF });
		assert.equal(second.isError, true);
		assert.match(second.content[0].text, /second one/);

		await host.emit("before_agent_start", {});
		const third = await host.tool({ brief: BRIEF });
		assert.equal(third.isError, true, "still inside the 15 s debounce window");
		assert.match(third.content[0].text, /since the last handoff/, "re-armed: the per-run limit is gone, the debounce is what remains");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("debounces handoffs that are closer than 15 s", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("before_agent_start", {});
		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /since the last handoff/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("command without a brief fails loudly and does not switch", async () => {
	const { agent, host } = await setup();
	try {
		await host.command("");
		assert.match(host.notes.at(-1).message, /No brief available/);
		assert.equal(host.calls.newSession.length, 0);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("the /handoff-new channel refuses a brief above 32 KiB and points at the file escape hatch", async () => {
	const { agent, host } = await setup();
	try {
		await host.command("x".repeat(40 * 1024));
		assert.equal(host.calls.newSession.length, 0, "no session swap");
		assert.equal(host.notes.at(-1).kind, "error");
		assert.match(host.notes.at(-1).message, /too large/);
		assert.match(host.notes.at(-1).message, /reference its path/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("the /handoff-new channel debounces: two dispatches 15 s apart are one handoff, not two swaps", async () => {
	const { agent, host } = await setup();
	const brief = "brief for a pi-auto style dispatch, long enough to pass the size checks";
	try {
		await host.command(brief);
		assert.equal(host.calls.newSession.length, 1, "the first dispatch swaps");
		assert.equal(host.calls.sendUserMessage.length, 1);

		// pi-auto dispatches its own /handoff-new (or a model types one) right after: a second swap would
		// replace the session the first dispatch just created.
		await host.command(brief);
		assert.equal(host.calls.newSession.length, 1, "the second dispatch must not swap again");
		assert.equal(host.notes.at(-1).kind, "error");
		assert.match(host.notes.at(-1).message, /since the last handoff/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a typed /handoff-new cannot swap while the tool's recorded attempt is pending (dual dispatch)", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		assert.equal(host.calls.newSession.length, 0);

		await host.command("a different brief typed by someone else, long enough to be accepted");
		assert.equal(host.calls.newSession.length, 0, "the tool's attempt stamped the debounce clock");
		assert.match(host.notes.at(-1).message, /since the last handoff/);

		// The dispatch of the recorded attempt itself is that same handoff, so it still goes through once.
		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.ok(host.calls.sendUserMessage[0].text.includes(BRIEF));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("command reports a cancelled switch (another extension vetoed it)", async () => {
	const { agent, host } = await setup({ cancelled: true });
	try {
		await host.command("a brief long enough to be accepted by the command path, no tool involved");
		assert.match(host.notes.at(-1).message, /cancelled/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a cancelled switch keeps the brief (goal included), so /handoff-new can replay it at once", async () => {
	const { agent, host } = await setup({ sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", cancelled: 1 });
	try {
		const first = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		assert.equal(first.isError, undefined);
		await host.emit("agent_settled", {});

		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.match(host.notes.at(-1).message, /cancelled/);
		assert.match(host.notes.at(-1).message, /retried/, "the message says the handoff is retryable");
		assert.equal(host.calls.sendUserMessage.length, 0, "a vetoed swap never kicks off the replacement session");

		// The restored snapshot keeps the brief and the goal, so a bare /handoff-new replays it.
		await host.command("");
		assert.equal(host.calls.newSession.length, 2);
		assert.equal(host.calls.sendUserMessage.length, 1, "the retry reaches the replacement session");
		const kickoff = host.calls.sendUserMessage[0].text;
		assert.ok(kickoff.startsWith("# ship 0.1.0\n\n"), "the restored snapshot keeps the goal too");
		assert.ok(kickoff.includes(BRIEF), "the restored snapshot keeps the brief");

		// The brief file written by the tool is untouched, so a later retry (or /handoff-new <brief>) can replay it.
		assert.ok(first.details.briefFile && existsSync(first.details.briefFile));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a cancelled switch also rolls the debounce clock back: the tool retry is accepted immediately", async () => {
	const { agent, host } = await setup({ cancelled: 1 });
	try {
		await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		await host.emit("agent_settled", {});
		await host.command("");
		assert.match(host.notes.at(-1).message, /cancelled/);

		// Recording the brief stamped the 15 s debounce clock; the veto must put it back, otherwise the
		// "so it can be retried" notification is wrong for the next 15 s (the run just stalls).
		const retry = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		assert.equal(
			retry.isError,
			undefined,
			`a cancelled attempt must restore the debounce clock, got: ${retry.content?.[0]?.text}`,
		);
		assert.equal(retry.terminate, true);

		await host.command("");
		assert.equal(host.calls.newSession.length, 2);
		assert.equal(host.calls.sendUserMessage.length, 1, "the immediate retry reaches the replacement session");
		assert.ok(host.calls.sendUserMessage[0].text.includes(BRIEF));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a failing swap keeps the brief too (the error is re-thrown, not swallowed)", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});

		const healthy = host.ctx.newSession;
		host.ctx.newSession = async () => {
			throw new Error("switch hook exploded");
		};
		await assert.rejects(host.command(""), /switch hook exploded/, "the failure still surfaces");
		assert.match(host.notes.at(-1).message, /retried/);

		host.ctx.newSession = healthy;
		const retry = await host.tool({ brief: BRIEF });
		assert.equal(retry.isError, undefined, "a failed attempt must not consume the budget or the debounce clock");
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 1, "the retry still carries the brief");
		assert.ok(host.calls.sendUserMessage[0].text.includes(BRIEF));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a completed swap does not roll the debounce clock back: a second handoff inside 15 s is still refused", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 1, "the swap succeeded");
		assert.match(host.notes.at(-1).message, /Handoff done/);

		// A new turn re-arms the per-run budget; the 15 s window must still be in the way, otherwise the
		// cancelled/retry rollback would have turned the debounce off.
		await host.emit("before_agent_start", {});
		const second = await host.tool({ brief: BRIEF });
		assert.equal(second.isError, true);
		assert.doesNotMatch(second.content[0].text, /already happened/);
		assert.match(second.content[0].text, /since the last handoff/, "a successful swap keeps the debounce window");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a completed handoff still consumes the budget: no brief left for a second command", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});
		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.equal(host.calls.sendUserMessage.length, 1);

		const second = await host.tool({ brief: BRIEF });
		assert.equal(second.isError, true);
		assert.match(second.content[0].text, /already happened/, "a swap that did happen keeps the one-per-run budget");

		await host.command("");
		assert.equal(host.calls.newSession.length, 1, "a successful swap does not leave a brief behind");
		assert.match(host.notes.at(-1).message, /No brief available/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- config surface

test("readConfig: defaults, overrides, and invalid values", async () => {
	const agent = makeAgentDir();
	try {
		const mod = await loadExtension(agent.dir);
		assert.deepEqual(mod.readConfig(), {
			switchPolicy: "ask",
			switchPromptTimeoutMs: 180_000,
			switchTimeoutAnswer: "take",
			minBriefChars: 40,
		});

		agent.writeConfig({ switchPolicy: "TAKE", switchPromptTimeoutMs: 0, switchTimeoutAnswer: "leave", minBriefChars: 12 });
		assert.deepEqual(mod.readConfig(), {
			switchPolicy: "take",
			switchPromptTimeoutMs: 0,
			switchTimeoutAnswer: "leave",
			minBriefChars: 12,
		});

		agent.writeConfig({ switchPolicy: "nonsense", switchPromptTimeoutMs: -5, switchTimeoutAnswer: "wait", minBriefChars: 0 });
		assert.deepEqual(mod.readConfig(), {
			switchPolicy: "ask",
			switchPromptTimeoutMs: 180_000,
			switchTimeoutAnswer: "take",
			minBriefChars: 40,
		});
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("applySwitchPolicy mirrors the config into PI_SUBAGENTS_SWITCH_* env", async () => {
	const agent = makeAgentDir();
	try {
		const mod = await loadExtension(agent.dir);

		mod.applySwitchPolicy({ switchPolicy: "ask", switchPromptTimeoutMs: 0, switchTimeoutAnswer: "take", minBriefChars: 40 });
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_POLICY, undefined);
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_PROMPT_TIMEOUT_MS, undefined);
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_TIMEOUT_ANSWER, "take");

		mod.applySwitchPolicy({ switchPolicy: "take", switchPromptTimeoutMs: 90_000, switchTimeoutAnswer: "leave", minBriefChars: 40 });
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_POLICY, "take");
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_PROMPT_TIMEOUT_MS, "90000");
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_TIMEOUT_ANSWER, "leave");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- pi-subagents bridge

test("subagentsPatchState distinguishes absent / unpatched / patched bundles", async () => {
	const agent = makeAgentDir();
	try {
		const mod = await loadExtension(agent.dir);
		assert.equal(mod.subagentsPatchState(), "absent");

		const bundleDir = agent.writeBundle("chunk-guard.js", "function createSessionSwitchGuard(deps) {}");
		assert.equal(mod.subagentsPatchState(), "unpatched");

		agent.writeBundle("chunk-guard.js", "/* pi-switch-policy patch */\nfunction createSessionSwitchGuard(deps) {}");
		assert.equal(mod.subagentsPatchState(bundleDir), "patched");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("session_start warns when the pi-subagents guard is unpatched, stays quiet otherwise", async () => {
	const { agent, host } = await setup({ bundle: "function createSessionSwitchGuard(deps) {}" });
	try {
		await host.emit("session_start", {}, host.newCtx());
		assert.equal(host.notes.at(-1).kind, "warning");
		assert.match(host.notes.at(-1).message, /unpatched/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}

	const patched = await setup({ bundle: "/* pi-switch-policy patch */\nfunction createSessionSwitchGuard(deps) {}" });
	try {
		const before = patched.host.notes.length;
		await patched.host.emit("session_start", {}, patched.host.newCtx());
		assert.equal(patched.host.notes.length, before, "no warning when patched");
	} finally {
		patched.agent.cleanup();
		clearSwitchEnv();
	}
});

test("subagent child processes never register the tool", async () => {
	const agent = makeAgentDir();
	const previous = process.env.PI_SUBAGENT_CHILD;
	process.env.PI_SUBAGENT_CHILD = "1";
	try {
		// `asChild` keeps the marker this test just set (the harness otherwise strips host markers).
		const mod = await loadExtension(agent.dir, { asChild: true });
		const host = createHost((pi) => mod.default(pi));
		assert.deepEqual(Object.keys(host.registrations.tools), []);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previous;
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- unattended (PI_AUTO_HANDOFF=auto)

test("handoffAutoReadiness: only a patched bundle may start an unattended handoff", async () => {
	const agent = makeAgentDir();
	try {
		const mod = await loadExtension(agent.dir);
		const patched = mod.handoffAutoReadiness("patched");
		assert.deepEqual(patched, { ok: true });
		for (const state of ["unpatched", "absent"]) {
			const blocked = mod.handoffAutoReadiness(state);
			assert.equal(blocked.ok, false, state);
			assert.match(blocked.reason, /pi-agent-handoff-patch/, `${state} must say what to run`);
		}
		assert.match(mod.handoffAutoReadiness("absent").reason, /install/i, "absent names the install step");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("auto mode: the tool refuses with the reason instead of starting a handoff that would hang", async () => {
	const { agent, host } = await setup({ bundle: "function createSessionSwitchGuard(deps) {}" });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		const blocked = await host.tool({ brief: BRIEF });
		assert.equal(blocked.isError, true);
		assert.match(blocked.content[0].text, /PI_AUTO_HANDOFF=auto/);
		assert.match(blocked.content[0].text, /unpatched/);
		assert.match(blocked.content[0].text, /remind/);
		assert.equal(host.sent.length, 0, "no kickoff message");
		assert.equal(host.calls.newSession.length, 0);

		// The blocked attempt must not consume the one-handoff-per-run budget.
		delete process.env.PI_AUTO_HANDOFF;
		const allowed = await host.tool({ brief: BRIEF });
		assert.equal(allowed.isError, undefined);
		assert.equal(allowed.terminate, true);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("auto mode: the /handoff-new command notifies the reason and never swaps the session", async () => {
	const { agent, host } = await setup({ bundle: "function createSessionSwitchGuard(deps) {}" });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		await host.command(BRIEF);
		assert.equal(host.calls.newSession.length, 0, "no session swap");
		assert.equal(host.notes.at(-1).kind, "error");
		assert.match(host.notes.at(-1).message, /PI_AUTO_HANDOFF=auto/);
		assert.match(host.notes.at(-1).message, /pi-agent-handoff-patch/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("auto mode is satisfied once the bundle is patched", async () => {
	const { agent, host } = await setup({ bundle: "/* pi-switch-policy patch */\nfunction createSessionSwitchGuard(deps) {}" });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.isError, undefined);
		assert.equal(result.terminate, true);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- unattended (boot-marked session)

const UNPATCHED = "function createSessionSwitchGuard(deps) {}";

test("isBootSession: any of the four pi-auto boot markers means nobody is at the TUI", async () => {
	const agent = makeAgentDir();
	try {
		const mod = await loadExtension(agent.dir);
		for (const name of BOOT_ENV) {
			assert.equal(mod.isBootSession({ [name]: "/run/1" }), true, name);
			assert.equal(mod.isBootSession({ [name]: "   " }), false, `${name} blank is not a marker`);
		}
		assert.equal(mod.isBootSession({}), false);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("boot session without PI_AUTO_HANDOFF: the tool refuses with the reason", async () => {
	const { agent, mod, host } = await setup({ bundle: UNPATCHED });
	process.env.PI_AUTO_SESSION_ID = "boot-session-1";
	try {
		assert.equal(process.env.PI_AUTO_HANDOFF, undefined, "the boot marker alone must be enough");
		assert.equal(mod.isBootSession(), true);
		const blocked = await host.tool({ brief: BRIEF });
		assert.equal(blocked.isError, true);
		assert.match(blocked.content[0].text, /boot session/);
		assert.match(blocked.content[0].text, /unpatched/);
		assert.equal(host.calls.newSession.length, 0);
		assert.equal(host.sent.length, 0, "no kickoff message");

		// The blocked attempt must not consume the one-handoff-per-run budget or the debounce clock.
		delete process.env.PI_AUTO_SESSION_ID;
		const allowed = await host.tool({ brief: BRIEF });
		assert.equal(allowed.isError, undefined);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("boot session without PI_AUTO_HANDOFF: /handoff-new notifies the reason and never swaps", async () => {
	const { agent, host } = await setup({ bundle: UNPATCHED });
	process.env.PI_RUN_DIR = "/tmp/pi-run/1";
	try {
		await host.command(BRIEF);
		assert.equal(host.calls.newSession.length, 0, "no session swap");
		assert.equal(host.notes.at(-1).kind, "error");
		assert.match(host.notes.at(-1).message, /boot session/);
		assert.match(host.notes.at(-1).message, /pi-agent-handoff-patch/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("boot session: the session_start warning uses the boot criterion too", async () => {
	const { agent, host } = await setup({ bundle: UNPATCHED });
	process.env.PI_GUARD_DIR = "/tmp/pi-guard/1";
	try {
		await host.emit("session_start", {}, host.newCtx());
		assert.equal(host.notes.at(-1).kind, "warning");
		assert.match(host.notes.at(-1).message, /boot session/);
		assert.match(host.notes.at(-1).message, /unpatched/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ------------------------------------------------- 跨会话去抖（last-handoff.json）

/**
 * 与 `setup()` 相同，但先预写「上一次交接真正开始的时刻」再加载扩展 —— 模拟「刚换完会话，
 * 扩展实例是新的一份」：模块级 `lastHandoffAt` 归零，只有磁盘上的 `last-handoff.json` 能拦住 ping-pong。
 * `prewrittenCwd` 是**记录里**的 cwd（哪个项目交接过）；`options.cwd` 是当前会话的 cwd。
 */
async function setupAfterHandoff(at, options = {}, prewrittenCwd) {
	const agent = makeAgentDir();
	const file = agent.writeLastHandoff(at, { cwd: prewrittenCwd });
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), options);
	return { agent, host, file };
}

test("跨换会话去抖：磁盘上刚写过 last-handoff.json ⇒ 新实例的 tool 与 command 都被拒", async () => {
	const { agent, host } = await setupAfterHandoff(Date.now());
	try {
		// 还没 session_start：这个实例的模块级时钟是 0，只有磁盘上的 last-handoff.json 能拦住它
		const viaTool = await host.tool({ brief: BRIEF });
		assert.equal(viaTool.isError, true, "刚换完会话，新实例的 tool 不许再交接");
		assert.match(viaTool.content[0].text, /since the last handoff/);
		assert.equal(host.sent.length, 0, "被拒的 tool 不派发 /handoff-new");

		// 换完会话的 session_start 也要把磁盘值读回成初值：命令通道靠它去抖
		await host.emit("session_start", {}, host.newCtx());
		await host.command("a brief typed into the command channel, long enough to pass the size checks");
		assert.equal(host.calls.newSession.length, 0, "命令通道同样不许换会话");
		assert.equal(host.notes.at(-1).kind, "error");
		assert.match(host.notes.at(-1).message, /since the last handoff/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("跨换会话去抖：磁盘上是 now-16s ⇒ 新实例的 tool 与 command 都放行（不等真时间）", async () => {
	const tool = await setupAfterHandoff(Date.now() - 16_000);
	try {
		// 同样先不经 session_start：磁盘上那条已出窗口 ⇒ 直接放行
		const result = await tool.host.tool({ brief: BRIEF });
		assert.equal(result.isError, undefined, `16 s 前那次交接已出窗口：${result.content?.[0]?.text}`);
		assert.equal(result.terminate, true);
		assert.equal(
			Date.parse(JSON.parse(readFileSync(tool.file, "utf8")).at) >= Date.now() - 1000,
			true,
			"这次尝试要把新的时刻写回磁盘",
		);
	} finally {
		tool.agent.cleanup();
		clearSwitchEnv();
	}

	const command = await setupAfterHandoff(Date.now() - 16_000);
	try {
		await command.host.emit("session_start", {}, command.host.newCtx());
		await command.host.command("a brief typed into the command channel, long enough to pass the size checks");
		assert.equal(command.host.calls.newSession.length, 1, "命令通道也要放行");
	} finally {
		command.agent.cleanup();
		clearSwitchEnv();
	}
});

test("交棒真的开始时落盘 last-handoff.json：{at,fromPid,sessionId,cwd}，at 可解析", async () => {
	const { agent, host } = await setup();
	const file = join(agent.dir, "state", "agent-handoff", "last-handoff.json");
	try {
		assert.equal(existsSync(file), false, "还没交接过 ⇒ 文件不存在");
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});
		await host.command("");
		assert.ok(existsSync(file), "一次成功交棒之后磁盘上必须有 last-handoff.json");
		const record = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(Number.isFinite(Date.parse(record.at)), true, `at 必须是可解析的 ISO 时刻：${record.at}`);
		assert.equal(record.fromPid, process.pid);
		assert.match(record.sessionId, /^01234567/, "记的是交棒方（旧会话）的 sessionId");
		assert.equal(record.cwd, "/tmp/work", "cwd 也要落盘：去抖只认同 cwd 的记录");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("last-handoff.json 记 cwd：另一个项目 now 交接过 ⇒ 本项目 tool 与 command 都放行", async () => {
	const tool = await setupAfterHandoff(Date.now(), { cwd: "/tmp/proj-B" }, "/tmp/proj-A");
	try {
		// 同样不经 session_start：内存时钟是 0，能拦住它的只有磁盘记录，而那条记录属于 /tmp/proj-A
		const result = await tool.host.tool({ brief: BRIEF });
		assert.equal(result.isError, undefined, `别的项目的记录不许挡本项目的首次交接：${result.content?.[0]?.text}`);
		assert.equal(result.terminate, true);
	} finally {
		tool.agent.cleanup();
		clearSwitchEnv();
	}

	const command = await setupAfterHandoff(Date.now(), { cwd: "/tmp/proj-B" }, "/tmp/proj-A");
	try {
		await command.host.emit("session_start", {}, command.host.newCtx());
		await command.host.command("a brief typed into the command channel, long enough to pass the size checks");
		assert.equal(command.host.calls.newSession.length, 1, "命令通道也要放行（跨项目的记录无约束）");
	} finally {
		command.agent.cleanup();
		clearSwitchEnv();
	}
});

test("last-handoff.json 记 cwd：同项目 now 交接过 ⇒ 照样被 15 s 去抖挡住", async () => {
	const { agent, host } = await setupAfterHandoff(Date.now(), { cwd: "/tmp/proj-A" }, "/tmp/proj-A");
	try {
		const viaTool = await host.tool({ brief: BRIEF });
		assert.equal(viaTool.isError, true, "同 cwd 的记录就是本项目的去抖基线，仍要拒");
		assert.match(viaTool.content[0].text, /since the last handoff/);
		assert.equal(host.sent.length, 0, "被拒的 tool 不派发 /handoff-new");

		await host.emit("session_start", {}, host.newCtx());
		await host.command("a brief typed into the command channel, long enough to pass the size checks");
		assert.equal(host.calls.newSession.length, 0, "命令通道同样不许换会话");
		assert.match(host.notes.at(-1).message, /since the last handoff/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("last-handoff.json 记 cwd：同项目 now-16s ⇒ 已出窗口，tool 与 command 都放行", async () => {
	const tool = await setupAfterHandoff(Date.now() - 16_000, { cwd: "/tmp/proj-A" }, "/tmp/proj-A");
	try {
		const result = await tool.host.tool({ brief: BRIEF });
		assert.equal(result.isError, undefined, `16 s 前那次交接已出窗口：${result.content?.[0]?.text}`);
		assert.equal(result.terminate, true);
	} finally {
		tool.agent.cleanup();
		clearSwitchEnv();
	}

	const command = await setupAfterHandoff(Date.now() - 16_000, { cwd: "/tmp/proj-A" }, "/tmp/proj-A");
	try {
		await command.host.emit("session_start", {}, command.host.newCtx());
		await command.host.command("a brief typed into the command channel, long enough to pass the size checks");
		assert.equal(command.host.calls.newSession.length, 1, "命令通道也要放行");
	} finally {
		command.agent.cleanup();
		clearSwitchEnv();
	}
});
