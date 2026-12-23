/**
 * 上游错误分类（纯函数）：决定错误轻推「推不推、推多快、说什么」。
 *
 * 为什么需要分类（2026-12-07）：错误轻推原先只有一套话术/一套退避（15s→5m），但两类失败的
 * 处置完全不同 ——
 *   gateway：网关断流/建连失败/5xx/429。工具调用尚未执行 ⇒ 直接重跑上一步是幂等的，
 *            而且 pi 自己的 agent 级重试（settings.retry）会先试，所以轻推应当更快（默认 3s）、
 *            话术应当明说「别重新规划，重发上一步」。
 *   quota  ：预算/额度/账单类终态。重推只会再撞一次（与 pi 的
 *            NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN 同理），直接不推。
 *   generic：其余（工具报错、模型输出坏、未知）走原来的 15s→5m 与通用话术。
 *
 * 只做正则匹配、无副作用。判据与 pi-ai 1.10.0 `utils/retry.js` 的
 * `RETRYABLE_PROVIDER_ERROR_PATTERN` / `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN` **双向对齐**：
 *   - native 可重试但 pi-auto 曾归 generic 的形态（finish_reason: error / malformed_response /
 *     empty response / ResourceExhausted / provider temporarily unavailable …）已并入 GATEWAY；
 *   - pi-auto 独有的断流形态（TransferEncodingError / not enough data to satisfy /
 *     litellm.APIError / MidStreamFallbackError / 裸 connection reset / 裸 stream disconnected）
 *     保留为 GATEWAY —— 原生 retry 不覆盖它们，删掉轻推会直接失去恢复路径。
 * 原生对 context overflow 另走压缩（不进 retry），pi-auto 仍按 generic 处理（不推）。
 */
export type ErrorClass = "gateway" | "quota" | "generic";

/** 终态：钱/额度用尽。先判这一类，避免 "rate limit ... out of budget" 这种混合串被误判成可推。 */
const QUOTA_PATTERN = new RegExp(
	[
		"insufficient_quota",
		"out of budget",
		"exceededbudget",
		"quota exceeded",
		"usage limit",
		"available balance",
		"billing",
		"GoUsageLimitError",
		"FreeUsageLimitError",
		"subscription_sharing_usage_limit_exceeded",
		// pi-ai 1.10.0 NON_RETRYABLE 补齐：Business 工作区上限、Zhipu 1308、Google AI Ultra
		"subscription_sharing_workplace_individual_usage_limit_exceeded",
		'"code"\\s*:\\s*"?1308(?![0-9])',
		"reached (?:your monthly|today's) .*?(?:allowance|limit)",
		"Monthly Google AI Ultra allowance reached",
		"is not available on the Google AI Ultra plan",
	].join("|"),
	"i",
);

/** 网关/连接层抖动：整轮重发（或重跑上一步工具）能救的那类。 */
const GATEWAY_PATTERN = new RegExp(
	[
		// litellm 的异常类名（pi-auto 独有：公开网关；原生 retry 判据未覆盖，只列可重试的那几个）
		"litellm\\.(APIConnectionError|APITimeoutError|APIError|Timeout|RateLimitError|ServiceUnavailableError|InternalServerError|MidStreamFallbackError)",
		// 连接层
		"network.?error",
		"connection.?error",
		"connection.?refused",
		"connection.?reset",
		"connection.?(?:lost|closed)",
		"connection to the provider was reset",
		"other side closed",
		"socket hang up",
		"socket connection was closed",
		"fetch failed",
		"request to \\S+ failed, reason:",
		"getaddrinfo",
		"upstream.?connect",
		"(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)(?![a-z0-9_])",
		"reset before headers",
		// 流中断（含 pi-auto 独有的 TransferEncodingError / 裸 stream disconnected）
		"stream was interrupted",
		"stream disconnected",
		"stream ended before",
		"upstream.?sse.?stream.?failed",
		"upstream_stream_read_error",
		"http/?2 stream failed",
		"http2 request did not get a response",
		"TransferEncodingError",
		"transfer.?length",
		"not enough data to satisfy",
		"ended without",
		"ended the response before it was complete",
		"cut short after the reply had begun",
		"stopped before completing the response",
		"returned an empty response",
		"reported a failure while generating the response",
		"pending stream has been canceled",
		"websocket.?(?:closed|error)",
		"websocket.?connection.?limit.?reached",
		// 上游/网关 5xx、限速、排队
		"overloaded",
		"server_busy",
		"servers are currently busy",
		"currently experiencing high demand",
		"model is at capacity",
		"admission ceiling",
		"rate.?limit",
		"too many requests",
		"rate increased too quickly",
		"^throttling error:",
		"(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])",
		"service.?(?:is.?)?(?:temporarily.?)?unavailable",
		"provider.?(?:is.?)?temporarily.?unavailable",
		"server.?error",
		"internal.?error",
		"provider.?returned.?(?:an.?)?error",
		"provider finish_reason: error",
		"provider stopped with: error",
		"provider stopped with: malformed_response",
		'"type"\\s*:\\s*"api_error"',
		"exceeded request buffer limit while retrying upstream",
		"unable to forward upstream",
		"upstream.?request.?failed",
		"timed? out",
		"timeout",
		"terminated",
		// 通用重试指引 / gRPC / ChatGPT 临时不可用（native 判据补齐）
		"retry delay",
		"you can retry your request",
		"try your request again",
		"please retry your request",
		"repeat the request later",
		"ResourceExhausted",
		"subscription_sharing_usage_unavailable",
		"subscription_sharing_user_unavailable",
	].join("|"),
	"i",
);

