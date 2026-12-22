/** `session_handoff` 工具注册面（schema / 文案 / execute）。 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { THINKING_LEVELS } from "../../src/target-config.ts";
import type { HandoffRuntime } from "./runtime.ts";

export function registerHandoffTool(pi: ExtensionAPI, runtime: HandoffRuntime): void {
	pi.registerTool({
		name: "session_handoff",
		label: "Session Handoff",
		description:
			"Hand the work to a brand-new session: pass a self-contained brief (or the batch facts done/todo/human), " +
			"this run ends and a /new-equivalent session starts from it, so work continues without a human. The brief is " +
			"persisted in full; by default the new session's first message is a pointer to that file (read it first, then plan), " +
			"not the text itself. Use when the context is nearly full, the remaining work is scattered " +
			"enough to want a clean context (e.g. to fan out subagents), or a batch is finished and the next batch should " +
			"continue now in a fresh session. Do not just end the turn idle with non-human work left. " +
			"Irreversible: the current session is not resumed automatically.",
		parameters: Type.Object({
			brief: Type.Optional(
				Type.String({
					description:
						"Self-contained brief for the new session: background and decisions already made, absolute file/dir " +
						"paths, the to-do list, and how each item is verified. The new session does not see this conversation. " +
						"Wins over done/todo/human when both are given.",
				}),
			),
			goal: Type.Optional(Type.String({ description: "One-line goal, stored in the brief header and shown as the kickoff title." })),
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
						"验收标准（可执行命令 + 期望结果，或可核实的文件/任务板指针）；写进 brief 的验收章节，并与 taskboard 快照/未收尾项一起自动附带。",
				}),
			),
			// ticket 04：两个**可选、相互独立**的显式覆盖参数（spec §5.1 文法）。设一维 ⇒ 该维
			// `explicit`、另一维仍继承本会话（未设 = 继承，无 `none`/`default` 哨兵）。语法校验
			// 在纯层 `src/target-config.ts` 的目标门；字节精确，不归一化不小写化。
			model: Type.Optional(
				Type.String({
					description:
						"Optional explicit model override for the replacement session: `provider/id` (split on the FIRST \"/\"; the id itself may contain \"/\"). " +
						"A bare id is accepted only when unique in this session's model registry. Byte-exact: no normalization, no lower-casing. " +
						"Omit to inherit the model this session is currently running.",
				}),
			),
			thinking: Type.Optional(
				// 词表从纯层 `THINKING_LEVELS` 派生（唯一出处，spec §5/§9）—— 不得再重拼一份。
				Type.Enum(THINKING_LEVELS, {
					description:
						"Optional explicit thinking-level override for the replacement session (exact level, no aliases or numbers). Omit to inherit this session's effective thinking level.",
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const brief = String(params.brief ?? "").trim();
			const done = String(params.done ?? "").trim();
			const todo = String(params.todo ?? "").trim();
			const human = String(params.human ?? "").trim();
			const goal = params.goal ? String(params.goal).trim() : undefined;
			const acceptance = params.acceptance ? String(params.acceptance).trim() : undefined;
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

			// 门槛、brief 上限、能力、去抖、同会话窗与「本轮已交过」都是 `src/provider.ts` 的判据（两条通道共用一份）。
			// tool 路径额外带 `usedThisRun`：同一轮不许交两次（否则刚置位的 pending 会被自己冲掉）。
			// brief 优先；只有 done/todo/human 时走 kind:"renew"（brief 由本包按三段事实合成）；全空 ⇒ provider 报 no-brief。
			const kind = brief ? "tool" : done || todo || human ? "renew" : "tool";
			// §4 捕获（submit 时，绝不到派发再读）：model 取 ctx.model 的 {provider, id}（字节精确，含
			// virtual/scoped，不归一化不小写化）；thinking 取 pi.getThinkingLevel()（生效电平）。任一维缺 ⇒
			// provider 报 config-unavailable（拒收），绝不退化成 Pi 配置的默认值。ticket 04 的显式覆盖
			// 只替换该维（model/thinking 参数；语法/注册表/auth 校验在 provider 的目标门）；callerCtx
			// 的 spread 同时带上 ctx.modelRegistry / ctx.scopedModels —— 目标门的注册表事实由此组装。
			const modelRef = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
			const callerCtx = { ...ctx, model: modelRef, thinkingLevel: pi.getThinkingLevel() };
			// 空串视作未设（省略 = 继承）；非空原样交给目标门（不 trim：引用串字节精确）。
			const explicitModel = params.model ? String(params.model) : undefined;
			const explicitThinking = params.thinking ? String(params.thinking) : undefined;
			const result = await runtime.provider.submit(callerCtx, {
				kind,
				brief,
				goal,
				done,
				todo,
				human,
				acceptance,
				usedThisRun: runtime.usedThisRun,
				via: "tool",
				model: explicitModel,
				thinking: explicitThinking,
			});
			if (!result.ok) {
				const archived = result.briefFile ? `\nThe brief was archived at ${result.briefFile} (recoverable by hand).` : "";
				// 「结构性不可用」只有入口知道该给什么收口路径（api 层不认识 pi-auto，也不该假设它装着）
				const hint =
					result.reason === "not-tui" || result.reason === "child-process"
						? "\nWrite the brief into the project (e.g. `<project>/.pi/handoff-<date>.md`) and stop with `auto_switch({action:\"off\"})`; " +
							"pick it up in a TUI session. hub-managed rpc sessions get the handoff channel from the hub provider " +
							"(GET/POST /v1/handoff) when it is reachable; only when neither TUI nor the hub provider is available is this left for pickup."
						: "";
				const noBrief =
					result.reason === "no-brief"
						? "\nPass a self-contained `brief`, or the batch facts as `done` (optional `todo`/`human`) so the brief is composed for you."
						: "";
				return fail(`${result.message}${noBrief}${archived}${hint}`);
			}
			runtime.usedThisRun = true;
			return {
				content: [
					{
						type: "text" as const,
						text: `Brief recorded${result.briefFile ? ` (${result.briefFile})` : ""}. The new session starts as soon as this run ends.`,
					},
				],
				details: { briefFile: result.briefFile, goal, composedFromBatchFacts: kind === "renew" },
				terminate: true,
			};
		},
	});
}
