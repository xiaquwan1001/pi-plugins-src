// pi-auto 门禁（2.0 单元化后）：投递/开关/idle/交接/brief/计时器/夜间/后台命令 + 结构不变量。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";

import { createHost, sleep, waitFor } from "./helpers.mjs";

import {
	audit,
	bootConsumedRoot,
	classifyError,
	coalesceMs,
	createWaker,
	errorNudgeMode,
	errorNudgeText,
	evaluateHandoff,
	evaluateNight,
	formatLocal,
	gatewayNudgeDelayMs,
	HANDOFF_DEFAULT_AT,
	HANDOFF_DEFAULT_THRESHOLDS,
	handoffCoolingDown,
	handoffMode,
	handoffStage,
	handoffThreshold,
	handoffThresholds,
	IDLE_NUDGE_DEFAULT_MS,
	idleNudgeDelay,
	idleNudgeMax,
	idleNudgeMs,
	inChildProcess,
	initialKeepAlive,
	lastAssistantError,
	localDate,
	mergeWakes,
	nextNightAt,
	nightMinute,
	nightText,
	nudgeDelay,
	parseAfter,
	pruneDeadSessionStates,
	readTimerEntries,
	reminderInput,
	shellQuote,
	statePath,
	timersPath,
	todayKey,
} from "../src/contract.ts";
import { parseNotifyTag } from "pi-plugin-kit";
import { handoffNudgeText, handoffUnavailableText } from "../src/policy/handoff-policy.ts";
import { errorNudgeText as nudgeTextOf, idleNudgeText } from "../src/units/session/idle.ts";
import { IDLE_RESUME_TEXT } from "../src/units/session/switch.ts";

const SRC = new URL("../src/", import.meta.url).pathname;

// ---------------------------------------------------------------- 基础判据

test("子代理 / async runner 进程不参与", () => {
	assert.equal(inChildProcess({ PI_SUBAGENT_CHILD: "1" }), true);
	assert.equal(inChildProcess({ PI_SUBAGENT_DEPTH: "2" }), true);
	assert.equal(inChildProcess({ PI_ASYNC_NATIVE_RUNNER: "1" }), true);
	assert.equal(inChildProcess({}), false);
});

test("默认开关：默认关，`PI_AUTO_DEFAULT_ON=1|on|true|yes` 才开", () => {
	assert.equal(initialKeepAlive({}), false);
	assert.equal(initialKeepAlive({ PI_AUTO_DEFAULT_ON: "0" }), false);
	assert.equal(initialKeepAlive({ PI_AUTO_DEFAULT_ON: "off" }), false);
	assert.equal(initialKeepAlive({ PI_AUTO_DEFAULT_ON: "1" }), true);
	assert.equal(initialKeepAlive({ PI_AUTO_DEFAULT_ON: "on" }), true);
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
// 口径：本包经 wake/sendUserMessage 注入的每一条消息都必须以 `【pi:auto:<kind>】` 开头 —— 这是「用户自己敲的话 vs 插件叫醒」
// 唯一机械可判的依据（标签语法在 `pi-plugin-kit`，机检正则同那里）。新增/改文案时这条表要一起改。
// 例外：最简 loop 的 `pi-auto-continuation` 是 `agent_before_settle` 边界的 custom_message 续轮草稿（按产品口径
// 刻意不带来源标签，见 `src/policy/loop.ts` / `test/loop.test.mjs`），不属于 wake 消息。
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
	];
	for (const [kind, text] of cases) {
		const tag = parseNotifyTag(text());
		assert.ok(tag, `${kind}：文案必须以来源标签开头，实际：「${String(text()).slice(0, 40)}」`);
		assert.deepEqual({ source: tag.source, kind: tag.kind }, { source: "auto", kind }, `${kind}：标签口径`);
	}
});

// ---------------------------------------------------------------- idle 轻推

test("loop 关（夹具默认）：settle 不续轮，也不排 idle（即使显式 PI_AUTO_IDLE_NUDGE=5m）", async () => {
	const h = createHost({ loop: "off", idleNudge: "5m" });
	try {
		await h.boot();
		const [settleResult] = await h.settle("completed");
		assert.equal(settleResult, undefined);
		assert.equal(h.state().idleDueAt ?? null, null, "loop 关时 idle 轻推被取缔：不能排 idleDueAt");
		assert.doesNotMatch(h.audit(), /"kind":"idle-armed"/);
	} finally {
		h.cleanup();
	}
});

