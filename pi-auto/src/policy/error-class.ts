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
 * 只做正则匹配、无副作用；pattern 与 pi 侧 `RETRYABLE_PROVIDER_ERROR_PATTERN` 的核心子集对齐。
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
	].join("|"),
	"i",
);

/** 网关/连接层抖动：整轮重发（或重跑上一步工具）能救的那类。 */
const GATEWAY_PATTERN = new RegExp(
	[
		// litellm 的异常类名（公开网关；只列可重试的那几个，BadRequest/Auth 不在此列）
		"litellm\\.(APIConnectionError|APITimeoutError|APIError|Timeout|RateLimitError|ServiceUnavailableError|InternalServerError|MidStreamFallbackError)",
		// 连接层
		"connection.?error",
		"connection.?refused",
		"connection.?reset",
		"connection.?(?:lost|closed)",
		"connection to the provider was reset",
		"other side closed",
		"socket hang up",
		"fetch failed",
		"getaddrinfo",
		"(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)(?![a-z0-9_])",
		"reset before headers",
		// 流中断
		"stream was interrupted",
		"stream disconnected",
		"stream ended before",
		"upstream.?sse.?stream.?failed",
		"upstream_stream_read_error",
		"http/?2 stream failed",
		"TransferEncodingError",
		"transfer.?length",
		"not enough data to satisfy",
		"http2 request did not get a response",
		"ended without",
		"websocket.?(?:closed|error)",
		// 上游/网关 5xx、限速
		"overloaded",
		"server_busy",
		"model is at capacity",
		"admission ceiling",
		"rate.?limit",
		"too many requests",
		"^throttling error:",
		"(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])",
		"service.?(?:is.?)?(?:temporarily.?)?unavailable",
		"server.?error",
		"internal.?error",
		"provider.?returned.?(?:an.?)?error",
		'"type"\\s*:\\s*"api_error"',
		"unable to forward upstream",
		"upstream.?request.?failed",
		"timed? out",
		"terminated",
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
