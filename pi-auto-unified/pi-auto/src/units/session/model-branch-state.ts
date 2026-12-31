/** Per-installation facts indexed by active-branch entry, never by the process. */
import type { ExtensionContext, ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { ownSessionEntries } from "pi-session-jsonl";
import { findDuplicateDispatch, matchesModel, normalizeDispatchText, type ModelPolicy } from "pi-auto-core/model-policy";
import { CONTINUE_TYPE, HANDOFF_TYPE, submittedGuidance } from "../../policy/model-text.ts";
import { failureSignal, SESSION_STOP, verdict, type Cause, type Verdict } from "../../policy/pool-error.ts";
import { callsOf, pairedTools, path, project, TASK, taskEvidence, usage, type Phase, type Task } from "./branch.ts";
import { childRunId, observeChild, readChildResult, type Child } from "./children.ts";
import { guidance, notify } from "./model-command.ts";

export type Target = { id: string; provider?: string; input?: readonly string[] };
type Local = {
	terminal?: Verdict;
	handoff?: "submitted" | "refused";
	task?: Task;
	runs: Map<string, Child>;
	reviewed?: boolean;
};
function fresh(): Local { return { runs: new Map() }; }
function location(entry: unknown): unknown {
	return entry && typeof entry === "object" && "id" in entry ? entry.id ?? entry : entry ?? null;
}

export function createBranchState(config: ModelPolicy, guards: boolean, isInjected: (message: object) => boolean, onLeave: () => void) {
	const stops = new Set<Cause>(guards ? ["credential_risk", "unsupported_modality", "content_refusal"] : []);
	// Keep the generic loop/nudge off after a model change on the submitted path.
	let submitted = false;
	let lastLeaf: unknown, lastCount = 0;
	let sessionId: string | undefined;
	// The provider can explicitly stop a session, not just reject a request.
	// This one fact survives navigation. Never merge sibling tasks or counts.
	let sessionStop: Verdict | undefined;
	let current = fresh();
	const memory = new Map<unknown, Local>();
	// Unpersisted preflights belong to the current batch, not to the path we can revisit.
	const extra = new Set<string>();
	const dispatches = new Set<string>();
	function clearPreflights() {
		extra.clear();
		dispatches.clear();
	}
	const left = new Map<unknown, { phase: Phase; users: number; turns: number }>();
	const controlled = (model?: Target) => matchesModel(model, config);

	function reset(ctx?: ExtensionContext) {
		sessionId = ctx?.sessionManager.getSessionId?.();
		sessionStop = undefined;
		if (ctx) {
			const sm = ctx.sessionManager;
			const own = ownSessionEntries(sm.getEntries?.() ?? sm.getBranch?.() ?? [], sm.getHeader?.());
			if (own.some(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "error" &&
				controlled({ id: e.message.model, provider: e.message.provider }) && failureSignal(e.message) === SESSION_STOP)) {
				sessionStop = verdict(SESSION_STOP);
			}
		}
		submitted = false;
		lastLeaf = undefined;
		lastCount = 0;
		current = fresh();
		clearPreflights();
		memory.clear();
		left.clear();
	}

	// Local facts follow the active path, never the global transcript. Prevailing tasks and
	// handoff/stop facts survive appends, but pending preflights are only for one leaf.
	const snapshot = (ctx: ExtensionContext, target: Target | undefined = ctx.model, navigation = false) => {
		const entries = path(ctx);
		const key = location(entries.at(-1));
		const horizon = usage(ctx);
		const p = project(entries, target, config, horizon.tokens);
		// The host can navigate to an existing descendant. Unlike an append, that
		// discards pending input and request evidence even if the old leaf remains.
		const moved = lastLeaf !== key && lastLeaf != null && !entries.some(e => location(e) === lastLeaf);
		if (navigation || lastLeaf !== key) clearPreflights();
		if (navigation || moved) onLeave();
		if (lastLeaf !== key) {
			if (moved && (p.a.active || left.has(lastLeaf))) {
				notify(ctx, "已离开原分支；活跃路径条目 " + lastCount + " → " + entries.length + "，按新叶重新核对。");
			}
			lastLeaf = key;
			lastCount = entries.length;
			current = memory.get(key) ?? fresh();
			memory.set(key, current);
		}
		let terminal: Verdict | undefined, task: Task | undefined;
		let handoff: Local["handoff"] | "requested";
		let handoffSeen = false;
		let known = 0, progressAtReminder: number | undefined;
		// Rebuild from the prefix, not just the leaf: another tool may finish after a refusal.
		for (const entry of [null, ...entries]) {
			const local = memory.get(location(entry));
			const message = entry?.message;
			if (message?.role === "user") {
				if (isInjected(message)) known++;
				if (handoff !== "submitted" || task?.state !== "handed-off") task = undefined;
				if (handoff !== "submitted") handoff = undefined;
				if (terminal && !stops.has(terminal.classification)) terminal = undefined;
			}
			// Submission suppresses automation, not subsequent calls. A later error
			// cannot prove the earlier handoff failed or that a successor took over.
			if (entry?.type === "custom_message" && entry.customType === HANDOFF_TYPE) handoff ??= "requested";
			if (message?.role === "toolResult" && message.toolName === "session_handoff" && handoff !== "submitted") {
				handoff = message.isError ? "refused" : "submitted";
			}
			if (local?.handoff && handoff !== "submitted") handoff = local.handoff;
			if (handoff) handoffSeen = true;
			if (entry?.type === "custom" && entry.customType === TASK) task = taskEvidence(entry.data);
			if (entry?.type === "custom_message" && entry.customType === CONTINUE_TYPE) progressAtReminder = task?.progress;
			if (!local) continue;
			if (local.terminal && (!terminal || !stops.has(terminal.classification))) terminal = local.terminal;
			if (local.task) task = local.task;
			for (const [id, run] of local.runs) {
				const recorded = p.runs.get(id);
				if (!recorded || run.phase !== "waiting") p.runs.set(id, run);
			}
		}
		const tail = failureSignal(p.lastAssistant);
		if (tail && !terminal && controlled({ id: p.lastAssistant.model, provider: p.lastAssistant.provider })) terminal = verdict(tail);
		if (sessionStop && p.a.active) terminal = sessionStop;
		const blocked = !!terminal && stops.has(terminal.classification);
		const phase: Phase = blocked ? "blocked" : terminal ? "interrupted" : task?.state === "handed-off" ? "handed-off"
			: handoff === "submitted" ? "settling" : task?.state ?? (handoff === "requested" ? "settling" : "active");
		if (p.a.active) left.set(key, { phase, users: p.a.counts.userTurns, turns: p.a.counts.assistantTurns });
		// Local counters constrain only the extra messages we initiate, never request or tool admission.
		const autoLimitReached = p.a.atHardCap || horizon.exhausted ||
			(p.policy.maxToolCalls !== undefined && p.a.counts.toolCalls + extra.size >= p.policy.maxToolCalls);
		submitted = p.a.active && handoff === "submitted";
		const advice = handoff === "submitted" ? submittedGuidance(phase === "handed-off")
			: handoff === "refused" ? "交接被拒或失败。仅当工具明确未派发且允许纠错时，修正后单独重试一次；否则先核查交接审计，不重复派发。"
			: handoff === "requested" ? "仅有交接草稿，未确认提交；请核查交接结果，避免重复派发。" : "";
		return { ...p, terminal, blocked, phase, task, progressAtReminder, handoff, handoffSeen, advice, known, horizon, autoLimitReached, key };
	};

	function previous(s: ReturnType<typeof snapshot>) {
		const prefix = new Set(s.entries.map(location));
		return [...left].findLast(([key]) => key !== null && key !== s.key && !prefix.has(key))?.[1];
	}

	function stop(ctx: ExtensionContext, reason: Verdict, source: string, abort = false) {
		const stopped = reason.request_scoped === false;
		if (stopped) sessionStop = reason;
		if ((stopped && current.terminal?.request_scoped !== false) ||
			(current.terminal?.classification !== reason.classification && (!current.terminal || !stops.has(current.terminal.classification)))) {
			current.terminal = reason;
			notify(ctx, source + " · " + reason.classification + "。" + guidance(reason, guards));
		}
		if (abort) ctx.abort?.(); // best effort, NOT a transport cancellation contract
	}
	function review(ctx: ExtensionContext, action: string) {
		if (action === "review" && !current.reviewed) {
			current.reviewed = true;
			notify(ctx, "发现低置信候选，请本地核查；未断言存在凭据。");
		}
	}

	function preflight(s: ReturnType<typeof snapshot>, event: ToolCallEvent) {
		const batch = callsOf(s.lastAssistant);
		const recorded = batch.find(c => c.id === event.toolCallId);
		const inBatch = !!recorded;
		// Pi preflights siblings serially after persisting the complete assistant batch.
		// Count unrecorded calls (including nested codemode tools) once per id for settlement.
		if (s.policy.maxToolCalls !== undefined && !inBatch && event.toolCallId) extra.add(event.toolCallId);
		return { recorded: recorded as unknown, batchSize: batch.length };
	}
	function duplicate(s: ReturnType<typeof snapshot>, model: ExtensionContext["model"], tasks: string[], inBatch: boolean) {
		// Exclude this proposed batch; earlier sibling preflights live in dispatches.
		const seen = inBatch ? project(s.entries.filter(e => e.message !== s.lastAssistant), model, config, null).dispatches : s.dispatches;
		const found = findDuplicateDispatch(tasks, new Set([...seen, ...dispatches]));
		for (const task of tasks) dispatches.add(normalizeDispatchText(task));
		return !!found;
	}
	function recordResult(event: ToolResultEvent) {
		if (event.toolName === "session_handoff" && current.handoff !== "submitted") current.handoff = event.isError ? "refused" : "submitted";
		if (event.toolName?.startsWith("subagent")) {
			readChildResult(current.runs, event.toolName, event.details, event.toolCallId, event.isError);
			return current.runs;
		}
	}

	const observe = (data: unknown) => {
		if (!sessionId || !data || typeof data !== "object") return;
		const event = data as { sessionId?: unknown; runId?: unknown; asyncId?: unknown; id?: unknown };
		if (event.sessionId && event.sessionId !== sessionId) return;
		const id = childRunId(event);
		// Completions can arrive after the user left the launching branch.
		const owner = typeof id === "string" ? [...memory.values()].find(local => local.runs.has(id)) : undefined;
		observeChild((owner ?? current).runs, data);
	};

	return {
		reset, controlled, snapshot, stop, previous, observe, review, preflight, duplicate, recordResult,
		navigate(ctx: ExtensionContext) {
			const s = snapshot(ctx, ctx.model, true);
			if (s.a.active && !pairedTools(ctx.sessionManager.getBranch?.() ?? [])) {
				notify(ctx, "工具调用边界不完整：去掉结果仍保留调用参数，回退不撤销副作用。请先核查整批调用和结果，勿重放。");
			}
			if (s.a.active && sessionStop) notify(ctx, guidance(sessionStop, guards));
			return s;
		},
		get submitted() { return submitted; },
		get sessionStopped() { return !!sessionStop; },
		setTask(task: Task) { current.task = task; },
		isBlocking: (cause: Cause) => stops.has(cause),
		terminalAt: (entry: unknown) => memory.get(location(entry))?.terminal,
	};
}

export type BranchState = ReturnType<typeof createBranchState>;
export type BranchSnapshot = ReturnType<BranchState["snapshot"]>;
