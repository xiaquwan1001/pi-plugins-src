// pi-auto 门禁（1.0 精简后）：会话内 idle 轻推 / 开关 / 交接 / 夜间提醒 / 计时器 / 后台命令。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createHost, sleep, waitFor } from "./helpers.mjs";
import {
	envDefaultOn,
	formatLocal,
	HANDOFF_DEFAULT_AT,
	handoffStage,
	handoffThreshold,
	IDLE_NUDGE_DEFAULT_MS,
	idleNudgeDelay,
	idleNudgeMax,
	idleNudgeMs,
	inChildProcess,
	initialKeepAlive,
	isBootSession,
	localDate,
	mailboxRoot,
	MAX_TIMER_MS,
	mechanicalBrief,
	nextNightAt,
	nightMinute,
	nightText,
	parseAfter,
	readJobs,
	readTimers,
	renewBrief,
	shellQuote,
	slugFor,
	statePath,
	timersPath,
} from "../src/state.ts";

// ---------------------------------------------------------------- 基础判据

test("子代理 / async runner 进程不参与", () => {
	const saved = process.env.PI_SUBAGENT_CHILD;
	try {
		process.env.PI_SUBAGENT_CHILD = "1";
		assert.equal(inChildProcess(), true);
	} finally {
		if (saved === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = saved;
	}
	assert.equal(inChildProcess({}), false);
});

test("默认开关：首装默认开；自动化会话恒开；defaultOn=false 的手开会话关", () => {
	assert.equal(envDefaultOn({}), true);
	assert.equal(envDefaultOn({ PI_AUTO_DEFAULT_ON: "0" }), false);
	assert.equal(initialKeepAlive(null, false, {}), true);
	assert.equal(initialKeepAlive({ version: 1, installedAt: "", defaultOn: false }, false, {}), false);
	assert.equal(initialKeepAlive({ version: 1, installedAt: "", defaultOn: false }, true, {}), true);
	assert.equal(isBootSession({ PI_AUTO_SESSION_ID: "x" }), true);
	assert.equal(isBootSession({}), false);
});

test("纯函数：slug / 本地时刻 / shell 转义", () => {
	assert.equal(slugFor("/home/x"), "home-x");
	assert.match(formatLocal(new Date(2026, 0, 2, 3, 4)), /^2026-01-02 03:04$/);
	assert.equal(shellQuote("a'b"), `'a'\\''b'`);
	assert.equal(localDate(new Date(2026, 0, 2, 23, 0)), "2026-01-02");
});

test("parseAfter：认 25m / 90s / 2h / 150分钟 / 1天 / 40ms，拒绝裸数字", () => {
	const base = new Date(0);
	assert.equal(parseAfter("25m", base).getTime(), 25 * 60_000);
	assert.equal(parseAfter("90s", base).getTime(), 90_000);
	assert.equal(parseAfter("2h", base).getTime(), 2 * 3_600_000);
	assert.equal(parseAfter("150分钟", base).getTime(), 150 * 60_000);
	assert.equal(parseAfter("1天", base).getTime(), 86_400_000);
	assert.equal(parseAfter("40ms", base).getTime(), 40);
	assert.throws(() => parseAfter("90", base));
	assert.equal(MAX_TIMER_MS, 7 * 86_400_000);
});

// ---------------------------------------------------------------- idle 轻推

test("不做 loop：settle 不续轮，只排一次 idle 轻推（默认 5m）", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		const [settleResult] = await h.settle("completed");
		assert.equal(settleResult, undefined);
		assert.ok(h.state().idleDueAt, "应排上下一次 idle");
		const delay = Date.parse(h.state().idleDueAt) - Date.now();
		assert.ok(Math.abs(delay - IDLE_NUDGE_DEFAULT_MS) < 5_000, `idle 默认 5m，实际 ${delay}ms`);
	} finally {
		h.cleanup();
	}
});

