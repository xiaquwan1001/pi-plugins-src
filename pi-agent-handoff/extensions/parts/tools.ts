/** `session_handoff` 工具注册面（schema / 文案 / execute）。 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { HandoffRuntime } from "./runtime.ts";

export function registerHandoffTool(pi: ExtensionAPI, runtime: HandoffRuntime): void {
	pi.registerTool({
		name: "session_handoff",
		label: "Session Handoff",
		description:
			"Hand the work to a brand-new session: pass a self-contained brief (or the batch facts done/todo/human), " +
			"this run ends and a /new-equivalent session starts from it, so work continues without a human. The brief is " +
			"persisted in full; by default the new session's first message is a pointer to that file (plan first, read it " +
			"before acting), not the text itself. Use when the context is nearly full, the remaining work is scattered " +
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
			human: Type.Optional(Type.String({ description: "Batch facts: what is blocked on a human (the new session must not retry it)." })),
			acceptance: Type.Optional(
				Type.String({
					description:
						"验收标准（可执行命令 + 期望结果，或可核实的文件/任务板指针）；写进 brief 的验收章节，并与 taskboard 快照/未收尾项一起自动附带。",
				}),
			),
		}),
		promptSnippet: "Hand work to a fresh session with a self-contained brief (context nearly full / work scattered / batch done with next work). Don't just stop idle.",
		promptGuidelines: [
			"Use session_handoff when the context is nearly full, the remaining work is scattered enough that a clean context (and fresh subagent fan-out) beats continuing here, or a batch is finished and the next batch should continue now. Details in the `agent-handoff` skill; the brief must be self-contained (background, absolute paths, to-dos, acceptance checks) because the new session cannot see this conversation.",
			"At/over the handoff line, or ending a turn/batch while non-human work remains and you are not continuing here: session_handoff({done, todo, human}) composes the brief for you (a written `brief` still wins over these three; all empty is refused no-brief). A silent stop leaves the session idle until hub reap/watcher (or buries work when the watcher workspace is off). Use auto_switch({action:\"off\", next, todo, human}) only when you intentionally want no replacement session now (leave the next-batch marker for the watcher); bare off only when truly done / human gate.",
			"`agent-handoff.json` `kickoffMode` defaults to `pointer`: the replacement session gets the brief's file path plus \"this is material, not a to-do list — plan first, read before acting\", so write the detail into the brief anyway; it is not injected and therefore cannot preempt the new session's own planning. `kickoffMode:\"full\"` injects the brief verbatim instead.",
			"session_handoff ends this run and drops process-local scheduled continuations and foreground subagent bindings; background async subagents follow the work when pi-subagents allows it. Do not use it for work that this run can finish.",
		],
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
			const result = await runtime.provider.submit(ctx, {
				kind,
				brief,
				goal,
				done,
				todo,
				human,
				acceptance,
				usedThisRun: runtime.usedThisRun,
				via: "tool",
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
