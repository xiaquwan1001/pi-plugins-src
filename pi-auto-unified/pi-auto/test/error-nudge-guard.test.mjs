// 网关断流轻推的判据/预算/取消/触发点门禁。
// 与原生 retry 的关系：原生 retry 在同一 run 内先跑（默认 3 次）；轻推只负责原生预算用尽后的提示。
// 这里锁住四件事：判据双向对齐、整条错误链总预算、3s 窗口内统一取消、摘要断流不误推。
import assert from "node:assert/strict";
import test from "node:test";

import { createHost, sleep, waitFor } from "./helpers.mjs";
import {
	ERROR_ATTEMPT_BUDGET_DEFAULT,
	classifyError,
	errorAttemptBudget,
	lastAssistantTurn,
	lastTurnError,
	nudgeDelay,
} from "../src/contract.ts";

const GATEWAY_MSG = [{ role: "assistant", stopReason: "error", errorMessage: "litellm.APIConnectionError: Connection error." }];
const nudgesOf = (h) => h.woken().filter((m) => /^【pi:auto:nudge】/.test(m.text));

// ---------------------------------------------------------------- 1) 判据对齐

test("classifyError 样本表：原生 retry 双向补齐 + pi-auto 独有断流保留（好/坏样本均有判别力）", () => {
	// 原生可重试但 pi-auto 曾归 generic 的形态（本轮补齐）
	const nativeRetryable = [
		"provider finish_reason: error",
		"provider stopped with: error",
		"provider stopped with: malformed_response",
		"Returned an empty response",
		"stopped before completing the response",
		"cut short after the reply had begun",
		"The provider ended the response before it was complete.",
		"reported a failure while generating the response",
		"pending stream has been canceled",
		"The provider is temporarily unavailable. Retry shortly.",
		"servers are currently busy",
		"currently experiencing high demand",
		"rate increased too quickly",
		"ResourceExhausted",
		"exceeded request buffer limit while retrying upstream",
		"network error while reading body",
		"request to https://api.example.com failed, reason: socket hang up",
		"upstream connect error",
		"socket connection was closed",
		"Responses websocket connection limit reached",
		"retry delay exceeded",
		"you can retry your request",
		"try your request again",
		"please retry your request",
		"Unable to process request. Repeat the request later.",
		"subscription_sharing_usage_unavailable",
		"subscription_sharing_user_unavailable",
		"timeout",
	];
	for (const text of nativeRetryable) assert.equal(classifyError(text), "gateway", text);

	// pi-auto 独有、原生 retry 不覆盖的断流形态（保留；删了会失去恢复路径）
	const piAutoOnly = [
		"aiohttp TransferEncodingError: Not enough data to satisfy transfer length header",
		"transfer length header truncated",
		"litellm.APIError: APIError: OpenAIException - Internal Server Error",
		"litellm.MidStreamFallbackError: fallback failed",
		"Connection reset",
		"stream disconnected",
		"stream ended before completion",
	];
	for (const text of piAutoOnly) assert.equal(classifyError(text), "gateway", text);

	// 原生 quota 终态补齐
	const quota = [
		"ExceededBudget: out of budget for this month",
		"litellm.BadRequestError: insufficient_quota",
		"Monthly usage limit reached",
		"subscription_sharing_workplace_individual_usage_limit_exceeded",
		'{"code":"1308","message":"usage limit"}',
		"reached your monthly allowance",
		"reached today's limit",
		"Monthly Google AI Ultra allowance reached",
		"This model is not available on the Google AI Ultra plan",
	];
	for (const text of quota) assert.equal(classifyError(text), "quota", text);
	// 先判 quota：混合串里的 rate limit 不能把终态误判成可推
	assert.equal(classifyError("rate limit hit: out of budget"), "quota");

	// 坏样本（近似串不得误判成 gateway/quota）
	const generic = [
		"shell exited 127",
		"TypeError: x is not a function",
		"",
		undefined,
		"provider finish_reason: stop",
		"malformed_response elsewhere",
		"resource exhausted locally",
		"provider unavailable",
		"reply had begun",
		"generating the response took 3s",
		"stream connected",
		"retry policy updated",
		'{"code":"1309","message":"plan"}',
		'{"code":"13080","message":"plan"}',
		"reached your monthly goal",
		"retry delay policy", // 仍含 retry delay → 正样本，下面单独断
		"time crossing",
		"request to host failed",
	];
	for (const text of generic) {
		if (text === "retry delay policy") continue;
		assert.equal(classifyError(text), "generic", String(text));
	}
	assert.equal(classifyError("retry delay policy"), "gateway", "含 retry delay 的串按原生判据仍归 gateway");

	// 阴性对照：把关键 token 改坏必须掉出对应档（证明样本表不是空转）
	assert.equal(classifyError("provider finish_reason: ok"), "generic");
	assert.equal(classifyError("ResourceExhausted".replace("Exhausted", "Ok")), "generic");
	assert.equal(classifyError("not enough data to satisfy".replace("not enough", "plenty of")), "generic");
	assert.equal(classifyError('{"code":"1308"}'.replace("1308", "1309")), "generic");
});