test("idle 到点经 pi-mailbox 推一次：×3 退避、当天最多 3 次后闭嘴", async () => {
	const h = createHost({ boot: true });
	try {
		process.env.PI_AUTO_IDLE_NUDGE = "20ms";
		process.env.PI_AUTO_IDLE_NUDGE_MAX = "3";
		await h.boot();
		for (let i = 1; i <= 3; i++) {
			await h.settle("completed");
			assert.ok(await waitFor(() => h.inbox().filter((m) => m.kind === "idle").length >= i), `第 ${i} 次 idle 应投递`);
		}
		await h.settle("completed");
		await sleep(120);
		assert.equal(h.inbox().filter((m) => m.kind === "idle").length, 3, "用尽后不再推");
		assert.match(h.audit(), /idle-exhausted/);
	} finally {
		h.cleanup();
	}
});

test("idle 可关；有等待件（计时器/后台命令）时不叠推；重新 on 重置当天次数", async () => {
	const h = createHost({ boot: true });
	try {
		process.env.PI_AUTO_IDLE_NUDGE = "20ms";
		await h.boot();
		await h.callTool("auto_switch", { action: "off" });
		await h.settle("completed");
		assert.equal(h.state().keepAlive, false);
		assert.ok(!h.state().idleDueAt, "off 后不排 idle");

		await h.callTool("auto_switch", { action: "on" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		await h.settle("completed");
		assert.ok(!h.state().idleDueAt, "有计时器时不排 idle");
		assert.match(h.audit(), /timer-wait/);

		await h.callTool("auto_timer", { action: "cancel", id: "all" });
		await h.settle("completed");
		assert.ok(h.state().idleDueAt);
		assert.match(h.audit(), /idle-reset/);
	} finally {
		h.cleanup();
	}
});

test("idle 纯函数：默认 5m、上限 3、退避 ×3", () => {
	assert.equal(idleNudgeMs({}), 5 * 60_000);
	assert.equal(idleNudgeMax({}), 3);
	assert.equal(idleNudgeDelay(0, 60_000, 3), 60_000);
	assert.equal(idleNudgeDelay(1, 60_000, 3), 180_000);
	assert.equal(idleNudgeDelay(2, 60_000, 3), 540_000);
	assert.equal(idleNudgeDelay(3, 60_000, 3), null);
});

// ---------------------------------------------------------------- 错误/中断轻推

test("aborted 不轻推；已排的错误轻推被作废", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		await h.settle("error");
		await h.settled(true);
		await sleep(60);
		assert.equal(h.inbox().length, 0, "人按 Esc 后不该再响");
		assert.match(h.audit(), /nudge-skip/);
	} finally {
		h.cleanup();
	}
});

test("错误轻推有上限（默认 3），用尽即闭嘴", async () => {
	const h = createHost({ boot: true });
	try {
		process.env.PI_AUTO_NUDGE_DELAY_MS = "5";
		await h.boot();
		for (let i = 0; i < 4; i++) {
			await h.settle("error");
			await h.settled(false);
			await sleep(30);
		}
		const nudges = h.inbox().filter((m) => m.kind === "nudge");
		assert.equal(nudges.length, 3);
		assert.match(h.audit(), /nudge-exhausted/);
	} finally {
		h.cleanup();
	}
});

// ---------------------------------------------------------------- 开关 / 收工

test("auto_switch off = 完整收工信号：撤待响计时器 + 扣下未投递消息；退出删状态", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		assert.equal(readTimers().length, 1);
		// 造一条未投递的 pi-auto 件
		h.inbox(); // noop
		mkdirSync(join(mailboxRoot(), "inbox", String(process.pid)), { recursive: true });
		writeFileSync(
			join(mailboxRoot(), "inbox", String(process.pid), "1-x.json"),
			JSON.stringify({ text: "旧指令", from: "pi-auto", cwd: h.ctx.cwd, kind: "idle" }),
		);
		const res = await h.callTool("auto_switch", { action: "off" });
		assert.match(res.content[0].text, /已收工/);
		assert.equal(readTimers().length, 0, "计时器撤掉");
		assert.equal(h.inbox().length, 0, "未投递件扣下");
		await h.shutdown("quit");
		assert.equal(existsSync(statePath(process.pid)), false, "收工后真退出删状态文件");
	} finally {
		h.cleanup();
	}
});

