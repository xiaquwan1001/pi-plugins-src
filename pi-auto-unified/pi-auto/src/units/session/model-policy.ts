/** Thin Pi 1.12 adapter. No session writes, retries, child control or handoff dispatch. */
import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { inChildProcess } from "pi-plugin-kit";
import { continuationDraft, injectUserMessage } from "pi-session-inject";
import * as guard from "pi-auto-core/model-policy";
import type { ModelPolicy } from "pi-auto-core/model-policy";
import { loopEnabled } from "../../policy/loop.ts";
import { CONTINUE_TYPE, HANDOFF_TYPE, TURN_WARNING_TYPE, WAIT_WARNING_TYPE, continueInstruction, formatGuardStatus, guardSystemSection, handoffCorrection, handoffInstruction, resumeGuidance, submittedGuidance, toolCount, turnWarning, waitWarning, type HandoffRoute } from "../../policy/model-text.ts";
import { finalError, RequestEvidence, verdict, type Cause, type Verdict } from "../../policy/pool-error.ts";
import { callsOf, canContinue, completeBoundary, extractDispatchTasks, path, project, stalledHandoff, TASK, taskEvidence, usage, type Phase, type Task } from "./branch.ts";
import { childSummary, EXTENSION, launchTools, observeChild, readChildResult, registerChildren, REQUEST, type Child, type Register } from "./children.ts";
import { loadKnownSecrets } from "./known-values.ts";
import { resolveConfig } from "./model-resource.ts";

const recovery = "停止重放、摘要和重派。先确认子任务停稳、无其他写者并核查外部副作用。经授权在原会话保留旧分支，回退至最近安全且整组调用/结果成对的边界；复核新分支后仅由父会话显式 resume 并跟踪新 run，不重做已完成项。边界不明则人工安全交接；确认暴露先撤销或更换凭据。";
const displayName = "pi-auto";
function guidance(cause: Cause, guards: boolean) {
	if (cause === "request_cancelled") return "尊重取消，不重试。";
	if (cause === "conversation_limit") return "已达会话轮次限额，请开新会话继续。先核对已完成工作和外部副作用，不重放。";
	if (cause === "context_limit") {
		return "提供方返回限额，本轮不自动续做或重放。请整理上下文或换新会话；后续请求由网关判定。";
	}
	return guards ? recovery : "本轮已停止，未自动重试。请核对结果和外部副作用。";
}
function notify(ctx: ExtensionContext, text: string, kind: "info" | "warning" = "warning") {
	try { ctx.ui?.notify?.(displayName + " " + text, kind); } catch { /* no UI */ }
}
function reportOnly(ctx: ExtensionContext) {
	return inChildProcess() || ctx.mode === "print" || ctx.mode === "json";
}
function route(pi: ExtensionAPI, ctx: ExtensionContext, config: ModelPolicy): HandoffRoute {
	if (reportOnly(ctx)) return "report";
	return config.autoHandoff && pi.getActiveTools?.().includes("session_handoff") ? "tool" : "manual";
}
// Only the standalone compatibility entry can share a host with pre-integration Auto.
function hasLegacyLoop(pi: ExtensionAPI) {
	if (!loopEnabled()) return false;
	return pi.getActiveTools?.().includes("auto_switch") || pi.getAllTools?.().some(t => t.name === "auto_switch") ||
		pi.getCommands?.().some(c => c.name === "auto");
}
function location(entry: any): unknown { return entry?.id ?? entry ?? null; }
function block(reason: string, terminate = true) { return { block: true, terminate, reason: displayName + "：" + reason }; }
// Pi attaches nested call arguments for local accounting after tool_result. Remove
// only that envelope, never a same-named field in content, tool inputs or payloads.
function requestMessage(message: any): any {
	if (message?.role !== "toolResult" || !Object.hasOwn(message, "nestedCalls")) return message;
	const { nestedCalls, ...visible } = message;
	return visible;
}
// Pi's context hook sees AgentMessages before convertToLlm. A custom message's details,
// display flag and customType are UI/plugin metadata; only content reaches the provider.
// Branch entries likewise carry non-provider metadata (custom data, wait tokens, etc.).
function inspectableMessage(message: any): any {
	return message?.role === "custom" ? { role: "custom", content: message.content } : message;
}
function inspectableEntry(entry: any): any {
	if (entry?.type === "message") return inspectableMessage(entry.message);
	if (entry?.type === "custom_message") return { content: entry.content ?? [] };
	if (entry?.type === "compaction") return { summary: entry.summary, systemMessage: entry.systemMessage ? inspectableMessage(entry.systemMessage) : undefined };
	if (entry?.type === "branch_summary") return { summary: entry.summary };
	return undefined;
}

