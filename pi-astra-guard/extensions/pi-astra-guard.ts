/** Thin Pi 1.12 adapter. No session writes, retries, child control or handoff dispatch. */
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { inChildProcess } from "pi-plugin-kit";
import { continuationDraft } from "pi-session-inject";
import * as guard from "../src/guard.mjs";
import type { GuardConfig, HandoffRoute } from "../src/guard.mjs";
import { callsOf, canContinue, completeBoundary, path, project, TASK, taskEvidence, usage } from "../src/branch.ts";
import type { Phase, Task } from "../src/branch.ts";
import { childSummary, EXTENSION, launchTools, observeChild, readChildResult, registerChildren, REQUEST } from "../src/children.ts";
import type { Child, Register } from "../src/children.ts";
import { finalError, RequestEvidence, verdict } from "../src/pool-error.ts";
import type { Cause, Verdict } from "../src/pool-error.ts";

const recovery = "停止重放、摘要和重派。先确认子任务停稳、无其他写者并核查外部副作用。经授权在原会话保留旧分支，回退至最近安全且整组调用/结果成对的边界；复核新分支后仅由父会话显式 resume 并跟踪新 run，不重做已完成项。边界不明则人工安全交接；确认暴露先撤销或更换凭据。";
const stops = new Set<Cause>(["credential_risk", "unsupported_modality", "context_limit", "conversation_limit", "content_refusal"]);
function notify(ctx: ExtensionContext, text: string, kind: "info" | "warning" = "warning") {
	try { ctx.ui?.notify?.("pi-astra-guard " + text, kind); } catch { /* no UI */ }
}
function reportOnly(ctx: ExtensionContext) {
	return inChildProcess() || ctx.mode === "print" || ctx.mode === "json";
}
function route(pi: ExtensionAPI, ctx: ExtensionContext, config: GuardConfig): HandoffRoute {
	if (reportOnly(ctx)) return "report";
	return config.autoHandoff && pi.getActiveTools?.().includes("session_handoff") ? "tool" : "manual";
}
function hasLoopOwner(pi: ExtensionAPI) {
	// PI_AUTO_LOOP is opt-in. Its presence alone is not proof pi-auto is installed.
	if (!["1", "on", "true", "yes"].includes(String(process.env.PI_AUTO_LOOP ?? "").trim().toLowerCase())) return false;
	return pi.getActiveTools?.().includes("auto_switch") || pi.getAllTools?.().some(t => t.name === "auto_switch") ||
		pi.getCommands?.().some(c => c.name === "auto");
}
function location(entry: any): unknown { return entry?.id ?? entry ?? null; }
function block(reason: string) { return { block: true, terminate: true, reason: "pi-astra-guard：" + reason }; }

type Options = {
	config?: Partial<GuardConfig>;
	loadSecrets?: () => string[];
	register?: Register;
	childPackage?: string;
};

type Local = {
	terminal?: Verdict;
	handoff?: "submitted" | "refused";
	task?: Task;
	runs: Map<string, Child>;
	dispatches: Set<string>;
	extra: Set<string>;
	reviewed?: boolean;
	notified?: boolean;
};
function fresh(): Local { return { runs: new Map(), dispatches: new Set(), extra: new Set() }; }