test("idle 轻推已废弃：loop 开着但未显式设 PI_AUTO_IDLE_NUDGE 时也不排程、不投递（不新增默认间隔）", async () => {
	const h = createHost({ idleNudge: null, loop: "on" });
	try {
		await h.boot();
		const [settleResult] = await h.settle("completed");
		assert.equal(settleResult?.continue, true, "loop 续轮语义不受影响");
		assert.equal(h.state().idleDueAt ?? null, null, "废弃默认关闭：不能排 idleDueAt");
		await sleep(60);
		assert.equal(h.woken().filter((m) => /idle 轻推/.test(m.text)).length, 0, "默认不能再有 idle 轻推");
	} finally {
		h.cleanup();
	}
});

test("idle 到点投一次（loop on + 显式间隔）：×3 退避、当天最多 3 次后闭嘴", async () => {
	const h = createHost({ loop: "on" });
	try {
		process.env.PI_AUTO_IDLE_NUDGE = "20ms";
		process.env.PI_AUTO_IDLE_NUDGE_MAX = "3";
		await h.boot();
		// loop 开时 completed settle 走续轮；idle 旧路径由 rearm（session_start reload）武装，之后由 fireIdle 自行退避重排。
		await h.emit("session_start", { reason: "reload" });
		assert.ok(h.state().idleDueAt, "reload 后应排上 idle");
		assert.ok(await waitFor(() => h.woken().filter((m) => /idle 轻推/.test(m.text)).length >= 3, { timeoutMs: 3_000 }), "应投递 3 次 idle");
		await sleep(80);
		assert.equal(h.woken().filter((m) => /idle 轻推/.test(m.text)).length, 3, "用尽后不再推");
		assert.match(h.audit(), /idle-exhausted/);
	} finally {
		h.cleanup();
	}
});

test("idle 可关；有等待件（计时器/后台命令）时不叠推；重新 on 重置当天次数", async () => {
	const h = createHost({ loop: "on" });
	try {
		process.env.PI_AUTO_IDLE_NUDGE = "20ms";
		await h.boot();
		await h.callTool("auto_switch", { action: "off" });
		await h.emit("session_start", { reason: "reload" });
		assert.equal(h.state().keepAlive, false);
		assert.ok(!h.state().idleDueAt, "off 后不排 idle");

		await h.callTool("auto_switch", { action: "on" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		await h.emit("session_start", { reason: "reload" });
		assert.ok(!h.state().idleDueAt, "有计时器时不排 idle");
		assert.match(h.audit(), /timer-wait/);

		await h.callTool("auto_timer", { action: "cancel", id: "all" });
		await h.emit("session_start", { reason: "reload" });
		assert.ok(h.state().idleDueAt);
		assert.match(h.audit(), /idle-reset/);
	} finally {
		h.cleanup();
	}
});

test("idle 纯函数：loop 关时一律 0（即使显式 PI_AUTO_IDLE_NUDGE）；loop 开且显式 env 才启用；上限/退避不变", () => {
	assert.equal(IDLE_NUDGE_DEFAULT_MS, 0);
	assert.equal(idleNudgeMs({}), 0, "未设 PI_AUTO_IDLE_NUDGE 默认不排 idle（已废弃）");
	assert.equal(idleNudgeMs({ PI_AUTO_IDLE_NUDGE: "5m" }), 0, "loop 关时 idle 轻推被取缔：显式间隔也不发");
	assert.equal(idleNudgeMs({ PI_AUTO_LOOP: "off", PI_AUTO_IDLE_NUDGE: "5m" }), 0);
	assert.equal(idleNudgeMs({ PI_AUTO_LOOP: "on", PI_AUTO_IDLE_NUDGE: "5m" }), 5 * 60_000);
	assert.equal(idleNudgeMs({ PI_AUTO_LOOP: "on", PI_AUTO_IDLE_NUDGE: "90s" }), 90_000);
	assert.equal(idleNudgeMs({ PI_AUTO_LOOP: "on", PI_AUTO_IDLE_NUDGE: "off" }), 0);
	assert.equal(idleNudgeMs({ PI_AUTO_LOOP: "on", PI_AUTO_IDLE_NUDGE: "bogus" }), 0, "非法值也回落废弃默认 0");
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

test("errorNudgeMode：默认 auto；显式 auto / always / off（1/0/on/true/false 也认）", () => {
	assert.equal(errorNudgeMode({}), "auto");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "auto" }), "auto");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "always" }), "always");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "1" }), "always");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "on" }), "always");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "true" }), "always");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "off" }), "off");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "0" }), "off");
	assert.equal(errorNudgeMode({ PI_ERROR_NUDGE: "false" }), "off");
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
	const h = createHost({ nudgeDelayMs: "null", loop: "on" });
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
		assert.equal(readTimerEntries(process.pid).length, 1);
		// 造一条已排队但还没投递的唤醒（合并窗口 5s，off 之前不会投）
		await h.callTool("auto_timer", { action: "set", after: "1ms", note: "马上到", stack: true });
		assert.ok(await waitFor(() => readTimerEntries(process.pid).length === 1));
		const res = await h.callTool("auto_switch", { action: "off" });
		assert.match(res.content[0].text, /已收工/);
		assert.equal(readTimerEntries(process.pid).length, 0, "计时器撤掉");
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