test("保持 on 的会话退出时保留状态文件（供下次回灌）", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		await h.shutdown("quit");
		assert.equal(existsSync(statePath(process.pid)), true);
	} finally {
		h.cleanup();
	}
});

test("/auto 命令与 status", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		await h.commands.auto.handler("status", h.ctx);
		assert.match(h.notifies.at(-1).text, /keepAlive=true/);
		const st = await h.callTool("auto_switch", { action: "status" });
		assert.match(st.content[0].text, /计时器=0/);
	} finally {
		h.cleanup();
	}
});

// ---------------------------------------------------------------- 交接

test("交接判据：阈值默认 35、可 env 覆盖；stage 只到线才提醒、提醒过就升级", () => {
	assert.equal(HANDOFF_DEFAULT_AT, 35);
	assert.equal(handoffThreshold({}), 35);
	assert.equal(handoffThreshold({ PI_AUTO_HANDOFF_AT: "50" }), 50);
	assert.equal(handoffStage(30, 35, 0), 0);
	assert.equal(handoffStage(35, 35, 0), 1);
	assert.equal(handoffStage(45, 35, 1), 2);
});

test("mechanicalBrief：只写仓内可核实事实（指针/提交/工作树），不编状态", () => {
	const brief = mechanicalBrief("/tmp", "s1", 40, 35, () => "");
	assert.match(brief, /上下文 40\.0% ≥ 35%/);
	assert.match(brief, /工作树/);
	assert.doesNotMatch(brief, /已完成/);
});

test("renewBrief：只写「已完成（不要重做）」+「项目剩余（先核实）」+ 指针", () => {
	const brief = renewBrief("/tmp", "s1", { done: "看完批", todo: "docs/TODO.md §2" }, () => "");
	assert.match(brief, /不要重做/);
	assert.match(brief, /docs\/TODO\.md §2/);
	assert.match(brief, /先核实/);
});

test("自动交棒 brief 在 settle 后派 /handoff-new；Esc 撤回", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		const r = await h.callTool("auto_switch", { action: "handoff", done: "做完 A", todo: "做 B" });
		assert.match(r.content[0].text, /交棒/);
		await h.settled(false);
		assert.equal(h.sent.length, 1);
		assert.match(h.sent[0].text, /^\/handoff-new /);
		assert.match(h.sent[0].text, /做完 A/);
	} finally {
		h.cleanup();
	}
});

test("交棒被 Esc 打断 ⇒ 撤回，不换会话", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		await h.callTool("auto_switch", { action: "handoff", done: "做完 A" });
		await h.settled(true);
		assert.equal(h.sent.length, 0);
		assert.match(h.audit(), /renew-cancelled/);
	} finally {
		h.cleanup();
	}
});

test("交棒降级：手开会话 / 缺 done 都不换会话", async () => {
	const h = createHost({ boot: false });
	try {
		await h.boot();
		const skip = await h.callTool("auto_switch", { action: "handoff", done: "做完 A" });
		assert.match(skip.content[0].text, /session_handoff/);
		const fail = await h.callTool("auto_switch", { action: "handoff" });
		assert.equal(fail.isError, true);
	} finally {
		h.cleanup();
	}
});

// ---------------------------------------------------------------- 会话回灌 / 活动刷新

test("换会话回灌：同 pid + 同 cwd 保留 idle 当天预算；procStart 不同不回灌", async () => {
	const h = createHost({ boot: true });
	let dir;
	try {
		dir = h.dir;
		await h.boot();
		process.env.PI_AUTO_IDLE_NUDGE = "20ms";
		await h.settle("completed");
		await waitFor(() => h.inbox().filter((m) => m.kind === "idle").length >= 1);
		const before = h.state();
		assert.equal(before.idleNudges, 1);
		await h.shutdown("reload");
	} finally {
		h.cleanup({ keepFiles: true });
	}
	const h2 = createHost({ boot: true, dir });
	try {
		await h2.boot();
		assert.equal(h2.state().idleNudges, 1, "idle 预算应回灌");
		// 伪造「别人的状态」：pid 相同但 procStart 不同
		const disk = h2.state();
		writeFileSync(statePath(process.pid), `${JSON.stringify({ ...disk, procStart: "999999", idleNudges: 99 })}`);
	} finally {
		h2.cleanup({ keepFiles: true });
	}
	const h3 = createHost({ boot: true, dir });
	try {
		await h3.boot();
		assert.equal(h3.state().idleNudges, undefined, "procStart 不同 ⇒ 不回灌");
	} finally {
		h3.cleanup();
	}
});

