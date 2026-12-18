// pi-auto 门禁（2.0 单元化后）：投递/开关/idle/交接/brief/计时器/夜间/后台命令 + 结构不变量。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";

import { spawn } from "node:child_process";

import { createHost, sleep, waitFor } from "./helpers.mjs";

/** 读 pid 的 starttime（与生产侧同一份实现：kit 的 `procStart`）。 */
function procStartOf(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	} catch {
		return undefined;
	}
}

/** pid 是否还活着（测试侧只做 ESRCH 判定；/proc 的 starttime 校验由 kit 负责）。 */
function pidAliveOf(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
import {
	audit,
	bgDeadlineAt,
	bgIndexPath,
	bgRoot,
	bgTimeoutMs,
	DEFAULT_BG_TIMEOUT_MS,
	bootConsumedRoot,
	coalesceMs,
	classifyError,
	createWaker,
	errorNudgeMode,
	errorNudgeText,
	gatewayNudgeDelayMs,
	lastAssistantError,
	nudgeDelay,
	evaluateHandoff,
	evaluateNight,
	formatLocal,
	HANDOFF_DEFAULT_AT,
	handoffCoolingDown,
	handoffMode,
	handoffStage,
	handoffThreshold,
	IDLE_NUDGE_DEFAULT_MS,
	idleNudgeDelay,
	idleNudgeMax,
	idleNudgeMs,
	inChildProcess,
	initialKeepAlive,
	localDate,
	MAX_TIMER_MS,
	mergeWakes,
	nextNightAt,
	nightMinute,
	nightText,
	parseAfter,
	pruneDeadSessionStates,
	readJobs,
	readTimers,
	reminderInput,
	shellQuote,
	statePath,
	timersPath,
	todayKey,
	writeJobs,
} from "../src/contract.ts";
import { createBgUnit } from "../src/units/bg/index.ts";
import { parseNotifyTag } from "pi-plugin-kit";
import { assembleBootBrief } from "../src/policy/boot-brief.ts";
import { handoffNudgeText, handoffUnavailableText } from "../src/policy/handoff-policy.ts";
import { errorNudgeText as nudgeTextOf, idleNudgeText } from "../src/units/session/idle.ts";
import { IDLE_RESUME_TEXT } from "../src/units/session/switch.ts";
import { pruneDeadTimerFiles } from "../src/units/timer/store.ts";

const SRC = new URL("../src/", import.meta.url).pathname;

// ---------------------------------------------------------------- 基础判据

test("子代理 / async runner 进程不参与", () => {
	assert.equal(inChildProcess({ PI_SUBAGENT_CHILD: "1" }), true);
	assert.equal(inChildProcess({ PI_SUBAGENT_DEPTH: "2" }), true);
	assert.equal(inChildProcess({ PI_ASYNC_NATIVE_RUNNER: "1" }), true);
	assert.equal(inChildProcess({}), false);
});

test("默认开关：默认开，`PI_AUTO_DEFAULT_ON=0|off|false|no` 关", () => {
	assert.equal(initialKeepAlive({}), true);
	assert.equal(initialKeepAlive({ PI_AUTO_DEFAULT_ON: "0" }), false);
	assert.equal(initialKeepAlive({ PI_AUTO_DEFAULT_ON: "off" }), false);
	assert.equal(initialKeepAlive({ PI_AUTO_DEFAULT_ON: "1" }), true);
});

test("纯函数：本地时刻 / 日口径 / shell 转义 / 路径", () => {
	assert.match(formatLocal(new Date(2026, 0, 2, 3, 4)), /^2026-01-02 03:04$/);
	assert.equal(localDate(new Date(2026, 0, 2, 23, 0)), "2026-01-02");
	assert.equal(shellQuote("a'b"), `'a'\\''b'`);
	process.env.PI_AUTO_AGENT_STATE = "/tmp/pi-auto-x";
	try {
		assert.equal(statePath(7), "/tmp/pi-auto-x/session-7.json");
		assert.equal(timersPath(7), "/tmp/pi-auto-x/timers/7.json");
	} finally {
		delete process.env.PI_AUTO_AGENT_STATE;
	}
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

// ---------------------------------------------------------------- 投递（waker）

test("waker：单条原样投递；多条合并成「汇总 N 条」；任一条 followUp 即整批 followUp", async () => {
	const sent = [];
	const w = createWaker((text, opts) => sent.push({ text, opts }), { coalesceMs: 0 });
	w.wake({ text: "A", kind: "timer", cwd: "/p" });
	w.wake({ text: "B", kind: "bg", cwd: "/p", deliverAs: "followUp" });
	assert.ok(await waitFor(() => sent.length === 1));
	assert.equal(sent.length, 1, "同一窗口只注入一次");
	assert.match(sent[0].text, /^【pi:batch】/);
	assert.match(sent[0].text, /同批 2 条/);
	assert.match(sent[0].opts.deliverAs, /followUp/);
	w.dispose();
});

test("waker：dedupeKey 就地替换；clear(cwd) 只扣这个目录的", async () => {
	const sent = [];
	const w = createWaker((text) => sent.push(text), { coalesceMs: 0 });
	w.wake({ text: "旧", dedupeKey: "timer:/p", cwd: "/p" });
	w.wake({ text: "新", dedupeKey: "timer:/p", cwd: "/p" });
	w.wake({ text: "别的目录", cwd: "/q" });
	assert.equal(w.pending().length, 2);
	assert.equal(w.clear("/p"), 1);
	assert.ok(await waitFor(() => sent.length === 1));
	assert.equal(sent[0], "别的目录");
	w.dispose();
});

test("waker：无 deliverAs 的唤醒在 streaming 时也带 steer（回归：Agent is already processing）", async () => {
	const sent = [];
	// 模拟 pi：streaming 时没有 deliverAs 就抛错
	const w = createWaker((text, opts) => {
		if (!opts?.deliverAs) throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
		sent.push({ text, opts });
	}, { coalesceMs: 0 });
	w.wake({ text: "timer", kind: "timer", cwd: "/p" });
	assert.ok(await waitFor(() => sent.length === 1));
	assert.equal(sent[0].opts.deliverAs, "steer");
	w.dispose();
});

test("waker：发送端抛错不炸定时器（记审计）", async () => {
	const w = createWaker(
		() => {
			throw new Error("session closed");
		},
		{ coalesceMs: 0, onError: () => undefined },
	);
	w.wake({ text: "x" });
	await sleep(20);
	assert.equal(w.flush(), 0);
	w.dispose();
});

test("mergeWakes：单条不加抬头；多条按顺序编号", () => {
	assert.deepEqual(mergeWakes([{ text: "A" }]), { text: "A", deliverAs: "steer" });
	const merged = mergeWakes([{ text: "A" }, { text: "B", deliverAs: "followUp" }]);
	assert.match(merged.text, /1\) A\n2\) B/);
	assert.equal(merged.deliverAs, "followUp");
	assert.equal(coalesceMs({ PI_AUTO_WAKE_MS: "0" }), 0);
	assert.equal(coalesceMs({}), 50);
});

// ---------------------------------------------------------------- 消息来源标签（notify tag）
// 口径：本包注入的每一条消息都必须以 `【pi:auto:<kind>】` 开头 —— 这是「用户自己敲的话 vs 插件叫醒」
// 唯一机械可判的依据（标签语法在 `pi-plugin-kit`，机检正则同那里）。新增/改文案时这条表要一起改。
test("契约：pi-auto 注入的每条消息都以 【pi:auto:<kind>】 开头（kind 可机读）", async () => {
	const cases = [
		["idle", () => idleNudgeText(1, 3, 5)],
		["nudge", () => nudgeTextOf("error", 1)],
		["nudge", () => nudgeTextOf("error", 1, "gateway", "ECONNRESET")],
		["resume", () => IDLE_RESUME_TEXT],
		["nightly", () => nightText(new Date("2026-12-10T23:30:00+08:00"))],
		["handoff", () => handoffNudgeText(40, 35, 1)],
		["handoff-escalate", () => handoffNudgeText(40, 35, 2)],
		["handoff-unavailable", () => handoffUnavailableText({ mode: "rpc", reason: "not-tui" })],
		["boot", () => assembleBootBrief({ inbox: "开机待办：跑门禁", pointers: [] })],
	];
	for (const [kind, text] of cases) {
		const tag = parseNotifyTag(text());
		assert.ok(tag, `${kind}：文案必须以来源标签开头，实际：「${String(text()).slice(0, 40)}」`);
		assert.deepEqual({ source: tag.source, kind: tag.kind }, { source: "auto", kind }, `${kind}：标签口径`);
	}
});

// ---------------------------------------------------------------- idle 轻推

test("不做 loop：settle 不续轮，只排一次 idle 轻推（默认 5m）", async () => {
	const h = createHost();
	try {
		await h.boot();
		const [settleResult] = await h.settle("completed");
		assert.equal(settleResult, undefined);
		assert.ok(h.state().idleDueAt, "应排上下一次 idle");
		const delay = Date.parse(h.state().idleDueAt) - Date.now();
		assert.ok(Math.abs(delay - 5 * 60_000) < 5_000, `显式启用时 idle 首推 5m，实际 ${delay}ms`);
	} finally {
		h.cleanup();
	}
});

test("idle 轻推已废弃：未显式设 PI_AUTO_IDLE_NUDGE 时 settle 不排程、不投递", async () => {
	const h = createHost({ idleNudge: null });
	try {
		await h.boot();
		const [settleResult] = await h.settle("completed");
		assert.equal(settleResult, undefined);
		assert.equal(h.state().idleDueAt ?? null, null, "废弃默认关闭：不能排 idleDueAt");
		await sleep(60);
		assert.equal(h.woken().filter((m) => /idle 轻推/.test(m.text)).length, 0, "默认不能再有 idle 轻推");
	} finally {
		h.cleanup();
	}
});

test("idle 到点投一次：×3 退避、当天最多 3 次后闭嘴", async () => {
	const h = createHost();
	try {
		process.env.PI_AUTO_IDLE_NUDGE = "20ms";
		process.env.PI_AUTO_IDLE_NUDGE_MAX = "3";
		await h.boot();
		for (let i = 1; i <= 3; i++) {
			await h.settle("completed");
			assert.ok(await waitFor(() => h.woken().filter((m) => /idle 轻推/.test(m.text)).length >= i), `第 ${i} 次 idle 应投递`);
		}
		await h.settle("completed");
		await sleep(80);
		assert.equal(h.woken().filter((m) => /idle 轻推/.test(m.text)).length, 3, "用尽后不再推");
		assert.match(h.audit(), /idle-exhausted/);
	} finally {
		h.cleanup();
	}
});

test("idle 可关；有等待件（计时器/后台命令）时不叠推；重新 on 重置当天次数", async () => {
	const h = createHost();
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

test("idle 纯函数：默认已废弃关闭（0），显式 env 才启用；上限/退避不变", () => {
	assert.equal(IDLE_NUDGE_DEFAULT_MS, 0);
	assert.equal(idleNudgeMs({}), 0, "未设 PI_AUTO_IDLE_NUDGE 默认不排 idle（已废弃）");
	assert.equal(idleNudgeMs({ PI_AUTO_IDLE_NUDGE: "5m" }), 5 * 60_000);
	assert.equal(idleNudgeMs({ PI_AUTO_IDLE_NUDGE: "90s" }), 90_000);
	assert.equal(idleNudgeMs({ PI_AUTO_IDLE_NUDGE: "off" }), 0);
	assert.equal(idleNudgeMs({ PI_AUTO_IDLE_NUDGE: "bogus" }), 0, "非法值也回落废弃默认 0");
	assert.equal(idleNudgeMax({}), Number.POSITIVE_INFINITY);
	assert.equal(idleNudgeMax({ PI_AUTO_IDLE_NUDGE_MAX: "3" }), 3);
	assert.equal(idleNudgeDelay(0, 60_000, 3), 60_000);
	assert.equal(idleNudgeDelay(1, 60_000, 3), 180_000);
	assert.equal(idleNudgeDelay(2, 60_000, 3), 540_000);
	assert.equal(idleNudgeDelay(3, 60_000, 3), null);
	assert.equal(idleNudgeDelay(99, 60_000, Number.POSITIVE_INFINITY) > 0, true);
});

// ---------------------------------------------------------------- 错误/中断轻推

test("aborted 不轻推；已排的错误轻推被作废", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.settle("error");
		await h.settled(true);
		await sleep(40);
		assert.equal(h.woken().length, 0, "人按 Esc 后不该再响（未开 opt-in）");
		assert.match(h.audit(), /nudge-skip/);
	} finally {
		h.cleanup();
	}
});

test("aborted + PI_AUTO_NUDGE_ON_ABORT=1：显式 opt-in 仍推 1 次", async () => {
	const h = createHost();
	try {
		process.env.PI_AUTO_NUDGE_ON_ABORT = "1";
		await h.boot();
		await h.settle("error");
		await h.settled(true);
		await sleep(40);
		const nudges = h.woken().filter((m) => /^【pi:auto:nudge】/.test(m.text));
		assert.equal(nudges.length, 1, "显式 opt-in 时 aborted 仍推 1 次");
		assert.match(nudges[0].text, /被中断/);
		assert.match(h.audit(), /"kind":"nudge-scheduled","reason":"aborted"/);
	} finally {
		h.cleanup();
	}
});

test("错误轻推默认只推 1 次；PI_AUTO_NUDGE_MAX 可覆盖", async () => {
	const gatewayMessage = [{ role: "assistant", stopReason: "error", errorMessage: "litellm.APIConnectionError: Connection error." }];
	const h = createHost();
	try {
		process.env.PI_AUTO_NUDGE_DELAY_MS = "5";
		await h.boot();
		for (let i = 0; i < 3; i++) {
			await h.emit("agent_end", { messages: gatewayMessage });
			await h.settle("error");
			await h.settled(false);
			await sleep(25);
		}
		const nudges = h.woken().filter((m) => /^【pi:auto:nudge】/.test(m.text));
		assert.equal(nudges.length, 1, "默认 max=1：只推一次");
		assert.match(nudges[0].text, /网关断流/);
		assert.match(h.audit(), /nudge-exhausted/);
	} finally {
		h.cleanup();
	}
	const h2 = createHost();
	try {
		process.env.PI_AUTO_NUDGE_DELAY_MS = "5";
		process.env.PI_AUTO_NUDGE_MAX = "3";
		await h2.boot();
		for (let i = 0; i < 4; i++) {
			await h2.emit("agent_end", { messages: gatewayMessage });
			await h2.settle("error");
			await h2.settled(false);
			await sleep(25);
		}
		assert.equal(h2.woken().filter((m) => /^【pi:auto:nudge】/.test(m.text)).length, 3, "PI_AUTO_NUDGE_MAX 可调回");
		assert.match(h2.audit(), /nudge-exhausted/);
		assert.match(errorNudgeText("error", 2, "gateway"), /第 2 次/);
	} finally {
		h2.cleanup();
	}
});


// ---------------------------------------------------------------- 错误分类（连接 vs 额度 vs 其它）

test("classifyError：litellm 连接断流归 gateway，预算/额度归 quota，其它归 generic", () => {
	const gateway = [
		"litellm.APIConnectionError: APIConnectionError: OpenAIException - Connection error.",
		"litellm.APIError: APIError: OpenAIException - Internal Server Error",
		"litellm.RateLimitError: OpenAIException - rate limit exceeded",
		"aiohttp TransferEncodingError: Not enough data to satisfy transfer length header",
		"upstream_stream_read_error: stream was interrupted",
		"fetch failed (ECONNRESET)",
	];
	for (const text of gateway) assert.equal(classifyError(text), "gateway", text);
	const quota = [
		"ExceededBudget: out of budget for this month",
		"litellm.BadRequestError: insufficient_quota",
		"Monthly usage limit reached",
	];
	for (const text of quota) assert.equal(classifyError(text), "quota", text);
	// 混合串：额度类必须先判（否则 rate limit 会把终态误判成可推）
	assert.equal(classifyError("rate limit hit: out of budget"), "quota");
	for (const text of ["shell exited 127", "TypeError: x is not a function", "", undefined]) {
		assert.equal(classifyError(text), "generic", String(text));
	}
});

test("lastAssistantError：倒着取最后一条 assistant+error 的 errorMessage；成功那轮自然清空", () => {
	const messages = [
		{ role: "user", content: "hi" },
		{ role: "assistant", stopReason: "error", errorMessage: "first" },
		{ role: "assistant", stopReason: "error", errorMessage: "  " },
	];
	assert.equal(lastAssistantError(messages), "first");
	assert.equal(lastAssistantError([{ role: "assistant", stopReason: "stop" }]), undefined);
	assert.equal(lastAssistantError([]), undefined);
	assert.equal(lastAssistantError(undefined), undefined);
});

test("错误轻推节奏：gateway 首推走快档（默认 3s），之后回退避表；env 可覆盖", () => {
	assert.equal(gatewayNudgeDelayMs({}), 3_000);
	assert.equal(gatewayNudgeDelayMs({ PI_ERROR_NUDGE_GATEWAY_DELAY_MS: "0" }), 0);
	assert.equal(gatewayNudgeDelayMs({ PI_ERROR_NUDGE_GATEWAY_DELAY_MS: "oops" }), 3_000);
	assert.equal(nudgeDelay(1, "gateway", {}), 3_000);
	assert.equal(nudgeDelay(2, "gateway", {}), 30_000);
	assert.equal(nudgeDelay(1, "generic", {}), 15_000);
	assert.equal(nudgeDelay(1, "gateway", { PI_AUTO_NUDGE_DELAY_MS: "7" }), 7);
});

test("errorNudgeMode：auto（默认）/ always / off（1/0 也认）", () => {
	assert.equal(errorNudgeMode({}), "auto");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "always" }), "always");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "1" }), "always");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "off" }), "off");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "0" }), "off");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "whatever" }), "auto");
});

