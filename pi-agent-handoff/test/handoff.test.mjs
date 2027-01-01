import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { join } from "node:path";

import { auditPath } from "../src/audit-log.ts";
import { isBootSession, readConfig as readConfigFile } from "../src/config.ts";
import { BOOT_ENV, clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";
import { closingSection, taskboardBriefFacts, unclosedItems } from "../src/brief-compose.ts";

const BRIEF =
	"Ship the release notes for pi-agent-handoff 0.1.0: read /home/me/pi-agent-handoff/CHANGELOG.md, " +
	"add the 0.1.0 section, then verify with `npm run validate` and report the exit code.";

async function setup({ config, subagents, ...options } = {}) {
	const agent = makeAgentDir();
	if (config) agent.writeConfig(config);
	if (subagents) agent.writeSubagentsPackage(subagents);
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), options);
	return { agent, mod, host };
}

test("registers the tool, the command and the session hooks", async () => {
	const { agent, host, mod } = await setup();
	try {
		// 阴性控制：发布入口只留插件 default；下面这些名字已收进 src/ 内部模块（用例直接 import）。
		for (const name of ["readConfig", "saveBrief", "isBootSession", "notifySwitchBridge", "buildKickoff", "switchBridgeHint"]) {
			assert.equal(name in mod, false, `发布入口不得再暴露 ${name}（改 import 内部模块）`);
		}
		assert.equal(typeof readConfigFile, "function", "内部模块 src/config.ts 仍可 import readConfig");
		assert.equal(typeof isBootSession, "function", "内部模块 src/config.ts 仍可 import isBootSession");
		assert.deepEqual(Object.keys(host.registrations.tools).sort(), ["handoff_read", "session_handoff"]);
		assert.equal(host.registrations.tools.handoff_read.defaultActive, false);
		assert.ok(host.registrations.commands["handoff-new"]);
		for (const event of ["agent_settled", "before_agent_start", "session_start"]) {
			assert.equal(host.registrations.events[event]?.length, 1, `${event} handler`);
		}
		const tool = host.registrations.tools.session_handoff;
		assert.equal(tool.promptSnippet, undefined, "no pre-injected promptSnippet");
		const humanDesc = tool.parameters.properties.human.description;
		assert.match(humanDesc, /已实证/);
		assert.match(humanDesc, /禁写推测/);
		assert.match(humanDesc, /待核实/);
		assert.equal(tool.promptGuidelines, undefined, "no pre-injected promptGuidelines");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("an explicit TUI model is activated by the replacement before its first prompt", async () => {
	const initialModel = { provider: "default", id: "default" };
	const target = { provider: "proxy", id: "org/target" };
	const { agent, host } = await setup({ staleCtx: true, initialModel, availableModels: [initialModel, target], cancelled: 1 });
	try {
		const result = await host.tool({ brief: BRIEF, model: " proxy/org/target " });
		assert.equal(result.terminate, true);
		assert.equal(result.details.model, "proxy/org/target");
		assert.deepEqual(host.selectedModels, [], "the source session must not change");
		await host.emit("agent_settled");
		assert.equal(host.sent[0].text, "/handoff-new");
		await host.command("");
		assert.deepEqual(host.selectedModels, [], "a veto must not switch the source model");
		await host.command("");
		assert.deepEqual(host.selectedModels, [target], "retry keeps the requested model");
		assert.equal(host.calls.sendUserMessage.length, 1);
		assert.equal(host.calls.sendUserMessage[0].model, target);
	} finally {
		agent.cleanup();
	}
});

test("empty or whitespace model is omission, with no explicit TUI selection or phantom receipt", async t => {
	for (const model of ["", " \t\n"]) {
		const { agent, host } = await setup();
		t.after(agent.cleanup);
		const r = await host.tool({ brief: BRIEF, model, done: "", todo: "", human: "", acceptance: "", goal: "" });
		assert.equal(r.terminate, true);
		assert.ok(!("model" in r.details));
		assert.deepEqual(readAudit(agent).map(e => [e.event, e.model]), [["dispatch", undefined]]);
		await host.command("");
		assert.deepEqual(host.selectedModels, []);
		assert.equal(host.calls.sendUserMessage.length, 1);
	}
});

test("malformed model: one short correction retains the brief and metadata", async () => {
	const current = { provider: "fixture", id: "org/current" };
	const { agent, host } = await setup({ initialModel: current, availableModels: [current] });
	try {
		const params = { brief: BRIEF, goal: "ship", human: "approval required", acceptance: "npm test succeeds" };
		const refused = await host.tool({ ...params, model: "model-only" });
		assert.equal(refused.isError, true);
		assert.notEqual(refused.terminate, true);
		assert.equal(refused.details.reason, "invalid-model");
		assert.equal(refused.details.retryAfterCorrection, "model");
		assert.match(refused.content[0].text, /invalid-model.*未派发/s);
		assert.match(refused.content[0].text, /@retry.*fixture\/org\/current/);
		assert.match(refused.content[0].text, /单独再次调用 session_handoff/);
		assert.ok(!refused.content[0].text.includes(BRIEF));
		assert.equal(host.sent.length, 0);
		const corrected = await host.tool({ brief: "@retry", model: "fixture/org/current", acceptance: "", goal: "", human: "", done: "", todo: "" });
		assert.equal(corrected.terminate, true);
		const saved = readFileSync(corrected.details.briefFile, "utf8");
		for (const v of Object.values(params)) assert.ok(saved.includes(v));
		assert.ok(!saved.includes("@retry"));
		await host.emit("agent_settled");
		assert.equal(host.sent.length, 1);
		assert.deepEqual(readAudit(agent).map(e => e.event), ["refuse", "dispatch"]);
	} finally {
		agent.cleanup();
	}
});

test("only the first refusal in a run can invite a correction; an actual retry stays possible", async () => {
	const { agent, host } = await setup();
	try {
		const bad = { brief: BRIEF, model: "model-only" };
		const first = await host.tool(bad);
		assert.equal(first.details.retryAfterCorrection, "model");
		const again = await host.tool(bad);
		assert.equal(again.isError, true);
		assert.equal(again.details.retryAfterCorrection, undefined);
		assert.doesNotMatch(again.content[0].text, /单独再次调用/);
		await host.emit("before_agent_start");
		assert.equal((await host.tool({ brief: "short" })).details.retryAfterCorrection, "brief");
		assert.equal((await host.tool({ brief: BRIEF })).terminate, true);
	} finally {
		agent.cleanup();
	}
});

test("@retry never uses a stale or ambiguous correction, and is single use", async t => {
	for (const changed of ["new-run", "settled", "wrong-session", "wrong-cwd", "wrong-branch", "mixed", "changed-input", "blank", "no-refusal"]) {
		const { agent, host } = await setup({ availableModels: [{ provider: "fixture", id: "current" }] });
		t.after(agent.cleanup);
		if (changed !== "no-refusal") await host.tool({ brief: BRIEF, model: "bad" });
		const retry = { brief: "@retry", model: "fixture/current" };
		if (changed === "new-run") await host.emit("before_agent_start");
		if (changed === "settled") await host.emit("agent_settled");
		if (changed === "wrong-session") host.ctx.sessionManager.getSessionId = () => "other";
		if (changed === "wrong-cwd") host.ctx.cwd += "-elsewhere";
		if (changed === "wrong-branch") host.ctx.sessionManager.getBranch = () => [];
		if (changed === "mixed") retry.goal = "another task";
		if (changed === "changed-input") host.branch.push({ type: "message", message: { role: "user", content: "stop" } });
		if (changed === "blank") retry.model = "";
		assert.equal((await host.tool(retry)).details.reason, "invalid-correction", changed);
		assert.equal((await host.tool({ brief: "@retry", model: "fixture/current" })).details.reason, "invalid-correction");
		assert.equal(readAudit(agent).some(e => e.event === "dispatch"), false);
	}
});

test("malformed and unavailable TUI models are rejected without consuming the handoff", async () => {
	const { agent, host } = await setup();
	try {
		for (const model of ["model-only", "proxy/unknown"]) {
			const result = await host.tool({ brief: BRIEF, model });
			assert.equal(result.isError, true, model);
			assert.match(result.content[0].text, /provider\/model|not available/);
		}
		assert.equal(host.sent.length, 0);
		assert.equal((await host.tool({ brief: BRIEF })).terminate, true, "omit model to retry immediately");
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 1);
		assert.deepEqual(host.selectedModels, []);
	} finally {
		agent.cleanup();
	}
});

test("a failed model activation leaves the kickoff in the new editor and never sends it", async () => {
	const { agent, host } = await setup({ availableModels: [{ provider: "proxy", id: "target" }], refuseModel: true });
	try {
		assert.equal((await host.tool({ brief: BRIEF, model: "proxy/target" })).terminate, true);
		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.equal(host.calls.sendUserMessage.length, 0);
		assert.match(host.editorTexts[0], /【交接进度文件】/);
		assert.ok(host.notes.some((note) => note.kind === "error" && note.message.includes("did not activate")));
		assert.match(readFileSync(auditPath(join(agent.dir, "state", "agent-handoff")), "utf8"), /"reason":"model-not-applied"/);
	} finally {
		agent.cleanup();
	}
});

// ---------------------------------------------------------------- brief validation

test("rejects a brief that is too short", async () => {
	const { agent, host } = await setup();
	try {
		const result = await host.tool({ brief: "do the thing" });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /too short/);
		assert.equal(result.details.retryAfterCorrection, "brief");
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
		assert.equal(result.details.retryAfterCorrection, "brief");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("refuses non-interactive modes (session replacement is TUI-only)", async () => {
	// 2026-12-10：hub（pi --mode rpc）会话里这条拒收是唯一失败原因，但以前它既不留审计、也不保 brief：
	// 事后只能看到 `/handoff-new` 的 not-tui，模型写的那份 brief 直接丢了。现在必须两样都留。
	const { agent, host } = await setup({ mode: "rpc" });
	const read = () => {
		const file = auditPath(join(agent.dir, "state", "agent-handoff"));
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	};
	try {
		const result = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /interactive session/);
		assert.equal(result.details.reason, "not-tui");
		assert.equal(result.details.retryAfterCorrection, undefined);
		assert.match(result.content[0].text, /mode=rpc/, "说清是哪种模式挡下的");
		assert.match(result.content[0].text, /archived at/, "给出 brief 的归档路径");
		assert.match(result.content[0].text, /auto_switch/, "给出非 TUI 会话的收口路径");
		const briefs = readdirSync(join(agent.dir, "state", "agent-handoff", "briefs"));
		assert.equal(briefs.length, 1, "拒收也要保住 brief");
		assert.ok(readFileSync(join(agent.dir, "state", "agent-handoff", "briefs", briefs[0]), "utf8").includes(BRIEF));
		const events = read();
		assert.equal(events.length, 1);
		assert.equal(events[0].event, "refuse");
		assert.equal(events[0].reason, "not-tui");
		assert.equal(events[0].via, "tool");
		const archived = readFileSync(join(agent.dir, "state", "agent-handoff", "briefs", briefs[0]), "utf8");
		assert.ok(events[0].briefBytes >= Buffer.byteLength(BRIEF, "utf8"), "brief 里含原文 + 来源指针");
		assert.equal(archived.includes("未收尾项"), false, "不再自动附带未收尾项/任务板快照");
		assert.match(archived, /## 上一个会话\n- jsonl: /, "保留上一个会话 jsonl 来源");
		assert.equal(archived.includes("## 任务板快照"), false);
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
		assert.deepEqual(host.sent, [{ text: "/handoff-new", opts: { deliverAs: "followUp", expandPromptTemplates: true } }]);
		assert.equal(host.calls.newSession.length, 0, "dispatching the command does not itself switch");

		// The command performs the swap and kicks the replacement session.
		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.equal(host.calls.newSession[0].parentSession, "/tmp/parent-session.jsonl");
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_ANSWER, undefined, "no switch env is written any more");

		assert.equal(host.calls.sendUserMessage.length, 1);
		const kickoff = host.calls.sendUserMessage[0].text;
		assert.ok(kickoff.startsWith("【pi:handoff:kickoff】 # ship 0.1.0\n\n"), "kickoff 带来源标签 + goal 标题");
		// 默认 `kickoffMode:"pointer"`：新会话拿到的是落盘文件的路径，不是 brief 正文（正文会压住它自己的规划）。
		assert.ok(kickoff.includes(briefFile), "指针指向落盘的 brief");
		assert.equal(kickoff.includes(BRIEF), false, "brief 正文不再一次性注入 kickoff");
		assert.equal(kickoff.includes("这是资料"), false, "指针 kickoff 不再附带冗长说教");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("same settle cycle already claimed（比如 /reload-later 先拿到仲裁）⇒ 不派发、pending 不丢，下一个周期重派", async () => {
	const { agent, host } = await setup();
	try {
		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.terminate, true);
		const { claimSettleDispatch } = await import("pi-plugin-kit");
		// 宿主对同一次 settle 的所有 handler 传的是同一个 event 引用
		const cycle = {};
		assert.equal(claimSettleDispatch(cycle, "reload-queue").ok, true, "模拟 reload-queue 抢先");
		await host.emit("agent_settled", cycle);
		assert.deepEqual(host.sent, [], "拿不到仲裁就不许派发（两个命令撞一条 deferred 队列）");
		// 下一个 settle 周期（新 event 对象）：pending 还在盘上 ⇒ 照常派发
		await host.emit("agent_settled", {});
		assert.deepEqual(host.sent, [{ text: "/handoff-new", opts: { deliverAs: "followUp", expandPromptTemplates: true } }]);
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
		assert.equal(second.details.retryAfterCorrection, undefined);
		assert.match(second.content[0].text, /不要重复提交/);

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

test("both channels share one length check: /handoff-new refuses exactly the brief the tool refuses", async () => {
	const { agent, host } = await setup();
	try {
		const fromTool = await host.tool({ brief: "fix it" });
		assert.equal(fromTool.isError, true);

		await host.command("fix it");
		assert.equal(host.calls.newSession.length, 0, "a one-line non-brief must not swap the session");
		assert.equal(host.notes.at(-1).kind, "error", "the command channel refuses out loud, never silently");
		assert.equal(fromTool.content[0].text.split("\n")[0], `交接失败 [brief-too-short]：${host.notes.at(-1).message}`, "same validation message before the tool-specific recovery steps");
		assert.match(host.notes.at(-1).message, /40 chars/);

		const audit = readFileSync(join(agent.dir, "state", "agent-handoff", "audit.log"), "utf8");
		assert.match(audit, /"reason":"brief-too-short"/, "the refusal is on disk, not only in a scrolled-away notify");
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
		const recorded = await host.tool({ brief: BRIEF });
		assert.equal(host.calls.newSession.length, 0);

		await host.command("a different brief typed by someone else, long enough to be accepted");
		assert.equal(host.calls.newSession.length, 0, "the tool's attempt stamped the debounce clock");
		assert.match(host.notes.at(-1).message, /since the last handoff/);

		// The dispatch of the recorded attempt itself is that same handoff, so it still goes through once.
		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.ok(host.calls.sendUserMessage[0].text.includes(recorded.details.briefFile), "指针指向 tool 落盘的 brief");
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
		assert.ok(kickoff.startsWith("【pi:handoff:kickoff】 # ship 0.1.0\n\n"), "the restored snapshot keeps the goal too");
		assert.ok(kickoff.includes(first.details.briefFile), "the restored snapshot keeps the pointer to the brief");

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
		assert.ok(host.calls.sendUserMessage[0].text.includes(retry.details.briefFile));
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
		assert.equal(host.calls.sendUserMessage.length, 1, "the retry still points at the brief");
		assert.ok(host.calls.sendUserMessage[0].text.includes(retry.details.briefFile));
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
		assert.equal("readConfig" in mod, false, "readConfig 不再从入口导出");
		const configFile = join(agent.dir, "agent-handoff.json");
		assert.deepEqual(readConfigFile(configFile), {
			switchPolicy: "ask",
			switchPromptTimeoutMs: 180_000,
			switchTimeoutAnswer: "take",
			minBriefChars: 40,
			kickoffMode: "pointer",
			closingGate: "warn",
		});

		agent.writeConfig({
			switchPolicy: "TAKE",
			switchPromptTimeoutMs: 0,
			switchTimeoutAnswer: "leave",
			minBriefChars: 12,
			kickoffMode: "FULL",
		});
		assert.deepEqual(readConfigFile(configFile), {
			switchPolicy: "take",
			switchPromptTimeoutMs: 0,
			switchTimeoutAnswer: "leave",
			minBriefChars: 12,
			kickoffMode: "full",
			closingGate: "warn",
		});

		agent.writeConfig({
			switchPolicy: "nonsense",
			switchPromptTimeoutMs: -5,
			switchTimeoutAnswer: "wait",
			minBriefChars: 0,
			kickoffMode: "chatty",
		});
		assert.deepEqual(readConfigFile(configFile), {
			switchPolicy: "ask",
			switchPromptTimeoutMs: 180_000,
			switchTimeoutAnswer: "take",
			minBriefChars: 40,
			kickoffMode: "pointer",
			closingGate: "warn",
		});
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- pi-subagents bridge (read-only)

test("a handoff writes no pi-subagents switch env and never touches the installed package", async () => {
	const { agent, host } = await setup({ subagents: { version: "0.90.0", sessionSwitch: false } });
	const packageRoot = join(agent.dir, "npm", "node_modules", "pi-subagents");
	const configSource = join(packageRoot, "src", "extension", "config.ts");
	const before = readFileSync(configSource, "utf8");
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});
		await host.command("");
		assert.equal(host.calls.newSession.length, 1, "the swap itself still happens");

		for (const name of [
			"PI_SUBAGENTS_SWITCH_ANSWER",
			"PI_SUBAGENTS_SWITCH_POLICY",
			"PI_SUBAGENTS_SWITCH_PROMPT_TIMEOUT_MS",
			"PI_SUBAGENTS_SWITCH_TIMEOUT_ANSWER",
		]) {
			assert.equal(process.env[name], undefined, `${name} must never be written`);
		}
		assert.equal(readFileSync(configSource, "utf8"), before, "the installed config source is read-only for us");
		assert.equal(existsSync(join(packageRoot, "bundle")), false, "no bundle is generated or patched");
		assert.equal(existsSync(join(agent.dir, "extensions", "subagent", "config.json")), false, "pi-subagents' config is not created");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("session_start recommends the npm release when the loaded install predates #3383", async () => {
	const { agent, host } = await setup({ subagents: { version: "0.90.0", sessionSwitch: false } });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		await host.emit("session_start", {}, host.newCtx());
		const note = host.notes.at(-1);
		assert.equal(note.kind, "warning");
		assert.match(note.message, /0\.90\.0/, "names the installed version");
		assert.match(note.message, /#3383/, "points at the upstream PR");
		assert.match(note.message, /0\.91\.0/, "names the first npm version with the fix");
		assert.match(note.message, /Replace .*settings\.json.*packages.*npm:pi-subagents@latest/, "replace rather than double-load");
		assert.match(note.message, /sessionSwitch\.promptTimeoutMs.*restart Pi/);
		assert.doesNotMatch(note.message, /pin a checkout|npm install --omit=dev/);
		assert.doesNotMatch(note.message, /\/home\/|~\/work\//, "no local checkout path in the user-facing hint");
		assert.match(note.message, /does not patch/, "the probe is read-only");
		assert.doesNotMatch(note.message, /not released yet/, "no stale 'wait for the release' advice");

		const log = readFileSync(join(agent.dir, "state", "agent-handoff", "pi-subagents-bridge.log"), "utf8");
		assert.match(log, /#3383/, "the same hint is appended to the log");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("session_start gives a copy-pasteable sessionSwitch snippet when the install supports it but still asks", async () => {
	const { agent, host } = await setup({
		config: { switchPolicy: "leave", switchPromptTimeoutMs: 60_000, switchTimeoutAnswer: "stay" },
		subagents: { version: "0.91.0", sessionSwitch: true },
	});
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		await host.emit("session_start", {}, host.newCtx());
		const note = host.notes.at(-1);
		assert.equal(note.kind, "warning");
		assert.match(note.message, /0\.91\.0/);
		assert.match(note.message, /extensions\/subagent\/config\.json/, "names pi-subagents' own config path");
		assert.match(note.message, /`policy` .* rejected/, "warns that the policy key breaks the whole config");

		const snippet = note.message.slice(note.message.indexOf("{"), note.message.lastIndexOf("}") + 1);
		assert.deepEqual(JSON.parse(snippet), {
			sessionSwitch: { promptTimeoutMs: 60_000, timeoutAnswer: "stay" },
		}, "only the two keys 7db673d4 validates");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("session_start stays quiet when pi-subagents already answers the switch itself", async () => {
	const { agent, host } = await setup({ subagents: { version: "0.91.0", sessionSwitch: true } });
	agent.writeSubagentsConfig({ sessionSwitch: { promptTimeoutMs: 180_000, timeoutAnswer: "take" } });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		await host.emit("session_start", {}, host.newCtx());
		assert.deepEqual(host.notes, [], "nothing to say: the deadline answers take");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a configured `policy` the loaded install rejects still counts as needs-config", async () => {
	// Regression: `policy` was in #3383's first revision only. Upstream validates the section key by key, so
	// this config is refused whole (its fail-closed keys make pi-subagents throw instead of falling back) and
	// the select waits again — treating `policy` as an answer would silence the one hint that says so.
	const { agent, host } = await setup({ subagents: { version: "0.91.0", sessionSwitch: true } });
	agent.writeSubagentsConfig({ sessionSwitch: { policy: "take" } });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		await host.emit("session_start", {}, host.newCtx());
		const note = host.notes.at(-1);
		assert.equal(note.kind, "warning", "configured but ineffective must not be silent");
		assert.match(note.message, /`policy` .* rejected/, "says why the key does nothing");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("session_start stays quiet when pi-subagents answers through promptTimeoutMs alone", async () => {
	// Upstream #3383 shipped `promptTimeoutMs` + `timeoutAnswer`; the `policy` key from the PR draft never landed.
	// A configured deadline is an answer, so the hint must not fire on every start of an unattended session.
	const { agent, host } = await setup({ subagents: { version: "0.91.0", sessionSwitch: true } });
	agent.writeSubagentsConfig({ sessionSwitch: { promptTimeoutMs: 5000, timeoutAnswer: "take" } });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		await host.emit("session_start", {}, host.newCtx());
		assert.deepEqual(host.notes, [], "a bounded select that answers take is configured");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("an ordinary attended session with no handoff behind it gets no bridge hint", async () => {
	const { agent, host } = await setup({ subagents: { version: "0.90.0", sessionSwitch: false } });
	try {
		await host.emit("session_start", {}, host.newCtx());
		assert.deepEqual(host.notes, [], "a human is at the TUI and no handoff happened here");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a session created by a handoff still gets the hint with a human present", async () => {
	const { agent, host } = await setup({ subagents: { version: "0.90.0", sessionSwitch: false } });
	try {
		// last-handoff.json for the host's cwd ⇒ this project handed off (e.g. the replacement session).
		agent.writeLastHandoff(Date.now(), { cwd: "/tmp/work" });
		await host.emit("session_start", {}, host.newCtx());
		assert.equal(host.notes.at(-1)?.kind, "warning");
		assert.match(host.notes.at(-1).message, /unattended handoff .* waits until someone answers/i);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("the bridge hint is shown once per process and logged once", async () => {
	const { agent, host } = await setup({ subagents: { version: "0.90.0", sessionSwitch: false } });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		await host.emit("session_start", {}, host.newCtx());
		await host.emit("session_start", {}, host.newCtx());
		assert.equal(host.notes.length, 1, "one notification per process");
		const log = readFileSync(join(agent.dir, "state", "agent-handoff", "pi-subagents-bridge.log"), "utf8");
		assert.equal(log.trim().split("\n").length, 1, "one log line");
	} finally {
		agent.cleanup();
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

test("a subagent parent session / async runner marker also suppresses registration (env list = pi-auto)", async () => {
	const agent = makeAgentDir();
	// 名单与 `pi-auto/src/kit/paths.ts:inChildProcess` 一致：补齐这两项后，async runner 与子 agent
	// 里不再出现「让父会话换手」这种做不到的工具/命令。
	const markers = { PI_SUBAGENT_PARENT_SESSION: "parent-session-id", PI_ASYNC_NATIVE_RUNNER: "1" };
	try {
		for (const [name, value] of Object.entries(markers)) {
			process.env[name] = value;
			try {
				const mod = await loadExtension(agent.dir, { asChild: true });
				const host = createHost((pi) => mod.default(pi));
				assert.deepEqual(Object.keys(host.registrations.tools), [], `${name} must not register the tool`);
				assert.equal(host.registrations.commands["handoff-new"], undefined, `${name} must not register /handoff-new`);
			} finally {
				delete process.env[name];
			}
		}

		// 阴性对照：没有这些标记时照常注册，否则上面的空注册表可能只是「什么都没装上」。
		const mod = await loadExtension(agent.dir);
		const host = createHost((pi) => mod.default(pi));
		assert.ok(host.registrations.tools.session_handoff, "a plain session still gets the tool");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- unattended (PI_AUTO_HANDOFF=auto)

test("auto mode is no longer blocked: an unsupported install only gets a hint, the handoff proceeds", async () => {
	const { agent, host } = await setup({ subagents: { version: "0.90.0", sessionSwitch: false } });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.isError, undefined, "no hard precondition on a file we do not own");
		assert.equal(result.terminate, true);

		await host.emit("session_start", {}, host.newCtx());
		assert.equal(host.notes.at(-1)?.kind, "warning", "the warning replaces the old block");
		assert.match(host.notes.at(-1).message, /unattended handoff .* waits until someone answers/i);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("auto mode: /handoff-new swaps even when the install cannot answer its own select", async () => {
	const { agent, host } = await setup({ subagents: { version: "0.90.0", sessionSwitch: false } });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		await host.command(BRIEF);
		assert.equal(host.calls.newSession.length, 1, "the swap is attempted (advice, not a gate)");
		assert.equal(host.calls.sendUserMessage.length, 1);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- unattended (boot-marked session)

test("isBootSession: 全部 boot 标记都算无人值守（开关位只认 1，其余非空即真）", async () => {
	const agent = makeAgentDir();
	try {
		const mod = await loadExtension(agent.dir);
		assert.equal("isBootSession" in mod, false, "isBootSession 不再从入口导出");
		const switches = new Set(["PI_BOOT", "PI_HUB_BOOT"]);
		for (const name of BOOT_ENV) {
			const marker = switches.has(name) ? "1" : "/run/1";
			assert.equal(isBootSession({ [name]: marker }), true, name);
			assert.equal(isBootSession({ [name]: "   " }), false, `${name} blank is not a marker`);
		}
		// 开关位：`0` / 任意其它值都不是标记（历史 id/路径名不看取值）
		for (const name of switches) {
			assert.equal(isBootSession({ [name]: "0" }), false);
			assert.equal(isBootSession({ [name]: "yes" }), false);
		}
		assert.equal(isBootSession({}), false);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("boot session without PI_AUTO_HANDOFF: the tool swaps, and the hint still fires at session start", async () => {
	const { agent, mod, host } = await setup({ subagents: { version: "0.90.0", sessionSwitch: false } });
	process.env.PI_AUTO_SESSION_ID = "boot-session-1";
	try {
		assert.equal(process.env.PI_AUTO_HANDOFF, undefined, "the boot marker alone must be enough");
		assert.equal(isBootSession(), true);
		await host.emit("session_start", {}, host.newCtx());
		assert.equal(host.notes.at(-1)?.kind, "warning");
		assert.match(host.notes.at(-1).message, /unattended handoff .* waits until someone answers/i);

		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.isError, undefined);
		assert.equal(result.terminate, true);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("boot session without PI_AUTO_HANDOFF: /handoff-new swaps and kicks the replacement session", async () => {
	const { agent, host } = await setup({ subagents: { version: "0.90.0", sessionSwitch: false } });
	process.env.PI_RUN_DIR = "/tmp/pi-run/1";
	try {
		await host.command(BRIEF);
		assert.equal(host.calls.newSession.length, 1, "no patch precondition any more");
		assert.equal(host.calls.sendUserMessage.length, 1);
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
 * `recordFromSessionId` 是**记录里**的 fromSessionId（默认另一个会话）：与当前会话相同 ⇒「同一会话已交接过」。
 */
async function setupAfterHandoff(at, options = {}, prewrittenCwd, recordFromSessionId = "previous-session") {
	const agent = makeAgentDir();
	const file = agent.writeLastHandoff(at, { cwd: prewrittenCwd, fromSessionId: recordFromSessionId });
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

test("交棒真的开始时落盘 last-handoff.json：{at,fromPid,fromSessionId,cwd}，at 可解析", async () => {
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
		assert.match(record.fromSessionId, /^01234567/, "记的是交棒方（旧会话）的 fromSessionId");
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
// --------------------------------- 同一会话已交接过（HANDOFF_SAME_SESSION_WINDOW_MS，默认 30 分钟）
/**
 * 15 s 去抖之外的第二道闸：磁盘上的 `last-handoff.json` 若是**本会话**写的、且还在窗口内，
 * 再派一次只会把刚建好的会话再换掉一次。换了会话（新 sessionId）不受影响 —— 那正是交接要做的事。
 */
const CURRENT_SESSION_ID = "01234567-89ab-cdef-0123-456789abcdef"; // harness 的默认会话
const SAME_SESSION_HINT = /本会话已经交接过（sessionId 相同），换会话不解决任何问题/;
const COMMAND_BRIEF = "a brief typed into the command channel, long enough to pass the size checks";

test("同一会话 now 交接过 ⇒ tool 与 command 都拒，一次会话都不换", async () => {
	const tool = await setupAfterHandoff(Date.now(), {}, undefined, CURRENT_SESSION_ID);
	try {
		const viaTool = await tool.host.tool({ brief: BRIEF });
		assert.equal(viaTool.isError, true, "刚交接过（15 s 内）不许再交接");
		assert.equal(tool.host.sent.length, 0, "被拒的 tool 不派发 /handoff-new");
	} finally {
		tool.agent.cleanup();
		clearSwitchEnv();
	}

	const command = await setupAfterHandoff(Date.now(), {}, undefined, CURRENT_SESSION_ID);
	try {
		await command.host.emit("session_start", {}, command.host.newCtx());
		await command.host.command(COMMAND_BRIEF);
		assert.equal(command.host.calls.newSession.length, 0, "命令通道同样不许换会话");
		assert.equal(command.host.notes.at(-1).kind, "error");
	} finally {
		command.agent.cleanup();
		clearSwitchEnv();
	}
});

test("同一会话 now-60s（过了 15 s 去抖、还在 30 分钟窗内）⇒ tool 与 command 都拒，理由指向「同一会话」", async () => {
	const at = Date.now() - 60_000;
	const tool = await setupAfterHandoff(at, {}, undefined, CURRENT_SESSION_ID);
	try {
		const viaTool = await tool.host.tool({ brief: BRIEF });
		assert.equal(viaTool.isError, true, "同一会话再交一次不解决任何问题");
		assert.match(viaTool.content[0].text, SAME_SESSION_HINT, `被拒理由要说清是同一会话：${viaTool.content[0].text}`);
		assert.equal(tool.host.sent.length, 0, "被拒的 tool 不派发 /handoff-new");
	} finally {
		tool.agent.cleanup();
		clearSwitchEnv();
	}

	const command = await setupAfterHandoff(at, {}, undefined, CURRENT_SESSION_ID);
	try {
		await command.host.emit("session_start", {}, command.host.newCtx());
		await command.host.command(COMMAND_BRIEF);
		assert.equal(command.host.calls.newSession.length, 0, "命令通道同样不许换会话");
		assert.match(command.host.notes.at(-1).message, SAME_SESSION_HINT);
	} finally {
		command.agent.cleanup();
		clearSwitchEnv();
	}
});

test("记录里的 sessionId 不同（模拟新会话）⇒ 同一会话窗不生效，tool 与 command 都放行", async () => {
	const at = Date.now() - 60_000;
	const tool = await setupAfterHandoff(at, {}, undefined, "fedcba98-7654-3210-fedc-ba9876543210");
	try {
		const result = await tool.host.tool({ brief: BRIEF });
		assert.equal(result.isError, undefined, `新会话必须能交接：${result.content?.[0]?.text}`);
		assert.equal(result.terminate, true);
	} finally {
		tool.agent.cleanup();
		clearSwitchEnv();
	}

	const command = await setupAfterHandoff(at, {}, undefined, "fedcba98-7654-3210-fedc-ba9876543210");
	try {
		await command.host.emit("session_start", {}, command.host.newCtx());
		await command.host.command(COMMAND_BRIEF);
		assert.equal(command.host.calls.newSession.length, 1, "新会话的命令通道也要放行");
	} finally {
		command.agent.cleanup();
		clearSwitchEnv();
	}
});

test("同一会话但记录在窗口外（40 分钟前）⇒ 放行（窗口会过期）", async () => {
	const at = Date.now() - 40 * 60_000;
	const tool = await setupAfterHandoff(at, {}, undefined, CURRENT_SESSION_ID);
	try {
		const result = await tool.host.tool({ brief: BRIEF });
		assert.equal(result.isError, undefined, `30 分钟窗已过：${result.content?.[0]?.text}`);
		assert.equal(result.terminate, true);
	} finally {
		tool.agent.cleanup();
		clearSwitchEnv();
	}

	const command = await setupAfterHandoff(at, {}, undefined, CURRENT_SESSION_ID);
	try {
		await command.host.emit("session_start", {}, command.host.newCtx());
		await command.host.command(COMMAND_BRIEF);
		assert.equal(command.host.calls.newSession.length, 1, "窗口过期后命令通道也要放行");
	} finally {
		command.agent.cleanup();
		clearSwitchEnv();
	}
});

test("replay（tool 自己派发的裸 /handoff-new）不被同一会话窗拦：记下 brief 之后照样换一次会话", async () => {
	const { agent, host } = await setup();
	try {
		const recorded = await host.tool({ brief: BRIEF });
		assert.equal(recorded.isError, undefined, `tool 本身要能记下 brief：${recorded.content?.[0]?.text}`);
		await host.emit("agent_settled", {});
		await host.command("");
		assert.equal(host.calls.newSession.length, 1, "tool 记下 brief 之后的那次派发就是这次交接");
		assert.equal(host.calls.sendUserMessage.length, 1);
		assert.ok(host.calls.sendUserMessage[0].text.includes(recorded.details.briefFile));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("取消回滚把磁盘记录的 fromSessionId 一起还原：本会话不会被顺手写成「刚交接过」，重试照样放行", async () => {
	const twentyMinutesAgo = Date.now() - 20 * 60_000;
	const { agent, host } = await setupAfterHandoff(twentyMinutesAgo, { cancelled: 1 });
	const file = join(agent.dir, "state", "agent-handoff", "last-handoff.json");
	try {
		// 不先发 session_start：那一步现在会**消费**（删除）这条别人的记录并记 `swapped`（协议：只留最后一次），
		// 而本用例要的正是「盘上那条旧记录还在，回滚要把它还原」，消费路径另有用例。
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});
		await host.command("");
		assert.match(host.notes.at(-1).message, /cancelled/);

		const record = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(record.fromSessionId, "previous-session", "回滚要还原旧记录的 fromSessionId，而不是当前会话");
		assert.ok(Math.abs(Date.parse(record.at) - twentyMinutesAgo) < 2000, `回滚要还原旧时刻：${record.at}`);

		// 旧记录属于另一个会话、也出了 15 s 窗口 ⇒ 立刻能重试
		const retry = await host.tool({ brief: BRIEF });
		assert.equal(retry.isError, undefined, `取消之后必须能重试：${retry.content?.[0]?.text}`);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 机械 brief（done/todo/human）
// 2026-12-11 L2 P1：交棒入口唯一化之后，pi-auto 的 `auto_switch handoff` 要能整体搬到本工具，
// 而它带的正是 `done/todo/human` 三段事实 —— `provider.submit({kind:"renew"})` 早就有这条路径，缺的只是工具参数。

function readAudit(agent) {
	const file = auditPath(join(agent.dir, "state", "agent-handoff"));
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("done/todo/human ⇒ kind:\"renew\"：brief 按批次交接形状合成、归档，审计 via=tool + briefSource=renew", async () => {
	const { agent, host } = await setup();
	try {
		const result = await host.tool({ done: "做完 A：改了 /tmp/work/a.ts", todo: "做 B：/tmp/work/b.ts §2", human: "等审批" });
		assert.equal(result.isError, undefined, result.content[0].text);
		assert.equal(result.terminate, true);
		assert.equal(result.details.composedFromBatchFacts, true);

		const saved = readFileSync(result.details.briefFile, "utf8");
		assert.match(saved, /# 会话批次交接/, "renewBrief 的形状，不是机械到线 brief");
		assert.match(saved, /## 上一个会话已完成/);
		assert.ok(saved.includes("做完 A：改了 /tmp/work/a.ts"));
		assert.ok(saved.includes("做 B：/tmp/work/b.ts §2"));
		assert.ok(saved.includes("等审批"));

		const [dispatch] = readAudit(agent);
		assert.equal(dispatch.event, "dispatch");
		assert.equal(dispatch.via, "tool", "入口是工具，不是 pi-auto 的自动派发");
		assert.equal(dispatch.briefSource, "renew", "审计分得清「模型写的」与「按三段事实合成的」");
		// briefBytes 是 brief 正文的字节数（归档文件另外带 from-session/goal 头）
		assert.ok(dispatch.briefBytes > Buffer.byteLength("做完 A：改了 /tmp/work/a.ts"));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("只给 done 也成 brief（todo/human 可省）", async () => {
	const { agent, host } = await setup();
	try {
		const result = await host.tool({ done: "做完 A" });
		assert.equal(result.isError, undefined, result.content[0].text);
		const saved = readFileSync(result.details.briefFile, "utf8");
		assert.match(saved, /做完 A/);
		assert.match(saved, /（上一个会话没写指针/, "todo 缺省时留一条「自己核实」的口径");
		assert.equal(readAudit(agent)[0].briefSource, "renew");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("brief 与 done 同时给 ⇒ brief 优先（done 不参与合成），审计 briefSource=written", async () => {
	const { agent, host } = await setup();
	try {
		const result = await host.tool({ brief: BRIEF, done: "这段不该出现在 brief 里" });
		assert.equal(result.isError, undefined, result.content[0].text);
		const saved = readFileSync(result.details.briefFile, "utf8");
		assert.ok(saved.includes(BRIEF));
		assert.ok(!saved.includes("这段不该出现在 brief 里"));
		assert.equal(result.details.composedFromBatchFacts, false);
		assert.equal(readAudit(agent)[0].briefSource, "written");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("brief/done/todo/human 全空 ⇒ isError(no-brief)，不归档、不派发", async () => {
	const { agent, host } = await setup();
	try {
		const result = await host.tool({});
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /No brief/);
		assert.equal(result.details.retryAfterCorrection, "brief");
		assert.match(result.content[0].text, /`done`/, "说清还能用三段事实代替 brief");
		assert.equal(host.sent.length, 0, "没 brief 就没有待派发的命令");
		const events = readAudit(agent);
		assert.deepEqual(events.map((e) => [e.event, e.via, e.reason]), [["refuse", "tool", "no-brief"]]);
		const briefDir = join(agent.dir, "state", "agent-handoff", "briefs");
		assert.equal(existsSync(briefDir) ? readdirSync(briefDir).length : 0, 0, "空 brief 不值得归档");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 阴性控制 N4
test("N4 gate：交接实现不许自己判上下文阈值（src/ 与 extensions/ 里 getContextUsage 命中为 0）", () => {
	// 「到线」是 pi-auto 的时机信号（L2 裁定 a）；这里一旦出现读上下文，就是第二套判据 ⇒ 双提醒/反向依赖。
	// 机制上「今天为 0」不靠人记：这条一出现命中就红。
	const root = new URL("../", import.meta.url);
	const hits = [];
	for (const dir of ["src", "extensions"]) {
		for (const name of readdirSync(new URL(`${dir}/`, root), { recursive: true })) {
			if (!/\.(ts|mjs|js)$/.test(String(name))) continue;
			const text = readFileSync(new URL(`${dir}/${name}`, root), "utf8");
			text.split("\n").forEach((line, i) => {
				if (line.includes("getContextUsage")) hits.push(`${dir}/${name}:${i + 1}: ${line.trim()}`);
			});
		}
	}
	assert.deepEqual(hits, [], `交接实现自己判阈值了（回滚到「时机归 pi-auto」）：\n${hits.join("\n")}`);
});

test("closingSection：taskboard 快照带 acceptance、next marker 与缺 acceptance 计数（只读采集）", () => {
	const exec = (file) => {
		if (file === "taskboard") {
			return JSON.stringify({
				ok: true,
				line: "taskboard total=2 todo=1 done=1 ready=1 next=t-1 overdue=0 stale=0 blocked=0 archived=0",
				active: [
					{ id: "t-1", state: "todo", title: "a 槽恢复", acceptance: "scripts/check-doctor.sh FAIL=0" },
					{ id: "t-2", state: "doing", title: "没写验收", acceptance: "" },
				],
				unaccepted: 1,
				nextMarker: { next: "继续下一批", todo: "T57.md", human: "" },
			});
		}
		if (file === "git") return " M src/a.js\n";
		return "";
	};
	const tb = taskboardBriefFacts("/tmp/proj", exec);
	assert.equal(tb.unaccepted, 1);
	assert.equal(tb.active.length, 2);
	const section = closingSection("/tmp/proj", exec, "npm test rc=0");
	assert.match(section, /## 验收标准（acceptance）/);
	assert.match(section, /npm test rc=0/);
	assert.match(section, /t-1 \[todo\] a 槽恢复 · 验收: scripts\/check-doctor\.sh FAIL=0/);
	assert.match(section, /t-2 \[doing\] 没写验收 · 验收: 【缺 acceptance】/);
	assert.match(section, /pi-auto next marker：继续下一批/);
	assert.match(section, /脏工作区（1 项未提交/);
	assert.match(section, /任务 t-2 缺 acceptance/);
	const items = unclosedItems("/tmp/proj", exec);
	assert.equal(items.length, 3);
});