test("工具开始也算活动刷新，且按 PI_AUTO_ACTIVITY_TOUCH_MS 节流", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		await h.emit("tool_execution_start", {}); // 第一次必定落盘
		const t0 = h.state().updatedAt;
		await sleep(5);
		await h.emit("tool_execution_start", {});
		assert.equal(h.state().updatedAt, t0, "默认 30s 内不重写");
		process.env.PI_AUTO_ACTIVITY_TOUCH_MS = "0";
		await sleep(5);
		await h.emit("tool_execution_start", {});
		assert.notEqual(h.state().updatedAt, t0, "0 = 每次刷新");
	} finally {
		h.cleanup();
	}
});

test("写盘只剩一个口径：writeState( 只在 session/runtime.ts 的 saveState 里", () => {
	const src = readFileSync(new URL("../src/session/runtime.ts", import.meta.url), "utf8");
	const calls = src.match(/writeState\(/g) ?? [];
	assert.equal(calls.length, 1);
});

// ---------------------------------------------------------------- 计时器

test("auto_timer：set 落盘、list 看得到、cancel 清掉；超过 7 天退回", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		const set = await h.callTool("auto_timer", { action: "set", after: "2h", note: "看批" });
		assert.match(set.content[0].text, /计时器已排/);
		assert.equal(readTimers().length, 1);
		const list = await h.callTool("auto_timer", { action: "list" });
		assert.match(list.content[0].text, /看批/);
		const tooFar = await h.callTool("auto_timer", { action: "set", after: "8d" });
		assert.equal(tooFar.isError, true);
		await h.callTool("auto_timer", { action: "cancel", id: "all" });
		assert.equal(readTimers().length, 0);
	} finally {
		h.cleanup();
	}
});

test("auto_timer：同 cwd 默认只留一个；stack:true 才并存", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "1h", note: "A" });
		const r = await h.callTool("auto_timer", { action: "set", after: "2h", note: "B" });
		assert.match(r.content[0].text, /已替换/);
		assert.equal(readTimers().length, 1);
		await h.callTool("auto_timer", { action: "set", after: "3h", note: "C", stack: true });
		assert.equal(readTimers().length, 2);
	} finally {
		h.cleanup();
	}
});

test("计时器到点：mailbox 带 cwd/kind/dedupeKey，有效期 20 分钟，并从列表移除", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "30ms", note: "到点" });
		assert.ok(await waitFor(() => h.inbox().some((m) => m.kind === "timer")), "应投递 timer 消息");
		const msg = h.inbox().find((m) => m.kind === "timer");
		assert.equal(msg.cwd, h.ctx.cwd);
		assert.equal(msg.dedupeKey, `timer:${h.ctx.cwd}`);
		const ttl = Date.parse(msg.expiresAt) - Date.parse(msg.ts);
		assert.ok(ttl > 19 * 60_000 && ttl <= 20 * 60_000, `ttl=${ttl}`);
		assert.equal(readTimers().length, 0, "触发后从权威列表移除");
	} finally {
		h.cleanup();
	}
});

test("/timer 命令（TUI）：set / list / cancel 落同一份 timers/<pid>.json", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		await h.commands.timer.handler("2h 看批", h.ctx);
		assert.equal(readTimers().length, 1);
		assert.match(h.notifies.at(-1).text, /计时器已排/);
		await h.commands.timer.handler("list", h.ctx);
		assert.match(h.notifies.at(-1).text, /看批/);
		await h.commands.timer.handler("cancel all", h.ctx);
		assert.equal(readTimers().length, 0);
	} finally {
		h.cleanup();
	}
});

