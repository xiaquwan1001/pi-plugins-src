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
import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { appendHandoffAudit, auditPath, readConfigVerdict, readHandoffAudit, readSwapConfirmation } from "../src/audit-log.ts";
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

// 现场形状（w4 渲染真流程截图）：换手成功后宿主把命令拿到的 ctx 判死（`ExtensionRunner.assertActive`），
// 而 `swapped` 这条审计是 `ctx.newSession()` **之后**才写的，旧代码在那里读 `ctx.cwd` ⇒ 用户每次交接都会在
// TUI 里看到 `Extension "command:handoff-new" error: This extension ctx is stale after session replacement`。
// 阴性控制：把入口快照改回 `cwd: ctx.cwd`（活 ctx）⇒ 这条红；还原 ⇒ 绿。
// 后半段的 `cwd`/`sessionId` 断言钉的是「快照是换手**前**的值」，不是换手后补的。
test("换手成功后 ctx 已失效 ⇒ 命令不抛，swapped 仍带换手前的 cwd/sessionId", async () => {
	const BEFORE_SESSION = "aaaaaaaa-1111-2222-3333-444444444444";
	const { agent, host, read } = await setup({ staleCtx: true, cwd: "/tmp/work-before", sessionId: BEFORE_SESSION });
	try {
		await host.command(BRIEF); // 旧代码在这里 rejects（stale ctx），TUI 显示成一条 command error
		assert.throws(() => host.ctx.cwd, /stale after session replacement/, "前置：换手后 ctx 真的失效了（否则这条是假绿）");
		const events = read();
		assert.deepEqual(
			events.map((e) => e.event),
			["dispatch", "swapped"],
			"换手照旧落账：审计不许因为 ctx 失效而丢",
		);
		assert.equal(events[1].cwd, "/tmp/work-before", "记的是换手前的 cwd");
		assert.equal(events[1].sessionId, BEFORE_SESSION, "记的是被换掉的那个会话");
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

// A3-P2-2：三条派发路径各留一条 `dispatch`，`via` 分得开（`command` | `tool` | `auto`）。
// 阴性控制：把工具里那条 `via:"tool"` 删掉 ⇒ 第一条断言红；把命令里的 `via = replay ? "auto" : "command"`
// 改回写死 `"command"` ⇒ 第二条（`auto`）红 —— 那正是「16 次派发但两侧日志对不上账」的形状。
test("三条派发路径各一条 dispatch：tool（记 brief）/ auto（agent_settled 派发）/ command（打字或 pi-auto）", async () => {
	const { agent, host, read } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		assert.deepEqual(read().map((e) => [e.event, e.via]), [["dispatch", "tool"]], "工具记下 brief 那一刻");

		// 真宿主把 `agent_settled` 里发的裸 `/handoff-new` 送回命令面 ⇒ 同一次交接的第二次落账（replay）
		await host.emit("agent_settled", {});
		await host.command("");
		const events = read().map((e) => [e.event, e.via, e.replay ?? null]);
		assert.deepEqual(events, [
			["dispatch", "tool", null],
			["dispatch", "auto", true],
			["swapped", "auto", true],
		]);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("命令通道被打字/被 pi-auto 派发 ⇒ via=command（不是 tool 的 replay）", async () => {
	const { agent, host, read } = await setup();
	try {
		await host.command(BRIEF);
		const [dispatch] = read();
		assert.equal(dispatch.via, "command");
		assert.equal(dispatch.replay, false);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// 交棒确认写侧（第 7 轮决策 7）：`/handoff-new` 派发时写 `last-handoff.json`，新会话 `session_start` 读到
// 同 cwd 的记录 ⇒ `swapped`（带 fromPid/fromSessionId）并删文件。阴性控制：把 `session_start` 里的
// `consume` 删掉 ⇒ 这条红（没有 swapped、文件还在）。
test("新会话 session_start 读到同 cwd 的 last-handoff.json ⇒ swapped 带 fromPid/fromSessionId 且删文件", async () => {
	const { agent, host, read } = await setup();
	const file = join(agent.dir, "state", "agent-handoff", "last-handoff.json");
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});
		await host.command("");
		assert.ok(existsSync(file), "派发成功就写下那份记录（协议：覆盖式，只留最后一次）");
		const dispatched = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(dispatched.fromPid, process.pid, "同一进程换手：pid 不变");
		assert.match(dispatched.fromSessionId, /^01234567/, "记的是被换掉的那个会话");

		// 换手后的新会话：同 pid、另一个 sessionId
		const replacement = {
			...host.newCtx(),
			sessionManager: { getSessionId: () => "fedcba98-7654-3210-fedc-ba9876543210", getSessionFile: () => "/tmp/replacement.jsonl" },
		};
		await host.emit("session_start", {}, replacement);
		const swapped = read().filter((e) => e.event === "swapped" && e.fromPid !== undefined);
		assert.equal(swapped.length, 1, "回读记录是换手成功的现场证据");
		assert.equal(swapped[0].fromPid, process.pid);
		assert.equal(swapped[0].fromSessionId, dispatched.fromSessionId);
		assert.equal(swapped[0].sessionId, "fedcba98-7654-3210-fedc-ba9876543210", "新会话自己也要在审计里");
		assert.equal(existsSync(file), false, "确认过就删（只留最后一次）");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("交棒确认：cwd 不一致的记录不记 swapped、也不删（那是别的项目的交棒）", async () => {
	const { agent, host, read } = await setup();
	try {
		const file = agent.writeLastHandoff(Date.now(), { cwd: "/tmp/other-project", fromSessionId: "old-session" });
		await host.emit("session_start", {}, host.newCtx());
		assert.deepEqual(read().filter((e) => e.event === "swapped"), [], "cwd 不同的记录与本次会话无关");
		assert.equal(existsSync(file), true, "别的项目的去抖基线不能被我删掉");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- 审计 verdict 通道读侧（ticket 03）
//
// 生产里旧侧与替换侧是**两个扩展实例**（换会话会重新实例化扩展），进程内没有共享通道 ——
// 审计文件是唯一的跨实例载体（spec §6.2.1「insofar as the host API allows」）。替换侧的终态
// 宣告（`config-applied` = verified / `config-apply-failed` = failed）按 `(cwd, fromSessionId)`
// 作用域到一次交接尝试：`fromSessionId` 是被交棒的那个会话，两侧写的 verdict 行都带它。
// 读侧同步、永不抛（审计失败不许挡交接；最坏是安全拒收）。

const VERDICT_TARGET = {
	model: { provider: "anthropic", id: "claude-opus-4-1" },
	thinking: "high",
	modelSource: "inherit",
	thinkingSource: "inherit",
};

test("verdict 读侧：缺省即未决，failed 单向终态，作用域到 (cwd, fromSessionId)", () => {
	const agent = makeAgentDir();
	const stateDir = join(agent.dir, "state", "agent-handoff");
	try {
		// 文件不存在 ⇒ [] / undefined / false：绝不抛，绝不把「没有」读成「成功」。
		assert.deepEqual(readHandoffAudit(stateDir), [], "文件不存在 ⇒ 空列表");
		assert.equal(readConfigVerdict(stateDir, "/tmp/work", "old-session"), undefined, "没记录 ⇒ 未决（⇒ 扣下 kickoff）");
		assert.equal(readSwapConfirmation(stateDir, "/tmp/work", "old-session"), false);

		// dispatch / refuse / 普通 swapped 不参与 verdict。
		appendHandoffAudit(stateDir, { event: "dispatch", via: "tool", cwd: "/tmp/work", sessionId: "old-session" });
		appendHandoffAudit(stateDir, { event: "refuse", via: "command", cwd: "/tmp/work", sessionId: "old-session", reason: "debounce" });
		assert.equal(readConfigVerdict(stateDir, "/tmp/work", "old-session"), undefined, "dispatch/refuse 不是配置 verdict");

		// 替换侧宣告应用成功 ⇒ verified。
		appendHandoffAudit(stateDir, {
			event: "config-applied",
			via: "auto",
			cwd: "/tmp/work",
			sessionId: "new-session",
			fromSessionId: "old-session",
			target: VERDICT_TARGET,
		});
		assert.equal(readConfigVerdict(stateDir, "/tmp/work", "old-session"), "verified");

		// failed 是单向终态：旧侧的 apply-timeout 宣告之后，哪怕替换侧迟到的 resolved 再写
		// config-applied，verdict 也保持 failed（「failed → verified 不许发生」）。
		appendHandoffAudit(stateDir, {
			event: "config-apply-failed",
			via: "command",
			cwd: "/tmp/work",
			sessionId: "old-session",
			fromSessionId: "old-session",
			reason: "apply-timeout",
			target: VERDICT_TARGET,
		});
		assert.equal(readConfigVerdict(stateDir, "/tmp/work", "old-session"), "failed");
		appendHandoffAudit(stateDir, {
			event: "config-applied",
			via: "auto",
			cwd: "/tmp/work",
			sessionId: "new-session",
			fromSessionId: "old-session",
			target: VERDICT_TARGET,
		});
		assert.equal(readConfigVerdict(stateDir, "/tmp/work", "old-session"), "failed", "failed 终态：后来的 verified 不许翻盘");

		// 作用域：别的会话 / 别的 cwd 看不到这条 verdict（一次尝试一条通道）。
		assert.equal(readConfigVerdict(stateDir, "/tmp/work", "other-session"), undefined);
		assert.equal(readConfigVerdict(stateDir, "/tmp/other", "old-session"), undefined);

		// 坏行不拖垮 verdict 读（审计是追加式 JSONL，一行坏不能全废）。
		appendFileSync(auditPath(stateDir), "{not json\n");
		assert.equal(readConfigVerdict(stateDir, "/tmp/work", "old-session"), "failed", "坏行跳过，好行照读");
		assert.ok(readHandoffAudit(stateDir).length >= 5, "verdict 行仍在");

		// 换手确认（session_start 的 swapped，带 fromPid/fromSessionId）同样按作用域读。
		assert.equal(readSwapConfirmation(stateDir, "/tmp/work", "old-session"), false, "还没有确认行");
		appendHandoffAudit(stateDir, {
			event: "swapped",
			via: "auto",
			cwd: "/tmp/work",
			sessionId: "new-session",
			fromPid: process.pid,
			fromSessionId: "old-session",
		});
		assert.equal(readSwapConfirmation(stateDir, "/tmp/work", "old-session"), true);
		assert.equal(readSwapConfirmation(stateDir, "/tmp/work", "other-session"), false, "作用域外看不到");
	} finally {
		agent.cleanup();
	}
});

test("config-apply-failed 形状（§7.1 target-vs-actual）：append 后原样读回", () => {
	const agent = makeAgentDir();
	const stateDir = join(agent.dir, "state", "agent-handoff");
	try {
		appendHandoffAudit(stateDir, {
			event: "config-apply-failed",
			via: "command",
			cwd: "/tmp/work",
			sessionId: "old-session",
			fromSessionId: "old-session",
			reason: "readback-mismatch",
			target: VERDICT_TARGET,
			actual: { model: { provider: "openai", id: "gpt-5-codex" }, thinking: "low" },
		});
		const [line] = readHandoffAudit(stateDir);
		assert.equal(line.event, "config-apply-failed", "§9 新增审计词汇（只增不改）");
		assert.equal(line.reason, "readback-mismatch");
		assert.deepEqual(line.target, VERDICT_TARGET, "target = 交棒时捕获的目标配置");
		assert.deepEqual(line.actual, { model: { provider: "openai", id: "gpt-5-codex" }, thinking: "low" }, "actual = 替换会话的实况读回");
		assert.equal(line.fromSessionId, "old-session", "verdict 行按 fromSessionId 作用域到这次交接");
		assert.match(line.ts, /^\d{4}-\d{2}-\d{2}T/, "时刻口径与既有审计一致");
	} finally {
		agent.cleanup();
	}
});
