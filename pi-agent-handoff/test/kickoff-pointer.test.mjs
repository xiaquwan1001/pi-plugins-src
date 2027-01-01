// `kickoffMode`（简洁模式）：新会话的第一条消息发什么。
//
// 问题（2026-12-13 现场）：交接 brief 写得越具体，新会话越容易把「待办清单」当成任务直接开工，
// 跳过「要不要派子代理 / 分几条 lane / 先核实前提」这一步 —— 只靠 prompt 约束改不了这个习惯。
//
// 现在的口径：
//   - `pointer`（默认）：brief 全文落盘，kickoff 只给「文件在哪 + 先读文件、再自己规划」；
//   - `full`：brief 全文注入（0.10.x 的行为，保留作逃生门）；
//   - 指针只在**文件真的在盘上**时成立（写不进去 ⇒ 退回全文），hub 端点不在本机时也退回全文
//     （那个路径对 hub 那台机器上的 pi 进程没意义）。
// 这组用例钉的就是这三条边界 + 「正文不得漏进 kickoff」这条阴性判据。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { buildPointerKickoff, kickoffFor, pointerBody, saveBrief } from "../src/brief.ts";
import { readConfig as readConfigFile } from "../src/config.ts";
import { lookupHandoffProvider } from "../src/provider.ts";
import { isLocalEndpoint } from "../src/providers/hub.ts";
import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"Ship the release notes for pi-agent-handoff 0.11.0: read /home/me/pi-agent-handoff/CHANGELOG.md, " +
	"add the 0.11.0 section, then verify with `npm run validate`.";

/** brief 里一定不会被指针抄进去的那一行（阴性判据用的标记）。 */
const SECRET_LINE = "TODO-SECRET: 先跑 lane-3 的 dsf2 复核，再改 pi-auto/src/units/session/switch.ts";

async function setup({ config, ...options } = {}) {
	const agent = makeAgentDir();
	if (config) agent.writeConfig(config);
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), options);
	const provider = lookupHandoffProvider();
	const audit = () => {
		const file = join(agent.dir, "state", "agent-handoff", "audit.log");
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	};
	return { agent, mod, host, provider, audit };
}

// ---------------------------------------------------------------- 纯函数边界

test("pointerBody：只给路径与读法，brief 正文一个字都不进（阴性判据）", () => {
	const brief = `${BRIEF}\n${SECRET_LINE}\n`;
	const body = pointerBody("/home/me/.pi/agent/state/agent-handoff/briefs/x.md", Buffer.byteLength(brief, "utf8"));
	assert.match(body, /\/home\/me\/\.pi\/agent\/state\/agent-handoff\/briefs\/x\.md/, "必须给出绝对路径");
	assert.equal(body.includes("TODO-SECRET"), false, "具体待办不许抄进 kickoff");
	assert.equal(body.includes("CHANGELOG"), false, "brief 里的文件名/目标也不抄");
	assert.equal(body.includes("这是资料"), false, "不再附带冗长的规划说教");
	assert.equal(body.includes("卡人的项"), false, "不再附带重复提示");
	assert.ok(body.length < 200, `指针正文只留路径（现 ${body.length} 字符）`);
});

test("tools.ts description 与 pointerBody 同步为 read-it-first（不得出现 plan first, read it）", () => {
	const desc = readFileSync(new URL("../extensions/parts/tools.ts", import.meta.url), "utf8");
	assert.match(desc, /read it first, then plan/i);
	assert.equal(/plan first, read it/i.test(desc), false, "工具描述仍写 plan first, read it");
});