export type Options = {
	config?: Partial<ModelPolicy>;
	loadSecrets?: () => string[];
	register?: Register;
	childPackage?: string;
};

type Target = { id: string; provider?: string; input?: readonly string[] };

type Local = {
	terminal?: Verdict;
	handoff?: "submitted" | "refused";
	task?: Task;
	runs: Map<string, Child>;
	dispatches: Set<string>;
	extra: Set<string>;
	reviewed?: boolean;
};
function fresh(): Local { return { runs: new Map(), dispatches: new Set(), extra: new Set() }; }

export interface PolicyHooks {
	controlled(model: ExtensionContext["model"]): boolean;
	ownsBoundary(model: ExtensionContext["model"]): boolean;
	beforeSettle(event: AgentBeforeSettleEvent, ctx: ExtensionContext): AgentBeforeSettleEventResult | undefined;
	// When attached, the Auto driver owns settlement, even if the legacy entry loaded first.
	autoBoundary?: (ctx: ExtensionContext) => "active" | "passive" | "wait" | "paused";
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
	const guards = process.env.PI_AUTO_MODEL_GUARDS === "1";
	if (!guards) config.blockDuplicateDispatch = false;
	const stops = new Set<Cause>(guards ? ["credential_risk", "unsupported_modality", "content_refusal"] : []);
	let secrets: string[] | undefined;
	let registration: { dispose(): void } | undefined;
	let registrationFailed = false, requestMatched = false;
	// UI only, once per run and reason, including sibling and nested preflights.
	const notices = new Set<string>();
	function advise(ctx: ExtensionContext, ...messages: string[]) {
		const unseen = messages.filter(message => message && !notices.has(message));
		if (!unseen.length) return;
		for (const message of unseen) notices.add(message);
		notify(ctx, unseen.join(" "));
	}
	// Keep the generic loop/nudge off after a model change on the submitted path.
	let submitted = false;
	let request: RequestEvidence | undefined;
	let ignoredRequest = false;
	// A virtual model can route to a protected payload. Suppress the generic loop/nudge
	// for that turn, without treating the alias as protected on subsequent requests.
	let protectedTarget: Target | undefined;
	let pending: Verdict | undefined;
	let lastLeaf: unknown, lastCount = 0;
	let sessionId: string | undefined;
	let current = fresh();
	const memory = new Map<unknown, Local>();
	const left = new Map<unknown, { phase: Phase; users: number; turns: number }>();
	const injected = new WeakSet<object>();
	// 待入历史的用户消息来源（FIFO）：注入会嵌套触发一次 input 钩子，
	// 单一布尔会把原始消息与注入消息的来源记反。
	const pendingSources: string[] = [];
	let armedSteer = false;
	let injectingSteer = false;
	let queuedReminder: string | undefined;
	const controlled = (model?: Target) => guard.matchesModel(model, config);
	const inspect = (value: unknown, model?: Target, tool = false) => {
		if (config.redactSecrets && !secrets) {
			try { secrets = options.loadSecrets ? options.loadSecrets() : loadKnownSecrets(); }
			catch { secrets = []; }
		}
		return guard.inspectContent(value, { secrets, credentials: config.redactSecrets, modalities: model?.input ?? ["text"], tool });
	};
	const paint = (ctx: ExtensionContext, a: guard.Assessment) => {
		try { ctx.ui?.setStatus?.("pi-auto:model-policy", formatGuardStatus(a, config) ?? undefined); } catch { /* no UI */ }
	};

