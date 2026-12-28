import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { countSessionTurns, ownSessionEntries } from "pi-session-jsonl";
import { assessSession, CONTINUE_TYPE, extractDispatchTasks, HANDOFF_TYPE, isTrainingModel, normalizeDispatchText } from "./guard.mjs";
import type { GuardConfig } from "./guard.mjs";
import { readChildResult } from "./children.ts";
import type { Child } from "./children.ts";

export const TASK = "pi-astra-guard:task";
export type Phase = "active" | "settling" | "completed" | "interrupted" | "blocked" | "handed-off";
export type Task = { state: Phase; progress?: number; remaining?: boolean; verification?: "pending"; waiting?: boolean };
export function taskEvidence(data: any): Task | undefined {
	if (!data || !["active", "settling", "completed", "interrupted", "blocked", "handed-off"].includes(data.state)) return;
	return {
		state: data.state,
		progress: Number.isSafeInteger(data.progress) && data.progress >= 0 ? data.progress : undefined,
		remaining: data.remaining === true, verification: data.verification === "pending" ? "pending" : undefined,
		waiting: data.waiting === true,
	};
}

export function path(ctx: ExtensionContext, from?: string | null): any[] {
	if (from === null) return [];
	const sm = ctx.sessionManager;
	const raw = sm.getBranch?.(from) ?? [];
	return ownSessionEntries(raw, sm.getHeader?.()) as any[];
}

export function callsOf(message: any): any[] {
	return message?.role === "assistant" && Array.isArray(message.content)
		? message.content.filter((b: any) => b?.type === "toolCall" || b?.type === "tool_use") : [];
}

/** A safe cut must not split a parallel batch, accept orphaned results or include a failed tail. */
export function completeBoundary(entries: any[]) {
	const pending = new Set<string>();
	for (const entry of entries) {
		const message = entry.message;
		if (!message) continue;
		if (message.role === "toolResult") {
			if (!pending.delete(message.toolCallId) || message.nestedCalls?.complete === false) return false;
		} else {
			if (pending.size) return false;
			for (const call of callsOf(message)) {
				if (!call.id || pending.has(call.id)) return false;
				pending.add(call.id);
			}
		}
	}
	return !pending.size && !["error", "aborted"].includes(entries.findLast(e => e.message)?.message.stopReason);
}

export function usage(ctx: ExtensionContext) {
	try {
		const u = ctx.getContextUsage?.();
		const tokens = typeof u?.tokens === "number" && Number.isFinite(u.tokens) && u.tokens >= 0 ? u.tokens : null;
		return { tokens, exhausted: tokens !== null && !!u?.contextWindow && tokens >= u.contextWindow };
	} catch { return { tokens: null, exhausted: false }; }
}

/** Pure projection. Do not add counts from an earlier leaf to counts from the new path. */
export function project(entries: any[], model: any, config: GuardConfig, tokens: number | null) {
	const counts = countSessionTurns(entries);
	const dispatches = new Set<string>();
	const runs = new Map<string, Child>();
	let handoff: "submitted" | "refused" | undefined;
	let handoffRequested = false, attempts = 0;
	let results = 0, nested = 0, injected = 0, lastAssistant: any;
	let historical: { id: string; provider: string } | undefined;
	const dispatch = (name: string, input: unknown) => {
		for (const task of extractDispatchTasks(name, input)) dispatches.add(normalizeDispatchText(task));
	};
	for (const e of entries) {
		const m = e.message;
		if (e.type === "custom_message") {
			if (e.customType === HANDOFF_TYPE) handoffRequested = true;
			if (e.customType === CONTINUE_TYPE) attempts++;
			injected++;
		}
		if (m?.role === "user") {
			lastAssistant = undefined;
		} else if (m?.role === "assistant") {
			lastAssistant = m;
			const previous = { id: m.model, provider: m.provider };
			if (!historical && isTrainingModel(previous, config)) historical = previous;
			for (const call of callsOf(m)) dispatch(call.name, call.arguments ?? call.input);
		} else if (m?.role === "toolResult") {
			results++;
			if (m.toolName === "session_handoff" && handoff !== "submitted") handoff = m.isError ? "refused" : "submitted";
			readChildResult(runs, m.toolName, m.details, m.toolCallId, m.isError);
			for (const call of m.nestedCalls?.calls ?? []) {
				nested++;
				dispatch(call.name, call.arguments);
			}
		}
	}
	// Model-id-only counters cannot match provider-qualified rules.
	const a = assessSession({ counts: { ...counts, toolCalls: counts.toolCalls + nested }, model: historical ?? model, contextTokens: tokens, config });
	return { a, entries, dispatches, handoff, handoffRequested, attempts, runs, lastAssistant, results, nested, injected };
}

export function canContinue(task: Task | undefined, attempts: number, previous: number | undefined, limit: number) {
	if (task?.state !== "active" || task.waiting || attempts >= limit) return false;
	if (task.remaining !== true && task.verification !== "pending") return false;
	return attempts === 0 || (previous !== undefined && task.progress !== undefined && task.progress > previous);
}
