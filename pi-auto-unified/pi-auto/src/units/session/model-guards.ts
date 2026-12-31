/** Opt-in admission, content checks and required-child registration. Never owns settlement. */
import type {
	ContextEvent, ContextWithSystemEvent, ExtensionAPI, ExtensionContext, InputEvent, ModelSelectEvent,
	SessionBeforeCompactEvent, SessionEntry, ToolCallEvent, ToolResultEvent, ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { inspectContent, type ModelPolicy } from "pi-auto-core/model-policy";
import { resumeGuidance } from "../../policy/model-text.ts";
import { finalError, SESSION_STOP, verdict, type Verdict } from "../../policy/pool-error.ts";
import { completeBoundary, extractDispatchTasks, path, project } from "./branch.ts";
import { childSummary, EXTENSION, launchTools, registerChildren, REQUEST, type Child, type Register } from "./children.ts";
import { loadKnownSecrets } from "./known-values.ts";
import type { BranchSnapshot, BranchState, Target } from "./model-branch-state.ts";
import { displayName, guidance, notify, recovery, reportOnly, route } from "./model-command.ts";
import type { Assistant } from "./model-request.ts";

function block(reason: string, terminate = true) { return { block: true, terminate, reason: displayName + "：" + reason }; }
// Pi's context hook sees AgentMessages before convertToLlm. A custom message's details,
// display flag and customType are UI/plugin metadata; only content reaches the provider.
// Branch entries likewise carry non-provider metadata (custom data, wait tokens, etc.).
function inspectableMessage(message: ContextEvent["messages"][number]) {
	return message?.role === "custom" ? { role: "custom", content: message.content } : message;
}
function inspectableEntry(entry: SessionEntry) {
	if (entry?.type === "message") return inspectableMessage(entry.message);
	if (entry?.type === "custom_message") return { content: entry.content ?? [] };
	if (entry?.type === "compaction") return { summary: entry.summary, systemMessage: entry.systemMessage ? inspectableMessage(entry.systemMessage) : undefined };
	if (entry?.type === "branch_summary") return { summary: entry.summary };
	return undefined;
}

type Output = Pick<ToolResultEvent, "content" | "structuredContent"> & { details?: unknown };

export function quarantineOutput(ctx?: ExtensionContext) {
	const text = "[工具结果检查失败，已隔离。工具可能已产生副作用，请先核查，不要自动重试。]";
	if (ctx) notify(ctx, text);
	return { content: [{ type: "text" as const, text }], details: {}, structuredContent: null, isError: true };
}

/** One pass over the three result fields. Never pass input, audit or identity fields
 * to the inspector. Pi discards structuredContent if a patch only returns content. */
export function protectOutput(output: Output, ctx?: ExtensionContext,
	inspect?: (output: Output) => ReturnType<typeof inspectContent>): ToolResultEventResult | undefined {
	try {
		const { content, details, structuredContent } = output;
		const fields = { content, details, structuredContent };
		const result = inspect ? inspect(fields) : inspectContent(fields, {
			tool: true, credentials: false, modalities: null, urlUserinfo: true,
		});
		const { counts, category } = result.decision;
		const safe = result.value as Output | undefined;
		if (!safe || counts.unchecked || typeof counts.urlUserinfo !== "number" || (content != null && !Array.isArray(content))) {
			return quarantineOutput(ctx);
		}
		if (!result.changed) return;
		const notes: string[] = [];
		if (counts.urlUserinfo) notes.push(`URL_USERINFO ×${counts.urlUserinfo}：展示已脱敏，磁盘原文未变，占位符不可用于精确替换。`);
		if (counts.media) notes.push("已隔离不兼容媒体，未做视觉或附件分析。");
		else if (counts.exact || counts.structure > counts.urlUserinfo) notes.push("已隔离疑似凭据，需本地核查。");
		const note = `[${notes.join(" ")}]`;
		if (ctx) notify(ctx, counts.urlUserinfo ? note : "工具结果 · " + category + "；已就地隔离，请核查。");
		const visible = safe.content ?? [];
		const explained = !counts.urlUserinfo && visible.some(b => b.type === "text" && b.text.includes("未做视觉或附件分析"));
		return { content: explained ? visible : [...visible, { type: "text", text: note }], details: safe.details, structuredContent: safe.structuredContent };
	} catch {
		// An exception escaping a Pi result handler is logged and the raw result survives.
		return quarantineOutput(ctx);
	}
}

export function redactToolMessage(message: ContextEvent["messages"][number], ctx?: ExtensionContext) {
	if (message?.role !== "toolResult") return message;
	const patch = protectOutput(message, ctx);
	// ToolResultEvent.details is opaque, but a persisted tool message has JSON details.
	return patch ? { ...message, ...patch, details: patch.details as typeof message.details } : message;
}

export type GuardOptions = { loadSecrets?: () => string[]; register?: Register; childPackage?: string };

export function createModelGuards(pi: ExtensionAPI, config: ModelPolicy, options: GuardOptions,
	branch: BranchState, advise: (ctx: ExtensionContext, ...messages: string[]) => void) {
	const { controlled, snapshot, stop, review } = branch;
	let secrets: string[] | undefined;
	let registration: { dispose(): void } | undefined;
	let registrationFailed = false, requestMatched = false;
	const inspect = (value: unknown, model?: Target, tool = false, urlUserinfo = false) => {
		if (config.redactSecrets && !secrets) {
			try { secrets = options.loadSecrets ? options.loadSecrets() : loadKnownSecrets(); }
			catch { secrets = []; }
		}
		return inspectContent(value, { secrets, credentials: config.redactSecrets, modalities: model?.input ?? ["text"], tool, urlUserinfo });
	};
	const risky = (entries: SessionEntry[], ctx: ExtensionContext, instructions?: string) => {
		if (instructions && inspect(instructions, ctx.model).decision.category) return true;
		return entries.some(e => {
			const cause = branch.terminalAt(e)?.classification ?? (e.type === "message" ? finalError(e.message) : undefined);
			if (cause && branch.isBlocking(cause)) return true;
			const visible = inspectableEntry(e);
			return visible !== undefined && inspect(visible, ctx.model, false, config.redactSecrets).decision.category !== null;
		});
	};
	const dispose = () => {
		registration?.dispose();
		registration = undefined;
		secrets = undefined;
		registrationFailed = requestMatched = false;
	};
	async function start(ctx: ExtensionContext) {
		pi.events?.emit("subagent:acknowledge-extension", { id: EXTENSION });
		const dir = options.childPackage ?? process.env.PI_AUTO_SUBAGENTS_DIR ?? process.env.PI_ASTRA_GUARD_SUBAGENTS_DIR;
		if ((dir || options.register) && !reportOnly(ctx)) {
			try { registration = await registerChildren(ctx.sessionManager.getSessionId(), dir ?? "", options.register); }
			catch {
				registrationFailed = true;
				notify(ctx, "子任务必载注册失败，禁止通过工具启动。核查安装目录、版本或重复注册。");
			}
		}
	}

	function input(event: InputEvent, ctx: ExtensionContext) {
		const s = snapshot(ctx);
		const result = inspect({ text: event.text, images: event.images }, ctx.model);
		const rejected = result.decision.category;
		if (s.blocked || rejected) {
			notify(ctx, s.blocked && s.terminal ? guidance(s.terminal, true) : "输入 · " + rejected + "，已留在本地。请修改后手动提交，附件不恢复。");
			if (ctx.mode === "tui" && ctx.hasUI && event.source === "interactive" && !event.streamingBehavior) {
				const text = (result.value as { text?: unknown } | null)?.text;
				if (typeof text === "string" && !ctx.ui.getEditorText?.()) ctx.ui.setEditorText?.(text);
			}
			return { action: "handled" as const };
		}
		review(ctx, result.decision.action);
	}
	function compact(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
		const s = snapshot(ctx);
		if (s.blocked || (s.a.active && risky(event.branchEntries ?? ctx.sessionManager.getBranch(), ctx, event.customInstructions))) {
			notify(ctx, "涉及风险摘要，已取消压缩；请核查安全边界。");
			return { cancel: true };
		}
		if (s.a.active && config.blockCompaction) notify(ctx, "受控会话不建议压缩，请核对上游限制，优先整理交接。");
	}
	function modelSelect(event: ModelSelectEvent, ctx: ExtensionContext) {
		if (config.blockModelSwitch && controlled(event.previousModel) && !controlled(event.model)) {
			notify(ctx, "已切到非受控模型，请核对模型要求和保护范围；本插件不会自动切回。");
		}
	}

	// The two context hooks receive request-local copies. Incompatible user/history media
	// must reach the gateway intact if the transport ignores abort; never silently drop it.
	function context(event: ContextEvent | ContextWithSystemEvent, ctx: ExtensionContext, projected: ContextEvent["messages"], stripAudit: boolean) {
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
	}
	function payload(value: unknown, model: Target, ctx: ExtensionContext) {
		if (!requestMatched) {
			requestMatched = true;
			pi.events?.emit("subagent:acknowledge-extension", { id: REQUEST });
		}
		// At this point old tool results have already been projected. Arguments
		// (including serialized edits) are still part of the provider payload.
		const result = inspect(value, model, false, config.redactSecrets);
		if (result.decision.category) stop(ctx, verdict(result.decision.category), "请求副本", true);
		review(ctx, result.decision.action);
		if (result.changed) return result.value;
	}

	function assistant(message: Assistant, pending?: Verdict) {
		// The SDK persists the message after this callback. Avoid copying a credential
		// error into new history or exposing it to generic retry classifiers.
		if (pending?.classification === "credential_risk" && message.stopReason === "error") {
			return { message: { ...message, errorMessage: pending.request_scoped === false ? SESSION_STOP : "credential_risk" } };
		}
	}

	function checkLaunch(name: string) {
		if (registrationFailed && launchTools.has(name)) return block("子代理必载注册失败，保护未确认。");
	}
	function checkTerminal(reason: Verdict | undefined) {
		const cause = reason?.classification;
		if (cause) return block(branch.isBlocking(cause) ? `安全拦截（${cause}），请先核查。` : `本轮请求已停止（${cause}），未执行工具。`);
	}
	function toolCall(event: ToolCallEvent, ctx: ExtensionContext, target: Target, s: BranchSnapshot, batch: ReturnType<BranchState["preflight"]>) {
		const { recorded } = batch;
		const name = event.toolName;
		const risk = inspect(event.input, target, false, config.redactSecrets).decision;
		if (risk.category) {
			// Pi persists the assistant batch before preflight, but executeTool
			// arguments and edits by earlier hooks may only exist locally.
			const historical = recorded ? inspect(recorded, target, false, config.redactSecrets).decision.category : null;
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
		const report = reportOnly(ctx) && (name !== "session_handoff" || route(pi, ctx, config) !== "worker");
		const dispatch = launchTools.has(name) || name === "spawn_peer_session";
		if (s.handoff === "submitted" || dispatch || (name === "session_handoff" && (s.handoff === "refused" || report))) hints.push(s.advice);
		if (name === "session_handoff" && (report || batch.batchSize > 1 || event.parentToolCallId)) hints.push("请由主会话单独提交交接，避免并行或嵌套调用。");
		if (s.handoff && report) hints.push("已到阶段回报点，请向派发方报告，不自行派发。");
		const tasks = config.blockDuplicateDispatch ? extractDispatchTasks(name, event.input) : [];
		if (tasks.length && branch.duplicate(s, ctx.model, tasks, !!recorded)) hints.push("疑似重复派发；请核对原任务的状态和结果。");
		advise(ctx, ...hints);
	}
	function toolResult(event: ToolResultEvent, ctx: ExtensionContext, target: Target, urlUserinfo: boolean, runs?: Map<string, Child>) {
		if (event.toolName === "subagent_resume" && event.isError) advise(ctx, resumeGuidance);
		if (runs) notify(ctx, childSummary(runs), "info");
		return protectOutput(event, ctx, fields => {
			const result = inspect(fields, target, true, urlUserinfo);
			review(ctx, result.decision.action);
			return result;
		});
	}

	const preview = (ctx: ExtensionContext, id: string, fork: boolean, before: boolean, summary: boolean, instructions?: string) => {
		const s = snapshot(ctx);
		if (!s.a.active) return;
		const entry = ctx.sessionManager.getEntry?.(id);
		if (summary && (s.blocked || risky(ctx.sessionManager.getBranch(), ctx, instructions))) {
			notify(ctx, "涉及风险摘要，已取消。" + (s.terminal ? guidance(s.terminal, true) : recovery));
			return { cancel: true };
		}
		if (!entry) {
			notify(ctx, "无法预览目标分支，请核对调用边界。");
			return;
		}
		const parent = before || (!fork && ((entry.type === "message" && entry.message.role === "user") || entry.type === "custom_message"));
		const targetId = parent ? entry.parentId ?? null : id;
		const p = project(path(ctx, targetId), ctx.model, config, null);
		const rawTarget = targetId === null ? [] : ctx.sessionManager.getBranch(targetId);
		const safe = completeBoundary(rawTarget);
		const prompt = "本地 user / 助手 / 工具：" + [s.a.counts.userTurns, s.a.counts.assistantTurns, s.a.counts.toolCalls].join("/") +
			" → " + [p.a.counts.userTurns, p.a.counts.assistantTurns, p.a.counts.toolCalls].join("/") +
			(fork ? "（复制路径；可识别父历史不计新会话）" : "") + (safe ? "" : "；目标调用边界不完整");
		// Navigation itself never resubmits anything. Even a blocked path must
		// have a way out in RPC and print mode, without a confirmation dialog.
		notify(ctx, prompt + "。保留旧分支。", safe ? "info" : "warning");
	};

	return {
		start, dispose, input, compact, modelSelect, context, payload, assistant, checkLaunch, checkTerminal, toolCall, toolResult, preview,
		get requestMatched() { return requestMatched; },
		get registration(): "失败" | "已请求" | "未启用" { return registrationFailed ? "失败" : registration ? "已请求" : "未启用"; },
	};
}
