/** `session_handoff` 工具注册面（schema / 文案 / execute）。 */
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { kickoffPointerIn } from "../../src/brief.ts";
import { readHandoffPointer } from "../../src/contract.mjs";
import type { HandoffSubmitResult, WorkerTransfer } from "../../src/provider.ts";
import type { HandoffRuntime } from "./runtime.ts";

function refusal(result: Extract<HandoffSubmitResult, { ok: false }>, first: boolean, currentModel?: string) {
	const { reason, briefFile } = result;
	const retryAfterCorrection = first ? result.retryAfterCorrection : undefined;
	const lines = [`交接失败 [${reason}]：${result.message}`];
	if (result.sessionId) {
		lines.push(`目标会话：${result.sessionId}${result.promptFailed ? "（已创建，kickoff 投递失败；旧会话未中止）" : result.sessionCreated ? "（已创建）" : ""}。`);
	}
	if (briefFile) lines.push(`The brief was archived at ${briefFile} (recoverable by hand).`);
	if (reason === "no-brief") lines.push("Pass a self-contained `brief` or `done` with optional `todo`/`human`.");
	if (retryAfterCorrection) {
		lines.push("本次任务未派发，仍由当前会话负责。");
		if (retryAfterCorrection === "model") {
			const target = currentModel && reason === "invalid-model" ? JSON.stringify(currentModel) : '"provider/model-id"';
			lines.push(`若授权与预算允许，填正确的完整模型名，立即单独再次调用 session_handoff({brief:"@retry", model:${target}}) 一次。示例仅供格式参考，不擅自换模型。其他字段留空，自动复用简报和验收。`);
		} else {
			lines.push("若仍有授权且预算允许，修正 brief，保留其余参数，立即单独再次调用 session_handoff 一次，无需等用户催促。");
		}
	} else if (reason === "not-tui" || reason === "child-process") {
		lines.push('Write the brief into the project and stop with `auto_switch({action:"off"})`; pick it up in a TUI session or a hub-managed RPC session with a reachable hub provider.');
	} else {
		lines.push("先核查工具结果、交接审计和接管会话，不要重复提交。");
	}
	return {
		content: [{ type: "text" as const, text: lines.join("\n") }],
		details: {
			reason,
			...(briefFile ? { briefFile } : {}),
			...(result.sessionId ? { sessionId: result.sessionId, toSessionId: result.sessionId } : {}),
			...(result.sessionCreated ? { sessionCreated: true } : {}),
			...(result.promptFailed ? { promptFailed: true } : {}),
			...(retryAfterCorrection ? { retryAfterCorrection } : {}),
		},
		isError: true,
	};
}

// The session-local bus lets Auto discover the joint capability without a
// dependency on either package. A plain print host, missing/old Taskboard,
// or inherited Hub environment must never accidentally route to Hub.
function workerTransfer(pi: ExtensionAPI, ctx: ExtensionContext) {
	if (ctx.mode !== "print" || process.env.PI_TASKBOARD_WORKER !== "1") return;
	const query = { mode: ctx.mode, cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), transfer: undefined as WorkerTransfer | undefined };
	pi.events?.emit?.("pi-taskboard:worker-handoff:v1", query);
	if (typeof query.transfer === "function") return query.transfer;
}

function standalone(ctx: ExtensionContext, id: string) {
	const last = ctx.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant");
	if (last?.type !== "message" || last.message.role !== "assistant") return false;
	const calls = last.message.content.filter(c => c.type === "toolCall");
	return calls.length === 1 && calls[0].id === id && calls[0].name === "session_handoff";
}

function canReuse(ctx: ExtensionContext, id: string, correction: NonNullable<HandoffRuntime["modelCorrection"]>) {
	if (correction.sessionId !== ctx.sessionManager.getSessionId() || correction.cwd !== ctx.cwd || !standalone(ctx, id)) return false;
	const last = ctx.sessionManager.getBranch().findLast(e => e.type === "message" && (e.message.role === "toolResult" || e.message.role === "user"));
	if (last?.type !== "message" || last.message.role !== "toolResult") return false;
	const m = last.message;
	return m.toolName === "session_handoff" && m.toolCallId === correction.callId && m.isError &&
		(m.details as { retryAfterCorrection?: string } | undefined)?.retryAfterCorrection === "model";
}

