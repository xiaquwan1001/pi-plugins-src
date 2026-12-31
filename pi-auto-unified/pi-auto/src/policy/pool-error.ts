/** pool-error v1. All data retained by this module is bounded and content-free. */
import { credentialSignal, providerError, SESSION_STOP } from "./credential-signal.mjs";
export { SESSION_STOP };

const recovery = {
	credential_risk: "review_request",
	unsupported_modality: "choose_compatible_upstream",
	context_limit: "reduce_context",
	conversation_limit: "reduce_history",
	content_refusal: "stop",
	stream_interrupted: "stop",
	request_cancelled: "stop",
	upstream_unavailable: "stop",
} as const;
export type Cause = keyof typeof recovery;
// Local qualifier, not a new pool-error code. Only explicit provider wording
// distinguishes a stopped session from rejection of a single request.
type Signal = Cause | typeof SESSION_STOP;
export type Verdict = {
	classification: Cause;
	retryable: false | null;
	request_scoped: boolean | null;
	partial_output: boolean | null;
	attempt: number | null;
	recovery: typeof recovery[Cause];
};

export function verdict(signal: Signal, partial: boolean | null = null, attempt: number | null = null): Verdict {
	const classification = signal === SESSION_STOP ? "credential_risk" : signal;
	return {
		classification, partial_output: partial, attempt, recovery: recovery[classification],
		// Never authorize replay: a proxy/SDK may have retried before any hook ran.
		retryable: classification === "upstream_unavailable" && partial !== true ? null : false,
		request_scoped: signal === SESSION_STOP ? false : classification === "upstream_unavailable" || classification === "stream_interrupted" ? null : true,
	};
}

function code(value: unknown): Cause | undefined {
	if (typeof value !== "string") return;
	if (Object.hasOwn(recovery, value)) return value as Cause;
	if (value === "context_length_exceeded" || value === "context_too_large") return "context_limit";
	if (value === "content_filter") return "content_refusal";
}

// Only called for protocol errors or a failed assistant, never normal text or tool output.
function errorText(raw: unknown, directCode?: unknown): Signal | undefined {
	const parsed = providerError(raw);
	const detail = credentialSignal(parsed?.message);
	if (detail === SESSION_STOP) return detail;
	return code(directCode) ?? code(parsed?.code) ?? code(parsed?.outerCode) ?? code(parsed?.message) ?? detail ?? legacy(parsed?.message);
}

// Fixed first sentences survive SDKs that strip the HTTP headers and JSON envelope.
const safeText: Record<Exclude<Cause, "credential_risk">, string> = {
	unsupported_modality: "Request blocked because the selected upstream does not support all input modalities.",
	context_limit: "Request blocked because the selected upstream context limit would be exceeded.",
	conversation_limit: "Request blocked because the selected upstream conversation limit would be exceeded.",
	content_refusal: "The upstream refused this request.",
	stream_interrupted: "The upstream stream was interrupted before completion.",
	request_cancelled: "The request was cancelled before completion.",
	upstream_unavailable: "The upstream is temporarily unavailable.",
};
function legacy(message: unknown): Signal | undefined {
	if (typeof message !== "string") return;
	for (const key of Object.keys(safeText) as (keyof typeof safeText)[]) if (message.startsWith(safeText[key])) return key;
	if (/^(?:This model.s maximum context length is |maximum context length exceeded|context (?:window|length) (?:limit )?exceeded|上下文(?:长度)?(?:已)?超(?:限|过上限))/i.test(message)) return "context_limit";
	if (/^(?:This session has reached its limit of \d+ (?:assistant )?turns\.|conversation (?:turn )?limit (?:reached|exceeded)|maximum (?:number of )?(?:conversation )?turns (?:exceeded|reached)|会话轮次(?:已)?(?:达到上限|超限|超过上限))/i.test(message)) return "conversation_limit";
	if (/^(?:content policy violation|request blocked by (?:the )?content (?:policy|filter))/i.test(message)) return "content_refusal";
	if (/^(?:stream (?:interrupted|ended unexpectedly)|connection (?:closed|reset)|terminated|unexpected eof)\b/i.test(message)) return "stream_interrupted";
}

export function failureSignal(message: any): Signal | undefined {
	if (message?.role !== "assistant") return;
	if (message.stopReason === "aborted") return "request_cancelled";
	if (message.stopReason !== "error") return;
	return errorText(message.errorMessage, message.error?.code) ?? errorText(message.error?.message);
}

export function finalError(message: any): Cause | undefined {
	const signal = failureSignal(message);
	return signal === SESSION_STOP ? "credential_risk" : signal;
}

/** One instance per provider call. HTTP observations are not gateway attempt numbers. */
export class RequestEvidence {
	status?: number;
	classification?: Signal;
	partial: true | null = null;
	private record(reason?: Signal) {
		if (!reason || this.classification === SESSION_STOP) return;
		if (reason === SESSION_STOP) { this.classification = reason; return; }
		if (this.classification === "credential_risk") return;
		if (!this.classification || reason === "credential_risk" || this.classification === "upstream_unavailable") this.classification = reason;
	}
	response(status: number, headers: Record<string, string>) {
		this.status = status;
		// The SDK may report an intermediate 5xx, then a successful retry.
		this.classification = code(headers?.["x-pool-error"] ?? headers?.["X-Pool-Error"]);
		this.partial = null;
	}
	stream(data: any) {
		if (!data || typeof data !== "object") return;
		if (data.partial_output === true) this.partial = true;
		if (data.type === "response.failed" || data.type === "error" || data.error || data.response?.status === "failed") {
			const error = data.response?.error ?? data.error ?? data;
			this.record(errorText(error?.message ?? error, error?.code));
		} else if (data.type === "response.refusal.done" || data.type === "response.refusal.delta") this.record("content_refusal");
		else if (data.type === "response.cancelled") this.record("request_cancelled");
		else if ((typeof data.type === "string" && data.type.endsWith(".delta")) || data.type === "content_block_delta" || data.choices?.[0]?.delta) this.partial = true;
	}
	finish(message: any): Verdict | undefined {
		if (message?.role !== "assistant") return this.classification ? verdict(this.classification, this.partial) : undefined;
		this.record(failureSignal(message));
		if (message.stopReason === "error" && !this.classification) {
			if (this.partial) this.record("stream_interrupted");
			else if ([502, 503, 504].includes(this.status ?? 0)) this.record("upstream_unavailable");
		}
		return this.classification ? verdict(this.classification, this.partial) : undefined;
	}
}
