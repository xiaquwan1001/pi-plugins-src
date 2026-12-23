// provider（`src/provider.ts`）是交接的**进程内服务**：能力查询 + 提交 + pending 状态机。
//
// 为什么单独测：pi-auto 现在不自己派发 `/handoff-new`、不合成 brief、不猜能力，全部走这里。
// 这组用例钉的是「触发器只保留何时」之后，交接这边仍然守住的所有判据：
//   1. 全局注册/摘除（`Symbol.for("pi.handoff.provider")`），没装本包 = 没有能力；
//   2. `submit` 的结构门（rpc 拒绝且 brief 归档）、brief 合成（renew / auto 两种来源）；
//   3. pending 生命周期：`agent_settled` 派发、`before_agent_start` 丢弃、悬空兜底、覆盖可查。
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { auditPath } from "../src/audit-log.ts";
import { HANDOFF_API_VERSION, HANDOFF_PROVIDER_KEY, lookupHandoffProvider } from "../src/provider.ts";
import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

async function setup(options = {}) {
	const agent = makeAgentDir();
	if (options.config) agent.writeConfig(options.config);
	const mod = await loadExtension(agent.dir, { asChild: Boolean(options.asChild) });
	const host = createHost((pi) => mod.default(pi), options);
	const provider = lookupHandoffProvider();
	const audit = () => {
		const file = auditPath(join(agent.dir, "state", "agent-handoff"));
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	};
	const briefs = () => {
		const dir = join(agent.dir, "state", "agent-handoff", "briefs");
		return existsSync(dir) ? readdirSync(dir) : [];
	};
	return { agent, host, mod, provider, audit, briefs };
}

const DONE = "做完 A：提交了 bfd2f204d（含 analyze 0 issue）";
const TODO = "做 B：审计 lib/pages 与 lib/http，产出 FINDINGS.tsv ≥10 条";

test("入口注册 provider；子进程不注册（子 agent 不许换父会话）", async () => {
	const only = await setup();
	try {
		assert.equal(HANDOFF_API_VERSION, 1, "版本常量的规范名（统一口径 <面>_API_VERSION）");
		assert.equal(only.provider?.version, HANDOFF_API_VERSION, "注册处必须指这个常量，不许再写内联字面量");
		assert.equal((await only.provider.capability(only.host.ctx)).available, true);
	} finally {
		only.agent.cleanup();
		clearSwitchEnv();
	}
	// 子进程路径：入口在 `inChildProcess()` 处提前 return，provider 不该出现在全局。
	delete globalThis[HANDOFF_PROVIDER_KEY]; // 上一个实例注册过，先摘掉才能看出「这次没注册」
	process.env.PI_SUBAGENT_CHILD = "1";
	try {
		const child = await setup({ asChild: true });
		try {
			assert.equal(child.provider, undefined, "子进程里没有 provider（也没有工具/命令）");
		} finally {
			child.agent.cleanup();
		}
	} finally {
		delete process.env.PI_SUBAGENT_CHILD;
		clearSwitchEnv();
	}
});

