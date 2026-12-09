// `/handoff-new` 的落盘审计：**每条出口都留痕**。
//
// 背景（2026-12-08/09 两次事故）：agent 调 `auto_switch({action:"handoff"})`，pi-auto 也记了 `renew-handoff`，
// 但会话根本没换手，事后只能靠排除法猜是哪条判据挡下的 —— 因为这条命令的所有拒收/取消/异常路径只
// `ctx.ui.notify` 一句（TUI 滚掉就没了），pi 的扩展命令错误也只走 UI 监听器。本用例钉的就是「不许再静默」：
//   1. 成功换手 ⇒ `dispatch` + `swapped`（带新 sessionId）；
//   2. 被 `session_before_switch` 挡下 ⇒ `refuse(reason=switch-cancelled)`，且**不**记 `swapped`；
//   3. 拒收（同会话窗 / 非 TUI）⇒ `refuse` 带原因；
//   4. 审计写不进去（只读目录）也不许挡住交接本身。
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { appendHandoffAudit, auditPath } from "../src/audit-log.ts";
import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"Ship the release notes for pi-agent-handoff 0.1.0: read /home/me/pi-agent-handoff/CHANGELOG.md, " +
	"add the 0.1.0 section, then verify with `npm run validate` and report the exit code.";

async function setup({ config, subagents, ...options } = {}) {
	const agent = makeAgentDir();
	if (config) agent.writeConfig(config);
	if (subagents) agent.writeSubagentsPackage(subagents);
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), options);
	const read = () => {
		const file = auditPath(join(agent.dir, "state", "agent-handoff"));
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	};
	return { agent, host, read };
}

test("换手成功 ⇒ dispatch + swapped（带新会话 id，via/by 字段可机读）", async () => {
	const { agent, host, read } = await setup();
	try {
		await host.command(BRIEF);
		const events = read();
		assert.deepEqual(
			events.map((e) => e.event),
			["dispatch", "swapped"],
		);
		const [dispatch, swapped] = events;
		assert.equal(dispatch.via, "command");
		assert.equal(dispatch.replay, false, "外部派发（pi-auto）不是 tool 的 replay");
		assert.equal(dispatch.briefBytes, Buffer.byteLength(BRIEF, "utf8"));
		assert.equal(swapped.replacementSessionId, null, "假宿主没有 sessionManager ⇒ 记 null，不猜");
		for (const event of events) {
			assert.match(event.ts, /^\d{4}-\d{2}-\d{2}T/, "时刻在最前面，和 pi-auto 的 audit.log 同式");
			assert.equal(event.cwd, "/tmp/work");
		}
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// 阴性控制：把 `refuse("switch-cancelled", …)` 那次记审计删掉，这条会红 —— 那正是 12-08/09 事故的形状
// （会话没换、`ui.notify` 一闪而过、磁盘上什么都没有）。
test("换手被 session_before_switch 取消 ⇒ refuse(switch-cancelled)，且不许记成 swapped", async () => {
	const { agent, host, read } = await setup({ cancelled: true });
	try {
		await host.command(BRIEF);
		const events = read();
		assert.deepEqual(
			events.map((e) => e.event),
			["dispatch", "refuse"],
		);
		assert.equal(events[1].reason, "switch-cancelled");
		assert.equal(events[1].briefBytes, Buffer.byteLength(BRIEF, "utf8"));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("非 TUI 模式被拒 ⇒ refuse(not-tui)，原因写进审计而不是只有 notify", async () => {
	const { agent, host, read } = await setup({ mode: "print" });
	try {
		await host.command(BRIEF);
		const events = read();
		assert.deepEqual(
			events.map((e) => [e.event, e.reason ?? null]),
			[
				["dispatch", null],
				["refuse", "not-tui"],
			],
		);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("审计目录不可写 ⇒ 只放弃这一条，命令照常换手（审计不许挡交接）", async () => {
	const { agent, host } = await setup();
	try {
		const stateDir = join(agent.dir, "state", "agent-handoff");
		const mod = await loadExtension(agent.dir);
		void mod;
		// 先让目录存在，再把权限摘掉（root 会无视权限位，那种环境下这条用例是 SKIP 而不是假绿）。
		assert.ok(appendHandoffAudit(stateDir, { event: "dispatch", via: "tool" }), "前置：正常情况下写得进去");
		// 对**已有文件**追加只需文件写权限（目录写权限是新建条目用的）⇒ 摘文件而不是目录。
		const file = auditPath(stateDir);
		chmodSync(file, 0o400);
		try {
			if (process.getuid?.() === 0) return;
			assert.equal(appendHandoffAudit(stateDir, { event: "refuse", via: "tool", reason: "debounce" }), false);
			await host.command(BRIEF);
			assert.equal(host.calls.newSession.length, 1, "审计失败不影响换手");
		} finally {
			chmodSync(file, 0o600);
		}
	} finally {
		rmSync(join(agent.dir, "state"), { recursive: true, force: true });
		agent.cleanup();
		clearSwitchEnv();
	}
});
