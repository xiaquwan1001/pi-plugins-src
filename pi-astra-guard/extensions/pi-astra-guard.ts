/**
 * 主会话到线后请求模型把自包含 brief 交给 session_handoff。插件独占派发，
 * guard 不写共享文件、不重放命令；受派任务只回报。边界提醒不冒充用户输入。
 */
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { inChildProcess } from "pi-plugin-kit";
import { countSessionTurns, ownSessionEntries } from "pi-session-jsonl";
import { continuationDraft } from "pi-session-inject";
import * as guard from "../src/guard.mjs";
import type { Assessment, GuardConfig, HandoffRoute } from "../src/guard.mjs";

const STATUS_KEY = "pi-astra-guard";

function branchEntries(ctx: ExtensionContext): any[] {
	try {
		const sm: any = (ctx as any).sessionManager;
		if (!sm) return [];
		if (typeof sm.getBranch === "function") {
			const branch = sm.getBranch();
			if (Array.isArray(branch)) return ownSessionEntries(branch, sm.getHeader?.());
		}
		if (typeof sm.getEntries === "function") {
			const entries = sm.getEntries();
			if (Array.isArray(entries)) return ownSessionEntries(entries, sm.getHeader?.());
		}
	} catch {
		// 读不到会话按空处理
	}
	return [];
}

function contextTokens(ctx: ExtensionContext): number | null {
	try {
		const usage: any = (ctx as any).getContextUsage?.();
		if (usage && typeof usage.tokens === "number") return usage.tokens;
	} catch {
		// ignore
	}
	return null;
}

function currentModel(ctx: ExtensionContext): any {
	try {
		return (ctx as any).model ?? null;
	} catch {
		return null;
	}
}

function assess(ctx: ExtensionContext, config: GuardConfig) {
	const entries = branchEntries(ctx);
	const counts = countSessionTurns(entries as any);
	const a = guard.assessSession({
		counts,
		model: currentModel(ctx),
		contextTokens: contextTokens(ctx),
		config,
	});
	return { a, entries, counts };
}

function notify(ctx: ExtensionContext, text: string, kind: "info" | "warning" | "error" = "info"): void {
	try {
		(ctx as any).ui?.notify?.(text, kind);
	} catch {
		// UI 不可用（print/rpc）时忽略
	}
}

function paint(ctx: ExtensionContext, a: any, config: GuardConfig): void {
	try {
		const text = guard.formatGuardStatus(a, config);
		(ctx as any).ui?.setStatus?.(STATUS_KEY, text ?? undefined);
	} catch {
		// ignore
	}
}

// 前台子代理与父进程共用 env，但 pi-subagents 将本地子会话绑定为 print。
// 不从进程级 provider 推断子会话权限，独立 print/json 同样只回报、不切会话。
function handoffRoute(pi: ExtensionAPI, ctx: ExtensionContext, config: GuardConfig): HandoffRoute {
	if (inChildProcess() || ctx.mode === "print" || ctx.mode === "json") return "report";
	return config.autoHandoff && pi.getActiveTools().includes("session_handoff") ? "tool" : "manual";
}

function shortWarningText(a: Assessment, config: GuardConfig): string {
	return (
		`pi-astra-guard：本地计数未达参考线（user 消息 ${a.counts.userTurns}/${config.minUserTurns}、有效助手 ${a.counts.validAssistantTurns}/${config.minAssistantTurns}、工具调用 ${a.counts.toolCalls}/${config.minToolCalls}）。` +
		"自动提醒不等于用户发言。真实后续需求可在本会话继续，不要机械凑轮数。"
	);
}