test("lastAssistantTurn / lastTurnError：只看最后一条 assistant（成功覆盖更早 error）", () => {
	const mixed = [
		{ role: "assistant", stopReason: "error", errorMessage: "old gateway error" },
		{ role: "user", content: "again" },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
	];
	assert.equal(lastTurnError(mixed), undefined, "最后一条 assistant 成功 ⇒ 不是错误回合");
	assert.equal(lastAssistantTurn(mixed)?.stopReason, "stop");
	assert.equal(lastTurnError([{ role: "assistant", stopReason: "error", errorMessage: "ECONNRESET" }]), "ECONNRESET");
	assert.equal(lastTurnError([]), undefined);
});

// ---------------------------------------------------------------- 2) 总预算

test("错误链总预算：默认 8 = (1+3)×(1+1)；env 可调、0=关、非法值回落", () => {
	assert.equal(ERROR_ATTEMPT_BUDGET_DEFAULT, 8);
	assert.equal(errorAttemptBudget({}), 8);
	assert.equal(errorAttemptBudget({ PI_AUTO_ERROR_ATTEMPT_MAX: "16" }), 16);
	assert.equal(errorAttemptBudget({ PI_AUTO_ERROR_ATTEMPT_MAX: "0" }), 0);
	assert.equal(errorAttemptBudget({ PI_AUTO_ERROR_ATTEMPT_MAX: "oops" }), 8);
	assert.equal(errorAttemptBudget({ PI_AUTO_ERROR_ATTEMPT_MAX: "-1" }), 8);
	// 默认档位不变：gateway 首推 3s（错值/空值回落仍 3s）
	assert.equal(nudgeDelay(1, "gateway", {}), 3_000);
	assert.equal(nudgeDelay(1, "gateway", { PI_ERROR_NUDGE_GATEWAY_DELAY_MS: "bogus" }), 3_000);
});

test("集成：整条错误链总预算封顶（轻推开新 run 不重置总计数；nudgeMax 调大也不放大）", async () => {
	const h = createHost();
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "5";
		process.env.PI_AUTO_NUDGE_MAX = "3";
		await h.boot();
		// 第 1 轮：原生 retry 默认 3 次 ⇒ 4 条失败 agent_end；总计数 4 < 8 ⇒ 允许第 1 次轻推
		for (let i = 0; i < 4; i++) await h.emit("agent_end", { messages: GATEWAY_MSG });
		await h.settle("error");
		await h.settled(false);
		assert.ok(await waitFor(() => nudgesOf(h).length === 1), "首轮应推 1 次");
		// 第 2 轮：轻推开的新 run 又 4 条失败 ⇒ 总计数 8，撞总预算，即使 nudgeMax=3 也不许再推
		for (let i = 0; i < 4; i++) await h.emit("agent_end", { messages: GATEWAY_MSG });
		await h.settle("error");
		await h.settled(false);
		await sleep(40);
		assert.equal(nudgesOf(h).length, 1, "总预算 8 用尽后不得再轻推");
		assert.match(h.audit(), /"kind":"nudge-exhausted","reason":"attempt-budget","attempt":1,"errorAttempts":8,"max":8/);
	} finally {
		h.cleanup();
	}

	// 阴性对照：把总预算抬到 16，同一流程第 2 次轻推应被放行（证明挡住第 2 次的是总预算而非别的闸门）
	const h2 = createHost();
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "5";
		process.env.PI_AUTO_NUDGE_MAX = "3";
		process.env.PI_AUTO_ERROR_ATTEMPT_MAX = "16";
		await h2.boot();
		for (let round = 0; round < 2; round++) {
			for (let i = 0; i < 4; i++) await h2.emit("agent_end", { messages: GATEWAY_MSG });
			await h2.settle("error");
			await h2.settled(false);
			// 等上一轮轻推真正发出（否则第 2 轮 settle 会被 nudgeTimer 去重挡掉，测不到总预算）
			assert.ok(await waitFor(() => nudgesOf(h2).length === round + 1), `第 ${round + 1} 轮轻推应送达`);
		}
		assert.equal(nudgesOf(h2).length, 2, "总预算 16 时第 2 次轻推应放行");
	} finally {
		h2.cleanup();
	}
});