export function registerHandoffTool(pi: ExtensionAPI, runtime: HandoffRuntime): void {
	pi.registerTool({
		name: "handoff_read",
		label: "Read Handoff",
		defaultActive: false,
		exposure: "model-only",
		annotations: { readOnlyHint: true },
		reachesTools: () => ["read"],
		description: "Read this session's local handoff brief via read. No path or ID needed. Not a task claim.",
		parameters: Type.Object({}, { additionalProperties: false }),
		async execute(_id, _params, signal, _onUpdate, ctx) {
			const sessionId = ctx.sessionManager.getSessionId();
			const file = readHandoffPointer({ sessionId, cwd: ctx.cwd }, { stateDir: runtime.stateDir });
			const first = ctx.sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "user");
			const content = first?.type === "message" && first.message.role === "user" ? first.message.content : "";
			const prompt = typeof content === "string" ? content : content.find(b => b.type === "text")?.text;
			// Check the active branch against the receipt, never execute a prompt-supplied path.
			if (!file || !prompt || kickoffPointerIn(prompt) !== path.join(runtime.briefDir, path.basename(file))) {
				return { isError: true, details: { reason: "no-bound-pointer" },
					content: [{ type: "text", text: "无法确认本会话的交接指针。核对首条消息，用 read 读取其中的交接文件；不要猜最新文件。" }] };
			}
			const { result, isError } = await ctx.executeTool("read", { path: file }, { signal });
			return { content: result.content, details: result.details, isError };
		},
	});
	if (process.env.PI_TASKBOARD_WORKER === "1") {
		pi.events?.on?.("pi-agent-handoff:worker:v1", data => {
			if (data && typeof data === "object" && "ctx" in data && data.ctx && workerTransfer(pi, data.ctx as ExtensionContext)) {
				Object.assign(data, { available: true });
			}
		});
	}
	pi.registerTool({
		name: "session_handoff",
		executionMode: "sequential",
		label: "Session Handoff",
		description:
			"Call session_handoff alone to continue authorized unfinished work in a fresh session. " +
			"Usually pass just {goal, brief, acceptance}; OR use done/todo/human instead of brief. Leave unused strings empty. " +
			"The replacement gets a file pointer by default (read it first, then plan). On acceptance stop; " +
			"this session is not resumed automatically. Never resubmit if delivery is uncertain.",
		parameters: Type.Object({
			brief: Type.Optional(
				Type.String({
					description:
						"Self-contained brief for the new session: background and decisions already made, absolute file/dir " +
						"paths, the to-do list, and how each item is verified. The new session does not see this conversation. " +
						"Replaces done/todo. Any separate human and acceptance are included. No automatic taskboard snapshot.",
				}),
			),
			goal: Type.Optional(Type.String({ description: "One-line goal, stored in the brief header and shown as the kickoff title." })),
			model: Type.Optional(Type.String({
				description: 'Omit or use "" for normal selection (Hub and workers inherit). Only set an exact provider/model for an authorized override.',
			})),
			done: Type.Optional(
				Type.String({ description: "Batch facts instead of a written brief: what this session finished (1-3 lines, the new session's do-not-redo list)." }),
			),
			todo: Type.Optional(Type.String({ description: "Batch facts: the remaining non-human work (file/section pointers or one concrete task)." })),
			human: Type.Optional(
				Type.String({
					description:
						"Batch facts: empirically verified blockers that physically/permission-wise require a human (the new session must not retry it). " +
						"仅收已实证且物理/权限上必须人做的阻塞项；禁写推测——单次探测失败（如“设备没插/需上电”）不算人工门，不确定的写 todo/next 并标待核实；写清证据与需要人做的具体动作。",
				}),
			),
			acceptance: Type.Optional(
				Type.String({
					description:
						"验收命令和预期结果，或可核实的文件/任务板指针。正文已有则留空。",
				}),
			),
		}),
		async execute(id, params, signal, _onUpdate, ctx) {
			const first = !runtime.attemptedThisRun;
			runtime.attemptedThisRun = true;
			// Some clients fill every optional string. Blank is not an explicit model request.
			const model = params.model?.trim() || undefined;
			const correction = runtime.modelCorrection;
			runtime.modelCorrection = undefined;
			const reuse = params.brief?.trim() === "@retry";
			if (reuse && (!model || !correction || !canReuse(ctx, id, correction) ||
				[params.goal, params.done, params.todo, params.human, params.acceptance].some(v => v?.trim()))) {
				return refusal({ ok: false, reason: "invalid-correction",
					message: "@retry 仅供本轮明确未派发的模型纠错，须单独指定完整 model，其他字段留空。" }, false);
			}
			const input = reuse && correction ? correction.fields : params;
			const brief = input.brief?.trim() ?? "";
			const done = input.done?.trim() ?? "";
			const todo = input.todo?.trim() ?? "";
			const human = input.human?.trim() ?? "";
			const goal = input.goal?.trim() || undefined;
			const acceptance = input.acceptance?.trim() || undefined;
			const fields = { brief, goal, done, todo, human, acceptance };

			// 门槛、brief 上限、能力、去抖、同会话窗与「本轮已交过」都是 `src/provider.ts` 的判据（两条通道共用一份）。
			// tool 路径额外带 `usedThisRun`：同一轮不许交两次（否则刚置位的 pending 会被自己冲掉）。
			// brief 优先；只有 done/todo/human 时走 kind:"renew"（brief 由本包按三段事实合成）；全空 ⇒ provider 报 no-brief。
			const kind = brief ? "tool" : done || todo || human ? "renew" : "tool";
			let transfer: WorkerTransfer | undefined;
			if (process.env.PI_TASKBOARD_WORKER === "1") {
				transfer = workerTransfer(pi, ctx);
				if (!transfer || !standalone(ctx, id)) {
					return refusal({ ok: false, reason: transfer ? "worker-not-standalone" : "worker-unbound",
						message: "仅绑定有效的独立 worker 可单独交接。未转移任务，停手核查并按原约定回报。" }, false);
				}
			}
			const result = await runtime.provider.submit(ctx, {
				...(transfer ? { worker: { transfer, signal } } : {}),
				kind,
				...fields,
				model,
				usedThisRun: runtime.usedThisRun,
				via: "tool",
			});
			if (!result.ok) {
				if (first && result.retryAfterCorrection === "model" && standalone(ctx, id)) {
					runtime.modelCorrection = { callId: id, sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, fields };
				}
				return refusal(result, first && (result.retryAfterCorrection !== "model" || !!runtime.modelCorrection),
					ctx.model && `${ctx.model.provider}/${ctx.model.id}`);
			}
			runtime.usedThisRun = true;
			if (result.provider === "taskboard") {
				const text = result.delivered ? "已换绑并写入接班进程的启动指针。" : "已换绑，启动指针投递未确认；由派发方核查。";
				return {
					content: [{ type: "text" as const, text: `${text}接班会话：${result.sessionId}。旧会话立即停手，勿再回报或重派。` }],
					details: { provider: result.provider, toSessionId: result.sessionId, briefFile: result.briefFile, delivered: result.delivered },
					terminate: true,
				};
			}
			if (result.provider === "hub") {
				const target = result.sessionId ?? "unknown";
				const lines = [`Handoff accepted: kickoff delivered to session ${target}${result.model ? ` (model ${result.model})` : ""}.`];
				if (result.modelFallback) {
					lines.push(
						`Model fallback: requested ${result.modelFallback.requested}, new session uses ${result.modelFallback.actual ?? "hub default"}; parent model was not applied.`,
					);
				}
				if (result.oldStop === "local-abort-requested") {
					lines.push("Old session turn abort requested locally (not waiting for idle confirmation); this run ends now.");
				} else if (result.oldStop === "local-abort-failed") {
					lines.push(`Kickoff was delivered, but requesting the old session abort failed: ${result.oldStopError ?? "unknown error"}. Do not resubmit.`);
				} else if (result.oldStop === "local-abort-unavailable") {
					lines.push("Kickoff was delivered, but this host exposes no local abort; stop the old turn yourself. Do not resubmit.");
				} else if (result.oldStop === "abort-failed" || result.oldStop === "abort-error") {
					lines.push(`Kickoff was delivered, but stopping the old session failed: ${result.oldStopError ?? "unknown error"}. Do not resubmit.`);
				}
				if (target !== "unknown" && ctx.cwd && ctx.sessionManager?.getSessionId?.()) {
					runtime.toolSettlement = {
						toSessionId: target,
						...(result.oldStop ? { oldStop: result.oldStop } : {}),
						cwd: ctx.cwd,
						sessionId: ctx.sessionManager.getSessionId(),
					};
				}
				return {
					content: [{ type: "text" as const, text: lines.join("\n") }],
					details: {
						briefFile: result.briefFile,
						goal,
						provider: "hub",
						toSessionId: target,
						sessionId: target,
						...(result.model ? { model: result.model } : model ? { model } : {}),
						...(result.modelSource ? { modelSource: result.modelSource } : {}),
						...(result.modelFallback ? { modelFallback: result.modelFallback } : {}),
						...(result.oldStop ? { oldStop: result.oldStop } : {}),
						...(typeof result.stoppedOld === "boolean" ? { stoppedOld: result.stoppedOld } : {}),
						...(result.oldStopError ? { oldStopError: result.oldStopError } : {}),
						composedFromBatchFacts: kind === "renew",
					},
					terminate: true,
				};
			}
			return {
				content: [
					{
						type: "text" as const,
						text: `Brief recorded${result.briefFile ? ` (${result.briefFile})` : ""}. The new session starts as soon as this run ends.`,
					},
				],
				details: {
					briefFile: result.briefFile,
					goal,
					...(model ? { model } : {}),
					composedFromBatchFacts: kind === "renew",
				},
				terminate: true,
			};
		},
	});
}