test("buildPointerKickoff：标签 + goal + 指针 + 尾巴（尾巴只讲跨会话事实）", () => {
	const text = buildPointerKickoff("BODY", "ship 0.11.0");
	assert.match(text, /^【pi:handoff:kickoff】 # ship 0\.11\.0\n\nBODY/);
	assert.match(text, /后台计时器\/后台命令随本进程存活/);
	assert.equal(text.includes("上面的 brief 就是任务"), false, "指针模式不许再说「文件就是任务」");
});

test("kickoffFor：pointer 需要文件真的在盘上；没有文件就退回全文", () => {
	const pointer = kickoffFor({ mode: "pointer", brief: BRIEF, goal: "g", briefFile: "/tmp/x.md" });
	assert.equal(pointer.mode, "pointer");
	assert.ok(pointer.text.includes("/tmp/x.md"));
	assert.ok(pointer.text.includes("handoff_read({})"));

	const noFile = kickoffFor({ mode: "pointer", brief: BRIEF, goal: "g" });
	assert.equal(noFile.mode, "full", "读不到文件的指针等于丢交接 ⇒ 退回全文");
	assert.ok(noFile.text.includes(BRIEF));
	assert.doesNotMatch(noFile.text, /handoff_read/);

	const full = kickoffFor({ mode: "full", brief: BRIEF, goal: "g", briefFile: "/tmp/x.md" });
	assert.equal(full.mode, "full");
	assert.ok(full.text.includes(BRIEF), "`full` 是逃生门：文件在也照样全文注入");
});

test("isLocalEndpoint：只有本机端点能用「文件路径」这种指针", () => {
	for (const url of ["http://127.0.0.1:6768", "http://localhost:6768", "http://[::1]:6768", "http://0.0.0.0:1"]) {
		assert.equal(isLocalEndpoint(url), true, url);
	}
	// 用 TEST-NET-2（198.51.100.0/24，RFC 5737 文档地址）而不是私网 IP：判据是「非本机端点」，不该在公开快照里留私网字面量
	for (const url of ["http://198.51.100.5:6768", "http://hub.example.test:9000", "not a url"]) {
		assert.equal(isLocalEndpoint(url), false, url);
	}
});

test("归档文件名是内容寻址：同一份 brief ⇒ 同一个文件（hub 幂等键 `(from, sha256(brief))` 才命中）", async () => {
	const { agent, mod } = await setup();
	try {
		assert.equal("saveBrief" in mod, false, "saveBrief 不再从入口导出");
		const briefDir = join(agent.dir, "state", "agent-handoff", "briefs");
		const meta = { sessionId: "session-old-1", cwd: "/tmp/work", goal: "g" };
		const first = saveBrief(briefDir, BRIEF, meta);
		const again = saveBrief(briefDir, BRIEF, meta);
		const other = saveBrief(briefDir, `${BRIEF} (v2)`, meta);
		assert.ok(first && again && other);
		assert.equal(again, first, "同一份 brief 的第二次提交必须落到同一个文件（指针正文才稳定 ⇒ hub 幂等生效）");
		assert.notEqual(other, first, "不同内容必须分开归档");
		assert.match(first, /\/[0-9a-f]{24}-session-\.md$/, "文件名 = 操作键前 24 位 + 会话前 8 位");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- provider / 通道

test("handoff_read checks the branch pointer and honors the host read gate", async t => {
	const { agent, host } = await setup({ initialModel: { provider: "test", id: "model" }, availableModels: [{ provider: "test", id: "model" }] });
	t.after(agent.cleanup);
	// The fake TUI provides a replacement SessionManager when there is a model setup hook.
	const submitted = await host.tool({ brief: BRIEF, model: "test/model" });
	await host.command("");
	const prompt = host.calls.sendUserMessage[0].text;
	const message = { role: "user", content: prompt.replace(submitted.details.briefFile, "/other.md") };
	const ctx = host.newCtx();
	ctx.sessionManager.getSessionId = () => "replacement-id";
	ctx.sessionManager.getBranch = () => [{ type: "message", message }];
	const reads = [];
	ctx.executeTool = async (name, args) => {
		reads.push([name, args]);
		return { isError: true, result: { content: [{ type: "text", text: "blocked" }], details: {} } };
	};
	const read = () => host.registrations.tools.handoff_read.execute("read-1", {}, undefined, undefined, ctx);
	assert.equal((await read()).details.reason, "no-bound-pointer");
	assert.deepEqual(reads, []);
	message.content = prompt;
	const result = await read();
	assert.equal(result.isError, true);
	assert.equal(result.content[0].text, "blocked");
	assert.deepEqual(reads, [["read", { path: submitted.details.briefFile }]]);
});

test("默认 pointer：pending.kickoff 只带指针，全文在 archive 里；换手后送的就是这一条", async () => {
	const { agent, host, mod, provider } = await setup({ sessionId: "session-old-1" });
	try {
		assert.equal("readConfig" in mod, false, "readConfig 不再从入口导出");
		assert.equal(readConfigFile(join(agent.dir, "agent-handoff.json")).kickoffMode, "pointer", "简洁模式是默认");
		// 真实场景里的 brief 是这种「写得很详细」的形状：待办一条条列出来 —— 正是它压住新会话的规划。
		const detailed = `${BRIEF}\n${SECRET_LINE}\n${"- 详细的坑与验收步骤（这条不该出现在 kickoff 里）\n".repeat(60)}`;
		const submitted = await provider.submit(host.ctx, { kind: "tool", brief: detailed, goal: "ship 0.11.0" });
		assert.equal(submitted.ok, true);
		const pending = provider.pending();
		assert.ok(pending.kickoff, "pending 里必须已经有算好的 kickoff");
		assert.ok(pending.kickoff.includes(submitted.briefFile), "指针指向 archive");
		assert.equal(pending.kickoff.includes("TODO-SECRET"), false, "待办不进 kickoff");
		assert.equal(pending.kickoff.includes(BRIEF), false, "brief 全文不进 kickoff");
		const saved = readFileSync(submitted.briefFile, "utf8");
		assert.ok(saved.includes(BRIEF) && saved.includes("TODO-SECRET"), "全文一个字不少地落在盘上");

		await host.emit("agent_settled", {});
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 1);
		assert.equal(host.calls.sendUserMessage[0].text, pending.kickoff, "命令通道送的就是 pending 里那一条");

		const dispatch = auditOf(agent).filter((e) => e.event === "dispatch").at(-1);
		assert.equal(dispatch.kickoffMode, "pointer");
		assert.equal(dispatch.briefFile, submitted.briefFile);
		assert.ok(dispatch.kickoffBytes * 2 < dispatch.briefBytes, `kickoff（${dispatch.kickoffBytes}B）必须远小于 brief（${dispatch.briefBytes}B）`);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("`kickoffMode:\"full\"` 是逃生门：brief 全文照样一次性注入", async () => {
	const { agent, host, provider } = await setup({ config: { kickoffMode: "full" } });
	try {
		const submitted = await provider.submit(host.ctx, { kind: "tool", brief: `${BRIEF}\n${SECRET_LINE}` });
		assert.equal(submitted.ok, true);
		await host.emit("agent_settled", {});
		await host.command("");
		const kickoff = host.calls.sendUserMessage[0].text;
		assert.ok(kickoff.includes(BRIEF) && kickoff.includes("TODO-SECRET"), "full 模式与 0.10.x 一致");
		assert.match(kickoff, /上面的 brief 就是任务/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("归档写不进去 ⇒ 退回全文注入（指针指向不存在的文件比啰嗦更糟）", async () => {
	const { agent, host, provider, audit } = await setup();
	try {
		// 把 `briefs/` 占成一个普通文件：`mkdirSync(recursive)` 与 `writeFileSync` 都会失败。
		const stateDir = join(agent.dir, "state", "agent-handoff");
		const blocks = join(stateDir, "briefs");
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(blocks, "not a directory");
		const submitted = await provider.submit(host.ctx, { kind: "tool", brief: `${BRIEF}\n${SECRET_LINE}` });
		assert.equal(submitted.ok, true);
		assert.equal(submitted.briefFile, undefined, "写不进去就没有路径（best-effort 归档）");
		await host.emit("agent_settled", {});
		await host.command("");
		const kickoff = host.calls.sendUserMessage[0].text;
		assert.ok(kickoff.includes("TODO-SECRET"), "没有文件就必须退回全文，不能发一个读不到的指针");
		const dispatch = audit().filter((e) => e.event === "dispatch").at(-1);
		assert.equal(dispatch.kickoffMode, "full");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("手敲 /handoff-new <text>（没有 pending）：指针模式也会先把 text 落盘再给指针", async () => {
	const { agent, host } = await setup({ sessionId: "session-typed-1" });
	try {
		await host.command(`${BRIEF}\n${SECRET_LINE}`);
		assert.equal(host.calls.sendUserMessage.length, 1);
		const kickoff = host.calls.sendUserMessage[0].text;
		const target = kickoff.match(/^  (.+)$/m)?.[1];
		assert.ok(target && existsSync(target), "指针必须指向一个真的文件");
		const saved = readFileSync(target, "utf8");
		assert.ok(saved.includes(SECRET_LINE), "手敲的 brief 也全文落盘");
		assert.equal(kickoff.includes("TODO-SECRET"), false, "kickoff 里只有指针");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

function auditOf(agent) {
	const file = join(agent.dir, "state", "agent-handoff", "audit.log");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}


test("A1 归档隔离：同 brief 不同 cwd 分开归档且不改写已有文件头", async () => {
	const { agent } = await setup();
	try {
		const briefDir = join(agent.dir, "state", "agent-handoff", "briefs");
		const a = saveBrief(briefDir, BRIEF, { sessionId: "session-old-1", cwd: "/tmp/proj-a", goal: "g" });
		const b = saveBrief(briefDir, BRIEF, { sessionId: "session-old-1", cwd: "/tmp/proj-b", goal: "g" });
		assert.ok(a && b);
		assert.notEqual(a, b, "同文不同目录不得覆盖");
		const contentA = readFileSync(a, "utf8");
		assert.match(contentA, /cwd: \/tmp\/proj-a/);
		assert.match(readFileSync(b, "utf8"), /cwd: \/tmp\/proj-b/);
		const again = saveBrief(briefDir, BRIEF, { sessionId: "session-old-1", cwd: "/tmp/proj-a", goal: "g", sessionFile: "/other.jsonl" });
		assert.equal(again, a);
		assert.equal(readFileSync(a, "utf8"), contentA, "同操作重试不得改写归档");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});
