/**
 * pi-astra-guard —— free.pirten.com（gpt-6.3-astra / gpt-6.2-sol）规则的 pi 本土化策略插件。
 *
 * 只对受控模型会话生效：
 *   - 短会话续做：有效助手<15 / 用户轮<2 / 工具调用=0 时，用 pi-session-inject 注入真实用户消息续做（有上限）
 *   - 78~80 轮或 180K tokens 交接：注入写 HANDOFF.md 的指令，写完后自动调 /handoff-new（自研 pi-agent-handoff）
 *   - 禁压缩、拦中途切走模型、100 次调用上限保护
 *   - tool_result / before_provider_request 脱敏密钥
 *   - 同会话重复子任务派发拦截
 *   - 稳定 system prompt 小节（不影响 prompt cache）+ /astra-guard 状态命令
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { countSessionTurns } from "pi-session-jsonl";
import { injectCommand, injectUserMessage } from "pi-session-inject";

import * as guardRaw from "../src/guard.mjs";

const guard: any = guardRaw;

type GuardConfig = import("../src/guard.mjs").GuardConfig;

const STATUS_KEY = "pi-astra-guard";

function branchEntries(ctx: ExtensionContext): any[] {
	try {
		const sm: any = (ctx as any).sessionManager;
		if (!sm) return [];
		if (typeof sm.getBranch === "function") {
			const branch = sm.getBranch();
			if (Array.isArray(branch)) return branch;
		}
		if (typeof sm.getEntries === "function") {
			const entries = sm.getEntries();
			if (Array.isArray(entries)) return entries;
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

function paint(ctx: ExtensionContext, a: any): void {
	try {
		const text = guard.formatGuardStatus(a);
		(ctx as any).ui?.setStatus?.(STATUS_KEY, text ?? undefined);
	} catch {
		// ignore
	}
}

function findHandoffCommand(pi: ExtensionAPI): string | null {
	try {
		const commands: any = (pi as any).getCommands?.();
		if (!Array.isArray(commands)) return null;
		const found = commands.find(
			(c: any) => typeof c?.name === "string" && /^handoff-new(:\d+)?$/.test(c.name),
		);
		return found ? String(found.name) : null;
	} catch {
		return null;
	}
}

async function ensureHandoffFile(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	file: string,
	triggeredAt: number,
	secrets: string[],
): Promise<void> {
	try {
		const stat = fs.statSync(file);
		if (stat.size > 0) {
			const existing = fs.readFileSync(file, "utf8");
			const fresh = stat.mtimeMs >= triggeredAt - 5000;
			const looksComplete = existing.length >= 200 && /已完成|未完成|下一步|验收/.test(existing);
			if (fresh || looksComplete) return;
		}
	} catch {
		// missing → fallback below
	}
	let gitStatus = "";
	let gitDiffStat = "";
	try {
		const cwd = String((ctx as any).cwd || process.cwd());
		const s = await (pi as any).exec?.("git", ["status", "--short"], { cwd, timeout: 5000 });
		gitStatus = String(s?.stdout ?? "").trim();
		const d = await (pi as any).exec?.("git", ["diff", "--stat"], { cwd, timeout: 5000 });
		gitDiffStat = String(d?.stdout ?? "").trim();
	} catch {
		// 非 git 仓库或 exec 不可用；仍写兜底文件
	}
	gitStatus = guard.redactText(gitStatus, secrets).text;
	gitDiffStat = guard.redactText(gitDiffStat, secrets).text;
	const body = [
		"# HANDOFF.md",
		"",
		"> 由 pi-astra-guard 在达到安全交接线时自动生成的兜底交接文件（模型未在截止前写入完整版）。",
		"",
		"## 1. 当前总目标与验收标准",
		"- 见原会话最后一条用户消息与活跃任务；验收以实际可执行验证为准。",
		"",
		"## 2. 已完成改动清单",
		gitDiffStat ? "```\n" + gitDiffStat + "\n```" : "- （无可用 git diff --stat 输出）",
		"",
		"## 3. 已运行验证与真实结果",
		"- 原会话内已运行的工具输出见会话记录；新会话请重新运行关键验证确认。",
		"",
		"## 4. 未完成事项与下一步第一条指令",
		"- 先阅读原会话 / 与本项目 HANDOFF.md（如已有）并运行最小验证，再继续剩余任务。",
		"",
		"## 5. 关键约束与已排雷结论",
		gitStatus
			? "当前工作区状态（git status --short）：\n```\n" + gitStatus + "\n```"
			: "- 保持当前最小改动可编译/可定位状态；不要在此文件写入任何真实凭据。",
		"",
	].join("\n");
	try {
		fs.writeFileSync(file, body, "utf8");
	} catch {
		// 写不了就交给 handoff 插件按原 brief 处理
	}
}

function shortWarningText(a: any, config: GuardConfig): string {
	return (
		`pi-astra-guard：本会话仍未达最低计入线（用户 ${a.counts.userTurns}/${config.minUserTurns} 轮、有效助手 ${a.counts.validAssistantTurns}/${config.minAssistantTurns} 轮、工具调用 ${a.counts.toolCalls}/${config.minToolCalls}）；` +
		"已停止自动续做。短会话可能不计入通过率，建议把后续短活并入主会话，不要机械凑轮数。"
	);
}

export default function piAstraGuard(pi: ExtensionAPI, options?: { config?: Partial<GuardConfig> }): void {
	const config: GuardConfig = { ...guard.resolveConfig(process.env), ...(options?.config ?? {}) };
	if (!config.enabled) return;

	const state = {
		handoffInjected: false,
		handoffTriggeredAt: 0,
		autoHandoffTried: false,
		continueCount: 0,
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
		state.handoffInjected = false;
		state.handoffTriggeredAt = 0;
		state.autoHandoffTried = false;
		state.continueCount = 0;
		state.shortWarned = false;
		state.compactWarned = false;
		state.seenDispatches = new Set<string>();
	};

	pi.on("session_start", async (_event, ctx) => {
		resetSessionState();
		if (config.redactSecrets) getSecrets();
		const { a } = assess(ctx, config);
		paint(ctx, a);
	});

	pi.on("before_agent_start", async (event: any, ctx) => {
		const { a } = assess(ctx, config);
		if (!a.active) return;
		try {
			const opts = event?.systemPromptOptions;
			if (opts) {
				const sections = (opts.sections ??= {});
				if (sections.astra_guard !== guard.GUARD_SYSTEM_SECTION) {
					sections.astra_guard = guard.GUARD_SYSTEM_SECTION;
				}
			}
		} catch {
			// 修改 system prompt 失败不影响其余保护
		}
	});

	pi.on("session_before_compact", async (_event, ctx) => {
		if (!config.blockCompaction) return;
		const { a } = assess(ctx, config);
		if (!a.active) return;
		if (!state.compactWarned) {
			state.compactWarned = true;
			notify(ctx, "pi-astra-guard：本站规则禁止压缩上下文，已取消本次 compact。请继续开发并在 78~80 轮/交接线写 HANDOFF.md。", "warning");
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

	pi.on("turn_end", async (_event, ctx) => {
		const { a, entries } = assess(ctx, config);
		paint(ctx, a);
		if (!a.active) return;
		if (a.needsHandoff && !state.handoffInjected && !guard.branchHasUserMarker(entries, guard.HANDOFF_MARKER)) {
			state.handoffInjected = true;
			state.handoffTriggeredAt = Date.now();
			try {
				injectUserMessage(pi, guard.handoffInstruction(a, config), { deliverAs: "steer" });
				notify(ctx, `pi-astra-guard：已到安全交接点（${a.handoffReasons.join(",")}），已注入写 HANDOFF.md 并收尾的指令。`, "warning");
			} catch (error) {
				state.handoffInjected = false;
				notify(ctx, `pi-astra-guard：注入交接指令失败：${error instanceof Error ? error.message : String(error)}`, "error");
			}
		}
	});

	pi.on("agent_settled", async (event: any, ctx) => {
		const { a } = assess(ctx, config);
		paint(ctx, a);
		if (!a.active) return;
		if (event?.aborted) return;
		const cwd = String((ctx as any).cwd || process.cwd());
		const handoffFile = path.join(cwd, "HANDOFF.md");

		if (a.needsHandoff) {
			const { entries } = assess(ctx, config);
			if (!state.handoffInjected && !guard.branchHasUserMarker(entries, guard.HANDOFF_MARKER)) {
				state.handoffInjected = true;
				state.handoffTriggeredAt = Date.now();
				try {
					injectUserMessage(pi, guard.handoffInstruction(a, config));
					notify(ctx, `pi-astra-guard：已到安全交接点（${a.handoffReasons.join(",")}），已注入写 HANDOFF.md 并收尾的指令。`, "warning");
				} catch (error) {
					state.handoffInjected = false;
					notify(ctx, `pi-astra-guard：注入交接指令失败：${error instanceof Error ? error.message : String(error)}`, "error");
				}
				return;
			}
			if (!state.autoHandoffTried) {
				state.autoHandoffTried = true;
				const triggeredAt = state.handoffTriggeredAt || Date.now();
				const command = config.autoHandoff ? findHandoffCommand(pi) : null;
				const canAuto = Boolean(config.autoHandoff && (ctx as any).mode === "tui" && command);
				if (canAuto) {
					const secrets = config.redactSecrets ? getSecrets() : [];
					await ensureHandoffFile(pi, ctx, handoffFile, triggeredAt, secrets);
					const brief = guard.handoffBrief(handoffFile, a);
					try {
						injectCommand(pi, `/${command} ${brief}`);
						notify(ctx, `pi-astra-guard：已自动调用 /${command} 交接新会话（brief 指向 ${handoffFile}）。`, "info");
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						notify(ctx, `${guard.manualHandoffReminder(handoffFile)}\n（自动调用 /${command} 失败：${detail}）`, "warning");
					}
				} else {
					notify(ctx, guard.manualHandoffReminder(handoffFile), "warning");
				}
			}
			return;
		}

		if (a.short && state.continueCount < config.maxAutoContinue) {
			state.continueCount += 1;
			try {
				injectUserMessage(pi, guard.continueInstruction(a, config));
				notify(
					ctx,
					`pi-astra-guard：会话未达最低计入线（${a.shortReasons.join(",")}），已注入第 ${state.continueCount}/${config.maxAutoContinue} 次续做指令。`,
					"info",
				);
			} catch (error) {
				notify(
					ctx,
					`pi-astra-guard：注入短会话续做失败：${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		} else if (a.short && !state.shortWarned) {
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
		if (a.counts.toolCalls > config.maxToolCalls || a.counts.assistantTurns > config.maxAssistantTurns) {
			return {
				block: true,
				reason:
					"pi-astra-guard：已达单会话 100 次调用上限保护线；不要再调用工具，请立即把 HANDOFF.md 写好并交接。",
			};
		}
	});

	pi.on("tool_result", async (event: any, ctx) => {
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
			const { a } = assess(ctx, config);
			if (!a.active) {
				notify(ctx, "pi-astra-guard：当前会话不在受控模型范围内（gpt-6.3-astra / gpt-6.2-sol）；无保护动作。", "info");
				return;
			}
			const c = a.counts;
			const lines = [
				`pi-astra-guard 状态（受控模型：${config.models.join(", ")}）`,
				`计数：用户 ${c.userTurns}/${config.minUserTurns} 轮 · 助手 ${c.assistantTurns}（有效 ${c.validAssistantTurns}/${config.minAssistantTurns}） · 工具调用 ${c.toolCalls}/${config.maxToolCalls}`,
				`交接阈值：助手 ${config.handoffAssistantTurns} 轮 / 工具 ${config.handoffToolCalls} 次 / 上下文 ${config.handoffContextTokens} tokens`,
				`当前判定：${a.needsHandoff ? `需交接（${a.handoffReasons.join(",")}）` : a.short ? `短会话（${a.shortReasons.join(",")}）` : "正常"}；续做已注入 ${state.continueCount}/${config.maxAutoContinue}；自动交接 ${config.autoHandoff ? "开" : "关"}`,
			];
			notify(ctx, lines.join("\n"), "info");
		},
	});
}