// ---------------------------------------------------------------- 交接

test("交接判据：默认三档 35/45/60；PI_AUTO_HANDOFF_AT 兼容为自定义单阈值；stage 只到线才提醒、提醒过就升级；有冷却", () => {
	assert.equal(HANDOFF_DEFAULT_AT, 35);
	assert.deepEqual([...HANDOFF_DEFAULT_THRESHOLDS], [35, 45, 60]);
	assert.deepEqual(handoffThresholds({}), [35, 45, 60]);
	assert.deepEqual(handoffThresholds({ PI_AUTO_HANDOFF_AT: "50" }), [50], "显式 PI_AUTO_HANDOFF_AT 兼容为单阈值");
	assert.equal(handoffThreshold({}), 35);
	assert.equal(handoffThreshold({ PI_AUTO_HANDOFF_AT: "50" }), 50);
	assert.equal(handoffMode({}), "off");
	assert.equal(handoffMode({ PI_AUTO_HANDOFF: "remind" }), "remind");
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

test("交接提醒判据：三档每个阈值只响一次（掉回再升不重复）、冷却静默、读数缺失/off 不猜", () => {
	const now = new Date();
	const base = { now, keepAlive: true, cwd: "/p", percent: 40, handoffThresholds: [35, 45, 60], handoffMode: "remind" };
	// 阴性对照：没到线
	assert.equal(evaluateHandoff(reminderInput({ ...base, percent: 34 })).hit, undefined);
	const first = evaluateHandoff(reminderInput(base));
	assert.equal(first.hit.hint, "wake");
	assert.equal(first.hit.detail.threshold, 35);
	assert.match(first.hit.text, /交接线/);
	assert.match(first.hit.text, /≥ 35%/);
	assert.equal(first.patch.handoffStage, 1);
	assert.deepEqual(first.patch.handoffFired, [35]);
	assert.equal(first.audit.kind, "handoff-nudge");
	// 提醒过同一阈值（且掉下去再升回来）⇒ 不再重复提醒，也不改状态
	const repeated = evaluateHandoff(reminderInput({ ...base, handoffFired: [35], handoffStage: 1, handoffReminders: 1 }));
	assert.equal(repeated.hit, undefined);
	assert.equal(repeated.patch, undefined);
	const dropped = evaluateHandoff(reminderInput({ ...base, percent: 20, handoffFired: [35], handoffStage: 1, handoffReminders: 1 }));
	assert.equal(dropped.hit, undefined);
	assert.equal(dropped.patch, undefined);
	const risenAgain = evaluateHandoff(reminderInput({ ...base, percent: 40, handoffFired: [35], handoffStage: 1, handoffReminders: 1 }));
	assert.equal(risenAgain.hit, undefined, "掉回低点再升也不重复发 35% 档");
	// 下一档 45%、再下一档 60%：各自只发一次，文案体现当前阈值百分比
	const tier2 = evaluateHandoff(reminderInput({ ...base, percent: 50, handoffFired: [35], handoffStage: 1 }));
	assert.equal(tier2.hit.detail.threshold, 45);
	assert.match(tier2.hit.text, /≥ 45%/);
	assert.deepEqual(tier2.patch.handoffFired, [35, 45]);
	const tier3 = evaluateHandoff(reminderInput({ ...base, percent: 65, handoffFired: [35, 45], handoffStage: 1 }));
	assert.equal(tier3.hit.detail.threshold, 60);
	assert.match(tier3.hit.text, /≥ 60%/);
	assert.deepEqual(tier3.patch.handoffFired, [35, 45, 60]);
	// 一次跨多档：只发最高一档，并把已越过的低档一并记为已发
	const jump = evaluateHandoff(reminderInput({ ...base, percent: 65, handoffFired: [], handoffStage: 0 }));
	assert.equal(jump.hit.detail.threshold, 60);
	assert.deepEqual(jump.patch.handoffFired, [35, 45, 60]);
	// 冷却：刚交接完不再响，只留审计
	const cooled = evaluateHandoff(reminderInput({ ...base, lastHandoffAt: new Date().toISOString(), handoffCooldownMs: 600_000 }));
	assert.equal(cooled.hit, undefined);
	assert.equal(cooled.audit.kind, "handoff-cooldown");
	// 读数拿不到 / 面板关掉：不猜、不参与
	assert.equal(evaluateHandoff(reminderInput({ ...base, percent: null })).hit, undefined);
	assert.equal(evaluateHandoff(reminderInput({ ...base, handoffMode: "off" })).hit, undefined);
});

test("手开会话到线：remind 模式只 notify 一次（不注入消息），已提示过就静默；默认 off 不响", () => {
	const now = new Date();
	const base = { now, keepAlive: false, percent: 40, handoffThreshold: 35, handoffMode: "remind" };
	const first = evaluateHandoff(reminderInput(base));
	assert.equal(first.hit.hint, "notify");
	assert.equal(first.audit.kind, "handoff-notify");
	assert.equal(evaluateHandoff(reminderInput({ ...base, handoffStage: 1 })).hit, undefined);
	assert.equal(evaluateHandoff(reminderInput({ ...base, handoffMode: "off" })).hit, undefined, "默认 off 不响");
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
	assert.match(text, /任务完成则/);
	assert.doesNotMatch(text, /只剩人工门才/);
	assert.doesNotMatch(text, /不作数|别怕|不要靠|别再开/, "只留正向陈述与一个下一步");
});

test("交接提醒每个阈值只触发一次：持续超线不重复；未到线/启动时不预注入；掉回低点再升也不重复（PI_AUTO_HANDOFF_AT 单阈值）", async () => {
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
		assert.deepEqual(h.state().handoffFired, [20]);
		await h.settle("completed");
		await sleep(40);
		assert.equal(h.woken().filter((m) => /交接线/.test(m.text)).length, 1, "持续超阈值不重复提醒");

		h.setPercent(10);
		await h.settle("completed");
		h.setPercent(30);
		await h.settle("completed");
		await sleep(40);
		assert.equal(h.woken().filter((m) => /交接线/.test(m.text)).length, 1, "掉回低点再升也不重复发同一阈值");
	} finally {
		h.cleanup();
	}
});

test("交接三档 35/45/60：逐档各发一次（文案带当前阈值百分比），已发阈值持久化且掉回再升不重复", async () => {
	const h = createHost({ provider: {} });
	try {
		process.env.PI_AUTO_HANDOFF_COOLDOWN_MS = "0";
		await h.boot();
		// 默认三档：35 / 45 / 60
		h.setPercent(40);
		await h.settle("completed");
		assert.ok(await waitFor(() => h.woken().filter((m) => /交接线/.test(m.text)).length === 1));
		assert.match(h.woken().find((m) => /交接线/.test(m.text)).text, /≥ 35%/);
		assert.deepEqual(h.state().handoffFired, [35]);

		h.setPercent(50);
		await h.settle("completed");
		assert.ok(await waitFor(() => h.woken().filter((m) => /交接线/.test(m.text)).length === 2));
		assert.match(h.woken().filter((m) => /交接线/.test(m.text)).at(-1).text, /≥ 45%/);
		assert.deepEqual(h.state().handoffFired, [35, 45]);

		h.setPercent(65);
		await h.settle("completed");
		assert.ok(await waitFor(() => h.woken().filter((m) => /交接线/.test(m.text)).length === 3));
		assert.match(h.woken().filter((m) => /交接线/.test(m.text)).at(-1).text, /≥ 60%/);
		assert.deepEqual(h.state().handoffFired, [35, 45, 60]);

		// 持续超线 / 掉回低点再升：都不再重复
		await h.settle("completed");
		h.setPercent(36);
		await h.settle("completed");
		h.setPercent(66);
		await h.settle("completed");
		await sleep(40);
		assert.equal(h.woken().filter((m) => /交接线/.test(m.text)).length, 3, "每个阈值只提醒一次");
		assert.deepEqual(h.state().handoffFired, [35, 45, 60]);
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
		assert.equal(readTimerEntries(process.pid).length, 1, "拒收不动等待件");
	} finally {
		h.cleanup();
	}
});

test("provider 报不可用 ⇒ 到线只提醒一次，不重复刷、不静默停住", async () => {
	const h = createHost({
		loop: "on",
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
		// 第二轮到线：同一阈值线不重复提醒，也不重复叫醒；loop 开着会继续下一轮（不把会话停成静默死状态）
		const [res] = await h.settle("completed");
		assert.equal(h.woken().filter((m) => /交棒发不出去/.test(m.text)).length, first, "同一阈值线只提醒一次");
		assert.equal(res?.continue, true, "不可用不能把会话停成静默死状态：loop 续轮仍在");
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
		assert.equal(readTimerEntries(process.pid).length, 0, "交棒前清场：本会话的等待件撤掉");
	} finally {
		h.cleanup();
	}
});

test("N6b human 字段契约：只收已实证人工门、禁写推测", async () => {
	const h = createHost({ provider: {} });
	try {
		await h.boot();
		const desc = h.tools.auto_switch.parameters.properties.human.description;
		assert.match(desc, /已实证/);
		assert.match(desc, /禁写推测/);
		assert.match(desc, /待核实/);
	} finally {
		h.cleanup();
	}
});

test("N6 入口唯一：auto_switch 的 action 枚举/描述里没有 handoff，且不带预注入提示字段", async () => {
	const h = createHost({ provider: {} });
	try {
		await h.boot();
		const def = h.tools.auto_switch;
		assert.deepEqual(def.parameters.properties.action.enum, ["on", "off", "status"], "enum 是模型能看到的唯一动作表");
		assert.equal(def.promptSnippet, undefined, "不再注册 promptSnippet");
		assert.equal(def.promptGuidelines, undefined, "不再注册 promptGuidelines");
		assert.doesNotMatch(def.description, /action:\s*"handoff"/, "描述里不再把 handoff 当动作");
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
	const h = createHost({ loop: "on" });
	let dir;
	try {
		dir = h.dir;
		await h.boot();
		process.env.PI_AUTO_IDLE_NUDGE = "20ms";
		// loop 开时由 rearm（session_start reload）武装 idle 旧路径
		await h.emit("session_start", { reason: "reload" });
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

test("夜间提醒默认关：未设 PI_AUTO_NIGHT_REMIND 不武装，显式 HH:MM 才开", async () => {
	const { nightReminderMinutes, createNightUnit } = await import("../src/units/night.ts");
	assert.equal(nightReminderMinutes({}), null);
	assert.equal(nightReminderMinutes({ PI_AUTO_NIGHT_REMIND: "" }), null);
	assert.equal(nightReminderMinutes({ PI_AUTO_NIGHT_REMIND: "off" }), null);
	assert.equal(nightReminderMinutes({ PI_AUTO_NIGHT_REMIND: "23:30" }), 23 * 60 + 30);
	// 默认（env 未设）arm 不挂句柄：dispose 后无残留，也不产生 wake
	const saved = process.env.PI_AUTO_NIGHT_REMIND;
	delete process.env.PI_AUTO_NIGHT_REMIND;
	const unit = createNightUnit(() => { throw new Error("默认关不该 wake"); });
	try {
		unit.arm();
	} finally {
		unit.dispose();
		if (saved !== undefined) process.env.PI_AUTO_NIGHT_REMIND = saved;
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
		const { guard } = await import("pi-auto-core");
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
	const h = createHost({ loop: "on" });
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
	const h = createHost({ loop: "on" });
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

// A3-P1-1：交棒确认读侧。协议冻结：`<agentDir>/state/agent-handoff/last-handoff.json`
// = `{fromPid,fromSessionId,cwd,at}`（写侧在 pi-agent-handoff）。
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

