/** Thin Pi 1.12 adapter. No session writes, retries, child control or handoff dispatch. */
import type {
	AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ContextEvent, ContextWithSystemEvent, ExtensionAPI, ExtensionContext,
	MessageEndEventResult, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { continuationDraft } from "pi-session-inject";
import { resolveModelPolicy, type ModelPolicy } from "pi-auto-core/model-policy";
import { loopEnabled } from "../../policy/loop.ts";
import {
	CONTINUE_TYPE, HANDOFF_TYPE, TURN_WARNING_TYPE, WAIT_WARNING_TYPE, continueInstruction, handoffCorrection,
	handoffInstruction, reportTurnWarning, turnWarning, waitWarning,
} from "../../policy/model-text.ts";
import { boundaryHold, boundaryScope, decideModelBoundary, type BoundaryMode, type QueueFacts } from "../../policy/model-boundary.ts";
import { callsOf, canContinue, stalledHandoff, TASK } from "./branch.ts";
import { createBranchState } from "./model-branch-state.ts";
import { notify, paint, registerModelCommand, reportOnly, route } from "./model-command.ts";
import { createModelGuards, protectOutput, quarantineOutput, redactToolMessage, type GuardOptions } from "./model-guards.ts";
import { createInputSources } from "./model-input.ts";
import { createRequestObserver, requestMessage, requestTarget } from "./model-request.ts";
import { resolveConfig } from "./model-resource.ts";

// Suggest at most one fixed relative path. Never copy workspace text into a reminder.
function projectPointer(ctx: ExtensionContext) {
	if (!ctx.cwd || !ctx.isProjectTrusted?.()) return;
	const stat = (path: string) => lstatSync(join(ctx.cwd, path), { throwIfNoEntry: false });
	try {
		const docs = stat("docs")?.isDirectory();
		for (const name of ["TODO.md", "BACKLOG.md", "PLAN.md"]) {
			if (stat(name)?.isFile()) return name;
			if (docs && stat("docs/" + name)?.isFile()) return "docs/" + name;
		}
	} catch { /* A missing or inaccessible entry point is not a settlement error. */ }
}

// Only the standalone compatibility entry can share a host with pre-integration Auto.
function hasLegacyLoop(pi: ExtensionAPI) {
	if (!loopEnabled()) return false;
	return pi.getActiveTools?.().includes("auto_switch") || pi.getAllTools?.().some(t => t.name === "auto_switch") ||
		pi.getCommands?.().some(c => c.name === "auto");
}

export type Options = GuardOptions & { config?: Partial<ModelPolicy> };

export interface PolicyHooks {
	readonly sessionStopped: boolean;
	readonly requestRejected: boolean;
	controlled(model: ExtensionContext["model"]): boolean;
	ownsBoundary(model: ExtensionContext["model"]): boolean;
	effective(model: ExtensionContext["model"]): ModelPolicy;
	canNotify(ctx: ExtensionContext, kind: "idle" | "error"): boolean;
	beforeSettle(event: AgentBeforeSettleEvent, ctx: ExtensionContext): AgentBeforeSettleEventResult | undefined;
	// When attached, the Auto driver owns settlement, even if the legacy entry loaded first.
	autoBoundary?: (ctx: ExtensionContext) => BoundaryMode;
}

const ownerChannel = "pi-auto:model-policy:v1";

/** Pi gives each extension its own API but shares a synchronous bus within the loader.
 * Do not use a process singleton: print children can run in the parent's process. */
export function installModelPolicy(pi: ExtensionAPI, options: Options = {}, autoBoundary?: PolicyHooks["autoBoundary"]): PolicyHooks | undefined {
	const lookup: { owner?: PolicyHooks } = {};
	pi.events?.emit?.(ownerChannel, lookup);
	if (lookup.owner) {
		if (autoBoundary) lookup.owner.autoBoundary = autoBoundary;
		return lookup.owner;
	}
	let invalid = false;
	const config = { ...resolveConfig(process.env, () => { invalid = true; }), ...options.config };
	if (invalid) pi.on("session_start", (_event, ctx) => notify(ctx, "模型策略资源无效，已使用内置配置。"));
	if (!config.enabled) return;
	// Admission is opt-in and separate from turn accounting, reminders and settlement.
	// Neither model selection nor an old policy file should silently re-enable it.
	const guardsEnabled = process.env.PI_AUTO_MODEL_GUARDS === "1";
	const redactUrls = process.env.PI_AUTO_REDACT_TOOL_URLS === "1" || (guardsEnabled && config.redactSecrets);
	if (!guardsEnabled) config.blockDuplicateDispatch = false;
	// UI only, once per run and reason, including sibling and nested preflights.
	const notices = new Set<string>();
	function advise(ctx: ExtensionContext, ...messages: string[]) {
		const unseen = messages.filter(message => message && !notices.has(message));
		if (!unseen.length) return;
		for (const message of unseen) notices.add(message);
		notify(ctx, unseen.join(" "));
	}
	let queuedReminder: string | undefined;
	// A protocol refusal can arrive with stopReason=stop. Only the final attempt counts.
	let requestRejected = false;
	const inputs = createInputSources(pi);
	const branch = createBranchState(config, guardsEnabled, inputs.isInjected, leaveBranch);
	const { controlled, snapshot, stop, observe } = branch;
	const request = createRequestObserver(controlled);
	const guards = guardsEnabled ? createModelGuards(pi, config, options, branch, advise) : undefined;

	// Only a final, unclaimed boundary may schedule a delayed profile notification.
	let notification: "idle" | "error" | undefined;
	function leaveBranch() {
		notification = undefined;
		request.reset();
		requestRejected = false;
		inputs.discardPending();
		queuedReminder = undefined;
		notices.clear();
	}
	function resetSession(ctx?: ExtensionContext) {
		guards?.dispose();
		leaveBranch();
		inputs.forgetHistory();
		branch.reset(ctx);
	}
	pi.on("session_shutdown", () => resetSession());
	pi.on("session_start", async (_event, ctx) => {
		resetSession(ctx);
		if (guards) await guards.start(ctx);
		const s = snapshot(ctx);
		paint(ctx, s.a, s.policy);
	});
	pi.events?.on?.("subagent:async-started", observe);
	pi.events?.on?.("subagent:async-complete", observe);
	pi.events?.on?.("task:subagent:lifecycle", observe);

	pi.on("input", (event, ctx) => {
		notification = undefined;
		if (!controlled(ctx.model)) return;
		const denied = guards?.input(event, ctx);
		if (denied) return denied;
		inputs.accept(event);
	});
	pi.on("before_agent_start", (event, ctx) => {
		notices.clear();
		return inputs.start(event, ctx, branch, advise);
	});
	if (guards) pi.on("session_before_compact", guards.compact);
	pi.on("model_select", (event, ctx) => {
		notification = undefined;
		// A change during execution cannot lift protection from this turn's tool batch.
		if (ctx.isIdle?.() !== false) {
			request.reset();
			inputs.discardPending();
		}
		guards?.modelSelect(event, ctx);
	});

	const inspectContext = (event: ContextEvent | ContextWithSystemEvent, ctx: ExtensionContext) => {
		if (!controlled(ctx.model)) return;
		const projected = event.messages.map(requestMessage);
		// Even without guards, nested call audit records belong only to local history.
		const stripAudit = event.type === "context_with_system" && projected.some((m, i) => m !== event.messages[i]);
		const guarded = guards?.context(event, ctx, projected, stripAudit);
		// Only change old tool results on the final request copy. Replacing the
		// earlier context would collapse mid-conversation system patches.
		if (redactUrls && event.type === "context_with_system") {
			const messages = (guarded?.messages ?? projected).map(m => redactToolMessage(m));
			if (messages.some((m, i) => m !== event.messages[i])) return { messages };
		}
		return guarded ?? (stripAudit ? { messages: projected } : undefined);
	};
	if (guards) pi.on("context", inspectContext);
	pi.on("context_with_system", inspectContext);
	pi.on("before_provider_request", (event, ctx) => {
		const model = requestTarget(event.payload, ctx);
		if (!model || !controlled(model)) return request.begin(undefined);
		if (guards && snapshot(ctx, model).blocked) ctx.abort?.();
		request.begin(model);
		return guards?.payload(event.payload, model, ctx);
	});
	pi.on("after_provider_response", request.response);
	pi.on("provider_stream_event", request.stream);
	pi.on("turn_start", () => { notification = undefined; requestRejected = false; request.reset(); });
	pi.on("message_end", (event, ctx): MessageEndEventResult | undefined => {
		const m = event.message;
		if (m.role === "custom" && m.customType === queuedReminder) queuedReminder = undefined;
		if (m.role === "user") inputs.delivered(m);
		// Pi 1.12 preflight failures can bypass tool_result. Cover the finalized
		// error before persistence without changing local nested call records.
		if (redactUrls && m.role === "toolResult" && m.isError && controlled(request.target ?? ctx.model)) {
			const message = redactToolMessage(m, ctx);
			if (message !== m) return { message };
		}
		if (m.role !== "assistant") return;
		const pending = request.messageEnd(m, ctx);
		requestRejected = !!pending;
		return guards?.assistant(m, pending);
	});

	if (guards || config.maxToolCalls !== undefined || config.profiles?.some(p => p.maxToolCalls !== undefined)) pi.on("tool_call", (event, ctx) => {
		const denied = guards?.checkLaunch(event.toolName);
		if (denied) return denied;
		const target = request.target ?? ctx.model;
		if (!target || !controlled(target)) return;
		const s = snapshot(ctx, target);
		const blocked = guards?.checkTerminal(s.terminal ?? request.pending);
		if (blocked) return blocked;
		const batch = branch.preflight(s, event);
		return guards?.toolCall(event, ctx, target, s, batch);
	});
	pi.on("tool_result", (event, ctx) => {
		const target = request.target ?? ctx.model;
		if (!target || !controlled(target)) return;
		const urls = redactUrls && event.parentToolCallId === undefined;
		try {
			snapshot(ctx, target);
			const runs = branch.recordResult(event);
			if (guards) return guards.toolResult(event, ctx, target, urls, runs);
			if (urls) return protectOutput(event, ctx);
		} catch (error) {
			if (!guards && !urls) throw error;
			return quarantineOutput(ctx);
		}
	});

	// Both boundaries run while Pi is streaming. The queue supplies the next turn;
	// do not also return a draft/continue or inject a user-role input.
	const steer = (customType: string, content: string) => {
		pi.sendMessage({ customType, content, display: true }, { deliverAs: "steer" });
		queuedReminder = customType; // One-at-a-time mode may deliver earlier steers first.
	};
	const atBoundary = (event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext) => {
		const s = snapshot(ctx, request.target ?? ctx.model);
		paint(ctx, s.a, s.policy);
		if (event.type === "turn_end") {
			const reason = request.finishTurn(event, ctx);
			requestRejected = !!reason;
			if (reason) {
				// An SDK cancellation produced by our own abort is not a new cause.
				if (!s.blocked || reason.classification !== "request_cancelled") stop(ctx, reason, "提供方");
				return;
			}
		}
		if (request.ignored || !controlled(ctx.model) || request.pending || s.terminal) return;
		const inactive = !!(s.autoLimitReached || event.outcome !== "completed" || ctx.signal?.aborted ||
			event.continue || queuedReminder || s.phase !== "active" || ["error", "aborted", "length"].includes(s.lastAssistant?.stopReason));

		// Preserve the order of host probes. Do not consult Auto or the tool registry
		// for a boundary that is already owned.
		const warningTypes = [TURN_WARNING_TYPE, WAIT_WARNING_TYPE];
		const pendingMessages = event.context?.pendingMessages ?? [];
		const hasPending = !inactive && (ctx.hasPendingMessages?.() || pendingMessages.length);
		const base: QueueFacts = {
			type: event.type, hasToolResults: event.type === "turn_end" && !!event.toolResults?.length,
			assessment: s.a, limitReached: s.autoLimitReached, inactive,
			queue: !hasPending ? "empty" : pendingMessages.some(m => m.role === "custom" && [HANDOFF_TYPE, ...warningTypes].includes(m.customType))
				? "reminder" : "messages",
		};
		if (boundaryHold(base)) return;
		const mode = hooks.autoBoundary?.(ctx) ?? (hasLegacyLoop(pi) ? "paused" : "active");
		const conflictingDraft = event.entries.some(e => e.type === "custom_message" && [CONTINUE_TYPE, HANDOFF_TYPE, ...warningTypes, "pi-auto-continuation"].includes(e.customType)) ||
			event.entries.some(e => (e.type === "custom" && e.customType === TASK) || e.type === "context_edit" || e.type === "compaction");
		const waitingForTask = !!s.task?.waiting || [...s.runs.values()].some(r => r.phase === "waiting" || r.phase === "failed");
		const facts = {
			...base, mode, conflictingDraft, waitingForTask, handoffSeen: s.handoffSeen,
			warningSeen: s.entries.some(e => e.type === "custom_message" && warningTypes.includes(e.customType)),
		};
		const scope = boundaryScope(facts);
		const effective = s.policy;
		const target = scope === "active" || scope === "turn-warning" ? route(pi, ctx, effective) : undefined;
		// The owner probe can change the queue. Recheck only for a task warning.
		const queue = scope !== "task-warning" ? base.queue : (ctx.hasPendingMessages?.() || pendingMessages.length) ? "messages" : "empty";
		// Reading a pointer produces a tool result, not a new request for another hint.
		const projectHintAvailable = event.type === "agent_before_settle" && s.a.short && !s.task &&
			s.entries.findLastIndex(e => e.message?.role === "user" && !inputs.isInjected(e.message)) >
			s.entries.findLastIndex(e => e.type === "custom_message" && e.customType === CONTINUE_TYPE);
		const decision = decideModelBoundary({
			...facts, queue, route: target, limits: effective, handoff: s.handoff, attempts: s.attempts,
			correction: s.handoff === "refused" && target === "tool" && event.type === "agent_before_settle" ? stalledHandoff(s.entries) : undefined,
			hasUser: s.entries.some(e => e.message?.role === "user"), hasToolCalls: !!callsOf(s.lastAssistant).length,
			projectHintAvailable,
			unfinished: canContinue(s.task, s.attempts, s.progressAtReminder, effective.maxAutoContinue),
		});
		switch (decision.action) {
			case "none":
				if (event.type === "agent_before_settle" && decision.reason === "no-work" && mode === "active" &&
					effective.idleNudge?.enabled && !s.a.needsHandoff) notification = "idle";
				return;
			case "warning":
				if (decision.reason === "waiting-task") steer(WAIT_WARNING_TYPE, waitWarning(s.a));
				else steer(TURN_WARNING_TYPE, decision.reason === "report-only" ? reportTurnWarning : turnWarning);
				return;
			case "handoff":
				steer(HANDOFF_TYPE, handoffInstruction(s.a, decision.route));
				return;
			case "correct": return continuationDraft(event.entries, CONTINUE_TYPE, handoffCorrection(decision.field));
			case "continue": {
				const pointer = decision.reason === "short" ? projectPointer(ctx) : undefined;
				return continuationDraft(event.entries, CONTINUE_TYPE, continueInstruction(decision.reason, pointer));
			}
		}
	};
	const effective = (model: ExtensionContext["model"]) => resolveModelPolicy(model, config);
	const hooks: PolicyHooks = {
		controlled, ownsBoundary: model => branch.submitted || !!request.target || controlled(model), effective,
		autoBoundary,
		beforeSettle(event, ctx) {
			notification = undefined;
			const draft = atBoundary(event, ctx);
			if (event.outcome === "error" && effective(ctx.model).errorNudge?.enabled && !event.continue &&
				!event.entries.length && !event.context?.pendingMessages?.length && !queuedReminder && !ctx.signal?.aborted) {
				notification = "error";
			}
			return draft;
		},
		canNotify(ctx, kind) {
			const target = request.target;
			if (notification !== kind || request.ignored || branch.sessionStopped || reportOnly(ctx) ||
				(target && (target.id !== ctx.model?.id || target.provider !== ctx.model?.provider))) return false;
			const s = snapshot(ctx);
			if (s.handoff || s.autoLimitReached || s.a.needsHandoff || s.task?.waiting ||
				(s.task && s.task.state !== "active") || [...s.runs.values()].some(r => r.phase === "waiting" || r.phase === "failed")) return false;
			if (kind === "idle") return !requestRejected && s.phase === "active" && s.horizon.tokens !== null;
			// A transport-like status cannot override an explicit rejection or partial output.
			return s.terminal ? s.terminal.partial_output !== true &&
				["upstream_unavailable", "stream_interrupted"].includes(s.terminal.classification) : !requestRejected;
		},
		get sessionStopped() { return branch.sessionStopped; },
		get requestRejected() { return requestRejected; },
	};
	pi.on("turn_end", atBoundary);
	if (!autoBoundary) pi.on("agent_before_settle", (event, ctx) => {
		if (!hooks.autoBoundary) return atBoundary(event, ctx);
	});
	pi.on("agent_settled", (event, ctx) => {
		queuedReminder = undefined;
		const s = snapshot(ctx);
		if (request.pending) stop(ctx, request.pending, "提供方");
		request.settled();
		if (event.aborted || !controlled(ctx.model) || s.terminal) return;
		if (s.handoff === "refused" || (s.handoff === "requested" && route(pi, ctx, s.policy) === "tool")) advise(ctx, s.advice);
	});

	if (guards) pi.on("session_before_fork", (event, ctx) => guards.preview(ctx, event.entryId, true, event.position === "before", false));
	if (guards) pi.on("session_before_tree", ({ preparation: p }, ctx) => guards.preview(ctx, p.targetId, false, false, p.userWantsSummary, p.customInstructions));
	pi.on("session_tree", (_event, ctx) => {
		const s = branch.navigate(ctx);
		paint(ctx, s.a, s.policy);
	});
	registerModelCommand(pi, branch, redactUrls, guards);
	pi.events?.on?.(ownerChannel, data => { if (data && typeof data === "object") Object.assign(data, { owner: hooks }); });
	return hooks;
}