test("集成：连接类错误 ⇒ 轻推文案走「网关断流/直接重发上一步」，audit 记 errorClass", async () => {
	const h = createHost({ nudgeDelayMs: "null" });
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "5";
		await h.boot();
		await h.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "error", errorMessage: "litellm.APIConnectionError: Connection error." }],
		});
		await h.settle("error");
		await h.settled(false);
		await sleep(40);
		const nudges = h.woken().filter((m) => /网关断流/.test(m.text));
		assert.equal(nudges.length, 1, "应有一条连接类轻推");
		assert.match(nudges[0].text, /直接重发上一步/);
		assert.match(h.audit(), /"errorClass":"gateway"/);
	} finally {
		h.cleanup();
	}
});

test("集成：回滚（session_tree）撤掉待响轻推，并按回滚时刻重排 idle", async () => {
	const h = createHost({ nudgeDelayMs: "null" });
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "40";
		await h.boot();
		await h.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "error", errorMessage: "litellm.APIConnectionError: Connection error." }],
		});
		await h.settle("error");
		await h.settled(false);
		assert.match(h.audit(), /nudge-scheduled/);
		// 回滚：旧分支排的那条轻推不许再发，idle 从回滚这一刻重新起算
		await h.emit("session_tree", { newLeafId: "e1", oldLeafId: "e9" });
		await sleep(90);
		assert.equal(h.woken().filter((m) => /^【pi:auto:nudge】/.test(m.text)).length, 0, "回滚后旧分支的轻推必须作废");
		assert.match(h.audit(), /"kind":"tree-navigate"/);
		assert.match(h.audit(), /nudge-cancelled.*session-tree/);
		assert.match(h.audit(), /idle-reset.*session-tree/);
		assert.match(h.audit(), /idle-armed/);
	} finally {
		h.cleanup();
	}
});

test("集成：预算/额度类错误一律不推（nudge-skip reason=quota）", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "error", errorMessage: "ExceededBudget: out of budget" }],
		});
		await h.settle("error");
		await h.settled(false);
		await sleep(40);
		assert.equal(h.woken().length, 0, "额度耗尽重推只会再撞一次");
		assert.match(h.audit(), /nudge-skip.*quota|quota/);
	} finally {
		h.cleanup();
	}
});