test("capability：rpc 会话报 not-tui 且不带 retryAt（重试无用）", async () => {
	const { agent, host, provider } = await setup({ mode: "rpc" });
	try {
		const cap = await provider.capability(host.ctx);
		assert.equal(cap.available, false);
		assert.equal(cap.reason, "not-tui");
		assert.equal(cap.retryAt, undefined);
		assert.match(cap.message, /mode=rpc/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("submit(kind:renew)：合成 brief + 归档 + 落 dispatch 审计；settle 后换手，kickoff 带上事实", async () => {
	const { agent, host, provider, audit, briefs } = await setup({ sessionId: "session-old-1" });
	try {
		const submitted = await provider.submit(host.ctx, { kind: "renew", done: DONE, todo: TODO, human: "等 CI 凭据" });
		assert.equal(submitted.ok, true);
		assert.ok(submitted.briefBytes > 400, "brief 里应含 git 事实与三段");
		assert.ok(briefs().length === 1, "brief 必须归档（拒收/换手失败后还能人工接手）");
		const events = audit();
		assert.equal(events.at(-1).event, "dispatch");
		assert.equal(events.at(-1).via, "auto", "plugin 提交不是 tool 通道");
		// pending 已置位：settle 时派发裸 /handoff-new，命令通道换手
		await host.emit("agent_settled", {});
		assert.deepEqual(host.sent, [{ text: "/handoff-new", opts: { deliverAs: "followUp", expandPromptTemplates: true } }]);
		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		// 默认 `kickoffMode:"pointer"`：kickoff 只带指针，「已完成/剩余/卡人」三段在落盘文件里，
		// 不会一次性压到新会话的规划之前。
		const kickoff = host.calls.sendUserMessage[0].text;
		assert.ok(kickoff.includes(submitted.briefFile), "kickoff 指向归档的 brief");
		assert.equal(kickoff.includes(TODO), false, "待办不直接进 kickoff");
		const saved = readFileSync(submitted.briefFile, "utf8");
		assert.ok(saved.includes(DONE), "已完成清单在文件里");
		assert.ok(saved.includes(TODO), "剩余待办在文件里");
		assert.ok(saved.includes("等 CI 凭据"), "卡人项在文件里");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("submit(kind:auto)：到线自动交接的 brief 写明读数；rpc 下拒收但把 brief 归档", async () => {
	const tui = await setup();
	try {
		const r = await tui.provider.submit(tui.host.ctx, { kind: "auto", percent: 37.5, threshold: 35 });
		assert.equal(r.ok, true);
		const saved = readFileSync(join(tui.agent.dir, "state", "agent-handoff", "briefs", tui.briefs()[0]), "utf8");
		assert.match(saved, /37\.5%.*≥ 35%/);
	} finally {
		tui.agent.cleanup();
		clearSwitchEnv();
	}
	const rpc = await setup({ mode: "rpc" });
	try {
		const r = await rpc.provider.submit(rpc.host.ctx, { kind: "auto", percent: 40, threshold: 35 });
		assert.equal(r.ok, false);
		assert.equal(r.reason, "not-tui");
		assert.ok(r.briefFile && existsSync(r.briefFile), "结构性拒收也要保住 brief");
		const last = rpc.audit().at(-1);
		assert.equal(last.event, "refuse");
		assert.equal(last.reason, "not-tui");
		assert.equal(last.via, "auto");
	} finally {
		rpc.agent.cleanup();
		clearSwitchEnv();
	}
});

test("pending 生命周期：before_agent_start 丢弃并留审计；再提交不被幽灵 pending 挡住", async () => {
	const { agent, host, provider, audit } = await setup();
	try {
		assert.equal((await provider.submit(host.ctx, { kind: "renew", done: DONE })).ok, true);
		assert.ok(provider.pending());
		await host.emit("before_agent_start", {});
		assert.equal(provider.pending(), undefined, "新的一轮开始时旧的待派发交棒不许留到这一轮");
		assert.equal(audit().at(-1).event, "refuse");
		assert.equal(audit().at(-1).reason, "new-turn");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("pending 悬挂兜底：到点清掉 + 审计 pending-lost（不静默挂着）", async () => {
	const { agent, host, provider, audit } = await setup();
	process.env.PI_AGENT_HANDOFF_PENDING_MS = "30";
	try {
		assert.equal((await provider.submit(host.ctx, { kind: "renew", done: DONE })).ok, true);
		const deadline = Date.now() + 2_000;
		while (provider.pending() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		assert.equal(provider.pending(), undefined, "兜底到点必须清 pending");
		assert.equal(audit().at(-1).reason, "pending-lost");
	} finally {
		delete process.env.PI_AGENT_HANDOFF_PENDING_MS;
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("重试路径：换手被取消（回滚把 pending 放回去）后再提交，覆盖可查（pending-replaced）", async () => {
	const { agent, host, provider, audit } = await setup({ cancelled: 1 });
	try {
		await provider.submit(host.ctx, { kind: "renew", done: DONE });
		const firstBytes = Buffer.byteLength(provider.pending().brief, "utf8");
		await host.emit("agent_settled", {});
		await host.command(""); // 第一次换手被 session_before_switch 挡下 ⇒ rollback 把 pending 放回去
		assert.ok(provider.pending(), "取消后 pending 必须回来（否则「马上重试」是空话）");
		const retry = await provider.submit(host.ctx, { kind: "renew", done: DONE, todo: TODO });
		assert.equal(retry.ok, true, "回滚也把去抖时钟还原了，所以重试不被 15 s 挡住");
		const events = audit().filter((e) => e.reason === "pending-replaced");
		assert.equal(events.length, 1);
		assert.equal(events[0].briefBytes, firstBytes, "记的是被替换掉的那一份");
		assert.ok(provider.pending().brief.includes(TODO), "最后一份生效");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("session_shutdown：清 pending 并摘掉全局 provider（不留给下一个实例/测试）", async () => {
	const { agent, host, provider, audit } = await setup();
	try {
		await provider.submit(host.ctx, { kind: "renew", done: DONE });
		await host.emit("session_shutdown", {});
		assert.equal(lookupHandoffProvider(), undefined);
		assert.equal(audit().at(-1).reason, "session-shutdown");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
		delete globalThis[HANDOFF_PROVIDER_KEY];
	}
});

// ---------------------------------------------------------------- audit.log 的 goal 口径
// hub 侧在 `handoffs.json` 的 `links[<id>].goal` 落同样的值（≤200 字符），混合链下客户端两边都能取到；
// 两条通道（hub POST 与 TUI pending）都必须写，否则「网页看得到、TUI 看不到」。
test("审计写 goal：tool 通道 ≤200 字符截断；hub 通道在 dispatch 里带同一个值", async () => {
	const auditMod = await import("../src/audit-log.ts");
	// 口径单点：trim + 截断 + 空串不写
	assert.equal(auditMod.clampGoal("  ship 0.1.0  "), "ship 0.1.0");
	assert.equal(auditMod.clampGoal("x".repeat(500)).length, auditMod.AUDIT_GOAL_MAX_CHARS);
	assert.equal(auditMod.clampGoal(""), undefined);
	assert.equal(auditMod.clampGoal(undefined), undefined);
	assert.equal(auditMod.clampGoal(123), undefined, "非字符串一律不写（不把 number 塞进审计）");

	// tool 通道：真实落盘的一行
	const { agent, host, provider, audit: events } = await setup({ sessionId: "session-goal-1" });
	try {
		const goal = `goal-${"y".repeat(400)}`;
		const brief = `Hand the release notes to a fresh session: read ${DONE} and ${TODO}, then verify with npm run validate.`;
		const out = await provider.submit(host.ctx, { kind: "tool", brief, goal });
		assert.equal(out.ok, true);
		const dispatch = events().filter((e) => e.event === "dispatch").at(-1);
		assert.equal(dispatch.goal.length, auditMod.AUDIT_GOAL_MAX_CHARS, "审计里的 goal 必须截断到同一上限");
		assert.ok(dispatch.goal.startsWith("goal-yyy"), "截断只砍尾巴，不换内容");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("brief 只附带显式 acceptance + 上一会话 jsonl 来源；不再自动抄 taskboard 快照/未收尾项", async () => {
	const { agent, host, provider } = await setup({ sessionId: "session-accept-1" });
	try {
		const brief = `Ship the release notes: read ${DONE}, then verify with npm run validate.`;
		const out = await provider.submit(host.ctx, {
			kind: "tool",
			brief,
			acceptance: "npm run validate rc=0",
		});
		assert.equal(out.ok, true);
		const saved = readFileSync(out.briefFile, "utf8");
		assert.ok(saved.includes(brief));
		assert.match(saved, /## 验收标准（acceptance）/);
		assert.ok(saved.includes("npm run validate rc=0"));
		assert.equal(saved.includes("## 任务板快照"), false, "不再自动抄 taskboard 快照");
		assert.equal(saved.includes("## 未收尾项"), false, "不再自动抄未收尾项");
		assert.match(saved, /## 上一个会话\n- jsonl: /, "保留上一会话 jsonl 来源");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("手写 brief + human：并入 `## 卡人的项（不要再试，等用户）`，审计记 humanProvided", async () => {
	const { agent, host } = await setup({ sessionId: "session-human-1" });
	try {
		const brief = `Ship the release notes: read ${DONE}, then verify with npm run validate.`;
		const result = await host.tool({ brief, human: "等用户重启设备" });
		assert.equal(result.isError, undefined, result.content[0].text);
		const saved = readFileSync(result.details.briefFile, "utf8");
		assert.ok(saved.includes(brief));
		assert.match(saved, /## 卡人的项（不要再试，等用户）\n等用户重启设备/);
		const audit = () => {
			const file = auditPath(join(agent.dir, "state", "agent-handoff"));
			return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
		};
		const dispatch = audit().filter((e) => e.event === "dispatch").at(-1);
		assert.equal(dispatch.humanProvided, true, "审计记录 human 已并入（不改变其它字段语义）");
		assert.equal(dispatch.briefSource, "written");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("手写 brief 正文已有 `## 卡人的项` 时不再重复追加 human 小节", async () => {
	const { agent, host } = await setup({ sessionId: "session-human-2" });
	try {
		const brief = `Ship the release notes: read ${DONE}.\n\n## 卡人的项（不要再试，等用户）\n原卡人项`;
		const result = await host.tool({ brief, human: "等用户重启设备" });
		assert.equal(result.isError, undefined, result.content[0].text);
		const saved = readFileSync(result.details.briefFile, "utf8");
		assert.equal(saved.split("## 卡人的项").length - 1, 1, "正文已有该节则不重复");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("手写 brief 正文已有验收段且未传 acceptance ⇒ 不再输出「未显式给出 acceptance」", async () => {
	const { agent, host, provider } = await setup({ sessionId: "session-accept-2" });
	try {
		const withAcc = `Ship the release notes: read ${DONE}.\n\n## 验收\nnpm run validate rc=0`;
		const out = await provider.submit(host.ctx, { kind: "tool", brief: withAcc });
		assert.equal(out.ok, true);
		const saved = readFileSync(out.briefFile, "utf8");
		assert.equal(/未显式给出 acceptance/.test(saved), false, "正文已有验收段，不再报假阴");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("未传 acceptance 也不再自动注入「未显式给出 acceptance」", async () => {
	const { agent, host, provider } = await setup({ sessionId: "session-accept-3" });
	try {
		const noAcc = `Ship the release notes: read ${DONE}, then verify with npm run validate.`;
		const out = await provider.submit(host.ctx, { kind: "tool", brief: noAcc });
		assert.equal(out.ok, true);
		const saved = readFileSync(out.briefFile, "utf8");
		assert.equal(saved.includes("未显式给出 acceptance"), false);
		assert.equal(saved.includes("## 任务板快照"), false);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("closingGate:block 遇到脏工作区拒收（unclosed-work）；warn 不阻断也不把自动采集抄进 brief", async () => {
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { execFileSync } = await import("node:child_process");
	const cwd = mkdtempSync(join(tmpdir(), "handoff-gate-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd });
		writeFileSync(join(cwd, "dirty.txt"), "uncommitted\n");
		const brief = `Ship the release notes: read ${DONE}, then verify with npm run validate.`;
		const blocked = await setup({ cwd, config: { closingGate: "block" }, sessionId: "sess-gate-1" });
		try {
			const r = await blocked.provider.submit(blocked.host.ctx, { kind: "tool", brief });
			assert.equal(r.ok, false);
			assert.equal(r.reason, "unclosed-work");
			assert.match(r.message, /脏工作区/);
		} finally {
			blocked.agent.cleanup();
			clearSwitchEnv();
		}
		const warn = await setup({ cwd, config: { closingGate: "warn" } });
		try {
			const r = await warn.provider.submit(warn.host.ctx, { kind: "tool", brief });
			assert.equal(r.ok, true);
			const saved = readFileSync(r.briefFile, "utf8");
			assert.equal(saved.includes("脏工作区"), false, "warn 不再把自动采集的脏工作区抄进 brief");
		} finally {
			warn.agent.cleanup();
			clearSwitchEnv();
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
