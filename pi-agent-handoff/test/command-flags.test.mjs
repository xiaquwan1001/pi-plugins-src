// ticket 05 —— `/handoff-new` typed 命令道的严格 flag 语法（spec §5.2/R2-Q3）端到端（假宿主）。
// 钉住的形状：
//   1. bad-args：未知 flag / 缺值 / 非法枚举 ⇒ 拒收（零状态：无 pending、无 stamp、无 brief、无 dispatch 落账）；
//      语法判定先于 no-brief（先于任何副作用），但 brief 闸先于 target 闸（valid 语法缺 brief ⇒ no-brief）；
//   2. `--` 终止符：其后全部是 brief 原文（可以以 `--` 开头），不产生任何 flag；
//   3. typed flag 跑与 tool 道相同的 target 闸（config-unavailable / model-unknown / 双维 explicit 不需要 capture），
//      拒收时既有 pending 原样保留（typed flag 从不改写既有 pending attempt）；
//   4. explicit flag 压过 stored target：另一会话的 attempt 挂着（its captured target），flagged typed 命令
//      仍按 flag target 跑，替换侧应用并验证的就是 flag target；
//   5. 生命周期：flagged 命令换手后，替换侧第一 turn 跑在请求的配置上（config-applied 双 explicit、
//      kickoff 只在验证通过后注入、kickoff 不带配置信息）；
//   6. auto replay（裸 `/handoff-new`，无 flags）保持无 flag 不变 —— pending 的 captured target 仍是载体。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { auditPath } from "../src/audit-log.ts";
import { lookupHandoffProvider } from "../src/provider.ts";
import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"refactor the parser and keep behavior: run npm test && npm run typecheck, report the counts, and do not commit anything";
const HOST_MODEL = { provider: "anthropic", id: "claude-opus-4-1" };
const TARGET_MODEL = { provider: "unsloth", id: "Qwen4-35B-A3B-GGUF" };
const TARGET_REF = `${TARGET_MODEL.provider}/${TARGET_MODEL.id}`;
const lastHandoffFile = (agent) => join(agent.dir, "state", "agent-handoff", "last-handoff.json");

async function setup(options = {}) {
	const agent = makeAgentDir();
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), { model: HOST_MODEL, ...options });
	const provider = lookupHandoffProvider();
	const audit = () => {
		const file = auditPath(join(agent.dir, "state", "agent-handoff"));
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	};
	return { agent, host, provider, audit };
}