test("集成：generic 类错误不推，audit 记 nudge-skip reason=generic", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "error", errorMessage: "TypeError: x is not a function" }],
		});
		await h.settle("error");
		await h.settled(false);
		await sleep(40);
		assert.equal(h.woken().length, 0, "只有 gateway 类错误值得轻推");
		assert.match(h.audit(), /"kind":"nudge-skip","reason":"generic"/);
	} finally {
		h.cleanup();
	}
});

test("PI_ERROR_NUDGE=always：人工会话（off）也推；off 则一律不推", async () => {
	const gatewayMessage = [{ role: "assistant", stopReason: "error", errorMessage: "litellm.APIConnectionError: Connection error." }];
	const h = createHost({ on: false });
	try {
		await h.boot();
		await h.emit("agent_end", { messages: gatewayMessage });
		await h.settle("error");
		await h.settled(false);
		await sleep(40);
		assert.equal(h.woken().length, 0, "默认 auto：人工会话不插话");
	} finally {
		h.cleanup();
	}
	const h2 = createHost({ on: false });
	try {
		process.env.PI_ERROR_NUDGE = "always";
		await h2.boot();
		await h2.emit("agent_end", { messages: gatewayMessage });
		await h2.settle("error");
		await h2.settled(false);
		await sleep(40);
		assert.equal(h2.woken().filter((m) => /^【pi:auto:nudge】/.test(m.text)).length, 1);
	} finally {
		h2.cleanup();
	}
	const h3 = createHost({ on: true });
	try {
		process.env.PI_ERROR_NUDGE = "off";
		await h3.boot();
		await h3.emit("agent_end", { messages: gatewayMessage });
		await h3.settle("error");
		await h3.settled(false);
		await sleep(40);
		assert.equal(h3.woken().length, 0);
		assert.match(h3.audit(), /mode-off/);
	} finally {
		h3.cleanup();
	}
});

// ---------------------------------------------------------------- 开关 / 收工

test("auto_switch off = 完整收工信号：撤待响计时器 + 扣下未投递唤醒；退出删状态", async () => {
	const h = createHost({ wakeMs: "5000" });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		assert.equal(readTimers().length, 1);
		// 造一条已排队但还没投递的唤醒（合并窗口 5s，off 之前不会投）
		await h.callTool("auto_timer", { action: "set", after: "1ms", note: "马上到", stack: true });
		assert.ok(await waitFor(() => readTimers().length === 1));
		const res = await h.callTool("auto_switch", { action: "off" });
		assert.match(res.content[0].text, /已收工/);
		assert.equal(readTimers().length, 0, "计时器撤掉");
		assert.equal(h.woken().length, 0, "未投递的唤醒被扣下");
		await h.shutdown("quit");
		assert.equal(h.stateExists(), false, "收工后真退出删状态文件");
	} finally {
		h.cleanup();
	}
});

test("早收工提示：裸 off 且上下文远低于交接线时说一句；到线/带 next 时不说", async () => {
	const h = createHost();
	try {
		await h.boot();
		h.setPercent(10);
		const early = await h.callTool("auto_switch", { action: "off" });
		assert.match(early.content[0].text, /上下文实测 10\.0% 已用（交接线 35%）/);

		h.setPercent(36);
		const atLine = await h.callTool("auto_switch", { action: "off" });
		assert.doesNotMatch(atLine.content[0].text, /上下文实测/, "到线才交接，不该再附读数");

		h.setPercent(10);
		const withNext = await h.callTool("auto_switch", { action: "off", next: "下一批：跑 CI", todo: "REPORT.md §3" });
		assert.doesNotMatch(withNext.content[0].text, /上下文实测/, "off 带 next = 合法的提前收工");
	} finally {
		h.cleanup();
	}
});

test("保持 on 的会话退出时保留状态文件（供下次回灌）", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.shutdown("quit");
		assert.equal(h.stateExists(), true);
	} finally {
		h.cleanup();
	}
});

test("/auto 命令与 status（含等待件计数）", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.commands.auto.handler("status", h.ctx);
		assert.match(h.notifies.at(-1).text, /keepAlive=true/);
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "看批" });
		const st = await h.callTool("auto_switch", { action: "status" });
		assert.match(st.content[0].text, /计时器=1/);
		assert.match(Object.values(h.status).join(" "), /tm1@/);
	} finally {
		h.cleanup();
	}
});

test("/auto on|off 命令分支：on 在空闲会话里也真的叫醒，off 只收工（阴性对照：不唤醒）", async () => {
	// 2026-12-08 审计 P2：命令分支原先只置位 keepAlive、不调 wakeIdleNow，与 `auto_switch` 工具分支
	// 不一致 —— 人敲 `/auto on` 以为会话开始跑了，实际零事件。
	const h = createHost();
	try {
		await h.boot();

		await h.commands.auto.handler("off", h.ctx);
		assert.equal(h.state().keepAlive, false);
		assert.match(h.notifies.at(-1).text, /keepAlive=false/);
		assert.ok(!h.state().idleDueAt, "off 后不排 idle");
		await sleep(20);
		assert.equal(h.woken().length, 0, "off 绝不唤醒");

		await h.commands.auto.handler("on", h.ctx);
		assert.equal(h.state().keepAlive, true);
		assert.ok(await waitFor(() => h.woken().length === 1), "空闲时 /auto on 必须真的叫醒");
		assert.match(h.woken()[0].text, /开关已开（agent 自唤）/);
		assert.equal(h.woken()[0].opts.deliverAs, "steer");
		assert.match(h.notifies.at(-1).text, /已叫醒/, "通知里必须说清「醒没醒」");
		assert.match(h.audit(), /"kind":"on-wake-idle"/);
	} finally {
		h.cleanup();
	}
});

test("/auto on 但回合进行中 ⇒ 只置位（通知写「只置位」，不插一条唤醒）", async () => {
	const h = createHost({ isIdle: () => false });
	try {
		await h.boot();
		await h.commands.auto.handler("on", h.ctx);
		await sleep(40);
		assert.equal(h.state().keepAlive, true);
		assert.equal(h.woken().length, 0);
		assert.match(h.notifies.at(-1).text, /只置位/);
	} finally {
		h.cleanup();
	}
});

test("索引落盘走 kit 原子写：不留 .tmp，`<pid>.json` 才是权威件", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "落盘" });
		assert.ok(existsSync(timersPath(process.pid)), "计时器必须落盘（换实例要重装）");
		assert.deepEqual(
			readdirSync(dirname(timersPath(process.pid))).filter((f) => f.endsWith(".tmp")),
			[],
			"原子写的中间件不能留下（kit 用 `<file>.<pid>.tmp` 并 rename）",
		);
		const bgDir = dirname(bgIndexPath(process.pid));
		if (existsSync(bgDir)) assert.deepEqual(readdirSync(bgDir).filter((f) => f.endsWith(".tmp")), []);
	} finally {
		h.cleanup();
	}
});

// ---------------------------------------------------------------- 交接

test("交接判据：阈值默认 35、可 env 覆盖；stage 只到线才提醒、提醒过就升级；有冷却", () => {
	assert.equal(HANDOFF_DEFAULT_AT, 35);
	assert.equal(handoffThreshold({}), 35);
	assert.equal(handoffThreshold({ PI_AUTO_HANDOFF_AT: "50" }), 50);
	assert.equal(handoffMode({}), "remind");
	assert.equal(handoffMode({ PI_AUTO_HANDOFF: "auto" }), "auto");
	assert.equal(handoffMode({ PI_AUTO_HANDOFF: "off" }), "off");
	assert.equal(handoffStage(30, 35, 0), 0);
	assert.equal(handoffStage(35, 35, 0), 1);
	assert.equal(handoffStage(45, 35, 1), 2);
	assert.equal(handoffCoolingDown(new Date().toISOString(), Date.now(), 60_000), true);
	assert.equal(handoffCoolingDown(new Date(Date.now() - 120_000).toISOString(), Date.now(), 60_000), false);
});

test("夜间提醒判据：只对开着的会话；同一晚只响一次（阴性对照：off / 已响过）", () => {
	const at = new Date(2026, 0, 2, 23, 30);
	// 阴性对照：开关关着不响
	assert.equal(evaluateNight(reminderInput({ now: at, keepAlive: false, cwd: "/p" })).hit, undefined);
	const first = evaluateNight(reminderInput({ now: at, keepAlive: true, cwd: "/p", nightDayKey: null }));
	assert.equal(first.hit.hint, "wake");
	assert.equal(first.hit.dedupeKey, `night:/p:${todayKey(at)}`);
	// 阴性对照：同一晚已响过
	const again = evaluateNight(reminderInput({ now: at, keepAlive: true, cwd: "/p", nightDayKey: todayKey(at) }));
	assert.equal(again.hit, undefined);
});

test("交接提醒判据：到线只响一次、冷却静默、掉线重新武装、读数缺失/off 不猜", () => {
	const now = new Date();
	const base = { now, keepAlive: true, cwd: "/p", percent: 40, handoffThreshold: 35, handoffMode: "remind" };
	// 阴性对照：没到线
	assert.equal(evaluateHandoff(reminderInput({ ...base, percent: 34 })).hit, undefined);
	const first = evaluateHandoff(reminderInput(base));
	assert.equal(first.hit.hint, "wake");
	assert.equal(first.patch.handoffStage, 1);
	assert.match(first.hit.text, /交接线/);
	assert.equal(first.audit.kind, "handoff-nudge");
	// 提醒过仍未交接 ⇒ 不再重复提醒（没有 stage2 升级），也不改状态
	const repeated = evaluateHandoff(reminderInput({ ...base, handoffStage: 1, handoffReminders: 1 }));
	assert.equal(repeated.hit, undefined);
	assert.equal(repeated.patch, undefined);
	// 冷却：刚交接完不再响，只留审计
	const cooled = evaluateHandoff(reminderInput({ ...base, lastHandoffAt: new Date().toISOString(), handoffCooldownMs: 600_000 }));
	assert.equal(cooled.hit, undefined);
	assert.equal(cooled.audit.kind, "handoff-cooldown");
	// 掉回阈值 −5 以下：回写阶段变更，不发声；重新武装后可再次提醒
	const rearm = evaluateHandoff(reminderInput({ ...base, percent: 29, handoffStage: 1, handoffReminders: 1 }));
	assert.equal(rearm.hit, undefined);
	assert.deepEqual(rearm.patch, { handoffStage: 0, handoffReminders: 0 });
	const afterRearm = evaluateHandoff(reminderInput({ ...base, handoffStage: 0, handoffReminders: 0 }));
	assert.equal(afterRearm.hit.hint, "wake");
	// 读数拿不到 / 面板关掉：不猜、不参与
	assert.equal(evaluateHandoff(reminderInput({ ...base, percent: null })).hit, undefined);
	assert.equal(evaluateHandoff(reminderInput({ ...base, handoffMode: "off" })).hit, undefined);
});