test("集成：成功回合清理错误链计数，新一段错误重新获得预算", async () => {
	const h = createHost();
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "5";
		process.env.PI_AUTO_NUDGE_MAX = "3";
		await h.boot();
		for (let i = 0; i < 4; i++) await h.emit("agent_end", { messages: GATEWAY_MSG });
		await h.settle("error");
		await h.settled(false);
		assert.ok(await waitFor(() => nudgesOf(h).length === 1));
		// 一轮成功（assistant stop + turn_end completed + completed settle）⇒ 计数清零
		await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [] }] });
		await h.turnEnd("completed");
		await h.settle("completed");
		await h.settled(false);
		assert.match(h.audit(), /"kind":"error-chain-reset"/);
		// 新错误链：4 次失败 < 总预算 8 ⇒ 第 2 次轻推应被放行（证明成功边界已清零）
		for (let i = 0; i < 4; i++) await h.emit("agent_end", { messages: GATEWAY_MSG });
		await h.settle("error");
		await h.settled(false);
		assert.ok(await waitFor(() => nudgesOf(h).length === 2), "成功边界清零后新链应能再推");
	} finally {
		h.cleanup();
	}
});

// ---------------------------------------------------------------- 3) 取消 / 去重

test("取消：用户新输入作废待响 nudge；extension 来源输入不误伤（阴性对照）", async () => {
	const h = createHost();
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "80";
		await h.boot();
		await h.emit("agent_end", { messages: GATEWAY_MSG });
		await h.settle("error");
		await h.settled(false);
		assert.match(h.audit(), /nudge-scheduled/);
		await h.emit("input", { source: "interactive", text: "我回来了" });
		await sleep(130);
		assert.equal(nudgesOf(h).length, 0, "用户已重新输入，3s 窗口里的旧轻推必须作废");
		assert.match(h.audit(), /"kind":"nudge-cancelled","reason":"user-input"/);
		assert.match(h.audit(), /"kind":"error-chain-reset","reason":"user-input"/);
	} finally {
		h.cleanup();
	}

	const h2 = createHost();
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "80";
		await h2.boot();
		await h2.emit("agent_end", { messages: GATEWAY_MSG });
		await h2.settle("error");
		await h2.settled(false);
		// pi-auto 自己的唤醒/轻推投递（source=extension）不是人工输入：不能取消待响轻推、不能清计数
		await h2.emit("input", { source: "extension", text: "【pi:auto:timer】..." });
		assert.ok(await waitFor(() => nudgesOf(h2).length === 1, { timeoutMs: 500 }), "extension 输入不应取消待响轻推");
		assert.doesNotMatch(h2.audit(), /"kind":"nudge-cancelled","reason":"user-input"/);
	} finally {
		h2.cleanup();
	}
});

test("取消：auto_switch off 作废待响 nudge", async () => {
	const h = createHost();
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "80";
		await h.boot();
		await h.emit("agent_end", { messages: GATEWAY_MSG });
		await h.settle("error");
		await h.settled(false);
		assert.match(h.audit(), /nudge-scheduled/);
		await h.callTool("auto_switch", { action: "off" });
		await sleep(130);
		assert.equal(nudgesOf(h).length, 0, "收工后旧轻推不得再插进来");
		assert.match(h.audit(), /"kind":"nudge-cancelled","reason":"clear-pending"/);
		assert.equal(h.state().keepAlive, false);
	} finally {
		h.cleanup();
	}
});