/**
 * 分类一条 assistant 错误文本。空串/未定义 ⇒ `generic`（宁可走慢档通用话术，也不要瞎加速）。
 */
export function classifyError(text: string | undefined): ErrorClass {
	const value = String(text ?? "").trim();
	if (!value) return "generic";
	if (QUOTA_PATTERN.test(value)) return "quota";
	if (GATEWAY_PATTERN.test(value)) return "gateway";
	return "generic";
}

/**
 * `PI_ERROR_NUDGE_GATEWAY_DELAY_MS`：连接类错误的首推延迟（ms，默认 3000）。
 * 0 = 立即推；非法值回落默认。
 */
export function gatewayNudgeDelayMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_ERROR_NUDGE_GATEWAY_DELAY_MS ?? "").trim();
	if (!raw) return 3_000;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : 3_000;
}

/**
 * `PI_ERROR_NUDGE`：错误轻推的启用口径。
 *   `auto`（默认）—— 仅 `auto_switch on`（keepAlive）的会话推，人工会话不插话；
 *   `always`       —— 即使 `off` 也推（无人值守但开关忘了开 / 手动开的会话）；
 *   `off`          —— 一律不推。
 * 兼容 1/0/on/true/false 写法；未知值按 `auto` 处理。
 */
export type ErrorNudgeMode = "auto" | "always" | "off";

export function errorNudgeMode(env: NodeJS.ProcessEnv = process.env): ErrorNudgeMode {
	const raw = String(env.PI_ERROR_NUDGE ?? "").trim().toLowerCase();
	if (!raw) return "auto";
	if (raw === "always" || raw === "1" || raw === "on" || raw === "true" || raw === "yes") return "always";
	if (raw === "off" || raw === "0" || raw === "false" || raw === "no") return "off";
	return "auto";
}

/**
 * 最后一条 assistant 消息。与原生 `_willRetryAfterAgentEnd` 的取法一致：
 * 只看最后一条 assistant（不跳过成功消息去找更早的失败）。
 */
export function lastAssistantTurn(messages: unknown): { stopReason?: string; errorMessage?: string } | undefined {
	const list = Array.isArray(messages) ? messages : [];
	for (let i = list.length - 1; i >= 0; i--) {
		const m = list[i] as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined;
		if (m?.role !== "assistant") continue;
		return {
			stopReason: typeof m.stopReason === "string" ? m.stopReason : undefined,
			errorMessage: typeof m.errorMessage === "string" ? m.errorMessage : undefined,
		};
	}
	return undefined;
}

/**
 * 一次 `agent_end` 是否以模型回合错误收尾（计数/触发点判据用）：
 * 只看最后一条 assistant 的 `stopReason==="error"`；成功/中断回合返回 undefined。
 */
export function lastTurnError(messages: unknown): string | undefined {
	const last = lastAssistantTurn(messages);
	if (!last || last.stopReason !== "error") return undefined;
	return last.errorMessage?.trim() ? last.errorMessage : undefined;
}

/**
 * 从一轮 `agent_end.messages` 里倒着找最后一条「assistant + stopReason=error」的错误文本。
 * 自动重试场景下每轮失败都会发一次 `agent_end`，成功那轮返回 undefined ⇒ 自然清空。
 */
export function lastAssistantError(messages: unknown): string | undefined {
	const list = Array.isArray(messages) ? messages : [];
	for (let i = list.length - 1; i >= 0; i--) {
		const m = list[i] as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined;
		if (m?.role !== "assistant" || m.stopReason !== "error") continue;
		if (typeof m.errorMessage === "string" && m.errorMessage.trim()) return m.errorMessage;
	}
	return undefined;
}