test("手开会话到线：默认只 notify 一次（不注入消息），已提示过就静默", () => {
	const now = new Date();
	const first = evaluateHandoff(reminderInput({ now, keepAlive: false, percent: 40, handoffThreshold: 35 }));
	assert.equal(first.hit.hint, "notify");
	assert.equal(first.audit.kind, "handoff-notify");
	assert.equal(evaluateHandoff(reminderInput({ now, keepAlive: false, percent: 40, handoffThreshold: 35, handoffStage: 1 })).hit, undefined);
});

test("`PI_AUTO_HANDOFF=manual`：开关关着也把交接线递进本会话（wake），不 notify、不排 idle", () => {
	// 2026-12-10 现场：35.4% 那条只上了 UI（`ctx.ui.notify`），agent 永远不知道该交接。
	const now = new Date();
	assert.equal(handoffMode({ PI_AUTO_HANDOFF: "manual" }), "manual");
	assert.equal(handoffMode({ PI_AUTO_HANDOFF: "MANUAL " }), "manual", "大小写/空白不该退化成默认提醒");
	const base = { now, keepAlive: false, percent: 40, handoffThreshold: 35, handoffMode: "manual" };
	const first = evaluateHandoff(reminderInput(base));
	assert.equal(first.hit.hint, "wake", "manual 模式不再只写 UI");
	assert.equal(first.audit.kind, "handoff-nudge");
	assert.match(first.hit.text, /交接线/);
	assert.equal(first.patch.handoffStage, 1);
	// 同一条线只响一次（与 notify 支同一份 stage 账）
	assert.equal(evaluateHandoff(reminderInput({ ...base, handoffStage: 1 })).hit, undefined);
	// 阴性对照：默认模式仍是 notify（这次改动不许顺带改变默认行为）
	assert.equal(evaluateHandoff(reminderInput({ ...base, handoffMode: "remind" })).hit.hint, "notify");
});

test("`manual` 模式在 off 会话里真的投递 wake，且会话仍是 off、不排 idle、不续轮", async () => {
	const h = createHost({ on: false });
	try {
		process.env.PI_AUTO_HANDOFF = "manual";
		process.env.PI_AUTO_HANDOFF_AT = "20";
		await h.boot();
		h.setPercent(30);
		await h.settle("completed");
		assert.ok(await waitFor(() => h.woken().some((m) => /交接线/.test(m.text))), "wake 通道：agent 真的收到这一句");
		const msg = h.woken().find((m) => /交接线/.test(m.text));
		assert.equal(msg.opts.deliverAs, "steer");
		const st = h.state();
		assert.equal(st.keepAlive, false, "不改开关：交不交接仍由人/agent 自己定");
		assert.ok(!st.idleDueAt, "off 会话不排 idle 轻推");
	} finally {
		h.cleanup();
	}
});

test("交接提醒文案：正向两段（事实 + 下一步），不带训人口吻", () => {
	const text = handoffNudgeText(40, 35, 1);
	assert.match(text, /40\.0% ≥ 35%/);
	assert.match(text, /session_handoff/);
	assert.doesNotMatch(text, /不作数|别怕|不要靠|别再开/, "只留正向陈述与一个下一步");
});

test("交接提醒只在阈值触发一次：持续超线不重复；未到线/启动时不预注入；掉回阈值−5 重新武装后可再提醒", async () => {
	const h = createHost({ provider: {} });
	try {
		process.env.PI_AUTO_HANDOFF_AT = "20";
		process.env.PI_AUTO_HANDOFF_COOLDOWN_MS = "0";
		await h.boot();
		assert.equal(h.woken().filter((m) => /交接线/.test(m.text)).length, 0, "session_start 不得预注入");

		h.setPercent(10);
		await h.settle("completed");
		await sleep(20);
		assert.equal(h.woken().filter((m) => /交接线/.test(m.text)).length, 0, "未超阈值不注入");

		h.setPercent(30);
		await h.settle("completed");
		assert.ok(await waitFor(() => h.woken().filter((m) => /交接线/.test(m.text)).length === 1));
		await h.settle("completed");
		await sleep(40);
		assert.equal(h.woken().filter((m) => /交接线/.test(m.text)).length, 1, "持续超阈值不重复提醒");

		h.setPercent(10);
		await h.settle("completed");
		assert.match(h.audit(), /handoff-rearm/);
		assert.equal(h.state().handoffStage ?? 0, 0, "掉回阈值−5 以下重新武装");

		h.setPercent(30);
		await h.settle("completed");
		assert.ok(await waitFor(() => h.woken().filter((m) => /交接线/.test(m.text)).length === 2), "重新武装后过线可再提醒一次");
	} finally {
		h.cleanup();
	}
});

test("到线提醒经 waker 投递（steer），settle 后不续轮", async () => {
	// 有 provider（remind 模式）：到线递的是「交接线」提醒，steer 插入当前循环（不等这一轮干完）。
	const h = createHost({ provider: {} });
	try {
		process.env.PI_AUTO_HANDOFF_AT = "20";
		await h.boot();
		h.setPercent(30);
		await h.settle("completed");
		assert.ok(await waitFor(() => h.woken().some((m) => /交接线/.test(m.text))));
		const msg = h.woken().find((m) => /交接线/.test(m.text));
		assert.equal(msg.opts.deliverAs, "steer");
		assert.ok(!h.state().idleDueAt, "到线后不再排 idle");
		// N3：一次 settle 只递一条交接唤醒（双提醒的现场长这样：同一次 settle 两条 followUp）
		assert.equal(h.woken().filter((m) => /交接线/.test(m.text)).length, 1);
		// 正例 1：审计与状态同一口径（stage=1 首次提醒）
		assert.match(h.audit(), /"kind":"handoff-nudge"/);
		assert.match(h.audit(), /"stage":1/);
		assert.equal(h.state().handoffStage, 1);
	} finally {
		h.cleanup();
	}
});

test("到线但交接不可用（没装 provider）⇒ 递「写 brief + off」而不是让他去调不存在的工具", async () => {
	const h = createHost();
	try {
		process.env.PI_AUTO_HANDOFF_AT = "20";
		await h.boot();
		h.setPercent(30);
		await h.settle("completed");
		assert.ok(await waitFor(() => h.woken().some((m) => /交棒发不出去/.test(m.text))));
		assert.match(h.audit(), /"kind":"handoff-skip","reason":"no-provider"/);
		// N1：没有 provider 时不许出现「假装交接成功」的账（lastHandoffAt 是提醒/尝试时刻，命中提醒就会写）
		assert.doesNotMatch(h.audit(), /"kind":"handoff-submitted"/);
		assert.doesNotMatch(h.audit(), /"kind":"handoff-auto-submitted"/);
	} finally {
		h.cleanup();
	}
});

test("PI_AUTO_HANDOFF=auto：到线时把「交棒」委派给 provider（合成 brief 不再在 pi-auto 里）", async () => {
	const h = createHost({ cwd: "/tmp", provider: {} });
	try {
		process.env.PI_AUTO_HANDOFF = "auto";
		process.env.PI_AUTO_HANDOFF_AT = "20";
		await h.boot();
		h.setPercent(30);
		await h.settle("completed");
		assert.equal(h.providerCalls.submit.length, 1, "到线自动交接必须真的交给 provider");
		assert.equal(h.providerCalls.submit[0].input.kind, "auto");
		assert.equal(h.providerCalls.submit[0].input.percent, 30);
		assert.equal(h.providerCalls.submit[0].input.threshold, 20);
		assert.match(h.audit(), /"kind":"handoff-auto-submitted","ok":true/);
		assert.equal(h.sent.length, 0, "本包不再自己派 /handoff-new（也不合成 brief）");
		assert.ok(!h.state().idleDueAt, "交棒已被收下 ⇒ 不排 idle");
	} finally {
		h.cleanup();
	}
});

test("到线自动交接被 provider 拒收 ⇒ 退化成交接线提醒，本包不重试", async () => {
	const h = createHost({
		provider: { capability: () => ({ available: true, mode: "tui" }), submit: () => ({ ok: false, reason: "debounce", message: "Less than 15s" }) },
	});
	try {
		process.env.PI_AUTO_HANDOFF = "auto";
		process.env.PI_AUTO_HANDOFF_AT = "20";
		await h.boot();
		h.setPercent(30);
		await h.settle("completed");
		assert.equal(h.providerCalls.submit.length, 1, "只交一次，不在本包重试");
		assert.match(h.audit(), /"kind":"handoff-auto-submitted","ok":false,"reason":"debounce"/);
		assert.ok(await waitFor(() => h.woken().some((m) => /交接线/.test(m.text))), "拒收后退回提醒");
	} finally {
		h.cleanup();
	}
});

test("provider 报不可用（rpc/not-tui）⇒ 显式交棒当轮失败，不写 pending、不清等待件", async () => {
	// 现场：2026-12-10 早上 hub（pi --mode rpc）会话里 auto_switch handoff 返回「已接受」，settle 时
	// /handoff-new 以 reason=not-tui 拒收 ⇒ 两次白跑 + 一次重试 + 一次 idle 轻推才收工。
	const h = createHost({
		mode: "rpc",
		provider: { capability: () => ({ available: false, mode: "rpc", reason: "not-tui", message: "session replacement is TUI-only" }) },
	});
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		const r = await h.callTool("auto_switch", { action: "handoff", done: "做完 A", todo: "做 B" });
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /rpc/);
		assert.match(r.content[0].text, /not-tui/);
		assert.match(r.content[0].text, /action:"off"/, "必须给出现在该怎么收口");
		assert.match(h.audit(), /"kind":"renew-refused","reason":"not-tui","mode":"rpc"/);
		assert.equal(h.providerCalls.submit.length, 0, "不可用就不提交");
		await h.settled(false);
		assert.equal(h.sent.length, 0);
		assert.equal(readTimers().length, 1, "拒收不动等待件");
	} finally {
		h.cleanup();
	}
});

