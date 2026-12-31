import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { countSessionActivity, ownSessionEntries } from "pi-session-jsonl";
import { assessSession, matchesModel, normalizeDispatchText, resolveModelPolicy, type ModelPolicy } from "pi-auto-core/model-policy";
import { CONTINUE_TYPE } from "../../policy/model-text.ts";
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

/** Only a standalone refused call immediately followed by a text stop. Never infer safety from prose. */
export function stalledHandoff(entries: any[]): "model" | "brief" | undefined {
	const user = entries.findLastIndex(e => e.message?.role === "user");
	if (user < 0) return;
	const tail = entries.slice(user + 1).filter(e => e.type !== "custom" && e.type !== "usage");
	const stop = tail.at(-1)?.message;
	const result = tail.at(-2)?.message;
	const calls = callsOf(tail.at(-3)?.message);
	if (stop?.role !== "assistant" || stop.stopReason !== "stop" || callsOf(stop).length ||
		result?.role !== "toolResult" || result.toolName !== "session_handoff" || result.isError !== true ||
		calls.length !== 1 || calls[0].name !== "session_handoff" || !calls[0].id || calls[0].id !== result.toolCallId) return;
	if (tail.slice(0, -3).some(e => e.message?.role === "toolResult" && e.message.toolName === "session_handoff")) return;
	const field = result.details?.retryAfterCorrection;
	return field === "model" || field === "brief" ? field : undefined;
}

/** A safe cut must not split a parallel batch, accept orphaned results or include a failed tail. */
export function completeBoundary(entries: any[]) {
	return pairedTools(entries) && !["error", "aborted"].includes(entries.findLast(e => e.message)?.message.stopReason);
}

export function pairedTools(entries: any[]) {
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
	return !pending.size;
}

export function usage(ctx: ExtensionContext) {
	try {
		const u = ctx.getContextUsage?.();
		const tokens = typeof u?.tokens === "number" && Number.isFinite(u.tokens) && u.tokens >= 0 ? u.tokens : null;
		return { tokens, exhausted: tokens !== null && !!u?.contextWindow && tokens >= u.contextWindow };
	} catch { return { tokens: null, exhausted: false }; }
}

/** 从 subagent / spawn_peer_session 入参提取任务文本列表。 */
export function extractDispatchTasks(toolName: string, input: any): string[] {
  if (!input || typeof input !== "object") return [];
  const tasks: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && v.trim()) tasks.push(v);
  };
  if (toolName === "subagent") {
    add(input.task);
    if (Array.isArray(input.tasks)) {
      for (const item of input.tasks) {
        if (typeof item === "string") add(item);
        else if (item && typeof item === "object") add(item.task);
      }
    }
  } else if (toolName === "spawn_peer_session") {
    add(input.kickoff);
  }
  return tasks;
}

/** Pure projection. Do not add counts from an earlier leaf to counts from the new path. */
export function project(entries: any[], model: any, config: ModelPolicy, tokens: number | null) {
	const counts = countSessionActivity(entries);
	const dispatches = new Set<string>();
	const runs = new Map<string, Child>();
	let attempts = 0;
	let results = 0, injected = 0, lastAssistant: any;
	let historical: { id: string; provider: string } | undefined;
	const dispatch = (name: string, input: unknown) => {
		for (const task of extractDispatchTasks(name, input)) dispatches.add(normalizeDispatchText(task));
	};
	for (const e of entries) {
		const m = e.message;
		if (e.type === "custom_message") {
			if (e.customType === CONTINUE_TYPE) attempts++;
			injected++;
		}
		if (m?.role === "user") {
			lastAssistant = undefined;
		} else if (m?.role === "assistant") {
			lastAssistant = m;
			const previous = { id: m.model, provider: m.provider };
			if (!historical && matchesModel(previous, config)) historical = previous;
			if (config.blockDuplicateDispatch) for (const call of callsOf(m)) dispatch(call.name, call.arguments ?? call.input);
		} else if (m?.role === "toolResult") {
			results++;
			readChildResult(runs, m.toolName, m.details, m.toolCallId, m.isError);
			const calls = m.nestedCalls?.calls;
			if (config.blockDuplicateDispatch && Array.isArray(calls)) {
				for (const call of calls) if (call) dispatch(call.name, call.arguments);
			}
		}
	}
	// History can keep the meter visible, but cannot override the selected model's limits.
	const target = matchesModel(model, config) ? model : historical ?? model;
	const effective = resolveModelPolicy(target, config);
	const a = assessSession({ counts: { ...counts, toolCalls: counts.allToolCalls }, model: target, contextTokens: tokens, config });
	return { a, policy: effective, entries, dispatches, attempts, runs, lastAssistant, results, nested: counts.nestedToolCalls, injected };
}

export function canContinue(task: Task | undefined, attempts: number, previous: number | undefined, limit: number) {
	if (task?.state !== "active" || task.waiting || attempts >= limit) return false;
	if (task.remaining !== true && task.verification !== "pending") return false;
	return attempts === 0 || (previous !== undefined && task.progress !== undefined && task.progress > previous);
}
