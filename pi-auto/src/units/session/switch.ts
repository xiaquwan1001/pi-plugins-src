/**
 * `auto_switch` 工具 + `/auto` 命令：本会话的**开关/收工/交棒/状态**。
 *
 * 只通过 runtime 读写会话闭包，不自己持有状态、不发消息（投递只有 runtime.wake）。
 * 口径（2026-12-07 起）：显式 `handoff` 在任何会话都允许（agent 自己判断该交棒；换会话是可见动作，
 * 不靠环境变量标记）。`PI_AUTO_HANDOFF=auto`（到线**自动**派）仍按「`/handoff-new` 存在」判据。
 */
import { audit, statePath } from "../../kit/paths.ts";
import { renewBrief } from "../../policy/handoff-brief.ts";
import type { AutoState } from "../../kit/state.ts";
import type { SessionRuntime } from "./runtime.ts";

function statusLine(now: AutoState, pending: { timers: number; jobs: number; nextDue: number | null }): string {
	const bits = [
		`keepAlive=${now.keepAlive}`,
		`轮次=${now.rounds}`,
		`phase=${now.phase}`,
		`计时器=${pending.timers}`,
		`后台命令=${pending.jobs}`,
	];
	return `${bits.join("，")}，状态文件 ${statePath(now.pid)}`;
}