test("provider 报不可用 ⇒ 到线只提醒一次，不重复刷、不静默停住", async () => {
	const h = createHost({
		provider: { capability: () => ({ available: false, mode: "rpc", reason: "not-tui", message: "TUI-only" }) },
	});
	try {
		process.env.PI_AUTO_HANDOFF = "auto";
		process.env.PI_AUTO_HANDOFF_AT = "20";
		process.env.PI_AUTO_HANDOFF_COOLDOWN_MS = "0"; // 冷却窗关掉，才测得到「第二轮」那一支
		await h.boot();
		h.setPercent(30);
		await h.settle("completed");
		assert.ok(await waitFor(() => h.woken().some((m) => /交棒发不出去/.test(m.text))), "要告诉 agent 写 brief 收工");
		assert.match(h.audit(), /"kind":"handoff-skip","reason":"not-tui","mode":"rpc"/);
		assert.equal(h.providerCalls.submit.length, 0, "不可用就别提交");
		const first = h.woken().filter((m) => /交棒发不出去/.test(m.text)).length;
		assert.equal(first, 1);
		// 第二轮到线：同一阈值线不重复提醒，也不重复叫醒，只排 idle（keepAlive 仍为 true）
		await h.settle("completed");
		assert.equal(h.woken().filter((m) => /交棒发不出去/.test(m.text)).length, first, "同一阈值线只提醒一次");
		assert.ok(h.state().idleDueAt, "不可用不能把会话停成静默死状态");
	} finally {
		h.cleanup();
	}
});

test("没装交接插件（没有 provider）⇒ 显式交棒当轮失败并说清缺什么", async () => {
	const h = createHost();
	try {
		await h.boot();
		const r = await h.callTool("auto_switch", { action: "handoff", done: "做完 A" });
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /no-provider/);
		assert.match(r.content[0].text, /action:"off"/);
	} finally {
		h.cleanup();
	}
});

test("provider 版本不认识 ⇒ 报 version-mismatch（不是「没加载」）", async () => {
	// 阴性控制：把 provider 的 version 改成 2，必须走 version-mismatch 分支；退回 no-provider 或静默降级都要红。
	const h = createHost({ provider: {} });
	try {
		await h.boot();
		globalThis[Symbol.for("pi.handoff.provider")].version = 2;
		const r = await h.callTool("auto_switch", { action: "handoff", done: "做完 A" });
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /version-mismatch:2:1/);
		assert.doesNotMatch(r.content[0].text, /没有加载/, "装了但版本不认，不许说成没装");
		assert.match(r.content[0].text, /升级两侧其一/);
		assert.match(h.audit(), /"kind":"renew-refused","reason":"version-mismatch:2:1"/);
		assert.equal(h.providerCalls.submit.length, 0, "版本不认就不提交");
	} finally {
		h.cleanup();
	}
});

test("到线 + 版本失配 ⇒ handoff-skip 带 version-mismatch，文案指向升级", async () => {
	const h = createHost({ provider: {} });
	try {
		process.env.PI_AUTO_HANDOFF_AT = "20";
		await h.boot();
		globalThis[Symbol.for("pi.handoff.provider")].version = 2;
		h.setPercent(30);
		await h.settle("completed");
		assert.ok(await waitFor(() => h.woken().some((m) => /version-mismatch:2:1/.test(m.text))), "文案要带版本失配");
		assert.ok(!h.woken().some((m) => /没有加载/.test(m.text)), "别说成没装");
		assert.match(h.audit(), /"kind":"handoff-skip","reason":"version-mismatch:2:1"/);
		assert.equal(h.providerCalls.submit.length, 0);
	} finally {
		h.cleanup();
	}
});

test("交棒降级：缺 done 直接拒；provider 收下时清场撤计时器并落 renew-requested", async () => {
	const h = createHost({ provider: {} });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		const fail = await h.callTool("auto_switch", { action: "handoff" });
		assert.equal(fail.isError, true);
		assert.equal(h.providerCalls.submit.length, 0);

		const r = await h.callTool("auto_switch", { action: "handoff", done: "做完 A", todo: "做 B" });
		assert.equal(r.isError, undefined);
		assert.equal(h.providerCalls.submit.length, 1);
		const input = h.providerCalls.submit[0].input;
		assert.deepEqual([input.kind, input.done, input.todo], ["renew", "做完 A", "做 B"]);
		assert.match(r.content[0].text, /交棒给新会话/);
		assert.match(h.audit(), /"kind":"handoff-submitted"/);
		assert.doesNotMatch(h.audit(), /"kind":"renew-requested"/, "审计单点：同一笔交棒不许双记");
		assert.match(h.audit(), /"kind":"handoff-deprecated-alias"/, "旧入口的调用要能被数出来（14 天零命中后再删）");
		assert.match(r.content[0].text, /session_handoff/, "返回文案指向唯一入口");
		assert.equal(h.state().phase, "renew");
		assert.equal(readTimers().length, 0, "交棒前清场：本会话的等待件撤掉");
	} finally {
		h.cleanup();
	}
});

test("N6 入口唯一：auto_switch 的 action 枚举/描述/guideline 里没有 handoff", async () => {
	const h = createHost({ provider: {} });
	try {
		await h.boot();
		const def = h.tools.auto_switch;
		assert.deepEqual(def.parameters.properties.action.enum, ["on", "off", "status"], "enum 是模型能看到的唯一动作表");
		const prompt = [def.description, def.promptSnippet, ...def.promptGuidelines].join("\n");
		assert.doesNotMatch(prompt, /action:\s*"handoff"/, "prompt 面不再把 handoff 当动作");
		assert.match(prompt, /session_handoff/, "交棒这件事要指到唯一入口");
	} finally {
		h.cleanup();
	}
});

test("别名仍可执行：action:\"handoff\" 走原逻辑（kind:renew + 清场 + 销 marker），只是多一条别名审计", async () => {
	const h = createHost({ provider: {} });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		const r = await h.callTool("auto_switch", { action: "handoff", done: "做完 A", todo: "做 B", human: "等审批" });
		assert.equal(r.isError, undefined, r.content[0].text);
		assert.equal(h.providerCalls.submit.length, 1);
		const input = h.providerCalls.submit[0].input;
		assert.deepEqual([input.kind, input.done, input.todo, input.human], ["renew", "做完 A", "做 B", "等审批"]);
		assert.match(h.audit(), /"kind":"handoff-deprecated-alias"/);
		assert.equal(r.details.cleared.timers, 1, "原逻辑不变：撤本会话待响计时器");
	} finally {
		h.cleanup();
	}
});

test("P4 审计单点：交棒被拒只落一条 handoff-refused，switch 不再记第二份 renew-refused", async () => {
	const h = createHost({
		provider: { submit: () => ({ ok: false, reason: "debounce", message: "Less than 15s since the last handoff" }) },
	});
	try {
		await h.boot();
		const r = await h.callTool("auto_switch", { action: "handoff", done: "做完 A" });
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /debounce/);
		assert.match(r.content[0].text, /session_handoff/, "失败文案也要指到唯一入口");
		const audit = h.audit();
		assert.equal((audit.match(/"kind":"handoff-refused"/g) ?? []).length, 1, "同一个失败只落一次");
		assert.doesNotMatch(audit, /"kind":"renew-refused"/, "switch 侧的第二次记账已删");
	} finally {
		h.cleanup();
	}
});

test("P4 收口文案 ≤4 行：只报 reason + 两条出口，不再教 brief 的落盘路径", () => {
	const text = handoffUnavailableText({ mode: "rpc", reason: "not-tui" });
	assert.ok(text.split("\n").length <= 4, `文案要短（实际 ${text.split("\n").length} 行）`);
	assert.match(text, /reason=not-tui/);
	assert.match(text, /mode=rpc/);
	assert.match(text, /session_handoff/);
	assert.match(text, /action:"off"/);
	assert.doesNotMatch(text, /\.pi\/handoff-/, "brief 路径归交接实现自己的失败文案");
});

// ---------------------------------------------------------------- 会话回灌 / 活动刷新

test("换会话回灌：同 pid + 同 cwd 保留 idle 当天预算；procStart 不同不回灌", async () => {
	const h = createHost();
	let dir;
	try {
		dir = h.dir;
		await h.boot();
		process.env.PI_AUTO_IDLE_NUDGE = "20ms";
		await h.settle("completed");
		await waitFor(() => h.woken().filter((m) => /idle 轻推/.test(m.text)).length >= 1);
		const before = h.state();
		assert.equal(before.idleNudges, 1);
		await h.shutdown("reload");
	} finally {
		h.cleanup({ keepFiles: true });
	}
	const h2 = createHost({ dir });
	// 状态文件路径要在 cleanup 清 env 之前取好
	const stateFile = statePath(process.pid);
	try {
		await h2.boot();
		assert.equal(h2.state().idleNudges, 1, "idle 预算应回灌");
	} finally {
		h2.cleanup({ keepFiles: true });
	}
	// 伪造「别人的状态」：pid 相同但 procStart 不同。
	// 写在 shutdown 之后：收工时 clearIdle 会把内存状态回写磁盘（启动就会排 idle，idleDueAt 非 null）。
	writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")), procStart: "999999", idleNudges: 99 }));
	const h3 = createHost({ dir });
	try {
		await h3.boot();
		assert.equal(h3.state().idleNudges, undefined, "procStart 不同 ⇒ 不回灌");
	} finally {
		h3.cleanup();
	}
});

test("工具开始也算活动刷新，且按 PI_AUTO_ACTIVITY_TOUCH_MS 节流", async () => {
	const h = createHost();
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
	const src = readFileSync(new URL("../src/units/session/runtime.ts", import.meta.url), "utf8");
	assert.equal((src.match(/writeState\(/g) ?? []).length, 1);
});

// ---------------------------------------------------------------- 计时器

test("auto_timer：set 落盘、list 看得到、cancel 清掉；超过 7 天退回", async () => {
	const h = createHost();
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
	const h = createHost();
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

test("计时器到点：投递带 cwd/kind，并从列表移除", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "30ms", note: "到点" });
		assert.ok(await waitFor(() => h.woken().some((m) => /计时器/.test(m.text))), "应投递 timer 消息");
		assert.match(h.woken().find((m) => /计时器/.test(m.text)).text, /到点/);
		assert.equal(readTimers().length, 0, "触发后从权威列表移除");
		assert.match(h.audit(), /timer-fired/);
	} finally {
		h.cleanup();
	}
});

