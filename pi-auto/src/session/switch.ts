/**
 * `auto_switch` 工具 + `/auto` 命令：本会话的**开关/收工/交棒/状态**。
 *
 * 语义拆分 step 3 从 `extensions/pi-auto.ts` 原样搬出：只通过传进来的 `runtime` 读写会话闭包，
 * 不自己持有状态、不发消息（投递通道只有 pi-mailbox 文件信箱）。
 */
import {
	audit,
	describeSchedule,
	localDate,
	readPlan,
	renewBrief,
	renewCap,
	renewMinGap,
	statePath,
} from "../state.ts";
import type { Runtime } from "./runtime.ts";

export function registerSwitch(rt: Runtime): void {
	// ---------------------------------------------------------------- 开关
	rt.pi.registerTool({
		name: "auto_switch",
		label: "无人值守会话开关",
		description:
			"pi-auto 的会话开关（不做 loop：不会一轮结束就唤醒）：on = 允许本会话在 idle 超时（默认 5m，当天有界）后被 pi-mailbox 轻推；" +
			"off = 本会话收工（服务当天不再为这份需求拉起本目录，需求/今日补充/预约变了才重新拉起；同时撤掉待响计时器、扣下未投递消息）；" +
			"handoff = 本会话按完成语义收工、但**项目还有不依赖人的待办** ⇒ 写 brief 交棒给新会话（目录不 retire、开关保持 on）；" +
			"status = 看开关/本轮计数/待排计时器。",
		promptSnippet: "无人值守会话开关（pi-auto）：要接着干就 on，收工就 off，本会话干完而项目还有活就 handoff",
		promptGuidelines: [
			"还有自己能做的活 → `auto_switch({action:\"on\"})`（无人值守会话默认已开）；不要用轮内 sleep 等，要等就用下面的计时器。",
			"收工或只剩人工/审批/环境门 → `auto_switch({action:\"off\", note:\"原因\"})`：这是唯一的收工信号（关的是**本会话**，服务当天不再为同一份需求拉起本目录）；",
			"**本会话这一批干完了、但项目还有不依赖人的待办**（预算内该调的批次到了 / 剩下的全卡人）→ `auto_switch({\"action\":\"handoff\", done:\"本会话完成了什么\", todo:\"剩余待办的指针\"})`：交棒给新会话；别硬撑同一个会话找活，也别 off 掉整个项目。",
			"等 CI/子代理/分钟级 ⇒ `auto_timer({after:\"25m\"})`；等一条长命令 ⇒ `auto_bg({command:…})`（都是调完就结束本轮，不要 `bash sleep`）；",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["on", "off", "handoff", "status"], description: "on | off | handoff | status" },
				note: { type: "string", description: "写进审计/retired 的一句话（收工原因/下一步）" },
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
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

			// 批次交接：本会话按完成语义收工，但项目还有不依赖人的待办 ⇒ 换新会话接着做。
			// 只对无人值守会话做：手开会话换掉的是用户眼前的窗口，得他自己决定（提示用 session_handoff）。
			if (action === "handoff") {
				const done = String(p.done ?? "").trim();
				if (!done) {
					return fail('handoff 需要 done：本会话这批做完了什么（1-3 行，会成为新会话的「不要重做」清单）。只收工用 action="off"。');
				}
				const todo = String(p.todo ?? "").trim();
				const human = String(p.human ?? "").trim();
				const now = rt.touch(ctx);
				const day = localDate(new Date());
				const used = now.renewDate === day ? (now.renewCount ?? 0) : 0;
				const history = now.renewDate === day ? (now.renewDone ?? []) : [];
				const cap = renewCap();
				// 退化成 off 的四种情况：手开会话 / 没装 handoff 扩展 / 关掉了 renew / 今天次数用尽
				const degrade = (why: string) => {
					rt.lastCleared = null;
					const next = rt.setKeepAlive(ctx, false, "agent", `handoff→off：${why}`);
					const cleared = rt.lastCleared as { timers: number; files: number } | null;
					audit({ kind: "renew-degraded", reason: why, cwd: now.cwd, used, cap });
					return {
						content: [
							{
								type: "text" as const,
								text:
									`pi-auto：本会话已收工（keepAlive=false）——${why}，交棒没有发生。` +
									(cleared && (cleared.timers || cleared.files)
										? `\n  顺手清场：撤掉 ${cleared.timers} 个计时器、扣下 ${cleared.files} 条未投递消息。`
										: "") +
									`\n  已完成清单仍记在审计里（renew-degraded：${done.slice(0, 80)}）。`,
							},
						],
						details: { degraded: why, state: next, cleared },
					};
				};
				if (!now.boot) {
					return {
						content: [
							{
								type: "text" as const,
								text:
									"pi-auto：这是手开会话，交棒会换掉你眼前的窗口，交给用户决定 ⇒ 没有自动交接。" +
									'\n  该走 `session_handoff({brief, goal})`；只收工用 action="off"。',
							},
						],
						details: { skipped: "interactive" },
					};
				}
				if (!rt.handoffExtensionInstalled()) return degrade("pi-agent-handoff 未装（settings.json 里没有）");
				if (cap === 0) return degrade("PI_AUTO_RENEW_MAX=0（关掉了自动交棒）");
				if (cap > 0 && used >= cap) return degrade(`今天已经自动交棒 ${used} 次（上限 ${cap}），不再乒乓`);
				const gap = renewMinGap();
				const since = now.lastRenewAt ? Date.now() - Date.parse(now.lastRenewAt) : Number.POSITIVE_INFINITY;
				if (Number.isFinite(since) && since < gap) return degrade(`距上次交棒 ${Math.round(since / 1000)}s < ${Math.round(gap / 1000)}s`);

				const brief = renewBrief(now.cwd, ctx.sessionManager?.getSessionId?.() ?? "unknown", { done, todo, human, history });
				// 交棒前清场：计时器/信箱里都是**本会话**的等待，新会话自己会重排
				const cleared = rt.clearPendingForOff(now.cwd);
				const next = rt.touch(ctx, {
					phase: "renew",
					renewCount: used + 1,
					renewDate: day,
					renewDone: [...history, done].slice(-8),
					lastRenewAt: new Date().toISOString(),
				});
				rt.pendingHandoff = { text: brief, kind: "renew" };
				audit({
					kind: "renew-requested",
					cwd: now.cwd,
					used: used + 1,
					cap,
					todo: todo.slice(0, 200),
					human: human.slice(0, 200),
					briefBytes: Buffer.byteLength(brief, "utf8"),
				});
				return {
					content: [
						{
							type: "text" as const,
							text:
								`pi-auto：本轮结束后交棒（今天第 ${used + 1}${cap > 0 ? `/${cap}` : ""} 次${cap > 0 ? "" : "，不设上限"}）——目录**不 retire**、开关保持 on，新会话接着做。\n` +
								`  brief ${Buffer.byteLength(brief, "utf8")} 字节：已完成（不要重做）+ 项目剩余（先核实）+ 卡人项 + 最近提交/工作树。\n` +
								(todo ? `  剩余待办：${todo.slice(0, 120)}\n` : "  ⚠ 没写 todo：新会话会自己按 AGENTS/TODO/PLAN 找，找不到就按收工处理。\n") +
								(cleared.timers || cleared.files
									? `  顺手清场：撤掉 ${cleared.timers} 个计时器、扣下 ${cleared.files} 条未投递消息（新会话会重排）。\n`
									: "") +
								"  现在结束这一轮即可，不要再开新活；交棒由 settle 时的 `/handoff-new` 完成。",
						},
					],
					details: { state: next, brief, cleared, renew: { used: used + 1, cap } },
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
									: "本会话已收工：不再被轻推。服务今天不再为这份需求拉起本目录（改 projects[].prompt、写今日补充、预约到点或 `pi-auto on` 才会重新拉起）。" +
										(cleared && (cleared.timers || cleared.files)
											? `\n  顺手清场：撤掉 ${cleared.timers} 个待响计时器、扣下 ${cleared.files} 条未投递的 pi-auto 消息（收工后不会再被旧指令叫醒）。`
											: "")),
						},
					],
					details: { state: next, cleared },
				};
			}
			const now = rt.touch(ctx);
			const pending = readPlan().schedules;
			return {
				content: [
					{
						type: "text" as const,
						text:
							`pi-auto：keepAlive=${now.keepAlive}，轮次=${now.rounds}，phase=${now.phase}，boot=${now.boot}，预约=${pending.length} 条，状态文件 ${statePath(now.pid)}` +
							(pending.length ? `\n${pending.map(describeSchedule).join("\n")}` : ""),
					},
				],
				details: { state: now, schedules: pending },
			};
		},
	});

	rt.pi.registerCommand("auto", {
		description: "pi-auto 开关：/auto on|off|status（首装默认 on；PI_AUTO_DEFAULT_ON=0 可改默认）",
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
			const pending = readPlan().schedules.length;
			const svc = rt.firstRun?.cfg.daemonOk === false ? "，守护进程缺位（pi-auto service install）" : "";
			ctx.ui?.notify?.(`pi-auto：keepAlive=${now.keepAlive}，轮次=${now.rounds}，预约=${pending} 条${svc}`, "info");
		},
	});
}