test("取消：loop 续轮 / 交接线继续作废待响 nudge", async () => {
	// loop 续轮
	const h = createHost({ loop: "on" });
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "80";
		await h.boot();
		await h.emit("agent_end", { messages: GATEWAY_MSG });
		await h.settle("error");
		await h.settled(false);
		await h.turnEnd("completed");
		const res = await h.settle("completed");
		assert.equal(res[0]?.continue, true, "completed + loop 应走续轮边界");
		await sleep(130);
		assert.equal(nudgesOf(h).length, 0, "续轮后旧轻推必须作废");
		assert.match(h.audit(), /"kind":"nudge-cancelled","reason":"loop"/);
	} finally {
		h.cleanup();
	}

	// 交接线命中（remind 档）
	const h2 = createHost({ handoff: "remind" });
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "80";
		process.env.PI_AUTO_HANDOFF_AT = "10";
		await h2.boot();
		await h2.emit("agent_end", { messages: GATEWAY_MSG });
		await h2.settle("error");
		await h2.settled(false);
		h2.setPercent(50);
		await h2.settle("completed");
		await sleep(130);
		assert.equal(nudgesOf(h2).length, 0, "到交接线后旧轻推必须作废");
		assert.match(h2.audit(), /"kind":"nudge-cancelled","reason":"handoff"/);
	} finally {
		h2.cleanup();
	}
});

// ---------------------------------------------------------------- 4) 触发点区分

test("触发点：compaction 摘要断流不误推「网关断流重发上一步」（阴性对照：无摘要失败则推）", async () => {
	const h = createHost();
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "5";
		await h.boot();
		await h.emit("agent_end", { messages: GATEWAY_MSG });
		await h.emit("session_compact_failed", {
			reason: "overflow",
			errorMessage: "litellm.APIConnectionError: Connection error during summary",
			aborted: false,
			willRetry: false,
			fromExtension: false,
		});
		await h.settle("error");
		await h.settled(false);
		await sleep(40);
		assert.equal(nudgesOf(h).length, 0, "摘要断流不得当模型回合断流推");
		assert.match(h.audit(), /"kind":"summary-failure"/);
		assert.match(h.audit(), /"kind":"nudge-skip","reason":"summary"/);
	} finally {
		h.cleanup();
	}

	// 阴性对照：同样 gateway 回合错误，但没有摘要失败 ⇒ 必须推
	const h2 = createHost();
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "5";
		await h2.boot();
		await h2.emit("agent_end", { messages: GATEWAY_MSG });
		await h2.settle("error");
		await h2.settled(false);
		assert.ok(await waitFor(() => nudgesOf(h2).length === 1), "无摘要失败时应推 1 次");
	} finally {
		h2.cleanup();
	}
});

test("触发点：aborted 的 compaction 失败不算摘要断流；摘要成功后记源恢复", async () => {
	const h = createHost();
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "5";
		await h.boot();
		await h.emit("agent_end", { messages: GATEWAY_MSG });
		await h.emit("session_compact_failed", {
			reason: "manual",
			errorMessage: "Compaction cancelled",
			aborted: true,
			willRetry: false,
			fromExtension: false,
		});
		await h.settle("error");
		await h.settled(false);
		assert.ok(await waitFor(() => nudgesOf(h).length === 1), "aborted 的摘要失败不占摘要触发点");
	} finally {
		h.cleanup();
	}

	const h2 = createHost();
	try {
		process.env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS = "5";
		await h2.boot();
		await h2.emit("agent_end", { messages: GATEWAY_MSG });
		await h2.emit("session_compact_failed", {
			reason: "threshold",
			errorMessage: "litellm.APIConnectionError: Connection error during summary",
			aborted: false,
			willRetry: false,
			fromExtension: false,
		});
		// 随后的压缩成功把摘要失败源清掉，回到模型回合触发点
		await h2.emit("session_compact", { reason: "threshold", willRetry: false, fromExtension: false });
		await h2.settle("error");
		await h2.settled(false);
		assert.ok(await waitFor(() => nudgesOf(h2).length === 1), "摘要恢复后模型回合错误应恢复可推");
	} finally {
		h2.cleanup();
	}
});