test("同一 cwd 的两个计时器同批到点 ⇒ dedupeKey 收成一条（不刷两轮）", async () => {
	const h = createHost({ wakeMs: "60" });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "20ms", note: "A" });
		await h.callTool("auto_timer", { action: "set", after: "25ms", note: "B", stack: true });
		assert.ok(await waitFor(() => h.woken().length >= 1));
		await sleep(80);
		const timers = h.woken().filter((m) => /计时器/.test(m.text));
		assert.equal(timers.length, 1, "一次注入");
		assert.match(timers[0].text, /：B/, "留最新一条（同一单只叫一次）");
	} finally {
		h.cleanup();
	}
});

test("/timer 命令（TUI）：set / list / cancel 落同一份 timers/<pid>.json", async () => {
	const h = createHost();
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
	const h = createHost();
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
	const h = createHost({ cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		await h.boot();
		const r = await h.callTool("auto_bg", { action: "run", command: "sleep 0.05; echo hello-from-bg; exit 7" });
		assert.match(r.content[0].text, /后台命令已起/);
		assert.equal(readJobs().length, 1);
		assert.ok(await waitFor(() => h.woken().some((m) => /rc=7/.test(m.text))), "应带回 rc=7");
		const msg = h.woken().find((m) => /rc=7/.test(m.text));
		assert.match(msg.text, /hello-from-bg/);
		assert.equal(readJobs().length, 0);
	} finally {
		h.cleanup();
	}
});

test("auto_bg：list / tail / cancel（kill 整个进程组）", async () => {
	const h = createHost({ cwd: "/tmp" });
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

test("auto_bg：rc 缺失但 pid 已死 ⇒ 按命令消失结单（bg-lost），索引移除并唤醒（P1-4）", async () => {
	const h = createHost();
	const wakes = [];
	// 归属判据按真实注入给（生产里 startedAt 一定有值）；缺它的旧口径会把 v1 条目当自己的。
	const ownScope = () => ({ sessionId: "s1", startedAt: new Date(Date.now() - 60_000).toISOString() });
	const unit = createBgUnit({ registerTool: () => undefined }, (m) => wakes.push(m), () => undefined, ownScope);
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		const dir = join(bgRoot(), "bg-lost");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "out.log"), "lost-tail-content");
		writeJobs([
			{
				id: "bg-lost",
				pid: 999_999,
				command: "long-command --flag",
				cwd: "/tmp",
				log: join(dir, "out.log"),
				rcFile: join(dir, "rc"),
				startedAt: new Date().toISOString(),
				// v2 起每条必带归属（v1 条目现在会被 retireLegacyBgJobs 退休，不再参与叫醒判定）。
				sessionId: "s1",
				origin: "session",
			},
		]);
		unit.refresh();
		assert.ok(await waitFor(() => wakes.some((m) => /后台命令消失/.test(m.text))), "死 pid 且无 rc 必须结单唤醒");
		const msg = wakes.find((m) => /后台命令消失/.test(m.text));
		assert.match(msg.text, /long-command --flag/);
		assert.match(msg.text, /lost-tail-content/);
		assert.equal(msg.kind, "bg");
		assert.equal(readJobs().length, 0, "索引条目必须移除");
		assert.equal(existsSync(bgIndexPath()), false, "空索引落盘即删");
		assert.match(h.audit(), /"kind":"bg-lost","id":"bg-lost","pid":999999/);
	} finally {
		unit.dispose();
		h.cleanup();
	}
});

test("auto_bg 超时保底：到点仍在跑 ⇒ SIGTERM 进程组、结单唤醒、条目移除（bg-timeout）", async () => {
	const h = createHost({ cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		await h.boot();
		const r = await h.callTool("auto_bg", { action: "run", command: "sleep 30", timeout: "300ms" });
		assert.match(r.content[0].text, /超时保底/);
		const job = r.details.job;
		assert.equal(job.timeoutMs, 300, "timeout 参数要落到条目里");
		assert.ok(await waitFor(() => h.woken().some((m) => /后台命令超时/.test(m.text)), { timeoutMs: 5_000 }), "过线必须叫醒，不能无限等");
		const msg = h.woken().find((m) => /后台命令超时/.test(m.text));
		assert.match(msg.text, /sleep 30/, "消息要带命令");
		assert.match(msg.text, /auto_bg\(\{timeout/, "消息要给出放大保底的办法");
		assert.equal(readJobs().length, 0, "超时条目必须移除（否则每条轮询都再叫一次）");
		assert.match(h.audit(), /"kind":"bg-timeout","id":"bg-/, "审计要落 bg-timeout");
		// 进程组真被杀：等一拍后 pid 不再活着（SIGTERM 对小 sleep 立即生效）
		assert.ok(await waitFor(() => !pidAliveOf(job.pid), { timeoutMs: 5_000 }), "进程组必须被杀掉");
	} finally {
		h.cleanup();
	}
});

test("auto_bg 超时保底：还没到线的活任务不许被误杀；旧条目按 startedAt 补算超时线", async () => {
	const h = createHost();
	const wakes = [];
	const ownScope = () => ({ sessionId: "s1", startedAt: new Date(Date.now() - 60_000).toISOString() });
	const unit = createBgUnit({ registerTool: () => undefined }, (m) => wakes.push(m), () => undefined, ownScope);
	const child = spawn("/bin/bash", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		const dir = join(bgRoot(), "bg-future");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "out.log"), "still-running");
		const now = Date.now();
		writeJobs([
			{
				id: "bg-future",
				pid: child.pid,
				command: "sleep 30",
				cwd: "/tmp",
				log: join(dir, "out.log"),
				rcFile: join(dir, "rc"),
				startedAt: new Date(now).toISOString(),
				timeoutMs: 3_600_000,
				deadlineAt: new Date(now + 3_600_000).toISOString(),
				sessionId: "s1",
				origin: "session",
			},
		]);
		unit.refresh();
		await sleep(200);
		assert.equal(wakes.length, 0, "离超时线还有 1h，不许叫醒");
		assert.equal(readJobs().length, 1, "还在跑的任务必须留在索引里");

		// 旧条目（没有 deadlineAt/timeoutMs）：startedAt 是 2 天前 ⇒ 默认 6h 保底已经过线
		const legacy = { ...readJobs()[0], id: "bg-legacy", startedAt: new Date(now - 2 * 86_400_000).toISOString() };
		delete legacy.deadlineAt;
		delete legacy.timeoutMs;
		writeJobs([legacy]);
		assert.ok(bgDeadlineAt(legacy) < now, "缺字段时按 startedAt + 默认值补算");
		assert.ok(await waitFor(() => wakes.some((m) => /后台命令超时/.test(m.text)), { timeoutMs: 5_000 }), "旧条目过线也要结单");
		assert.equal(readJobs().length, 0);
	} finally {
		unit.dispose();
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			/* 已被超时路径杀掉 */
		}
		h.cleanup();
	}
});

test("bgTimeoutMs：空/非法/≤0 回落 6h，正数按 env 值", () => {
	assert.equal(bgTimeoutMs({}), DEFAULT_BG_TIMEOUT_MS);
	assert.equal(DEFAULT_BG_TIMEOUT_MS, 6 * 3_600_000);
	assert.equal(bgTimeoutMs({ PI_AUTO_BG_TIMEOUT_MS: "" }), DEFAULT_BG_TIMEOUT_MS);
	assert.equal(bgTimeoutMs({ PI_AUTO_BG_TIMEOUT_MS: "0" }), DEFAULT_BG_TIMEOUT_MS, "保底不能被关掉");
	assert.equal(bgTimeoutMs({ PI_AUTO_BG_TIMEOUT_MS: "-5" }), DEFAULT_BG_TIMEOUT_MS);
	assert.equal(bgTimeoutMs({ PI_AUTO_BG_TIMEOUT_MS: "abc" }), DEFAULT_BG_TIMEOUT_MS);
	assert.equal(bgTimeoutMs({ PI_AUTO_BG_TIMEOUT_MS: "7200000" }), 7_200_000);
});

test("pruneDeadSessionStates：删死 pid、保留本进程与坏 JSON（P1-5）", async () => {
	const h = createHost();
	try {
		await h.boot();
		const root = process.env.PI_AUTO_AGENT_STATE;
		const dead = join(root, "session-999999.json");
		const bad = join(root, "session-888888.json");
		writeFileSync(dead, JSON.stringify({ pid: 999_999, cwd: "/tmp", procStart: "1" }));
		writeFileSync(bad, "{ not json");
		const result = pruneDeadSessionStates();
		assert.equal(result.removed, 1);
		assert.equal(existsSync(dead), false, "死 pid 的状态文件要删");
		assert.ok(h.stateExists(), "本进程的不动");
		assert.ok(existsSync(bad), "读不出的文件不动");
		// 装配面：session_start 在 bg.prune() 之后调它并审计（removed 为 0 时不写）。
		const dead2 = join(root, "session-999998.json");
		writeFileSync(dead2, JSON.stringify({ pid: 999_998, cwd: "/tmp", procStart: "1" }));
		await h.boot();
		assert.equal(existsSync(dead2), false);
		assert.match(h.audit(), /"kind":"state-prune","removed":1/);
	} finally {
		h.cleanup();
	}
});

test("session_start 清孤儿 bg：索引里 pid≤1 或已死的条目删掉，现场目录留到 1 天", async () => {
	const h = createHost();
	try {
		await h.boot();
		const root = bgRoot();
		mkdirSync(root, { recursive: true });
		const fresh = join(root, "bg-live");
		const stale = join(root, "bg-stale");
		for (const dir of [fresh, stale]) {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "rc"), "0");
		}
		const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
		utimesSync(stale, twoDaysAgo, twoDaysAgo);
		// 归属必填（v2）：没有 sessionId 的 v1 条目按「startedAt >= 会话开始」判领，测试不该靠那条兜底。
		const entry = (id, pid, dir) => ({
			id,
			pid,
			command: "sleep 1",
			cwd: "/tmp",
			log: join(dir, "out.log"),
			rcFile: join(dir, "rc"),
			startedAt: new Date().toISOString(),
			sessionId: "sess-1",
			origin: "session",
		});
		// 一条真活（当前进程）、一条已死 pid、两条脏 pid≤1；目录一个有人认领、一个超过 1 天没人认领。
		writeFileSync(
			bgIndexPath(),
			JSON.stringify([
				entry("bg-live", process.pid, fresh),
				// 已死且**没落 rc** 的条目才是「命令消失」；rc 还在的死条目按完成收货（见 session-scope ⑱#）。
				{ ...entry("bg-dead", 999_999, stale), rcFile: join(root, "bg-dead-missing.rc") },
				entry("bg-zero", 0, stale),
				entry("bg-neg", -1, stale),
			]),
		);

		await h.boot();
		assert.deepEqual(
			readJobs().map((j) => j.id),
			["bg-live"],
			"死 pid 与 pid≤1 的条目都该删",
		);
		assert.ok(existsSync(fresh), "还有条目的目录不能动");
		assert.equal(existsSync(stale), false, "没人认领且超过 1 天的目录该清掉");
		assert.match(h.audit(), /bg-prune/);
		// 删掉的死条目要留 `bg-lost` 审计（否则「命令被 kill」与「还在跑」在磁盘上不可区分，A3-P1-2）
		assert.match(h.audit(), /"kind":"bg-lost","id":"bg-dead","pid":999999/);
		assert.ok(
			await waitFor(() => h.woken().some((m) => /后台命令消失/.test(m.text))),
			"启动清理也要在本会话叫醒一次，否则命没了也没人收",
		);
	} finally {
		h.cleanup();
	}
});

