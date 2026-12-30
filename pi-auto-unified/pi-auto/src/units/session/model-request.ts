/** Outbound projection and one turn's physical target / provider evidence. No admission decisions. */
import type { AfterProviderResponseEvent, ContextEvent, ExtensionContext, MessageEndEvent, ProviderStreamEvent, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { RequestEvidence, type Verdict } from "../../policy/pool-error.ts";
import type { Target } from "./model-branch-state.ts";

// Pi attaches nested call arguments for local accounting after tool_result. Remove
// only that envelope, never a same-named field in content, tool inputs or payloads.
export function requestMessage(message: ContextEvent["messages"][number]) {
	if (message?.role !== "toolResult" || !Object.hasOwn(message, "nestedCalls")) return message;
	const { nestedCalls, ...visible } = message;
	return visible;
}

export function requestTarget(payload: unknown, ctx: ExtensionContext): Target | undefined {
	const id = (payload as { model?: unknown } | null)?.model;
	return typeof id === "string" ? { id, provider: ctx.model?.provider, input: id === ctx.model?.id ? ctx.model.input : undefined } : ctx.model;
}

export type Assistant = Extract<MessageEndEvent["message"], { role: "assistant" }>;

export function createRequestObserver(controlled: (model?: Target) => boolean) {
	let request: RequestEvidence | undefined;
	let ignoredRequest = false;
	// A virtual model can route to a protected payload. Suppress the generic loop/nudge
	// for that turn, without treating the alias as protected on subsequent requests.
	let protectedTarget: Target | undefined;
	let pending: Verdict | undefined;

	function reset() {
		pending = request = protectedTarget = undefined;
		ignoredRequest = false;
	}
	function begin(target: Target | undefined) {
		reset();
		ignoredRequest = !target;
		if (!target) return;
		protectedTarget = target;
		request = new RequestEvidence();
	}
	function response(event: AfterProviderResponseEvent, ctx: ExtensionContext) {
		if (!request && !ignoredRequest && controlled(ctx.model)) request = new RequestEvidence();
		request?.response(event.status, event.headers);
	}
	function stream(event: ProviderStreamEvent, ctx: ExtensionContext) {
		if (ignoredRequest || (!request && !controlled({ id: event.model, provider: event.provider }))) return;
		protectedTarget ??= ctx.model?.id === event.model && ctx.model?.provider === event.provider
			? ctx.model : { id: event.model, provider: event.provider };
		(request ??= new RequestEvidence()).stream(event.data);
	}
	function messageEnd(m: Assistant, ctx: ExtensionContext) {
		if (ignoredRequest) return;
		const target = m.model ? { id: m.model, provider: m.provider } : ctx.model;
		if (!protectedTarget && target && controlled(target)) {
			protectedTarget = target.id === ctx.model?.id && target.provider === ctx.model?.provider ? ctx.model : target;
		}
		pending = (request ?? (protectedTarget ? new RequestEvidence() : undefined))?.finish(m);
		request = undefined;
		return pending;
	}
	function finishTurn(event: TurnEndEvent, ctx: ExtensionContext) {
		if (ignoredRequest) return;
		const reason = pending ?? (request ?? (controlled(ctx.model) ? new RequestEvidence() : undefined))?.finish(event.message);
		pending = request = undefined;
		return reason;
	}
	function settled() {
		// Auto's agent_settled listener also needs the target for this turn. Keep ownership
		// through that callback, until a fresh turn/request, idle model change or navigation.
		pending = request = undefined;
	}

	return {
		reset, begin, response, stream, messageEnd, finishTurn, settled,
		get target() { return protectedTarget; },
		get pending() { return pending; },
		get ignored() { return ignoredRequest; },
	};
}
