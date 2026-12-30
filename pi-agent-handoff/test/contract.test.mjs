// `pi-agent-handoff/contract` 只读契约：给 pi-mailbox 等消费方按 sessionId 读「从哪份 brief 接手」。
// 覆盖：hub dispatch(toSessionId) / TUI swapped(replacementSessionId) 两写入形状、goal 优先、
// 无 goal 用 briefs 目录内 brief 首行、越界 brief 不读、拒收/失败记录不算、最新记录优先、缺数据 fail-open null。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { HANDOFF_CONTRACT_API_VERSION, handoffBriefsDir, handoffStateRoot, readHandoffClaim } from "../src/contract.mjs";

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-contract-"));
	const env = { PI_CODING_AGENT_DIR: path.join(root, "agent") };
	const stateDir = handoffStateRoot(env);
	const briefsDir = handoffBriefsDir(env);
	fs.mkdirSync(briefsDir, { recursive: true });
	const audit = path.join(stateDir, "audit.log");
	const append = (record) => fs.appendFileSync(audit, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`);
	const testTmp = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-outside-"));
	t.after(() => {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(testTmp, { recursive: true, force: true });
	});
	return { env, stateDir, briefsDir, audit, append, outside: testTmp };
}

test("契约常量与路径：API v1；stateRoot 走 PI_CODING_AGENT_DIR", (t) => {
	const { env, stateDir, briefsDir } = fixture(t);
	assert.equal(HANDOFF_CONTRACT_API_VERSION, 1);
	assert.equal(stateDir, path.join(env.PI_CODING_AGENT_DIR, "state", "agent-handoff"));
	assert.equal(briefsDir, path.join(stateDir, "briefs"));
});

test("hub dispatch(toSessionId) 与 TUI swapped(replacementSessionId) 都能读到；goal 优先于 brief 首行", (t) => {
	const { env, briefsDir, append } = fixture(t);
	const brief = path.join(briefsDir, "b1.md");
	fs.writeFileSync(brief, "# 简报标题\n正文细节");
	append({ event: "dispatch", via: "tool", sessionId: "old", toSessionId: "sid-hub", goal: "Hub 目标", briefFile: brief });
	append({ event: "swapped", via: "command", sessionId: "old2", replacementSessionId: "sid-tui", briefFile: brief });
	const hub = readHandoffClaim({ sessionId: "sid-hub" }, { env });
	assert.equal(hub.source, "handoff");
	assert.equal(hub.title, "Hub 目标");
	assert.equal(hub.goal, "Hub 目标");
	assert.equal(hub.briefFile, fs.realpathSync(brief));
	const tui = readHandoffClaim({ sessionId: "sid-tui" }, { env });
	assert.equal(tui.source, "handoff");
	assert.equal(tui.title, "简报标题");
	assert.equal(tui.goal, null);
});

test("阴性控制：拒收 dispatch / 无匹配 session / 越界 brief 路径 / 缺审计 ⇒ null", (t) => {
	const { env, briefsDir, append, outside } = fixture(t);
	const outsideBrief = path.join(outside, "secret.md");
	fs.writeFileSync(outsideBrief, "不该被读到的内容");
	append({ event: "dispatch", via: "tool", sessionId: "old", toSessionId: "sid-refused", reason: "prompt_rejected", goal: "失败目标", briefFile: outsideBrief });
	append({ event: "dispatch", via: "tool", sessionId: "old", toSessionId: "sid-outside", briefFile: outsideBrief });
	append({ event: "dispatch", via: "tool", sessionId: "old", toSessionId: "sid-other", goal: "别人的任务" });
	assert.equal(readHandoffClaim({ sessionId: "sid-refused" }, { env }), null);
	assert.equal(readHandoffClaim({ sessionId: "sid-outside" }, { env }), null);
	assert.equal(readHandoffClaim({ sessionId: "sid-missing" }, { env }), null);
	assert.equal(readHandoffClaim({ sessionId: "" }, { env }), null);
	assert.equal(readHandoffClaim({ sessionId: "sid-other" }, { env: { PI_CODING_AGENT_DIR: path.join(outside, "no-agent") } }), null);
	assert.ok(briefsDir);
});

test("同一 session 多条记录取最新的可读任务；带 goal 的新记录覆盖旧 brief", (t) => {
	const { env, briefsDir, append } = fixture(t);
	const brief = path.join(briefsDir, "b2.md");
	fs.writeFileSync(brief, "旧简报标题\n细节");
	append({ event: "dispatch", via: "tool", sessionId: "old", toSessionId: "sid-new", briefFile: brief });
	append({ event: "dispatch", via: "tool", sessionId: "old", toSessionId: "sid-new", goal: "新目标" });
	assert.equal(readHandoffClaim({ sessionId: "sid-new" }, { env }).title, "新目标");
});