test("audit.log 超 2 MiB 就轮转成 audit.log.<pid>（唯一名：多会话同写不互相覆盖）", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-auto-audit-"));
	process.env.PI_AUTO_AGENT_STATE = dir;
	try {
		// 这份 `audit.log` 是**所有会话共用**的旁路：现场里既有旧覆盖式轮转留下的 `.1`，也有别的会话
		// 刚轮转出的 `.<otherpid>`。改成唯一名之后只动自己那一代 —— 单代 `.1` 会把它整个覆盖掉。
		writeFileSync(join(dir, "audit.log.1"), "left over from the old covering rotation");
		const foreign = join(dir, `audit.log.${process.pid + 1}`);
		writeFileSync(foreign, "another live session's generation");
		writeFileSync(join(dir, "audit.log"), "x".repeat(2 * 1024 * 1024 + 1));
		audit({ kind: "rotate-probe" });
		const rotated = join(dir, `audit.log.${process.pid}`);
		assert.ok(existsSync(rotated), "旧内容应被 rename 成带 pid 的唯一名（不再是 .1）");
		assert.equal(existsSync(join(dir, "audit.log.1")), false, "旧覆盖式的 .1 是残留，顺手清掉");
		assert.equal(existsSync(foreign), true, "别人新鲜的 .<otherpid> 必须还在（被覆盖丢掉的正是这一半证据）");
		assert.equal(statSync(rotated).size, 2 * 1024 * 1024 + 1);
		const fresh = readFileSync(join(dir, "audit.log"), "utf8");
		assert.match(fresh, /rotate-probe/);
		assert.ok(fresh.length < 1024, "轮转后的新文件只留这一行");
		// 阴性对照：没超阈值就不轮转。
		audit({ kind: "second-probe" });
		assert.equal(statSync(rotated).size, 2 * 1024 * 1024 + 1);
		assert.match(readFileSync(join(dir, "audit.log"), "utf8"), /second-probe/);
	} finally {
		delete process.env.PI_AUTO_AGENT_STATE;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 夜间

test("夜间提醒：下一个 23:30 在今天没到就用今天，过了就明天；可关", () => {
	const day = new Date(2026, 0, 2, 10, 0);
	assert.equal(nextNightAt(day, 23 * 60 + 30).getDate(), 2);
	const late = new Date(2026, 0, 2, 23, 40);
	assert.equal(nextNightAt(late, 23 * 60 + 30).getDate(), 3);
	assert.equal(nightMinute("23:30"), 23 * 60 + 30);
	assert.equal(nightMinute("07:05"), 7 * 60 + 5);
	assert.equal(nightMinute("off"), null);
	assert.equal(nightMinute(""), null);
	assert.equal(nightMinute("24:00"), null);
	assert.equal(nightMinute("坏"), null);
	assert.match(nightText(new Date(2026, 0, 2, 23, 30)), /夜间提醒/);
	assert.match(nightText(), /auto_switch/);
});

test("夜间提醒：到点只对还开着的会话发；off 就闭嘴", async () => {
	// 把「现在」推到 23:29:59.9 不可能，只能验武装与关闸：off 时不武装
	const h = createHost({ on: false });
	try {
		process.env.PI_AUTO_NIGHT_REMIND = "off";
		await h.boot();
		assert.equal(h.state().keepAlive, false);
		await sleep(20);
		assert.equal(h.woken().filter((m) => /夜间提醒/.test(m.text)).length, 0);
	} finally {
		h.cleanup();
	}
});

// ---------------------------------------------------------------- 结构不变量

function walk(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) out.push(...walk(full));
		else if (name.endsWith(".ts")) out.push(full);
	}
	return out;
}

test("结构：units 之间零 import；policy 只 import kit；kit 不 import 宿主 pi / units", () => {
	const files = walk(SRC);
	const problems = [];
	for (const file of files) {
		const rel = relative(SRC, file).split("\\").join("/");
		const src = readFileSync(file, "utf8");
		const specs = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
		for (const spec of specs) {
			if (spec.startsWith("node:")) continue;
			if (spec.startsWith("@earendil-works/")) {
				if (rel.startsWith("kit/")) problems.push(`${rel} import 宿主 pi`);
				continue;
			}
			if (!spec.startsWith(".")) continue;
			const target = relative(SRC, resolve(dirname(file), spec)).split("\\").join("/");
			const unitOf = (p) => (/^units\/([^/]+)\//.exec(p)?.[1] ?? null);
			const from = unitOf(rel);
			const to = unitOf(target);
			if (from && to && from !== to) problems.push(`${rel} → ${target}（跨单元）`);
			if (rel.startsWith("kit/") && to !== null) problems.push(`${rel} → ${target}（kit 不许 import units）`);
			if (rel.startsWith("policy/") && to !== null) problems.push(`${rel} → ${target}（policy 只许 import kit）`);
			if (!from && !rel.startsWith("kit/") && !rel.startsWith("policy/") && !rel.startsWith("units/") && rel !== "contract.ts") {
				// 顶层只有 contract.ts
				problems.push(`${rel} 位置不对`);
			}
		}
	}
	assert.deepEqual(problems, []);
});

test("结构：没有 tmux、没有信箱写方（自唤醒不再绕 pi-mailbox）", () => {
	const files = [...walk(SRC), new URL("../extensions/pi-auto.ts", import.meta.url).pathname];
	const hits = [];
	for (const file of files) {
		const src = readFileSync(file, "utf8");
		for (const spec of [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1])) {
			if (/tmux|mailbox/i.test(spec)) hits.push(`${relative(SRC, file)}: import ${spec}`);
		}
		if (/spawn\(\s*["']tmux["']|spawnSync\(\s*["']tmux["']/.test(src)) hits.push(`${relative(SRC, file)}: spawn tmux`);
	}
	assert.deepEqual(hits, []);
});

// ---------------------------------------------------------------- 交棒「派发 ≠ 换手」

// 背景（2026-12-08/09 两次实测）：`/handoff-new` 的拒收/取消路径只 `ui.notify`，而 pi-auto 记完
// `renew-handoff` 就把 pendingHandoff 清掉、不再排 idle ⇒ 会话既不交棒、也不会再被叫醒，静默停摆。
// 现在派发后回读状态文件确认 sessionId 真的换了；没换就审计 + 叫醒重试一次，再不行退回 idle 轻推。
test("guard：定时器回调里旧 ctx 抛错只落一条审计，不往上抛（宿主会据此杀进程）", async () => {
	const h = createHost();
	try {
		await h.boot();
		const { guard } = await import("../src/kit/schedule.ts");
		assert.doesNotThrow(() =>
			guard(() => {
				throw new Error("This extension ctx is stale after session replacement or reload.");
			}),
		);
		assert.match(h.audit(), /stale-ctx-skip/);
	} finally {
		h.cleanup();
	}
});

test("timers 坏件：备份成 <pid>.json.bad + 审计 timers-corrupt（不再静默 []）", async () => {
	const h = createHost();
	try {
		await h.boot();
		mkdirSync(dirname(timersPath(process.pid)), { recursive: true });
		writeFileSync(timersPath(process.pid), "{ 这不是 JSON");
		assert.deepEqual(readTimers(), [], "坏件按「没有计时器」返回（不让整轮炸掉）");
		assert.equal(readFileSync(`${timersPath(process.pid)}.bad`, "utf8"), "{ 这不是 JSON", "坏件原件备份");
		assert.equal(existsSync(timersPath(process.pid)), false, "挪走而不是留下，下一次读不再重复告警");
		assert.match(h.audit(), /timers-corrupt/);
		// 阴性对照：干净文件不产生 timers-corrupt
		writeFileSync(timersPath(process.pid), "[]");
		assert.deepEqual(readTimers(), []);
		assert.equal(h.audit().match(/timers-corrupt/g).length, 1, "只有那次坏件落审计");
	} finally {
		h.cleanup();
	}
});

test("off 清场只撤同 cwd 的计时器：TUI /timer（无 cwd）不连带撤", async () => {
	const h = createHost({ cwd: "/tmp/proj-a" });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "agent 排的" });
		await h.commands.timer.handler("30m TUI 排的", h.ctx);
		assert.equal(readTimers().length, 2);
		await h.callTool("auto_switch", { action: "off" });
		const left = readTimers();
		assert.equal(left.length, 1, "无 cwd 的 TUI 计时器属于会话本身，收工不该撤");
		assert.equal(left[0].source, "tui");
	} finally {
		h.cleanup();
	}
});