export default function piAstraGuard(pi: ExtensionAPI, options: Options = {}): void {
	const config = { ...guard.resolveConfig(process.env), ...options.config };
	if (!config.enabled) return;
	let secrets: string[] | undefined;
	let registration: { dispose(): void } | undefined;
	let registrationFailed = false, reverting = false, requestMatched = false;
	let request: RequestEvidence | undefined;
	let ignoredRequest = false;
	let pending: Verdict | undefined;
	let lastLeaf: unknown, lastCount = 0;
	let sessionId: string | undefined;
	let current = fresh();
	const memory = new Map<unknown, Local>();
	const left = new Map<unknown, { phase: Phase; users: number; turns: number }>();
	const injected = new WeakSet<object>();
	let extensionInput = false;
	const controlled = (model: any) => guard.isTrainingModel(model, config);
	const inspect = (value: unknown, model: any, tool = false) => {
		if (config.redactSecrets && !secrets) {
			try { secrets = options.loadSecrets ? options.loadSecrets() : guard.loadKnownSecrets(); }
			catch { secrets = []; }
		}
		return guard.inspectContent(value, { secrets, credentials: config.redactSecrets, modalities: model?.input ?? ["text"], tool });
	};
	const paint = (ctx: ExtensionContext, a: guard.Assessment) => {
		try { ctx.ui?.setStatus?.(EXTENSION, guard.formatGuardStatus(a, config) ?? undefined); } catch { /* no UI */ }
	};

	// Local facts follow the active path, never the global transcript. Prevailing tasks and
	// handoff/stop facts survive appends, but pending preflights are only for one leaf.
	const snapshot = (ctx: ExtensionContext) => {
		const entries = path(ctx);
		const key = location(entries.at(-1));
		const horizon = usage(ctx);
		const p = project(entries, ctx.model, config, horizon.tokens);
		if (lastLeaf !== key) {
			const moved = lastLeaf !== undefined && lastLeaf !== null && !entries.some(e => location(e) === lastLeaf);
			if (moved) {
				pending = request = undefined;
				ignoredRequest = extensionInput = false;
				if (p.a.active || left.has(lastLeaf)) notify(ctx, "已离开原分支；活跃路径条目 " + lastCount + " → " + entries.length + "，按新叶重新核对。");
			}
			lastLeaf = key;
			lastCount = entries.length;
			current = memory.get(key) ?? fresh();
			memory.set(key, current);
		}
		let terminal: Verdict | undefined, handoff = p.handoff, task: Task | undefined;
		let known = 0, progressAtReminder: number | undefined;
		// Rebuild from the prefix, not just the leaf: another tool may finish after a refusal.
		for (const entry of [null, ...entries]) {
			const local = memory.get(location(entry));
			if (entry?.message?.role === "user") {
				if (injected.has(entry.message)) known++;
				task = undefined;
				if (terminal && !stops.has(terminal.classification)) terminal = undefined;
			}
			if (entry?.type === "custom" && entry.customType === TASK) task = taskEvidence(entry.data);
			if (entry?.type === "custom_message" && entry.customType === guard.CONTINUE_TYPE) progressAtReminder = task?.progress;
			if (!local) continue;
			if (local.terminal && (!terminal || !stops.has(terminal.classification))) terminal = local.terminal;
			if (local.handoff) handoff = local.handoff;
			if (local.task) task = local.task;
			for (const [id, run] of local.runs) {
				const recorded = p.runs.get(id);
				if (!recorded || run.phase !== "waiting") p.runs.set(id, run);
			}
		}
		const tail = finalError(p.lastAssistant);
		if (tail && !terminal && controlled({ id: p.lastAssistant.model, provider: p.lastAssistant.provider })) terminal = verdict(tail);
		const blocked = !!terminal && stops.has(terminal.classification);
		const phase: Phase = blocked ? "blocked" : terminal || handoff === "refused" ? "interrupted" : task?.state === "handed-off" ? "handed-off"
			: handoff === "submitted" ? "settling" : task?.state ?? (p.handoffRequested ? "settling" : "active");
		if (p.a.active) left.set(key, { phase, users: p.a.counts.userTurns, turns: p.a.counts.assistantTurns });
		return { ...p, terminal, blocked, phase, task, progressAtReminder, handoff, known, horizon, key };
	};

	function stop(ctx: ExtensionContext, reason: Verdict, source: string, abort = false) {
		if (current.terminal?.classification !== reason.classification && (!current.terminal || !stops.has(current.terminal.classification))) {
			current.terminal = reason;
			notify(ctx, source + " · " + reason.classification + "。" + (reason.classification === "request_cancelled" ? "尊重取消，不重试。" : recovery));
		}
		if (abort) ctx.abort?.(); // best effort, NOT a transport cancellation contract
	}
	function review(ctx: ExtensionContext, action: string) {
		if (action === "review" && !current.reviewed) {
			current.reviewed = true;
			notify(ctx, "发现低置信候选，请本地核查；未断言存在凭据。");
		}
	}
	const dispose = () => {
		registration?.dispose();
		registration = undefined;
	};
	pi.on("session_shutdown", dispose);
	pi.on("session_start", async (_event, ctx) => {
		dispose();
		registrationFailed = false;
		pending = request = undefined;
		ignoredRequest = requestMatched = extensionInput = false;
		lastLeaf = undefined;
		sessionId = ctx.sessionManager.getSessionId?.();
		memory.clear();
		left.clear();
		pi.events?.emit("subagent:acknowledge-extension", { id: EXTENSION });
		const dir = options.childPackage ?? process.env.PI_ASTRA_GUARD_SUBAGENTS_DIR;
		if ((dir || options.register) && !reportOnly(ctx)) {
			try { registration = await registerChildren(ctx.sessionManager.getSessionId(), dir ?? "", options.register); }
			catch {
				registrationFailed = true;
				notify(ctx, "子任务必载注册失败，禁止通过工具启动。核查安装目录、版本或重复注册。");
			}
		}
		paint(ctx, snapshot(ctx).a);
	});
	const observe = (data: any) => {
		if (!sessionId || (data?.sessionId && data.sessionId !== sessionId)) return;
		const id = data?.runId ?? data?.id;
		// Completions can arrive after the user left the launching branch.
		const owner = typeof id === "string" ? [...memory.values()].find(local => local.runs.has(id)) : undefined;
		observeChild((owner ?? current).runs, data);
	};
	pi.events?.on?.("subagent:async-started", observe);
	pi.events?.on?.("subagent:async-complete", observe);
	pi.events?.on?.("task:subagent:lifecycle", observe);

	pi.on("input", (event, ctx) => {
		extensionInput = false;
		if (!controlled(ctx.model)) return;
		const s = snapshot(ctx);
		const result = inspect({ text: event.text, images: event.images }, ctx.model);
		const rejected = result.decision.category;
		if (s.blocked || s.a.atHardCap || rejected || s.horizon.exhausted) {
			notify(ctx, s.blocked ? recovery : rejected ? "输入 · " + rejected + "，已留在本地。请修改后手动提交，附件不恢复。" : "本地预算已用尽，停止当前会话请求；请人工核查。");
			if (ctx.mode === "tui" && ctx.hasUI && event.source === "interactive" && !event.streamingBehavior) {
				const text = (result.value as any)?.text;
				if (typeof text === "string" && !ctx.ui.getEditorText?.()) ctx.ui.setEditorText?.(text);
			}
			return { action: "handled" as const };
		}
		review(ctx, result.decision.action);
		extensionInput = event.source === "extension";
	});

	pi.on("before_agent_start", (event, ctx) => {
		const { a } = snapshot(ctx);
		if (!a.active || !controlled(ctx.model)) return;
		const sections = (event.systemPromptOptions.sections ??= {});
		sections.astra_guard = guard.guardSystemSection(route(pi, ctx, config), config, pi.getActiveTools?.().includes("context_usage"));
	});
	pi.on("session_before_compact", (_event, ctx) => {
		const s = snapshot(ctx);
		if (s.blocked || (s.a.active && config.blockCompaction)) {
			notify(ctx, "已取消压缩；请核查安全边界。");
			return { cancel: true };
		}
	});
	pi.on("model_select", async (event, ctx) => {
		if (reverting || !event.previousModel || !controlled(event.previousModel) || controlled(event.model)) return;
		reverting = true;
		try {
			const restored = await pi.setModel(event.previousModel);
			notify(ctx, restored === false ? "禁止中途切换模型，未能切回。" : "禁止中途切换模型，已切回。");
		} catch { notify(ctx, "禁止中途切换模型，切回失败。"); }
		finally { reverting = false; }
	});

	// The two context hooks receive request-local copies. Incompatible user/history media
	// must reach the gateway intact if the transport ignores abort; never silently drop it.
	const inspectContext = (event: { messages: any[] }, ctx: ExtensionContext) => {
		if (!controlled(ctx.model)) return;
		const s = snapshot(ctx);
		if (s.blocked || s.a.atHardCap || s.horizon.exhausted) ctx.abort?.();
		const result = inspect(event.messages, ctx.model);
		if (result.decision.category) stop(ctx, verdict(result.decision.category), "活跃上下文", true);
		review(ctx, result.decision.action);
		if (result.changed && Array.isArray(result.value)) return { messages: result.value };
	};
	pi.on("context", inspectContext);
	pi.on("context_with_system", inspectContext);
	pi.on("before_provider_request", (event, ctx) => {
		request = undefined;
		const id = (event.payload as any)?.model;
		const model = typeof id === "string" ? { id, provider: ctx.model?.provider, input: id === ctx.model?.id ? ctx.model.input : undefined } : ctx.model;
		ignoredRequest = !controlled(model);
		if (ignoredRequest) return;
		snapshot(ctx);
		request = new RequestEvidence();
		if (!requestMatched) {
			requestMatched = true;
			pi.events?.emit("subagent:acknowledge-extension", { id: REQUEST });
		}
		const result = inspect(event.payload, model);
		if (result.decision.category) stop(ctx, verdict(result.decision.category), "请求副本", true);
		review(ctx, result.decision.action);
		if (result.changed) return result.value;
	});
	pi.on("after_provider_response", (event, ctx) => {
		if (!request && !ignoredRequest && controlled(ctx.model)) request = new RequestEvidence();
		request?.response(event.status, event.headers);
	});
	pi.on("provider_stream_event", (event) => {
		if (ignoredRequest || !controlled({ id: event.model, provider: event.provider })) return;
		(request ??= new RequestEvidence()).stream(event.data);
	});
	pi.on("turn_start", () => { pending = request = undefined; ignoredRequest = false; });
	pi.on("message_end", (event, ctx) => {
		const m = event.message;
		if (m.role === "user") {
			if (extensionInput) injected.add(m);
			extensionInput = false;
		}
		if (m.role !== "assistant" || ignoredRequest) return;
		const target = m.model ? { id: m.model, provider: m.provider } : ctx.model;
		pending = (request ?? (controlled(target) ? new RequestEvidence() : undefined))?.finish(m);
		request = undefined;
		// The SDK persists the message after this callback. Avoid copying a credential
		// error into new history or exposing it to generic retry classifiers.
		if (pending?.classification === "credential_risk" && m.stopReason === "error") {
			return { message: { ...m, errorMessage: "credential_risk" } };
		}
	});

	pi.on("tool_call", (event, ctx) => {
		const name = event.toolName;
		if (registrationFailed && launchTools.has(name)) return block("子代理必载注册失败，保护未确认。");
		if (!controlled(ctx.model)) return;
		const s = snapshot(ctx);
		if (pending || s.terminal || s.handoff || ["handed-off", "blocked", "interrupted", "completed"].includes(s.phase)) return block("当前任务已停止，先核查安全边界。");
		const batch = callsOf(s.lastAssistant);
		const inBatch = batch.some(c => c.id === event.toolCallId);
		// Pi preflights siblings serially after persisting the complete assistant batch.
		// Reserve unrecorded calls (including nested codemode tools) once per id.
		const id = event.toolCallId;
		if (!inBatch && id) current.extra.add(id);
		const planned = s.a.counts.toolCalls + current.extra.size + (!inBatch && !id ? 1 : 0);
		if (s.a.atHardCap || planned >= config.maxToolCalls || s.horizon.exhausted) {
			return block("已达 " + config.maxToolCalls + " 次调用上限或助手/上下文硬线；停止工具和重派。");
		}
		if (name === "session_handoff" && (reportOnly(ctx) || batch.length > 1 || event.parentToolCallId)) return block("交接只能由主会话单独提交。");
		if (s.handoffRequested && reportOnly(ctx)) return block("已到阶段回报点，停止调用工具。");
		if (s.handoffRequested && (launchTools.has(name) || name === "spawn_peer_session")) return block("已到交接点，不再派发。");
		const risk = inspect(event.input, ctx.model).decision;
		if (risk.category) {
			stop(ctx, verdict(risk.category), "工具参数");
			return block("工具参数需本地核查，未执行。");
		}
		review(ctx, risk.action);
		if (config.blockDuplicateDispatch) {
			// Exclude this proposed batch; earlier sibling preflights live in current.dispatches.
			const tasks = guard.extractDispatchTasks(name, event.input);
			if (!tasks.length) return;
			const seen = inBatch ? project(s.entries.filter(e => e.message !== s.lastAssistant), ctx.model, config, null).dispatches : s.dispatches;
			if (guard.findDuplicateDispatch(tasks, new Set([...seen, ...current.dispatches]))) return block("检测到重复派发；先核验原任务。");
			for (const task of tasks) current.dispatches.add(guard.normalizeDispatchText(task));
		}
	});
	pi.on("tool_result", (event, ctx) => {
		if (!controlled(ctx.model)) return;
		snapshot(ctx);
		if (event.toolName === "session_handoff" && current.handoff !== "submitted") current.handoff = event.isError ? "refused" : "submitted";
		if (event.toolName?.startsWith("subagent")) {
			readChildResult(current.runs, event.toolName, event.details, event.toolCallId, event.isError);
			notify(ctx, childSummary(current.runs), "info");
		}
		const { content, details, structuredContent } = event;
		const result = inspect({ content, details, structuredContent }, ctx.model, true);
		review(ctx, result.decision.action);
		if (!result.changed) return;
		notify(ctx, "工具结果 · " + result.decision.category + "；已就地隔离，请核查。");
		const safe = result.value as typeof event | undefined;
		if (!safe) return { content: [{ type: "text" as const, text: "[无法检查工具结果，已隔离，未做视觉分析。]" }], details: {}, structuredContent: null, isError: true };
		const note = result.decision.counts.media ? "[已隔离不兼容媒体，未做视觉或附件分析。]" : "[已隔离疑似凭据，需本地核查。]";
		const visible = safe.content ?? [];
		const explained = visible.some(b => b.type === "text" && b.text.includes("未做视觉或附件分析"));
		return { content: explained ? visible : [...visible, { type: "text" as const, text: note }], details: safe.details, structuredContent: safe.structuredContent };
	});

	const atBoundary = (event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext) => {
		const s = snapshot(ctx);
		paint(ctx, s.a);
		if (event.type === "turn_end") {
			if (ignoredRequest) return;
			const reason = pending ?? (request ?? (controlled(ctx.model) ? new RequestEvidence() : undefined))?.finish(event.message);
			pending = request = undefined;
			if (reason) {
				// An SDK cancellation produced by our own abort is not a new cause.
				if (!s.blocked || reason.classification !== "request_cancelled") stop(ctx, reason, "提供方");
				return;
			}
		}
		if (ignoredRequest || !controlled(ctx.model) || s.terminal || s.handoff || s.handoffRequested || s.a.atHardCap || s.horizon.exhausted ||
			s.horizon.tokens === null || s.a.counts.toolCalls + current.extra.size >= config.maxToolCalls ||
			event.outcome !== "completed" || ctx.signal?.aborted || event.continue || ctx.hasPendingMessages?.() || event.context?.pendingMessages?.length ||
			["completed", "interrupted", "blocked", "handed-off", "settling"].includes(s.phase) ||
			["error", "aborted", "length"].includes(s.lastAssistant?.stopReason) || s.task?.waiting ||
			[...s.runs.values()].some(r => r.phase === "waiting" || r.phase === "failed")) return;
		if (event.entries.some(e => e.type === "custom_message" && [guard.CONTINUE_TYPE, guard.HANDOFF_TYPE, "pi-auto-continuation"].includes(e.customType))) return;
		// Never override a same-boundary task state update or pending context repair.
		if (event.entries.some(e => (e.type === "custom" && e.customType === TASK) || e.type === "context_edit" || e.type === "compaction")) return;
		const target = route(pi, ctx, config);
		const unfinished = canContinue(s.task, s.attempts, s.progressAtReminder, config.maxAutoContinue);
		if (hasLoopOwner(pi)) {
			if (!current.notified && (unfinished || s.a.needsHandoff)) {
				current.notified = true;
				notify(ctx, "检测到 pi-auto，续轮仅由其管理。请核查未完成项与预算。");
			}
			return;
		}
		if (s.a.needsHandoff) {
			// Only a running tool batch or explicit unfinished evidence warrants a
			// stage report. A final answer at the threshold needs no extra request.
			if (event.type !== "turn_end" && !unfinished) return;
			if (!callsOf(s.lastAssistant).length && !unfinished && !(event.type === "turn_end" && event.toolResults?.length)) return;
			const chosen = target === "tool" && (s.a.counts.toolCalls + 1 >= config.maxToolCalls || s.a.counts.assistantTurns + 1 >= config.maxAssistantTurns) ? "manual" : target;
			return continuationDraft(event.entries, guard.HANDOFF_TYPE, guard.handoffInstruction(s.a, chosen));
		}
		if (event.type !== "agent_before_settle" || target === "report" || !unfinished || !s.entries.some(e => e.message?.role === "user")) return;
		return continuationDraft(event.entries, guard.CONTINUE_TYPE, guard.continueInstruction(s.a, config));
	};
	pi.on("turn_end", atBoundary);
	pi.on("agent_before_settle", atBoundary);
	pi.on("agent_settled", (event, ctx) => {
		const s = snapshot(ctx);
		if (pending) stop(ctx, pending, "提供方");
		pending = request = undefined;
		if (event.aborted || !controlled(ctx.model) || s.terminal) return;
		if (s.handoff === "refused" || (!s.handoff && s.handoffRequested && route(pi, ctx, config) === "tool")) {
			notify(ctx, "未确认交接提交成功，先核查工具结果；未重派。");
		}
	});

	const preview = async (ctx: ExtensionContext, id: string, fork: boolean, before: boolean, summary: boolean) => {
		const s = snapshot(ctx);
		if (!s.a.active) return;
		const entry: any = ctx.sessionManager.getEntry?.(id);
		if (!entry) return { cancel: true };
		const parent = before || (!fork && (entry.message?.role === "user" || entry.type === "custom_message"));
		const target = path(ctx, parent ? entry.parentId ?? null : id);
		const p = project(target, ctx.model, config, null);
		const rawTarget = parent && !entry.parentId ? [] : ctx.sessionManager.getBranch(parent ? entry.parentId : id);
		const safe = completeBoundary(rawTarget);
		const risky = (list: any[]) => list.some(e => memory.get(location(e))?.terminal?.classification === "credential_risk" ||
			finalError(e.message) === "credential_risk" || inspect(e, ctx.model).decision.category !== null);
		if ((summary && (s.blocked || risky(ctx.sessionManager.getBranch()))) || (s.blocked && (!safe || risky(rawTarget)))) {
			notify(ctx, "无法确认安全调用边界或涉及风险摘要，已取消。" + recovery);
			return { cancel: true };
		}
		const prompt = "本地 user / 助手 / 工具：" + [s.a.counts.userTurns, s.a.counts.assistantTurns, s.a.counts.toolCalls].join("/") +
			" → " + [p.a.counts.userTurns, p.a.counts.assistantTurns, p.a.counts.toolCalls].join("/") +
			(fork ? "（复制路径；可识别父历史不计新会话）" : "") + (safe ? "" : "；目标调用边界不完整") +
			(s.blocked ? "。请确认无并发写者、子任务已停稳且已核查副作用。" : "。保留旧分支。") + "继续？";
		if (ctx.hasUI && ctx.ui?.confirm) {
			try { if (await ctx.ui.confirm("pi-astra-guard 分支预览", prompt)) return; }
			catch { /* a cancelled dialog is not confirmation */ }
			return { cancel: true };
		}
		notify(ctx, prompt);
		if (s.blocked || !safe) return { cancel: true };
	};
	pi.on("session_before_fork", (event, ctx) => preview(ctx, event.entryId, true, event.position === "before", false));
	pi.on("session_before_tree", (event, ctx) => preview(ctx, event.preparation.targetId, false, false, event.preparation.userWantsSummary));
	pi.on("session_tree", (_event, ctx) => { paint(ctx, snapshot(ctx).a); });

	pi.registerCommand("astra-guard", {
		description: "本地分支与安全状态；显式 pending / verify / progress / waiting / done / confirmed",
		handler: async (args, ctx) => {
			let s = snapshot(ctx);
			const action = args.trim();
			if (s.a.active && !s.blocked && !reportOnly(ctx)) {
				if (action === "done") current.task = { state: "completed" };
				if (action === "confirmed" && s.handoff === "submitted") current.task = { state: "handed-off" };
				if (action === "waiting") current.task = { state: "active", waiting: true };
				if (action === "pending" || action === "verify") current.task = { state: "active", remaining: action === "pending", verification: action === "verify" ? "pending" : undefined, progress: s.task?.progress ?? 0 };
				if (action === "progress" && s.task?.state === "active") current.task = { ...s.task, progress: (s.task.progress ?? 0) + 1 };
				s = snapshot(ctx);
			}
			const c = s.a.counts;
			const prefix = new Set(s.entries.map(location));
			const previous = [...left].filter(([key]) => key !== null && key !== s.key && !prefix.has(key));
			const prev = previous.at(-1)?.[1];
			const lines = [
				"状态 · " + s.phase + " · 当前模型" + (controlled(ctx.model) ? "受控" : "不受控") + " · 受控请求钩子" + (requestMatched ? "已命中" : "未确认"),
				"本地 user " + c.userTurns + "（已知扩展来源 " + s.known + "、来源不明 " + (c.userTurns - s.known) + "；不证明真人次数）· 另有已知注入 " + s.injected,
				"助手 " + c.assistantTurns + "/" + config.maxAssistantTurns + " · 工具拟调用 " + c.toolCalls + "/" + config.maxToolCalls + " · 已返回 " + s.results + " · 嵌套 " + s.nested + " · 上下文估算 " + (s.horizon.tokens ?? "未知"),
				"预警 " + [config.handoffAssistantTurns, config.handoffToolCalls, config.handoffContextTokens].join("/") + " · 续做 " + s.attempts + "/" + config.maxAutoContinue + " · 交接 " + (s.handoff ?? route(pi, ctx, config)) + "（提交≠已换手）",
				"必载注册：" + (registrationFailed ? "失败" : registration ? "已请求" : "未启用") + "\n" + childSummary(s.runs),
			];
			if (prev) lines.push("已离开路径：" + prev.phase + " · user " + prev.users + " · 助手 " + prev.turns);
			lines.push(s.terminal ? s.terminal.classification + " · " + recovery : s.a.atHardCap || s.horizon.exhausted ? "停止，不再申请模型请求。" : s.a.needsHandoff ? "仅收尾并回报。" : "仅处理有证据的未完成项；缺反馈则等待。");
			notify(ctx, lines.join("\n"), "info");
		},
	});
}