test("重启会话：死 pid 的孤儿计时器文件被清掉", async () => {
	const h = createHost({ boot: true });
	try {
		await h.boot();
		const stateRoot = process.env.PI_AUTO_AGENT_STATE;
		mkdirSync(join(stateRoot, "timers"), { recursive: true });
		writeFileSync(timersPath(999_999), JSON.stringify([{ id: "dead", dueAt: Date.now() + 1e6, note: "x", createdAt: "" }]));
		assert.ok(existsSync(timersPath(999_999)));
		await h.boot();
		assert.equal(existsSync(timersPath(999_999)), false);
		assert.match(h.audit(), /timer-prune/);
	} finally {
		h.cleanup();
	}
});

// ---------------------------------------------------------------- 后台命令

test("auto_bg：起进程、结束带回 rc 与日志尾，并从 list 里移除", async () => {
	const h = createHost({ boot: true, cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		await h.boot();
		const r = await h.callTool("auto_bg", { action: "run", command: "sleep 0.05; echo hello-from-bg; exit 7" });
		assert.match(r.content[0].text, /后台命令已起/);
		assert.equal(readJobs().length, 1);
		assert.ok(await waitFor(() => h.inbox().some((m) => /rc=7/.test(m.text))), "应带回 rc=7");
		const msg = h.inbox().find((m) => /rc=7/.test(m.text));
		assert.match(msg.text, /hello-from-bg/);
		assert.equal(readJobs().length, 0);
	} finally {
		h.cleanup();
	}
});

test("auto_bg：list / tail / cancel（kill 整个进程组）", async () => {
	const h = createHost({ boot: true, cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "50";
		await h.boot();
		const run = await h.callTool("auto_bg", { action: "run", command: "sleep 30" });
		const job = run.details.job;
		const list = await h.callTool("auto_bg", { action: "list" });
		assert.match(list.content[0].text, /running/);
		const tail = await h.callTool("auto_bg", { action: "tail", id: job.id });
		assert.match(tail.content[0].text, /日志/);
		const cancel = await h.callTool("auto_bg", { action: "cancel", id: "all" });
		assert.match(cancel.content[0].text, /已取消 1 条/);
		assert.equal(readJobs().length, 0);
	} finally {
		h.cleanup();
	}
});

// ---------------------------------------------------------------- 信箱 / 夜间

test("mailboxRoot：三个 env 名逐个生效、PI_MAILBOX_DIR 胜、空串退默认", () => {
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "/a" }), "/a");
	assert.equal(mailboxRoot({ PI_AUTO_MAILBOX_DIR: "/b" }), "/b");
	assert.equal(mailboxRoot({ PI_WECHAT_MAILBOX: "/c" }), "/c");
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "/a", PI_AUTO_MAILBOX_DIR: "/b" }), "/a");
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "" }), `${process.env.HOME}/.pi/agent/mailbox`);
});

test("夜间提醒：下一个 23:30 在今天没到就用今天，过了就明天；可关", () => {
	const day = new Date(2026, 0, 2, 10, 0);
	assert.equal(nextNightAt(day, 23 * 60 + 30).getDate(), 2);
	const late = new Date(2026, 0, 2, 23, 40);
	assert.equal(nextNightAt(late, 23 * 60 + 30).getDate(), 3);
});

test("夜间提醒：HH:MM 解析（off 关）+ 正文可核对", () => {
	assert.equal(nightMinute("23:30"), 23 * 60 + 30);
	assert.equal(nightMinute("07:05"), 7 * 60 + 5);
	assert.equal(nightMinute("off"), null);
	assert.equal(nightMinute(""), null);
	assert.equal(nightMinute("24:00"), null);
	assert.equal(nightMinute("坏"), null);
	assert.match(nightText(new Date(2026, 0, 2, 23, 30)), /夜间提醒/);
	assert.match(nightText(), /auto_switch/);
});

test("夜间提醒关掉时不武装（armNight 遇 off 直接返回）", async () => {
	const h = createHost({ boot: true });
	try {
		process.env.PI_AUTO_NIGHT_REMIND = "off";
		await h.boot();
		assert.doesNotMatch(h.audit(), /night-remind/);
	} finally {
		h.cleanup();
	}
});
