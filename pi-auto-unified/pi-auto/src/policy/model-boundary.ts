import type { Assessment, ModelPolicy } from "pi-auto-core/model-policy";
import type { HandoffRoute } from "./model-text.ts";

export type BoundaryMode = "active" | "passive" | "wait" | "paused";
export type QueueFacts = Readonly<{
	type: "turn_end" | "agent_before_settle";
	hasToolResults: boolean;
	assessment: Readonly<Assessment>;
	limitReached: boolean;
	inactive: boolean;
	queue: "empty" | "messages" | "reminder";
}>;

type ScopeFacts = QueueFacts & Readonly<{
	mode: BoundaryMode;
	conflictingDraft: boolean;
	waitingForTask: boolean;
	warningSeen: boolean;
	handoffSeen: boolean;
}>;

export type ModelBoundaryFacts = ScopeFacts & Readonly<{
	handoff?: "requested" | "submitted" | "refused";
	correction?: "model" | "brief";
	route?: HandoffRoute;
	limits: Readonly<Pick<ModelPolicy, "maxAssistantTurns" | "maxToolCalls" | "maxAutoContinue">>;
	attempts: number;
	hasUser: boolean;
	hasToolCalls: boolean;
	projectHintAvailable: boolean;
	unfinished: boolean;
}>;

type Decision =
	| { action: "none"; reason: "budget" | "inactive" | "queued" | "paused" | "draft" | "waiting" | "handoff" | "passive" | "no-work" }
	| { action: "warning"; reason: "assistant-turns" | "report-only" | "waiting-task" }
	| { action: "handoff"; reason: "threshold"; route: HandoffRoute }
	| { action: "continue"; reason: "short" | "unfinished" }
	| { action: "correct"; reason: "refused"; field: "model" | "brief" };

// Also used before probing Auto's owner: a threshold steer can precede a queued
// follow-up during a tool batch, never a queued reminder or a final settlement.
export function boundaryHold(f: QueueFacts) {
	if (f.limitReached || f.assessment.atHardCap) return "budget";
	if (f.inactive) return "inactive";
	if (f.queue === "reminder" || (f.queue === "messages" &&
		(f.type !== "turn_end" || !f.hasToolResults || !f.assessment.needsHandoff))) return "queued";
}

// The adapter uses the same scope to collect only the missing host fact:
// a route for active work or a turn warning, a fresh queue reading for a task warning.
export function boundaryScope(f: ScopeFacts) {
	if (f.mode === "paused") return "paused";
	if (f.conflictingDraft) return "draft";
	const a = f.assessment;
	const waiting = f.mode === "wait" || a.contextTokens === null;
	if (!waiting && !f.waitingForTask) return "active";
	if (f.type !== "turn_end" || !f.hasToolResults || f.handoffSeen || !a.needsHandoff || f.warningSeen) return "waiting";
	if (a.handoffReasons.includes("assistant_turns")) return "turn-warning";
	return waiting ? "waiting" : "task-warning";
}

/** One choice for one actionable boundary. No history, host, or mutable session state. */
export function decideModelBoundary(f: ModelBoundaryFacts): Decision {
	const hold = boundaryHold(f);
	if (hold) return { action: "none", reason: hold };
	const scope = boundaryScope(f);
	const a = f.assessment;
	const { maxAssistantTurns, maxToolCalls, maxAutoContinue } = f.limits;
	const lastTurn = a.counts.assistantTurns + 1 >= maxAssistantTurns ||
		(maxToolCalls !== undefined && a.counts.toolCalls + 1 >= maxToolCalls);
	if (scope === "turn-warning") {
		return { action: "warning", reason: lastTurn || f.route === "report" ? "report-only" : "assistant-turns" };
	}
	if (scope === "task-warning") return f.queue === "empty"
		? { action: "warning", reason: "waiting-task" } : { action: "none", reason: "waiting" };
	if (scope !== "active") return { action: "none", reason: scope };
	if (!f.route) return { action: "none", reason: "no-work" };
	const settle = f.type === "agent_before_settle";
	const follow = !settle && f.hasToolResults;
	const canRemind = f.attempts < maxAutoContinue;
	if (f.handoff) {
		// A tool error already gets a natural follow-up. Only an immediate text
		// stop with explicit non-dispatch evidence is eligible for correction.
		if (f.handoff === "refused" && settle && f.route === "tool" && canRemind && !lastTurn && f.correction) {
			return { action: "correct", reason: "refused", field: f.correction };
		}
		return { action: "none", reason: "handoff" };
	}
	// Only suggest a project entry point when there is no current task.
	// A missing user turn alone cannot be made up by an extension message.
	const canDraft = settle && f.route !== "report" && f.route !== "worker" && f.hasUser && canRemind;
	if (canDraft && !f.unfinished && f.projectHintAvailable && !a.needsHandoff && a.active && a.short && a.shortReasons.some(r => r !== "user_turns")) {
		return { action: "continue", reason: "short" };
	}
	if (f.mode === "passive" && !follow) return { action: "none", reason: "passive" };
	if (a.needsHandoff) {
		if (f.handoffSeen) return { action: "none", reason: "handoff" };
		if (f.unfinished || follow || (!settle && f.hasToolCalls)) {
			const route = lastTurn && f.route === "worker" ? "report" : lastTurn && f.route === "tool" ? "manual" : f.route;
			return { action: "handoff", reason: "threshold", route };
		}
	} else if (canDraft && f.unfinished) {
		return { action: "continue", reason: "unfinished" };
	}
	return { action: "none", reason: "no-work" };
}