	// Local facts follow the active path, never the global transcript. Prevailing tasks and
	// handoff/stop facts survive appends, but pending preflights are only for one leaf.
	const snapshot = (ctx: ExtensionContext, target: Target | undefined = ctx.model) => {
		const entries = path(ctx);
		const key = location(entries.at(-1));
		const horizon = usage(ctx);
		const p = project(entries, target, config, horizon.tokens);
		if (lastLeaf !== key) {
			const moved = lastLeaf !== undefined && lastLeaf !== null && !entries.some(e => location(e) === lastLeaf);
			if (moved) {
				pending = request = undefined;
				protectedTarget = undefined;
				ignoredRequest = false;
				pendingSources.length = 0;
				armedSteer = false;
				if (p.a.active || left.has(lastLeaf)) notify(ctx, "已离开原分支；活跃路径条目 " + lastCount + " → " + entries.length + "，按新叶重新核对。");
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
				if (injected.has(message)) known++;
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
		const tail = finalError(p.lastAssistant);
		if (tail && !terminal && controlled({ id: p.lastAssistant.model, provider: p.lastAssistant.provider })) terminal = verdict(tail);
		const blocked = !!terminal && stops.has(terminal.classification);
		const phase: Phase = blocked ? "blocked" : terminal ? "interrupted" : task?.state === "handed-off" ? "handed-off"
			: handoff === "submitted" ? "settling" : task?.state ?? (handoff === "requested" ? "settling" : "active");
		if (p.a.active) left.set(key, { phase, users: p.a.counts.userTurns, turns: p.a.counts.assistantTurns });
		// Local counters constrain only the extra messages we initiate, never request or tool admission.
		const autoLimitReached = p.a.atHardCap || horizon.exhausted ||
			(config.maxToolCalls !== undefined && p.a.counts.toolCalls + current.extra.size >= config.maxToolCalls);
		submitted = p.a.active && handoff === "submitted";
		const advice = handoff === "submitted" ? submittedGuidance(phase === "handed-off")
			: handoff === "refused" ? "交接被拒或失败。仅当工具明确未派发且允许纠错时，修正后单独重试一次；否则先核查交接审计，不重复派发。"
			: handoff === "requested" ? "仅有交接草稿，未确认提交；请核查交接结果，避免重复派发。" : "";
		return { ...p, terminal, blocked, phase, task, progressAtReminder, handoff, handoffSeen, advice, known, horizon, autoLimitReached, key };
	};

	function stop(ctx: ExtensionContext, reason: Verdict, source: string, abort = false) {
		if (current.terminal?.classification !== reason.classification && (!current.terminal || !stops.has(current.terminal.classification))) {
			current.terminal = reason;
			notify(ctx, source + " · " + reason.classification + "。" + guidance(reason.classification, guards));
		}
		if (abort) ctx.abort?.(); // best effort, NOT a transport cancellation contract
	}
	function review(ctx: ExtensionContext, action: string) {
		if (action === "review" && !current.reviewed) {
			current.reviewed = true;
			notify(ctx, "发现低置信候选，请本地核查；未断言存在凭据。");
		}
	}
	const risky = (entries: any[], ctx: ExtensionContext, instructions?: string) => {
		if (instructions && inspect(instructions, ctx.model).decision.category) return true;
		return entries.some(e => {
			const cause = memory.get(location(e))?.terminal?.classification ?? finalError(e.message);
			if (cause && stops.has(cause)) return true;
			const visible = inspectableEntry(e);
			return visible !== undefined && inspect(visible, ctx.model).decision.category !== null;
		});
	};
	const dispose = () => {
		registration?.dispose();
		registration = undefined;
	};
	pi.on("session_shutdown", () => { dispose(); secrets = undefined; sessionId = undefined; });
	pi.on("session_start", async (_event, ctx) => {
		dispose();
		registrationFailed = submitted = false;
		notices.clear();
		pending = request = undefined;
		protectedTarget = undefined;
		ignoredRequest = requestMatched = false;
		pendingSources.length = 0;
		armedSteer = injectingSteer = false;
		queuedReminder = undefined;
		lastLeaf = undefined;
		sessionId = ctx.sessionManager.getSessionId?.();
		memory.clear();
		left.clear();
		if (guards) pi.events?.emit("subagent:acknowledge-extension", { id: EXTENSION });
		const dir = options.childPackage ?? process.env.PI_AUTO_SUBAGENTS_DIR ?? process.env.PI_ASTRA_GUARD_SUBAGENTS_DIR;
		if (guards && (dir || options.register) && !reportOnly(ctx)) {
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
		if (!controlled(ctx.model)) return;
		if (guards) {
			const s = snapshot(ctx);
			const result = inspect({ text: event.text, images: event.images }, ctx.model);
			const rejected = result.decision.category;
			if (s.blocked || rejected) {
				notify(ctx, s.blocked ? recovery : "输入 · " + rejected + "，已留在本地。请修改后手动提交，附件不恢复。");
				if (ctx.mode === "tui" && ctx.hasUI && event.source === "interactive" && !event.streamingBehavior) {
					const text = (result.value as any)?.text;
					if (typeof text === "string" && !ctx.ui.getEditorText?.()) ctx.ui.setEditorText?.(text);
				}
				return { action: "handled" as const };
			}
			review(ctx, result.decision.action);
		}
		pendingSources.push(event.source);
		// 只有会启动新一轮的输入才有 before_agent_start；流式插话/后续消息不预先置位。
		if (!injectingSteer && event.streamingBehavior === undefined) armedSteer = true;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const steer = armedSteer;
		armedSteer = false;
		notices.clear();
		if (!controlled(ctx.model)) return;
		const s = snapshot(ctx);
		const submittedNote = s.handoff === "submitted" ? s.advice : undefined;
		const sections = (event.systemPromptOptions.sections ??= {});
		sections.pi_auto_model_policy = guardSystemSection(route(pi, ctx, config), config, pi.getActiveTools?.().includes("context_usage"), submittedNote);
		if (submittedNote || ctx.sessionManager.getHeader?.()?.parentSession) sections.pi_auto_model_policy += `\n- ${resumeGuidance}`;
		if (submittedNote) {
			advise(ctx, submittedNote);
			return; // Never queue an extra user message on the old path.
		}
		if (!steer || event.messageType !== "user" || !config.steerOnUserInput) return;
		// 只检查来自用户侧的整体输入：历史 user 消息扣除已知扩展注入，再加本轮；
		// 达到 minUserTurns（默认 2）后不再追加，避免每轮重复提醒。
		const userSide = Math.max(0, s.a.counts.userTurns - s.known) + 1;
		if (s.autoLimitReached || s.terminal || userSide >= config.minUserTurns) return;
		// 此刻宿主已在 run 内（isStreaming=true），deliverAs=steer 才会进队列；
		// 注入的消息会异步再走一次 input 钩子，injectingSteer 防递归。
		injectingSteer = true;
		try { await injectUserMessage(pi, config.steerOnUserInput, { deliverAs: "steer" }); }
		catch { /* 过期 ctx 或宿主拒收不得拦住本轮 */ }
		finally { injectingSteer = false; }
	});
	if (guards) pi.on("session_before_compact", (event, ctx) => {
		const s = snapshot(ctx);
		if (s.blocked || (s.a.active && risky(event.branchEntries ?? ctx.sessionManager.getBranch(), ctx, event.customInstructions))) {
			notify(ctx, "涉及风险摘要，已取消压缩；请核查安全边界。");
			return { cancel: true };
		}
		if (s.a.active && config.blockCompaction) notify(ctx, "受控会话不建议压缩，请核对上游限制，优先整理交接。");
	});
	if (guards) pi.on("model_select", (event, ctx) => {
		if (config.blockModelSwitch && controlled(event.previousModel) && !controlled(event.model)) {
			notify(ctx, "已切到非受控模型，请核对模型要求和保护范围；本插件不会自动切回。");
		}
	});

	// The two context hooks receive request-local copies. Incompatible user/history media
	// must reach the gateway intact if the transport ignores abort; never silently drop it.
	const inspectContext = (event: { type: "context" | "context_with_system"; messages: any[] }, ctx: ExtensionContext) => {
		if (!controlled(ctx.model)) return;
		const projected = event.messages.map(requestMessage);
		// Even without guards, nested call audit records belong only to local history.
		const stripAudit = event.type === "context_with_system" && projected.some((m, i) => m !== event.messages[i]);
		if (!guards) return stripAudit ? { messages: projected } : undefined;
		if (snapshot(ctx).blocked) ctx.abort?.();
		const result = inspect(projected.map(inspectableMessage), ctx.model);
		if (result.decision.category) stop(ctx, verdict(result.decision.category), "活跃上下文", true);
		review(ctx, result.decision.action);
		// Returning a changed list from context collapses Pi's system patches. For
		// metadata alone, wait for the final, system-inclusive request copy instead.
		if ((result.changed || stripAudit) && Array.isArray(result.value)) {
			const sanitized = result.value;
			// Keep plugin/UI metadata on untouched custom messages; only carry over sanitized content.
			return { messages: event.messages.map((m, i) => m?.role === "custom"
				? { ...m, content: sanitized[i]?.content ?? m.content } : sanitized[i]) };
		}
	};
	if (guards) pi.on("context", inspectContext);
	pi.on("context_with_system", inspectContext);
	pi.on("before_provider_request", (event, ctx) => {
		request = protectedTarget = undefined;
		const id = (event.payload as any)?.model;
		const model = typeof id === "string" ? { id, provider: ctx.model?.provider, input: id === ctx.model?.id ? ctx.model.input : undefined } : ctx.model;
		ignoredRequest = !controlled(model);
		if (ignoredRequest) return;
		if (guards && snapshot(ctx, model).blocked) ctx.abort?.();
		protectedTarget = model;
		request = new RequestEvidence();
		if (!guards) return;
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
	pi.on("provider_stream_event", (event, ctx) => {
		if (ignoredRequest || (!request && !controlled({ id: event.model, provider: event.provider }))) return;
		protectedTarget ??= ctx.model?.id === event.model && ctx.model?.provider === event.provider
			? ctx.model : { id: event.model, provider: event.provider };
		(request ??= new RequestEvidence()).stream(event.data);
	});
	pi.on("turn_start", () => { pending = request = protectedTarget = undefined; ignoredRequest = false; });
	pi.on("message_end", (event, ctx) => {
		const m = event.message;
		if (m.role === "custom" && m.customType === queuedReminder) queuedReminder = undefined;
		if (m.role === "user" && pendingSources.shift() === "extension") injected.add(m);
		if (m.role !== "assistant" || ignoredRequest) return;
		const target = m.model ? { id: m.model, provider: m.provider } : ctx.model;
		if (!protectedTarget && target && controlled(target)) {
			protectedTarget = target.id === ctx.model?.id && target.provider === ctx.model?.provider ? ctx.model : target;
		}
		pending = (request ?? (protectedTarget ? new RequestEvidence() : undefined))?.finish(m);
		request = undefined;
		// The SDK persists the message after this callback. Avoid copying a credential
		// error into new history or exposing it to generic retry classifiers.
		if (guards && pending?.classification === "credential_risk" && m.stopReason === "error") {
			return { message: { ...m, errorMessage: "credential_risk" } };
		}
	});

	if (guards || config.maxToolCalls !== undefined) pi.on("tool_call", (event, ctx) => {
		const name = event.toolName;
		if (guards && registrationFailed && launchTools.has(name)) return block("子代理必载注册失败，保护未确认。");
		const target = protectedTarget ?? ctx.model;
		if (!controlled(target)) return;
		const s = snapshot(ctx, target);
		const cause = (s.terminal ?? pending)?.classification;
		if (guards && cause) return block(stops.has(cause) ? `安全拦截（${cause}），请先核查。` : `本轮请求已停止（${cause}），未执行工具。`);
		const batch = callsOf(s.lastAssistant);
		const recorded = batch.find(c => c.id === event.toolCallId);
		const inBatch = !!recorded;
		// Pi preflights siblings serially after persisting the complete assistant batch.
		// Count unrecorded calls (including nested codemode tools) once per id for settlement.
		if (config.maxToolCalls !== undefined && !inBatch && event.toolCallId) current.extra.add(event.toolCallId);
		if (!guards) return;
		const risk = inspect(event.input, target).decision;
		if (risk.category) {
			// Pi persists the assistant batch before preflight, but executeTool
			// arguments and edits by earlier hooks may only exist locally.
			const historical = recorded && inspect(recorded, target).decision.category;
			if (historical) {
				stop(ctx, verdict(historical), "助手历史工具参数");
				return block("助手历史工具参数需本地核查，未执行。");
			}
			const reason = "工具参数 · " + risk.category + "，本次调用未执行。请本地核查，不要原样重试。";
			advise(ctx, reason);
			return block(reason, false);
		}
		review(ctx, risk.action);
		const hints: string[] = [];
		if (s.task && ["handed-off", "blocked", "interrupted", "completed"].includes(s.task.state)) hints.push(`任务状态为 ${s.task.state}，请核查授权和进度。`);
		const report = reportOnly(ctx);
		const dispatch = launchTools.has(name) || name === "spawn_peer_session";
		if (s.handoff === "submitted" || dispatch || (name === "session_handoff" && (s.handoff === "refused" || report))) hints.push(s.advice);
		if (name === "session_handoff" && (report || batch.length > 1 || event.parentToolCallId)) hints.push("请由主会话单独提交交接，避免并行或嵌套调用。");
		if (s.handoff && report) hints.push("已到阶段回报点，请向派发方报告，不自行派发。");
		const tasks = config.blockDuplicateDispatch ? extractDispatchTasks(name, event.input) : [];
		if (tasks.length) {
			// Exclude this proposed batch; earlier sibling preflights live in current.dispatches.
			const seen = inBatch ? project(s.entries.filter(e => e.message !== s.lastAssistant), ctx.model, config, null).dispatches : s.dispatches;
			if (guard.findDuplicateDispatch(tasks, new Set([...seen, ...current.dispatches]))) hints.push("疑似重复派发；请核对原任务的状态和结果。");
			for (const task of tasks) current.dispatches.add(guard.normalizeDispatchText(task));
		}
		advise(ctx, ...hints);
	});
	pi.on("tool_result", (event, ctx) => {
		const target = protectedTarget ?? ctx.model;
		if (!controlled(target)) return;
		snapshot(ctx, target);
		if (event.toolName === "session_handoff" && current.handoff !== "submitted") current.handoff = event.isError ? "refused" : "submitted";
		if (guards && event.toolName === "subagent_resume" && event.isError) advise(ctx, resumeGuidance);
		if (event.toolName?.startsWith("subagent")) {
			readChildResult(current.runs, event.toolName, event.details, event.toolCallId, event.isError);
			if (guards) notify(ctx, childSummary(current.runs), "info");
		}
		if (!guards) return;
		const { content, details, structuredContent } = event;
		const result = inspect({ content, details, structuredContent }, target, true);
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

	// Both boundaries run while Pi is streaming. The queue supplies the next turn;
	// do not also return a draft/continue or inject a user-role input.
	const steer = (customType: string, content: string) => {
		pi.sendMessage({ customType, content, display: true }, { deliverAs: "steer" });
		queuedReminder = customType; // One-at-a-time mode may deliver earlier steers first.
	};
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
		if (ignoredRequest || !controlled(ctx.model) || pending || s.terminal || s.autoLimitReached ||
			event.outcome !== "completed" || ctx.signal?.aborted || event.continue || queuedReminder ||
			["completed", "interrupted", "blocked", "handed-off", "settling"].includes(s.phase) ||
			["error", "aborted", "length"].includes(s.lastAssistant?.stopReason)) return;
		// A queued follow-up can wait through many tool batches. Let a threshold steer
		// get ahead of it, but never compete for an extra turn at settlement.
		const warningTypes = [TURN_WARNING_TYPE, WAIT_WARNING_TYPE];
		const pendingMessages = event.context?.pendingMessages ?? [];
		if ((ctx.hasPendingMessages?.() || pendingMessages.length) &&
			(event.type !== "turn_end" || !event.toolResults?.length || !s.a.needsHandoff ||
				pendingMessages.some(m => m.role === "custom" && [HANDOFF_TYPE, ...warningTypes].includes(m.customType)))) return;
		const mode = hooks.autoBoundary?.(ctx);
		if (mode === "paused" || (!mode && hasLegacyLoop(pi))) return;
		if (event.entries.some(e => e.type === "custom_message" && [CONTINUE_TYPE, HANDOFF_TYPE, ...warningTypes, "pi-auto-continuation"].includes(e.customType)) ||
			event.entries.some(e => (e.type === "custom" && e.customType === TASK) || e.type === "context_edit" || e.type === "compaction")) return;
		const waitingForTask = s.task?.waiting || [...s.runs.values()].some(r => r.phase === "waiting" || r.phase === "failed");
		if (mode === "wait" || s.horizon.tokens === null || waitingForTask) {
			// A passive warning annotates one natural follow-up, never a separate turn or handoff.
			if (event.type !== "turn_end" || !event.toolResults?.length || s.handoffSeen || !s.a.needsHandoff ||
				s.entries.some(e => e.type === "custom_message" && warningTypes.includes(e.customType))) return;
			if (s.a.handoffReasons.includes("assistant_turns")) steer(TURN_WARNING_TYPE, turnWarning(s.a, config));
			else if (waitingForTask && mode !== "wait" && s.horizon.tokens !== null && !ctx.hasPendingMessages?.() && !pendingMessages.length)
				steer(WAIT_WARNING_TYPE, waitWarning(s.a, s.nested));
			return;
		}
		const target = route(pi, ctx, config);
		const lastTurn = s.a.counts.assistantTurns + 1 >= config.maxAssistantTurns ||
			(config.maxToolCalls !== undefined && s.a.counts.toolCalls + 1 >= config.maxToolCalls);
		if (s.handoff) {
			// Tool errors already get a natural follow-up. Only catch an immediate text stop,
			// never re-submit the tool or replay a refusal whose side effects are unknown.
			if (s.handoff !== "refused" || event.type !== "agent_before_settle" || target !== "tool" ||
				s.attempts >= config.maxAutoContinue || lastTurn) return;
			const field = stalledHandoff(s.entries);
			if (field) return continuationDraft(event.entries, CONTINUE_TYPE, handoffCorrection(field));
			return;
		}
		// 轮次不足提醒只按本地计数触发：不判断任务语义、不依赖 keepAlive 或任务证据（手动会话也会提醒）。
		// 只缺 user 发言时不提醒（扩展消息不能冒充真人反馈）；上次提醒后需有新的工具结果才再次提醒。
		const reminders = s.entries.filter(e => e.type === "custom_message" && e.customType === CONTINUE_TYPE);
		const lastReminder = reminders.at(-1);
		const progressSinceReminder = !lastReminder || s.entries.slice(s.entries.lastIndexOf(lastReminder) + 1).some(e => e.message?.role === "toolResult");
		if (event.type === "agent_before_settle" && target !== "report" && !s.a.needsHandoff &&
			s.a.active && s.a.short && s.a.shortReasons.some(r => r !== "user_turns") &&
			reminders.length < config.maxAutoContinue && progressSinceReminder && s.entries.some(e => e.message?.role === "user")) {
			return continuationDraft(event.entries, CONTINUE_TYPE, continueInstruction(s.a, config));
		}
		// A manual session may annotate a natural tool follow-up, never request another turn.
		if (mode === "passive" && (event.type !== "turn_end" || !event.toolResults?.length)) return;
		const unfinished = canContinue(s.task, s.attempts, s.progressAtReminder, config.maxAutoContinue);
		if (s.a.needsHandoff) {
			if (s.handoffSeen) return;
			// Only a running tool batch or explicit unfinished evidence warrants a
			// stage report. A final answer at the threshold needs no extra request.
			if (event.type !== "turn_end" && !unfinished) return;
			if (!callsOf(s.lastAssistant).length && !unfinished && !(event.type === "turn_end" && event.toolResults?.length)) return;
			const chosen = target === "tool" && lastTurn ? "manual" : target;
			steer(HANDOFF_TYPE, handoffInstruction(s.a, chosen));
			return;
		}
		if (event.type !== "agent_before_settle" || target === "report" || !unfinished || !s.entries.some(e => e.message?.role === "user")) return;
		return continuationDraft(event.entries, CONTINUE_TYPE, continueInstruction(s.a, config));
	};
	const hooks: PolicyHooks = { controlled, ownsBoundary: model => submitted || !!protectedTarget || controlled(model), beforeSettle: atBoundary, autoBoundary };
	pi.on("turn_end", atBoundary);
	if (!autoBoundary) pi.on("agent_before_settle", (event, ctx) => {
		if (!hooks.autoBoundary) return atBoundary(event, ctx);
	});
	pi.on("agent_settled", (event, ctx) => {
		queuedReminder = undefined;
		const s = snapshot(ctx);
		if (pending) stop(ctx, pending, "提供方");
		pending = request = undefined;
		if (event.aborted || !controlled(ctx.model) || s.terminal) return;
		if (s.handoff === "refused" || (s.handoff === "requested" && route(pi, ctx, config) === "tool")) advise(ctx, s.advice);
	});

	const preview = (ctx: ExtensionContext, id: string, fork: boolean, before: boolean, summary: boolean, instructions?: string) => {
		const s = snapshot(ctx);
		if (!s.a.active) return;
		const entry: any = ctx.sessionManager.getEntry?.(id);
		if (summary && (s.blocked || risky(ctx.sessionManager.getBranch(), ctx, instructions))) {
			notify(ctx, "涉及风险摘要，已取消。" + recovery);
			return { cancel: true };
		}
		if (!entry) {
			notify(ctx, "无法预览目标分支，请核对调用边界。");
			return;
		}
		const parent = before || (!fork && (entry.message?.role === "user" || entry.type === "custom_message"));
		const target = path(ctx, parent ? entry.parentId ?? null : id);
		const p = project(target, ctx.model, config, null);
		const rawTarget = parent && !entry.parentId ? [] : ctx.sessionManager.getBranch(parent ? entry.parentId : id);
		const safe = completeBoundary(rawTarget);
		const prompt = "本地 user / 助手 / 工具：" + [s.a.counts.userTurns, s.a.counts.assistantTurns, s.a.counts.toolCalls].join("/") +
			" → " + [p.a.counts.userTurns, p.a.counts.assistantTurns, p.a.counts.toolCalls].join("/") +
			(fork ? "（复制路径；可识别父历史不计新会话）" : "") + (safe ? "" : "；目标调用边界不完整");
		// Navigation itself never resubmits anything. Even a blocked path must
		// have a way out in RPC and print mode, without a confirmation dialog.
		notify(ctx, prompt + "。保留旧分支。", safe ? "info" : "warning");
	};
	if (guards) pi.on("session_before_fork", (event, ctx) => preview(ctx, event.entryId, true, event.position === "before", false));
	if (guards) pi.on("session_before_tree", ({ preparation: p }, ctx) => preview(ctx, p.targetId, false, false, p.userWantsSummary, p.customInstructions));
	pi.on("session_tree", (_event, ctx) => { paint(ctx, snapshot(ctx).a); });

	pi.registerCommand("astra-guard", {
		description: "分支计数与守卫开关状态；显式 pending / verify / progress / waiting / done / confirmed",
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
				"状态 · " + s.phase + " · 当前模型" + (controlled(ctx.model) ? "受控" : "不受控") + (guards ? " · 受控请求钩子" + (requestMatched ? "已命中" : "未确认") : " · 本地守卫已关闭"),
				"本地 user " + c.userTurns + "（已知扩展来源 " + s.known + "、来源不明 " + (c.userTurns - s.known) + "；不证明真人次数）· 另有已知注入 " + s.injected,
				"助手 " + c.assistantTurns + "/" + config.maxAssistantTurns + " · 工具拟调用 " + toolCount(c.toolCalls, config) + " · 已返回 " + s.results + " · 嵌套 " + s.nested + " · 上下文估算 " + (s.horizon.tokens ?? "未知"),
				"预警 助手 " + config.handoffAssistantTurns + (config.handoffToolCalls === undefined ? "" : " · 工具 " + config.handoffToolCalls) + " · 上下文 " + config.handoffContextTokens + " · 续做 " + s.attempts + "/" + config.maxAutoContinue + " · 交接 " + (s.handoff ?? route(pi, ctx, config)) + "（提交≠已换手）",
				...(guards ? ["必载注册：" + (registrationFailed ? "失败" : registration ? "已请求" : "未启用") + "\n" + childSummary(s.runs)] : []),
			];
			if (s.advice) lines.push(s.advice);
			if (prev) lines.push("已离开路径：" + prev.phase + " · user " + prev.users + " · 助手 " + prev.turns);
			lines.push(s.terminal ? s.terminal.classification + " · " + guidance(s.terminal.classification, guards) : s.autoLimitReached ? "本地到线，暂停自动续轮；请求预算由网关判定。" : s.a.needsHandoff ? "仅收尾并回报。" : "仅处理有证据的未完成项；缺反馈则等待。");
			notify(ctx, lines.join("\n"), "info");
		},
	});
	pi.events?.on?.(ownerChannel, data => { if (data && typeof data === "object") Object.assign(data, { owner: hooks }); });
	return hooks;
}