test("bad-args: unknown flag on /handoff-new refuses with zero state (no pending, no stamp, no brief, no dispatch)", async () => {
	const { agent, host, provider, audit } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.command("--nope fix it now");
		const refusals = audit().filter((e) => e.event === "refuse");
		assert.equal(refusals.length, 1);
		assert.equal(refusals[0].reason, "bad-args", "unknown flag is a grammar refusal, not a dispatch");
		assert.match(host.notes.at(-1).message, /--nope/, "the notify names the offending token");
		assert.equal(provider.pending(), undefined, "nothing was taken");
		assert.equal(existsSync(lastHandoffFile(agent)), false, "the debounce clock was not stamped");
		assert.equal(existsSync(join(agent.dir, "state", "agent-handoff", "briefs")), false, "no brief was written");
		assert.equal(audit().filter((e) => e.event === "dispatch").length, 0, "no dispatch was logged");
		assert.equal(host.calls.newSession.length, 0);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("bad-args: missing flag value refuses (at end of args, and before another flag)", async () => {
	const { agent, host, provider, audit } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.command("--model");
		assert.equal(audit().at(-1).reason, "bad-args");
		await host.command("--model --thinking low fix it");
		assert.equal(audit().at(-1).reason, "bad-args", "a value token starting with -- is missing, not a value");
		assert.equal(provider.pending(), undefined);
		assert.equal(host.calls.newSession.length, 0);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("bad-args: invalid thinking enum refuses (aliases, casing and numbers are all rejected)", async () => {
	const { agent, host, audit } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.command("--thinking ultra fix it now");
		assert.equal(audit().at(-1).reason, "bad-args");
		assert.match(host.notes.at(-1).message, /ultra/, "the notify shows the offending value");
		await host.command("--thinking HIGH fix it now");
		assert.equal(audit().at(-1).reason, "bad-args", "the enum is case-sensitive and lowercase-only");
		assert.equal(host.calls.newSession.length, 0);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("bad-args never consumes an existing pending attempt (typed flags never rewrite pending)", async () => {
	const { agent, host, provider, audit } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		const recorded = await host.tool({ brief: BRIEF });
		assert.ok(provider.pending(), "the tool submit left an attempt pending");
		const stampBefore = readFileSync(lastHandoffFile(agent), "utf8");
		await host.command("--nope fix it now");
		assert.equal(audit().at(-1).reason, "bad-args");
		assert.ok(provider.pending(), "the bad-args refusal left the pending attempt untouched");
		assert.equal(provider.pending().briefFile, recorded.details.briefFile, "same pending, same brief file");
		assert.equal(host.calls.newSession.length, 0);
		assert.equal(readFileSync(lastHandoffFile(agent), "utf8"), stampBefore, "the refused command did not re-stamp the clock");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("bad-args is judged before no-brief: a grammar error with no brief still reports bad-args", async () => {
	const { agent, host, audit } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.command("--nope");
		assert.equal(audit().at(-1).reason, "bad-args", "grammar first, brief gate second");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("no-brief keeps its precedence over the target gates: valid grammar, no brief, no pending ⇒ no-brief", async () => {
	const { agent, host, audit } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.command("--model nonexistent/x");
		assert.equal(audit().at(-1).reason, "no-brief", "the brief gate runs before the target gate");
		assert.equal(host.calls.newSession.length, 0);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("brief-too-large keeps its precedence over the target gates (spec §6.1): oversized brief + unresolvable --model ⇒ brief-too-large, zero-state", async () => {
	const { agent, host, provider, audit } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		// > MAX_BRIEF_BYTES (32 KiB) 且 flag 指向注册表里没有的 model —— §6.1 的固定门序要求
		// 三个 brief 门（no-brief → brief-too-short → brief-too-large）全部先于 target 门说话。
		const huge = "x".repeat(33 * 1024);
		await host.command(`--model openai/missing -- ${huge}`);
		const refusals = audit().filter((e) => e.event === "refuse");
		assert.equal(refusals.length, 1);
		assert.equal(refusals[0].reason, "brief-too-large", "§6.1: all three brief gates fire before the target gates");
		// 拒收零状态（与 bad-args 拒收同形）：不落 dispatch 审计、pending 原样、不 stamp、不落 brief。
		assert.equal(provider.pending(), undefined, "nothing was taken");
		assert.equal(existsSync(lastHandoffFile(agent)), false, "the debounce clock was not stamped");
		assert.equal(existsSync(join(agent.dir, "state", "agent-handoff", "briefs")), false, "no brief was written");
		assert.equal(audit().filter((e) => e.event === "dispatch").length, 0, "no dispatch was logged");
		assert.equal(host.calls.newSession.length, 0);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("the -- terminator: everything after it is brief text, even tokens that look like flags", async () => {
	const { agent, host } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.command("-- --model x, then run the full verification suite and report the results");
		assert.equal(host.calls.newSession.length, 1, "no flags were parsed: this is a bare brief handoff");
		assert.equal(host.calls.sendUserMessage.length, 1);
		const kickoff = host.calls.sendUserMessage[0].text;
		const target = kickoff.match(/^  (.+)$/m)?.[1];
		assert.ok(target && existsSync(target), "pointer mode: the brief went to disk");
		const saved = readFileSync(target, "utf8");
		assert.ok(saved.includes("--model x, then run the full verification suite and report the results"), "the brief lands verbatim");
		assert.equal(saved.includes("-- --model"), false, "the -- terminator is consumed by the grammar, not part of the brief");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("typed flags run the same target gates as the tool path: capture missing + one flag ⇒ config-unavailable", async () => {
	const { agent, host, audit } = await setup({ noThinking: true, registryModels: [TARGET_MODEL] });
	try {
		await host.command(`--model ${TARGET_REF} -- ${BRIEF}`);
		const refusals = audit().filter((e) => e.event === "refuse");
		assert.equal(refusals.length, 1);
		assert.equal(refusals[0].reason, "config-unavailable", "thinking is inherited and the capture has no thinking");
		assert.equal(host.calls.newSession.length, 0);
		assert.equal(existsSync(lastHandoffFile(agent)), false);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("both flag dimensions explicit ⇒ no capture needed, even on a session with no model at all", async () => {
	const { agent, host, audit } = await setup({
		noModel: true,
		noThinking: true,
		registryModels: [TARGET_MODEL],
		faithfulSessionStart: true,
	});
	try {
		await host.command(`--model ${TARGET_REF} --thinking low ${BRIEF}`);
		assert.equal(host.calls.newSession.length, 1, "the command dispatched");
		assert.deepEqual(host.configCalls, ["setModel", "setThinkingLevel"]);
		const applied = audit().filter((e) => e.event === "config-applied");
		assert.equal(applied.length, 1);
		assert.equal(applied[0].target?.modelSource, "explicit");
		assert.equal(applied[0].target?.thinkingSource, "explicit");
		assert.equal(host.calls.sendUserMessage.length, 1, "kickoff only after the apply verified");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("flagged command with an unknown model refuses model-unknown and leaves the pending attempt intact", async () => {
	const { agent, host, provider, audit } = await setup({ registryModels: [TARGET_MODEL] });
	try {
		await host.tool({ brief: BRIEF });
		await host.command(`--model openai/missing -- ${BRIEF}`);
		const refusals = audit().filter((e) => e.event === "refuse");
		assert.equal(refusals.at(-1).reason, "model-unknown", "the flag target went through the registry gate");
		assert.ok(provider.pending(), "the pending attempt survived the refusal");
		assert.equal(host.calls.newSession.length, 0);
		assert.deepEqual(host.configCalls, [], "nothing was applied");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("explicit flags override the stored target: flagged typed command beats a pending attempt's captured target", async () => {
	const { agent, host, provider, audit } = await setup({
		model: HOST_MODEL,
		thinkingLevel: "high",
		registryModels: [TARGET_MODEL],
		faithfulSessionStart: true,
	});
	try {
		// A pending attempt recorded by *another* session carries an inherited target (HOST_MODEL/high);
		// the human's flagged typed command must not run on it.
		const otherCtx = {
			...host.ctx,
			sessionManager: { getSessionId: () => "other-session", getSessionFile: () => "/tmp/other-session.jsonl" },
		};
		await lookupHandoffProvider().submit(otherCtx, { kind: "tool", brief: BRIEF });
		assert.ok(provider.pending());
		// The command channel debounces a second dispatch within 15 s; the clock seam is the global
		// Date.now it reads directly. Advance it past the window for this one call.
		const realNow = Date.now;
		Date.now = () => realNow() + 16_000;
		try {
			await host.command(`--model ${TARGET_REF} --thinking low ${BRIEF}`);
		} finally {
			Date.now = realNow;
		}
		assert.equal(host.calls.newSession.length, 1, "the flagged command dispatched");
		assert.deepEqual(host.configCalls, ["setModel", "setThinkingLevel"]);
		const applied = audit().filter((e) => e.event === "config-applied");
		assert.equal(applied.length, 1);
		assert.deepEqual(applied[0].target?.model, TARGET_MODEL, "the flag target, not the stored inherited one");
		assert.equal(applied[0].target?.thinking, "low");
		assert.equal(applied[0].target?.modelSource, "explicit");
		assert.equal(applied[0].target?.thinkingSource, "explicit");
		assert.equal(provider.pending(), undefined, "the flagged command took the pending attempt");
		assert.equal(host.calls.sendUserMessage.length, 1, "kickoff after the verified apply");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("lifecycle: a flagged command handoff lands the replacement's first turn on the requested config", async () => {
	const { agent, host, audit } = await setup({ registryModels: [TARGET_MODEL], faithfulSessionStart: true });
	try {
		await host.command(`--model ${TARGET_REF} --thinking low ${BRIEF}`);
		assert.equal(host.calls.newSession.length, 1);
		assert.deepEqual(host.configCalls, ["setModel", "setThinkingLevel"]);
		const applied = audit().filter((e) => e.event === "config-applied");
		assert.equal(applied.length, 1);
		assert.deepEqual(applied[0].target?.model, TARGET_MODEL);
		assert.equal(applied[0].target?.thinking, "low");
		assert.equal(applied[0].target?.modelSource, "explicit");
		assert.equal(applied[0].target?.thinkingSource, "explicit");
		const swapped = audit().filter((e) => e.event === "swapped" && e.via === "command");
		assert.equal(swapped.length, 1, "the old side records the swap it verified");
		assert.equal(host.calls.sendUserMessage.length, 1, "kickoff injected only after apply+verify");
		const kickoff = host.calls.sendUserMessage[0].text;
		assert.ok(!kickoff.includes("unsloth") && !kickoff.includes("Qwen4"), "kickoff carries no config info");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("auto replay stays bare and unchanged: settle injects flagless /handoff-new, replay carries the captured target", async () => {
	const { agent, host, provider, audit } = await setup({ registryModels: [TARGET_MODEL], faithfulSessionStart: true });
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});
		assert.deepEqual(host.sent.at(-1), {
			text: "/handoff-new",
			opts: { deliverAs: "followUp", expandPromptTemplates: true },
		}, "the auto-replay injection is bare — flags are a typed-path-only grammar");
		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.equal(host.calls.sendUserMessage.length, 1);
		const applied = audit().filter((e) => e.event === "config-applied");
		assert.equal(applied.length, 1);
		assert.equal(applied[0].target?.modelSource, "inherit", "replay carries the pending's inherited target");
		assert.equal(provider.pending(), undefined);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});