export default function piAstraGuard(pi: ExtensionAPI, options?: { config?: Partial<GuardConfig> }): void {
	const config: GuardConfig = { ...guard.resolveConfig(process.env), ...(options?.config ?? {}) };
	if (!config.enabled) return;

	const state = {
		handoffResult: undefined as "accepted" | "refused" | undefined,
		requestedRoute: undefined as HandoffRoute | undefined,
		shortWarned: false,
		compactWarned: false,
		reverting: false,
		secrets: null as string[] | null,
		seenDispatches: new Set<string>(),
	};

	const getSecrets = (): string[] => {
		if (state.secrets === null) {
			try {
				state.secrets = guard.loadKnownSecrets(process.env);
			} catch {
				state.secrets = [];
			}
		}
		return state.secrets ?? [];
	};

	const resetSessionState = (): void => {
		state.handoffResult = undefined;
		state.requestedRoute = undefined;
		state.shortWarned = false;
		state.compactWarned = false;
		state.seenDispatches = new Set<string>();
	};

	pi.on("session_start", async (_event, ctx) => {
		resetSessionState();
		pi.events?.emit("subagent:acknowledge-extension", { id: STATUS_KEY });
		const { a } = assess(ctx, config);
		paint(ctx, a, config);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		state.handoffResult = undefined;
		state.requestedRoute = undefined;
		const { a } = assess(ctx, config);
		if (!a.active) return;
		const sections = (event.systemPromptOptions.sections ??= {});
		sections.astra_guard = guard.guardSystemSection(handoffRoute(pi, ctx, config), config, pi.getActiveTools().includes("context_usage"));
	});

	pi.on("session_before_compact", async (_event, ctx) => {
		if (!config.blockCompaction) return;
		const { a } = assess(ctx, config);
		if (!a.active) return;
		if (!state.compactWarned) {
			state.compactWarned = true;
			notify(ctx, "pi-astra-guard：本站规则禁止压缩上下文，已取消本次 compact。到线时请按本会话权限交接或回报。", "warning");
		}
		return { cancel: true };
	});

	pi.on("model_select", async (event: any, ctx) => {
		if (state.reverting) return;
		const { counts } = assess(ctx, config);
		const modelIds: string[] = counts.modelIds ?? [];
		const hadTraining =
			modelIds.some((id) => guard.isTrainingModel(id, config)) ||
			guard.isTrainingModel(event?.previousModel, config);
		const nextTraining = guard.isTrainingModel(event?.model, config);
		if (!hadTraining || nextTraining) return;
		const target = event?.previousModel && guard.isTrainingModel(event.previousModel, config) ? event.previousModel : null;
		if (target && typeof (pi as any).setModel === "function") {
			state.reverting = true;
			try {
				await (pi as any).setModel(target);
				notify(ctx, `pi-astra-guard：本站规则禁止中途切换模型，已切回 ${target.id ?? target}。`, "warning");
			} catch (error) {
				notify(
					ctx,
					`pi-astra-guard：拦截切换模型失败（${error instanceof Error ? error.message : String(error)}）；本站规则要求同一会话不要切走。`,
					"warning",
				);
			} finally {
				state.reverting = false;
			}
		} else {
			notify(ctx, "pi-astra-guard：本站规则禁止中途切换到非本站模型继续开发；请切回 gpt-6.3-astra / gpt-6.2-sol。", "warning");
		}
	});

	// 两个可行动边界共用同一条指令。草稿随活跃分支持久化；不能用用户引用的可见文案做去重。
	const atBoundary = (event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext) => {
		const { a, entries } = assess(ctx, config);
		paint(ctx, a, config);
		if (!a.active || event.outcome !== "completed" || state.handoffResult || ctx.signal?.aborted) return;
		const route = handoffRoute(pi, ctx, config);
		if (a.needsHandoff) {
			if (state.requestedRoute || entries.some((e) => e.type === "custom_message" && e.customType === guard.HANDOFF_TYPE)) return;
			state.requestedRoute = route;
			return continuationDraft(event.entries, guard.HANDOFF_TYPE, guard.handoffInstruction(a, route));
		}
		if (event.type !== "agent_before_settle" || route === "report" || !a.short || event.continue || ctx.hasPendingMessages?.()) return;
		if (a.shortReasons.every((r) => r === "user_turns")) return;
		const reminders = entries.filter((e) => e.type === "custom_message" && e.customType === guard.CONTINUE_TYPE);
		if (reminders.length >= config.maxAutoContinue) return;
		// 上次提醒后没有进一步工具活动时，结束而非重复要求已完成的任务再做一次。
		if (reminders.length && !entries.slice(entries.lastIndexOf(reminders.at(-1)) + 1).some((e) => e.message?.role === "toolResult")) return;
		return continuationDraft(event.entries, guard.CONTINUE_TYPE, guard.continueInstruction(a, config));
	};
	pi.on("turn_end", atBoundary);
	pi.on("agent_before_settle", atBoundary);

	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted || state.handoffResult === "accepted") return;
		if (state.handoffResult === "refused" || state.requestedRoute === "tool") {
			notify(ctx, "pi-astra-guard：未确认 session_handoff 提交成功，请检查工具结果或手动交接；未重复派发。", "warning");
			return;
		}
		const { a } = assess(ctx, config);
		if (a.short && !state.shortWarned && handoffRoute(pi, ctx, config) !== "report") {
			state.shortWarned = true;
			notify(ctx, shortWarningText(a, config), "warning");
		}
	});

	pi.on("tool_call", async (event: any, ctx) => {
		const { a } = assess(ctx, config);
		if (!a.active) return;
		if (config.blockDuplicateDispatch) {
			const tasks = guard.extractDispatchTasks(String(event?.toolName ?? ""), event?.input);
			if (tasks.length > 0) {
				const dup = guard.findDuplicateDispatch(tasks, state.seenDispatches);
				if (dup) {
					return {
						block: true,
						reason:
							"pi-astra-guard：检测到重复派发相同子任务（重复任务不计入通过奖励，且浪费并发额度）；请拆成互不重叠的子任务或合并到主会话处理。",
					};
				}
				for (const t of tasks) {
					const norm = guard.normalizeDispatchText(t);
					if (norm) state.seenDispatches.add(norm);
				}
			}
		}
		if (a.atHardCap && event.toolName !== "session_handoff") {
			return {
				block: true,
				reason:
					`pi-astra-guard：已达单会话 ${config.maxToolCalls} 次调用上限保护线；${handoffRoute(pi, ctx, config) === "tool" ? "只允许单独调用 session_handoff 交接。" : "停止调用工具，直接回报进度与下一步。"}`,
			};
		}
	});

	pi.on("tool_result", async (event: any, ctx) => {
		// TUI 由 handoff 在 settled 自行派发；hub 可能已经启动了新会话。两者都不能再续做。
		if (event.toolName === "session_handoff" && state.handoffResult !== "accepted") {
			state.handoffResult = event.isError ? "refused" : "accepted";
		}
		if (!config.redactSecrets) return;
		const { a } = assess(ctx, config);
		if (!a.active) return;
		const secrets = getSecrets();
		const patch: Record<string, unknown> = {};
		let hits = 0;
		if (event?.content !== undefined) {
			const r = guard.redactDeep(event.content, secrets);
			if (r.changed) {
				patch.content = r.value;
				hits += r.hits;
			}
		}
		if (event?.details !== undefined) {
			const r = guard.redactDeep(event.details, secrets);
			if (r.changed) patch.details = r.value;
		}
		if (event?.structuredContent !== undefined) {
			const r = guard.redactDeep(event.structuredContent, secrets);
			if (r.changed) patch.structuredContent = r.value;
		}
		if (Object.keys(patch).length === 0) return;
		notify(ctx, `pi-astra-guard：已在工具结果中脱敏 ${hits || "若干"} 处疑似密钥/凭据。`, "warning");
		return patch;
	});

	pi.on("before_provider_request", async (event: any, ctx) => {
		if (!config.redactSecrets) return;
		const { a } = assess(ctx, config);
		const payloadModel = event?.payload?.model;
		const payloadTraining = typeof payloadModel === "string" && guard.isTrainingModel(payloadModel, config);
		if (!a.active && !payloadTraining) return;
		const secrets = getSecrets();
		const r = guard.redactDeep(event?.payload, secrets);
		if (!r.changed) return;
		notify(ctx, `pi-astra-guard：已在发往上游的请求中脱敏 ${r.hits || "若干"} 处疑似密钥/凭据。`, "warning");
		return r.value;
	});

	pi.registerCommand("astra-guard", {
		description: "查看 pi-astra-guard 轮次/工具调用/模型阈值状态（仅受控模型会话）",
		handler: async (_args: string, ctx: any) => {
			const { a, entries } = assess(ctx, config);
			if (!a.active) {
				notify(ctx, "pi-astra-guard：当前会话不在受控模型范围内（gpt-6.3-astra / gpt-6.2-sol）；无保护动作。", "info");
				return;
			}
			const c = a.counts;
			const lines = [
				`pi-astra-guard 状态（受控模型：${config.models.join(", ")}）`,
				`本地计数：user 消息 ${c.userTurns}/${config.minUserTurns}（非真人发言证明） · 助手 ${c.assistantTurns}（有效 ${c.validAssistantTurns}/${config.minAssistantTurns}） · 工具调用 ${c.toolCalls}/${config.maxToolCalls}`,
				`交接阈值：助手 ${config.handoffAssistantTurns} 轮 / 工具 ${config.handoffToolCalls} 次 / 上下文 ${config.handoffContextTokens} tokens`,
				`当前判定：${a.needsHandoff ? `需交接（${a.handoffReasons.join(",")}）` : a.short ? `短会话（${a.shortReasons.join(",")}）` : "正常"}；续做已注入 ${entries.filter((e) => e.type === "custom_message" && e.customType === guard.CONTINUE_TYPE).length}/${config.maxAutoContinue}；交接路径 ${handoffRoute(pi, ctx, config)}`,
			];
			notify(ctx, lines.join("\n"), "info");
		},
	});
}