export function registerSwitch(rt: SessionRuntime): void {
	rt.pi.registerTool({
		name: "auto_switch",
		label: "无人值守会话开关",
		description:
			"pi-auto 的会话开关（不做 loop：不会一轮结束就唤醒）：on = 允许本会话在 idle 超时（默认 5m，当天有界）后被轻推；" +
			"off = 本会话收工（撤掉待响计时器、扣下未投递消息；以后需要这个目录再干活由你/外部启动器重新开）；" +
			"handoff = 本会话按完成语义交棒给新会话（写 brief，由 pi-agent-handoff 的 /handoff-new 换会话）；" +
			"status = 看开关/轮次/计时器/后台命令。",
		promptSnippet: "无人值守会话开关（pi-auto）：要接着干就 on，收工就 off，本会话干完而项目还有活就 handoff",
		promptGuidelines: [
			"还有自己能做的活 → `auto_switch({action:\"on\"})`（无人值守会话默认已开）；不要用轮内 sleep 等，要等就用计时器。",
			"收工或只剩人工/审批/环境门 → `auto_switch({action:\"off\", note:\"原因\"})`：关的是**本会话**。",
			"**本会话这一批干完了、但项目还有不依赖人的待办** → `auto_switch({action:\"handoff\", done:\"…\", todo:\"…\"})`：交棒给新会话；别硬撑同一个会话找活，也别把项目收掉。",
			"等 CI/子代理/分钟级 ⇒ `auto_timer({after:\"25m\"})`；等一条长命令 ⇒ `auto_bg({command:…})`（都是调完就结束本轮，不要 `bash sleep`）；",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["on", "off", "handoff", "status"], description: "on | off | handoff | status" },
				note: { type: "string", description: "写进审计的一句话（收工原因/下一步）" },
				done: { type: "string", description: "handoff 必填：本会话这批做完了什么（1-3 行，新会话的「不要重做」清单）" },
				todo: { type: "string", description: "handoff 建议填：项目剩余的非人工待办（文件+章节指针，或一句具体任务）" },
				human: { type: "string", description: "handoff 可选：卡人的项（新会话不要再试）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; note?: string; done?: string; todo?: string; human?: string };
			const action = String(p.action ?? "status");
			const note = String(p.note ?? "").trim();
			// 工具结果契约要求 details（AgentToolResult）；失败路径没有结构性数据，给空对象而不是省略字段。
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

			// 批次交接：本会话按完成语义收工，但项目还有不依赖人的待办 ⇒ 换新会话接着做。
			if (action === "handoff") {
				const done = String(p.done ?? "").trim();
				if (!done) {
					return fail('handoff 需要 done：本会话这批做完了什么（1-3 行，会成为新会话的「不要重做」清单）。只收工用 action="off"。');
				}
				if (!rt.handoffCommandAvailable()) {
					return fail(
						"pi-auto：没装/没启用 pi-agent-handoff（当前会话里没有 `/handoff-new` 命令）⇒ 交棒发不出去。" +
							'\n  装上后再试；只收工用 action="off"。',
					);
				}
				const todo = String(p.todo ?? "").trim();
				const human = String(p.human ?? "").trim();
				const now = rt.touch(ctx);
				const brief = renewBrief(now.cwd, ctx.sessionManager?.getSessionId?.() ?? "unknown", { done, todo, human });
				// 交棒前清场：计时器/未投递唤醒都是本会话的等待，新会话自己会重排
				const cleared = rt.clearPendingForOff(now.cwd);
				rt.touch(ctx, { phase: "renew" });
				rt.pendingHandoff = { text: brief, kind: "renew" };
				audit({
					kind: "renew-requested",
					cwd: now.cwd,
					todo: todo.slice(0, 200),
					human: human.slice(0, 200),
					briefBytes: Buffer.byteLength(brief, "utf8"),
				});
				return {
					content: [
						{
							type: "text" as const,
							text:
								`pi-auto：本轮结束后交棒给新会话（目录不收、开关保持 on）。\n` +
								`  brief ${Buffer.byteLength(brief, "utf8")} 字节：已完成（不要重做）+ 项目剩余（先核实）+ 卡人项 + 最近提交/工作树。\n` +
								(todo ? `  剩余待办：${todo.slice(0, 120)}\n` : "  ⚠ 没写 todo：新会话会自己按 AGENTS/TODO/PLAN 找，找不到就按收工处理。\n") +
								(cleared.timers || cleared.files
									? `  顺手清场：撤掉 ${cleared.timers} 个计时器、扣下 ${cleared.files} 条未投递消息（新会话会重排）。\n`
									: "") +
								"  现在结束这一轮即可，不要再开新活；交棒由 settle 时的 `/handoff-new` 完成。",
						},
					],
					details: { brief, cleared },
				};
			}

			if (action === "on" || action === "off") {
				rt.lastCleared = null;
				const next = rt.setKeepAlive(ctx, action === "on", "agent", note);
				const cleared = rt.lastCleared as { timers: number; files: number } | null;
				return {
					content: [
						{
							type: "text" as const,
							text:
								`pi-auto：keepAlive=${next.keepAlive}（本轮计数 ${next.rounds}）。` +
								(next.keepAlive
									? "本轮结束不会被立刻唤醒；idle 超时（默认 5m，当天有界）才轻推一次。等东西用 auto_timer/auto_bg，收工记得 off。"
									: "本会话已收工：不再被轻推。" +
										(cleared && (cleared.timers || cleared.files)
											? `\n  顺手清场：撤掉 ${cleared.timers} 个待响计时器、扣下 ${cleared.files} 条未投递消息（收工后不会再被旧指令叫醒）。`
											: "")),
						},
					],
					details: { state: next, cleared },
				};
			}

			const now = rt.touch(ctx);
			return { content: [{ type: "text" as const, text: `pi-auto：${statusLine(now, rt.pending())}` }], details: { state: now } };
		},
	});

	rt.pi.registerCommand("auto", {
		description: "pi-auto 开关：/auto on|off|status（默认 on；PI_AUTO_DEFAULT_ON=0 可改默认）",
		handler: async (args, ctx) => {
			const action = String(args ?? "").trim() || "status";
			if (action === "on" || action === "off") {
				rt.lastCleared = null;
				const next = rt.setKeepAlive(ctx, action === "on", "command");
				const cleared = rt.lastCleared as { timers: number; files: number } | null;
				ctx.ui?.notify?.(
					`pi-auto：keepAlive=${next.keepAlive}` +
						(!next.keepAlive && cleared && (cleared.timers || cleared.files)
							? `（清场：撤 ${cleared.timers} 个计时器 / 扣 ${cleared.files} 条消息）`
							: ""),
					"info",
				);
				return;
			}
			const now = rt.touch(ctx);
			ctx.ui?.notify?.(`pi-auto：${statusLine(now, rt.pending())}`, "info");
		},
	});
}