test("bootConsumedRoot：扁平名相同的 cwd 不再共用目录（短哈希后缀，仍可读）", () => {
	const a = bootConsumedRoot("/work/proj");
	const b = bootConsumedRoot("/work_proj");
	assert.notEqual(a, b, "两个不同 cwd 不许撞同一个认领目录");
	assert.equal(bootConsumedRoot("/work/proj"), a, "同一 cwd 恒定同一个目录");
	assert.match(a, /\/boot-consumed\/work_proj-[0-9a-f]{8}$/);
});

// ---------------------------------------------------------------- 第 7 轮审计（A1/A3，2026-12-09）

// A1-F2：`armPendingTimeout` 的句柄以前不保存、无代际号 ⇒ 早先挂的 60s `once()` 会清掉**之后**才置位的
// pendingHandoff（实测：显式 `auto_switch handoff` 那一次的 `/handoff-new` 一次都没派出去）。
test("aborted settle：审计 idle-cleared + 到点兜底重新武装 idle（A1-F3）", async () => {
	const h = createHost();
	try {
		process.env.PI_AUTO_SETTLE_FALLBACK_MS = "30";
		await h.boot();
		await h.settle("aborted");
		assert.match(h.audit(), /"kind":"idle-cleared","reason":"outcome","outcome":"aborted"/);
		assert.equal(h.state().phase, "settle", "只清 idle，不抢 agent_settled 的活");
		assert.ok(await waitFor(() => h.state().phase === "idle-wait"), "宿主只走 beforeSettle 时，兜底必须重新排程");
		assert.ok(h.state().idleDueAt);
		assert.match(h.audit(), /idle-armed/);
	} finally {
		delete process.env.PI_AUTO_SETTLE_FALLBACK_MS;
		h.cleanup();
	}
});

test("settle 兜底：keepAlive 已关只留 idle-skip，不排 idle（A1-F3 阴性对照）", async () => {
	const h = createHost();
	try {
		process.env.PI_AUTO_SETTLE_FALLBACK_MS = "30";
		await h.boot();
		await h.settle("aborted");
		await h.callTool("auto_switch", { action: "off" });
		assert.ok(await waitFor(() => /settle-fallback-off/.test(h.audit())), "收工意图只能留审计");
		assert.equal(h.state().idleDueAt ?? null, null);
	} finally {
		delete process.env.PI_AUTO_SETTLE_FALLBACK_MS;
		h.cleanup();
	}
});

// A1-F4：auto 交棒派发同步抛（`sendUserMessage` 抛）时 pending 已清、keepAlive 仍真、零排程。
test("死 pid 的 timers/<pid>.json.bad 在 session_start 被回收，活会话的保留（A1-F6）", async () => {
	const h = createHost();
	try {
		await h.boot();
		const root = dirname(timersPath(process.pid));
		mkdirSync(root, { recursive: true });
		const deadBad = join(root, "999997.json.bad");
		const liveBad = join(root, `${process.pid}.json.bad`);
		for (const file of [deadBad, liveBad]) writeFileSync(file, "{ 坏");
		await h.boot(); // timer.prune()
		assert.equal(existsSync(deadBad), false, "死会话的坏件没人回收过，会单调累积");
		assert.match(h.audit(), /"kind":"timers-bad-pruned","pid":999997/);
		assert.ok(existsSync(liveBad), "本进程的坏件留着供人工找回");
		// 阴性对照：判活函数说「活着」就一个都不删
		const otherBad = join(root, "999996.json.bad");
		writeFileSync(otherBad, "{ 坏");
		assert.equal(pruneDeadTimerFiles(() => true), 0);
		assert.ok(existsSync(otherBad));
	} finally {
		h.cleanup();
	}
});

// A1-F11：salvage 是读路径上的写副作用（底栏 `statusSegments` / `nextDue` 每次都调 `readTimers`）；
// rename 移不走时（权限/只读）以前每次重记一条 `timers-corrupt`。
test("坏件告警去重：rename 移不走时同一文件只告警一次（A1-F11）", async () => {
	const h = createHost();
	try {
		await h.boot();
		const file = timersPath(process.pid);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "{ 这不是 JSON");
		rmSync(`${file}.bad`, { recursive: true, force: true });
		mkdirSync(`${file}.bad`); // 备份位被目录占住 ⇒ renameSync 必失败（只读/权限的等价物）
		writeFileSync(join(`${file}.bad`, "占位"), "x");
		assert.deepEqual(readTimers(), []);
		assert.deepEqual(readTimers(), []);
		assert.deepEqual(readTimers(), []);
		assert.equal((h.audit().match(/timers-corrupt/g) ?? []).length, 1, "读路径高频调用不许每次重记");
	} finally {
		h.cleanup();
	}
});

// A3-P1-1：交棒确认读侧。协议冻结：`<agentDir>/state/agent-handoff/last-handoff.json`
// = `{fromPid,fromSessionId,cwd,at}`（写侧在 pi-agent-handoff）。
test("bg 死索引被回收：不再钉住 job 目录，并落 bg-index-pruned（A3-P1-2）", async () => {
	const h = createHost();
	try {
		await h.boot();
		const root = bgRoot();
		mkdirSync(root, { recursive: true });
		const dir = join(root, "bg-pinned");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "rc"), "0");
		const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
		utimesSync(dir, twoDaysAgo, twoDaysAgo);
		const deadIndex = join(root, "999997.json");
		writeFileSync(
			deadIndex,
			JSON.stringify([
				{
					id: "bg-pinned",
					pid: 999_997,
					command: "sleep 1",
					cwd: "/tmp",
					log: join(dir, "out.log"),
					rcFile: join(dir, "rc"),
					startedAt: "",
				},
			]),
		);
		await h.boot();
		assert.equal(existsSync(deadIndex), false, "死会话的索引没人再收货");
		assert.equal(existsSync(dir), false, "索引没了才算「没人认领」，目录才能按年龄清");
		assert.match(h.audit(), /"kind":"bg-index-pruned","pid":999997/);
	} finally {
		h.cleanup();
	}
});

// A3-P3-4：审计出口「写了但从不执行」等于假心跳 —— 构造一次，断言真的落盘。
test("审计出口覆盖：构造一次 nudge-cancelled ⇒ audit 落盘（A3-P3-4）", async () => {
	const h = createHost();
	try {
		process.env.PI_AUTO_NUDGE_DELAY_MS = "5000";
		await h.boot();
		await h.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "error", errorMessage: "litellm.APIConnectionError: Connection error." }],
		});
		await h.settle("error");
		await h.settled(false); // 排上错误轻推（5s 后才响）
		assert.match(h.audit(), /nudge-scheduled/);
		await h.settle("error");
		await h.settled(true); // 人按 Esc ⇒ 作废已排的那条
		assert.match(h.audit(), /"kind":"nudge-cancelled","reason":"aborted"/);
	} finally {
		delete process.env.PI_AUTO_NUDGE_DELAY_MS;
		h.cleanup();
	}
});

// ---------------------------------------------------------------- 杀进程组前核对身份（procStart）
// 2026-12-10 生产事故的同类风险：只按 pid 杀，pid 复用就可能把别人的进程组（例如某个 systemd 单元的主进程）
// 整组 TERM 掉。保底路径必须「先核 starttime 再杀」，核不上就不敢动。
test("auto_bg 超时保底：procStart 核不上（pid 复用）⇒ 一律不发信号；核对得上才杀", async () => {
	const h = createHost();
	const wakes = [];
	const ownScope = () => ({ sessionId: "s1", startedAt: new Date(Date.now() - 60_000).toISOString() });
	const unit = createBgUnit({ registerTool: () => undefined }, (m) => wakes.push(m), () => undefined, ownScope);
	const victim = spawn("/bin/bash", ["-c", "sleep 60"], { detached: true, stdio: "ignore" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		const dir = join(bgRoot(), "bg-stale-id");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "out.log"), "reused pid");
		const past = new Date(Date.now() - 60_000).toISOString();
		const base = {
			id: "bg-stale-id",
			pid: victim.pid,
			command: "sleep 60",
			cwd: "/tmp",
			log: join(dir, "out.log"),
			rcFile: join(dir, "rc"),
			startedAt: past,
			timeoutMs: 1,
			deadlineAt: past,
			sessionId: "s1",
			origin: "session",
		};
		// 阴性控制：starttime 是别人的（旧 pid 的记录，pid 现在被 victim 复用）⇒ 不许杀
		writeJobs([{ ...base, procStart: "1" }]);
		unit.refresh();
		assert.ok(await waitFor(() => wakes.some((m) => /后台命令超时/.test(m.text)), { timeoutMs: 5_000 }), "过线仍要结单（叫醒不依赖杀）");
		assert.ok(!h.audit().includes('"kind":"bg-timeout-term"'), "身份不符时不许发 SIGTERM（审计里也不该有 bg-timeout-term）");
		assert.ok(pidAliveOf(victim.pid), "victim 必须还活着（阴性控制：去掉身份核对这条会变红）");
		assert.equal(readJobs().length, 0, "结单后条目照常移除");

		// 阳性：starttime 对得上 ⇒ 真的发 TERM 并杀掉进程组
		const dir2 = join(bgRoot(), "bg-real-id");
		mkdirSync(dir2, { recursive: true });
		writeFileSync(join(dir2, "out.log"), "mine");
		const victim2 = spawn("/bin/bash", ["-c", "sleep 60"], { detached: true, stdio: "ignore" });
		writeJobs([
			{
				...base,
				id: "bg-real-id",
				pid: victim2.pid,
				log: join(dir2, "out.log"),
				rcFile: join(dir2, "rc"),
				procStart: procStartOf(victim2.pid),
			},
		]);
		unit.refresh();
		assert.ok(
			await waitFor(() => !pidAliveOf(victim2.pid), { timeoutMs: 5_000 }),
			"身份核对通过 ⇒ 必须把这条命令的进程组杀掉",
		);
		assert.match(h.audit(), /"kind":"bg-timeout-term".*"identity":"starttime"/, "审计要写清用的是哪种身份判据");
	} finally {
		unit.dispose();
		for (const child of [victim]) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				/* 已退出 */
			}
		}
		h.cleanup();
	}
});
