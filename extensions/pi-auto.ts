/**
 * pi-auto —— 无人值守会话的**会话内侧**（唯一自动化插件）。
 *
 * 只做一件事：会话还有活时，在 `agent_before_settle` 排一个 **idle watchdog**，到点（默认 5m、当天有界）
 * 经 **pi-mailbox 文件信箱**轻推一次（注入由 pi-mailbox 插件完成，本插件不自己发消息）。**不做 loop**：
 * settle 不 `continue`（不再「消息刚结束就唤醒」）。上游/工具错误结束这一轮时走 mailbox 轻推（默认最多 3 次）；
 * `aborted`（人按 Esc / 宿主主动 abort）**不推**（`PI_AUTO_NUDGE_ON_ABORT=1` 才恢复旧行为）。
 *
 * 边界：
 *   - 不 import 服务端 bash/CLI；只读写 `state/auto/` 下的文件。
 *   - 不实现夜间收尾、不决定收工：收工信号只有 agent 自己 `auto_switch off`（或 `pi-auto done` 写 retired）；
 *     夜间收盘只是 daemon 发的一条提醒（`pi_night_remind`），不落盘、不关会话。
 *   - 不实现上下文阈值读取（用宿主 `ctx.getContextUsage()`）、不实现投递通道（pi-mailbox）。
 *   - 子代理/async runner 进程直接不参与。
 *
 * 状态（`<agentDir>/state/auto/`，`PI_AUTO_AGENT_STATE` 可覆盖；`PI_AUTO_STATE_DIR` 只管 CLI 运行态/日志，与本层无关）：
 *   session-<pid>.json  { pid,cwd,slug,sessionId,boot,keepAlive,rounds,outcome,phase,updatedAt,... }
 *   retired/<slug>.json { date,reason,scope,sessionId,pid,boot,promptHash }
 *                       本会话已收工 + 哪个工单收的（指纹变了 ⇒ 服务可重新拉起）
 *   audit.log           一行一条 JSON
 */

//
// 2026-12-05 审计：文件契约与纯函数已拆到 ../src/state.ts（2720 行 → 状态层 + 钩子层），
// 本文件只剩「什么时候做什么」：钩子、工具、命令、状态机。`export *` 让测试与外部
// 继续从本入口 import 那些纯函数，不会因为拆分出现第二套入口。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	audit,
	bgRoot,
	checkTodayWrite,
	describeSchedule,
	enqueueMailbox,
	formatLocal,
	HANDOFF_COOLDOWN_MS,
	HANDOFF_REARM_DROP,
	handoffCoolingDown,
	handoffMode,
	handoffNudgeText,
	handoffStage,
	handoffThreshold,
	inChildProcess,
	localDate,
	localIso,
	MAX_TIMER_MS,
	mechanicalBrief,
	newScheduleId,
	nudgeOnAbort,
	parseAfter,
	parseWhen,
	planFile,
	pruneDeadTimerFiles,
	readJobs,
	readPlan,
	readState,
	readTimers,
	renewBrief,
	renewCap,
	renewMinGap,
	resolveDir,
	retire,
	retiredToday,
	scheduleSlackMin,
	shellQuote,
	statePath,
	supersedePendingTimers,
	todayHash,
	unretire,
	updatePlan,
	writeJobs,
	writeTimers,
} from "../src/state.ts";
import type {
	BgJob,
	PlanFile,
	Schedule,
	ScheduleMode,
	TimerEntry,
	WhenResult,
} from "../src/state.ts";
import { createRuntime } from "../src/session/runtime.ts";
export * from "../src/state.ts";

export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;
	/** 今日补充的跨项目二次确认的窗口：用同样参数再调一次才生效。 */
	const TODAY_CONFIRM_TTL_MS = 10 * 60_000;
	// 一次会话进程一份的闭包（状态 + 需要它的动作），工具/钩子只通过它读写。
	const rt = createRuntime(pi);

	// ---------------------------------------------------------------- 开关
	pi.registerTool({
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

	// ---------------------------------------------------------------- 预约入口
	pi.registerTool({
		name: "auto_schedule",
		label: "预约无人值守自动化",
		description:
			"给 pi-auto 预约到点自动开工的会话（直接写 plan.json，不用手改 JSON）。" +
			"action=add + mode=once ⇒ 只触发一次，触发后这条 prompt 从 plan.json 删除（消费即清理）；" +
			"mode=recurring ⇒ 每天到点触发，prompt 长期保留（不改就不变）。" +
			"when 认『明天 07:40』『2026-12-06 07:40』『07:40』『+90m』『每天 07:40』；" +
			"action=list 查看，action=cancel 取消（id 或 all），action=off/on 暂停/恢复。",
		promptSnippet:
			"预约到点自动化（pi-auto）：auto_schedule({action:\"add\", mode:\"once\"|\"recurring\", when, prompt, dir?})",
		promptGuidelines: [
			"要『明早/明晚到点自己开工这单』→ `auto_schedule({action:\"add\", mode:\"once\", when:\"明天 07:40\", prompt:\"这单具体要干什么\"})`；一次性 prompt 触发后自动从 plan.json 删除。",
			"要『每天这个点都干』→ `auto_schedule({action:\"add\", mode:\"recurring\", when:\"每天 07:40\", prompt:\"长期需求\"})`；这条 prompt 不改就不变。",
			"用户说『明天提醒我/明早接着搞』而你能自己到点开干 ⇒ 用本工具预约，而不是让用户写 JSON 或装 timer。",
			"预约不影响当前会话：`auto_switch` 只管本会话续轮；预约交给 pi-auto-daemon 排班。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["add", "list", "cancel", "off", "on"], description: "add | list | cancel | off | on" },
				mode: { type: "string", enum: ["once", "recurring"], description: "once=触发一次后清理；recurring=每天持续（长期 prompt）" },
				when: { type: "string", description: "『明天 07:40』『2026-12-06 07:40』『+90m』；recurring 用『每天 07:40』或『07:40』" },
				prompt: { type: "string", description: "到点交给 agent 的任务文本（once 触发后删除；recurring 长期保留）" },
				dir: { type: "string", description: "项目目录，默认当前会话 cwd" },
				id: { type: "string", description: "cancel/off/on 的目标 id；cancel 也接受 \"all\"" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; mode?: string; when?: string; prompt?: string; dir?: string; id?: string };
			const action = String(p.action ?? "list");
			const file = planFile();
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

			if (action === "list") {
				const plan = readPlan();
				const body = plan.schedules.length ? plan.schedules.map(describeSchedule).join("\n") : "  （没有预约）";
				audit({ kind: "schedule-list", count: plan.schedules.length, cwd: ctx.cwd });
				return {
					content: [{ type: "text" as const, text: `pi-auto 预约（${file}）：\n${body}` }],
					details: { file, schedules: plan.schedules },
				};
			}

			if (action === "add") {
				const prompt = String(p.prompt ?? "").trim();
				if (!prompt) return fail("add 需要 prompt：到点要 agent 干什么");
				const dir = resolveDir(String(p.dir ?? "") || ctx.cwd);
				if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return fail(`目录不存在：${dir}`);
				let when: WhenResult;
				try {
					when = parseWhen(String(p.when ?? ""), new Date(), p.mode as ScheduleMode | undefined);
				} catch (error) {
					return fail(`认不出 when：${(error as Error).message}`);
				}
				const now = new Date();
				const entry: Schedule = {
					id: newScheduleId(now),
					dir,
					mode: when.mode,
					prompt,
					at: localIso(when.at),
					atEpoch: Math.floor(when.at.getTime() / 1000),
					time: when.time ?? null,
					enabled: true,
					createdAt: localIso(now),
					firedAt: null,
					lastFiredDay: null,
					createdBy: "agent",
				};
				try {
					updatePlan((plan) => {
						plan.schedules = plan.schedules.filter((s) => s.id !== entry.id);
						plan.schedules.push(entry);
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				const late = when.at.getTime() <= now.getTime() ? `（时点已过，下一 tick 会触发；迟到超过 ${scheduleSlackMin()} 分钟就只记「错过」不跑）` : "";
				audit({ kind: "schedule-add", id: entry.id, mode: entry.mode, dir, at: entry.at, cwd: ctx.cwd });
				return {
					content: [
						{
							type: "text" as const,
							text:
								`已预约 ${entry.id}\n` +
								`  模式：${entry.mode === "recurring" ? `每天 ${entry.time}（长期 prompt，不改就不变）` : `${entry.at} 触发一次（触发后 prompt 自动清理）`}\n` +
								`  目录：${dir}\n  任务：${prompt}${late}\n` +
								`  plan.json：${file}（daemon 每 60s 扫一次）`,
						},
					],
					details: { schedule: entry, file },
				};
			}

			if (action === "cancel") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail('cancel 需要 id（用 list 查），或 id="all" 清空全部预约');
				let removed = 0;
				try {
					updatePlan((plan) => {
						const before = plan.schedules.length;
						plan.schedules = id === "all" ? [] : plan.schedules.filter((s) => s.id !== id);
						removed = before - plan.schedules.length;
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				audit({ kind: "schedule-cancel", id, removed, cwd: ctx.cwd });
				if (!removed) return fail(`没有这条预约：${id}（用 action=list 看现存 id）`);
				return { content: [{ type: "text" as const, text: `已取消 ${removed} 条预约（${id}）` }], details: { id, removed } };
			}

			if (action === "on" || action === "off") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail(`${action} 需要 id`);
				let found = false;
				const want = action === "on";
				try {
					updatePlan((plan) => {
						plan.schedules = plan.schedules.map((s) => {
							if (s.id !== id) return s;
							found = true;
							if (!want) return { ...s, enabled: false };
							// 重新打开：清掉「错过」，并把已过去的一次性条目重新起算（否则一开就又错过）
							const armed =
								(s.mode ?? "once") === "once" && (s.atEpoch ?? 0) * 1000 <= Date.now()
									? { at: localIso(new Date()), atEpoch: Math.floor(Date.now() / 1000), firedAt: null, lastFiredDay: null }
									: {};
							return { ...s, ...armed, enabled: true, missedAt: null };
						});
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				if (!found) return fail(`没有这条预约：${id}`);
				audit({ kind: `schedule-${action}`, id, cwd: ctx.cwd });
				return { content: [{ type: "text" as const, text: `预约 ${id}：enabled=${want}` }], details: { id, enabled: want } };
			}

			return fail(`未知 action：${action}（add | list | cancel | off | on）`);
		},
	});

	// ---------------------------------------------------------------- 今日补充入口
	pi.registerTool({
		name: "auto_today",
		label: "今日补充（pi-auto）",
		description:
			"写 pi-auto 的今日补充（plan.json 的 today.prompt，当天会随首条消息/邮箱投给会话，跨天自动清空）。" +
			"作用域默认 = 当前会话 cwd（天然隔离）：只影响本项目的会话。" +
			"要写别的项目或广播（all:true）会被拦一次——必须用同样参数再调一次才生效；" +
			"覆盖别人已占用的今日补充也要二次确认。action=show 看当前补充与作用域，action=clear 清空。" +
			"需要每个项目都有自己的一份时用 auto_schedule（schedules 是 per-dir，没有这个限制）。",
		promptSnippet: "今日补充（pi-auto）：auto_today({action:\"set\", text:\"…\"}) 默认只给本项目",
		promptGuidelines: [
			"本项目的当日补充 → `auto_today({action:\"set\", text})`，不用给 dir（默认本会话 cwd）。",
			"跨项目广播/写别的仓会被拦一次并警告：确认确实要这样，再用同样参数调第二次（否则不会生效）。",
			"要多个项目各自的到点任务 → `auto_schedule`（每条带 dir），不要用广播的今日补充代替。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["set", "show", "clear"], description: "set | show | clear" },
				text: { type: "string", description: "今日补充正文（action=set 必填）" },
				dir: { type: "string", description: "作用域目录（默认本会话 cwd）" },
				all: { type: "boolean", description: "广播给所有 enabled 项目（需二次确认）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; text?: string; dir?: string; all?: boolean };
			const action = String(p.action ?? "show");
			const file = planFile();
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
			const today = localDate(new Date());

			if (action === "show") {
				const plan = readPlan();
				const t = plan.today;
				const fresh = t.date === today && (t.prompt ?? "") !== "";
				return {
					content: [
						{
							type: "text" as const,
							text: fresh
								? `今日补充（${t.date}）：作用域=${t.dir ? t.dir : "广播：所有 enabled 项目"}\n已投递：${(t.deliveredTo ?? []).join(", ") || "还没有"}\n正文：${t.prompt}`
								: `今天（${today}）还没有今日补充。plan.json：${file}`,
						},
					],
					details: { file, today: t },
				};
			}

			// 作用域：all ⇒ 广播（""）；显式 dir ⇒ 那个目录；默认 = 本会话 cwd
			const scope = p.all ? "" : resolveDir(String(p.dir ?? "") || ctx.cwd);

			if (action === "clear") {
				const plan = readPlan();
				const check = checkTodayWrite(plan, scope, ctx.cwd, "", today);
				if (check.needsConfirm) {
					const key = `clear\u0000${scope}`;
					const until = rt.pendingToday.get(key) ?? 0;
					if (until < Date.now()) {
						rt.pendingToday.set(key, Date.now() + TODAY_CONFIRM_TTL_MS);
						audit({ kind: "today-guard", action: "clear", reason: check.reason, scope, cwd: ctx.cwd });
						return fail(
							`已拦截清空：${check.reason}。\n确认要清空就用同样参数再调一次（10 分钟内有效）。`,
						);
					}
					rt.pendingToday.delete(key);
				}
				try {
					updatePlan((draft) => {
						draft.today = { date: "", dir: "", prompt: "", hash: "", deliveredTo: [] };
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				audit({ kind: "today-clear", scope, cwd: ctx.cwd });
				return { content: [{ type: "text" as const, text: "今日补充已清空（今天不会再投递）" }], details: { file } };
			}

			if (action !== "set") return fail(`未知 action：${action}（set | show | clear）`);
			const text = String(p.text ?? "").trim();
			if (!text) return fail("set 需要 text：今天的补充正文");

			const plan = readPlan();
			const check = checkTodayWrite(plan, scope, ctx.cwd, text, today);
			if (check.needsConfirm) {
				const key = `${scope}\u0000${text}`;
				const until = rt.pendingToday.get(key) ?? 0;
				if (until < Date.now()) {
					rt.pendingToday.set(key, Date.now() + TODAY_CONFIRM_TTL_MS);
					audit({ kind: "today-guard", action: "set", reason: check.reason, scope, cwd: ctx.cwd });
					return fail(
						`已拦截写入：${check.reason}。\n` +
							`本会话 cwd=${ctx.cwd}，默认只能写本项目的今日补充。\n` +
							`确实要这样，就用**完全相同的参数**再调一次 auto_today（10 分钟内有效，第二次直接生效）。`,
					);
				}
				rt.pendingToday.delete(key);
			}

			const hash = todayHash(text, scope);
			let planAfter: PlanFile;
			try {
				planAfter = updatePlan((draft) => {
					draft.today = { date: today, dir: scope, prompt: text, hash, deliveredTo: [] };
				});
			} catch (error) {
				return fail(`写 plan.json 失败：${String(error)}`);
			}
			// 与 CLI 同义：新的补充 = 重新授权，清掉作用域内 enabled 项目当天的 retired
			for (const proj of planAfter.projects) {
				const dir = proj.dir ? resolveDir(proj.dir) : "";
				if (!dir || !proj.enabled) continue;
				if (proj.until && proj.until < today) continue;
				if (scope === "" || dir === scope) unretire(dir);
			}
			audit({ kind: "today-set", scope, len: text.length, confirmed: Boolean(check.needsConfirm), cwd: ctx.cwd });
			return {
				content: [
					{
						type: "text" as const,
						text:
							`今日补充已设置（${today}，明天自动清空）\n` +
							`  作用域：${scope ? scope : "广播：所有 enabled 项目"}\n` +
							`  hash：${hash}\n  正文：${text.length > 200 ? `${text.slice(0, 200)}…` : text}\n` +
							`  plan.json：${file}（daemon 下一 tick 投给作用域内的会话）`,
					},
				],
				details: { file, today: planAfter.today },
			};
		},
	});

	// ---------------------------------------------------------------- 计时器入口
	pi.registerTool({
		name: "auto_timer",
		label: "会话内计时器",
		description:
			"给自己排一个到点唤醒（不阻塞、不烧 token）：调完就结束这一轮，到点 pi-mailbox 把会话叫起来。" +
			"等几分钟到几小时都用它，代替 `bash sleep 600`（那个会把整轮堵死、被 abort 就白等）。" +
			"只吃相对时长（25m/90s/2h/150min）；跨进程/明天到点开工用 auto_schedule。" +
			"action=set（需 after）| list | cancel（id 或 all）。用户侧等价入口：TUI `/timer 25m 备注`、CLI `pi-auto timer set 25m [-C 目录]`。",
		promptSnippet: "会话内计时器（pi-auto）：auto_timer({after:\"25m\", note:\"继续看批\"})，然后直接结束这一轮",
		promptGuidelines: [
			"等批次/CI/外部作业几分钟以上 ⇒ `auto_timer({after:\"25m\", note:\"要接着看什么\"})` 然后本轮结束，**不要** `bash sleep 1500`。",
			"到点被叫起来后：先看读数再决定继续等还是收口；要再等就再排一次。",
			"等的是「命令真的结束」⇒ 用 `auto_bg`（按完成叫醒），不要拿固定时长去赌。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["set", "list", "cancel"], description: "set | list | cancel" },
				after: { type: "string", description: "多久之后：25m / 90s / 2h / 150min（最长 7 天）" },
				note: { type: "string", description: "到点时给自己看的一句话：该干什么/该看什么" },
				id: { type: "string", description: "cancel 的目标 id（或 all）" },
				stack: { type: "boolean", description: "允许与本 cwd 已有计时器并存（默认 false = 新点替换旧点）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; after?: string; note?: string; id?: string; stack?: boolean };
			const action = String(p.action ?? "list");
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
			const describe = (t: TimerEntry) =>
				`  ${t.id}  ${formatLocal(new Date(t.dueAt))}${t.dueAt <= Date.now() ? "（已到点，下一轮会叫）" : ""}\n      ${t.note.replace(/\s+/g, " ").slice(0, 160)}`;

			if (action === "list") {
				const list = readTimers();
				return {
					content: [
						{
							type: "text" as const,
							text: list.length
								? `本会话计时器（${list.length} 个）：\n${list.map(describe).join("\n")}`
								: "本会话没有计时器（auto_timer({action:\"set\", after:\"25m\"}) 排一个）",
						},
					],
					details: { timers: list },
				};
			}

			if (action === "cancel") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail('cancel 需要 id（用 action="list" 查），或 id="all"');
				const before = readTimers();
				const after = id === "all" ? [] : before.filter((t) => t.id !== id);
				for (const t of before) {
					if (id === "all" || t.id === id) {
						const h = rt.timerHandles.get(t.id);
						if (h) clearTimeout(h);
						rt.timerHandles.delete(t.id);
					}
				}
				writeTimers(after);
				rt.paintStatus(ctx);
				audit({ kind: "timer-cancel", id, removed: before.length - after.length, cwd: ctx.cwd });
				if (before.length === after.length) return fail(`没有这个计时器：${id}`);
				return { content: [{ type: "text" as const, text: `已取消 ${before.length - after.length} 个计时器（${id}）` }], details: { id } };
			}

			if (action !== "set") return fail(`未知 action：${action}（set | list | cancel）`);
			const raw = String(p.after ?? p.note ?? "").trim();
			if (!String(p.after ?? "").trim()) return fail('set 需要 after：多久之后叫醒（例：25m / 90s / 2h）');
			let due: Date;
			try {
				due = parseAfter(raw);
			} catch (error) {
				return fail(String((error as Error).message ?? error));
			}
			if (due.getTime() - Date.now() > MAX_TIMER_MS) {
				return fail(`计时器最长 ${MAX_TIMER_MS / 86_400_000} 天；跨天开工请用 auto_schedule（mode:\"once\", when:\"明天 07:40\"）`);
			}
			const entry: TimerEntry = {
				id: `tm-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
				dueAt: due.getTime(),
				note: String(p.note ?? "接着推进手头这单").trim() || "接着推进手头这单",
				createdAt: new Date().toISOString(),
				source: "agent",
				cwd: ctx.cwd,
			};
			const pending = readTimers();
			const sup = p.stack ? { list: [...pending, entry], replaced: [] as TimerEntry[] } : supersedePendingTimers(pending, entry);
			for (const t of sup.replaced) {
				const h = rt.timerHandles.get(t.id);
				if (h) clearTimeout(h);
				rt.timerHandles.delete(t.id);
			}
			writeTimers(sup.list);
			rt.armTimer(entry);
			if (sup.replaced.length) {
				audit({ kind: "timer-superseded", by: entry.id, ids: sup.replaced.map((t) => t.id), cwd: ctx.cwd });
			}
			audit({ kind: "timer-set", id: entry.id, dueAt: formatLocal(due), note: entry.note.slice(0, 120), source: "agent", cwd: ctx.cwd });
			return {
				content: [
					{
						type: "text" as const,
						text:
							`计时器已排：${entry.id} → ${formatLocal(due)}（约 ${Math.round((due.getTime() - Date.now()) / 60_000)} 分钟）\n` +
							(sup.replaced.length
								? `  已替换本 cwd 之前排的 ${sup.replaced.length} 个计时器（${sup.replaced.map((t) => formatLocal(new Date(t.dueAt))).join("、")}）——同一单只留一次唤醒，要并存用 stack:true。\n`
								: "") +
							`  到点会以 pi-mailbox 消息叫醒：${entry.note}\n` +
							"  现在可以直接结束这一轮（不要再 `bash sleep`）；开关仍开就 auto_switch 不管它。到点后 20 分钟内没被投递就当过期扣下。",
					},
				],
				details: { timer: entry, replaced: sup.replaced },
			};
		},
	});

	// ---------------------------------------------------------------- 后台命令入口
	pi.registerTool({
		name: "auto_bg",
		label: "后台命令（完成即唤醒）",
		description:
			"跑一条长命令（跑批/编译/长测试），**命令真的结束**时用 pi-mailbox 叫醒本会话；不等进程数完就结束本轮。" +
			"命令进程与 pi 脱离（pi 退出不影响它），输出写 $PI_CODING_AGENT_DIR/state/auto/bg/<id>/out.log。" +
			"action=run（需 command）| list | tail（需 id）| cancel（id 或 all）。",
		promptSnippet: "后台命令（pi-auto）：auto_bg({command:\"…\"}) 立即返回，命令结束时叫醒本会话",
		promptGuidelines: [
			"等一条长命令（真机批/全量测试/大编译，>5 min）⇒ `auto_bg({command:\"timeout -k 60 9600 bash tools/… \\| tee logs/…\"})`，然后本轮结束，**不要**守着 `sleep`。",
			"命令里必须自带 `timeout -k`（硬规则 14）；被唤醒后先 `auto_bg({action:\"tail\", id})` 看尾巴再决定下一步。",
			"会话被 kill / 进程退出 ⇒ 唤醒丢失（命令照样跑完）；那种场景用 `auto_schedule` 预约到点回收。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["run", "list", "tail", "cancel"], description: "run | list | tail | cancel" },
				command: { type: "string", description: "要跑的命令（bash -c；自带 timeout）" },
				id: { type: "string", description: "tail/cancel 的目标 id（cancel 接受 all）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; command?: string; id?: string };
			const action = String(p.action ?? "list");
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
			const state = (job: BgJob): string => {
				try {
					return `rc=${fs.readFileSync(job.rcFile, "utf8").trim()}`;
				} catch {
					return "running";
				}
			};

			if (action === "list") {
				const jobs = readJobs();
				return {
					content: [
						{
							type: "text" as const,
							text: jobs.length
								? `本会话后台命令（${jobs.length}）：\n${jobs
										.map((j) => `  ${j.id}  ${state(j)}  ${j.startedAt.slice(11, 16)}  ${j.command.slice(0, 100)}\n      日志：${j.log}`)
										.join("\n")}`
								: "本会话没有后台命令",
						},
					],
					details: { jobs },
				};
			}

			if (action === "tail" || action === "cancel") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail(`${action} 需要 id（用 action="list" 查）`);
				const jobs = readJobs();
				const hit = jobs.filter((j) => (id === "all" ? true : j.id === id));
				if (!hit.length) return fail(`没有这个后台命令：${id}`);
				if (action === "tail") {
					const job = hit[0];
					let tail = "";
					try {
						tail = fs.readFileSync(job.log, "utf8").slice(-4000).trim();
					} catch {
						tail = "（日志还没生成）";
					}
					return {
						content: [{ type: "text" as const, text: `${job.id}  ${state(job)}  ${job.command}\n日志：${job.log}\n---\n${tail}` }],
						details: { job },
					};
				}
				for (const job of hit) {
					try {
						process.kill(-job.pid, "SIGTERM");
					} catch {
						/* 已经死了 */
					}
				}
				writeJobs(jobs.filter((j) => !hit.includes(j)));
				rt.paintStatus(ctx);
				audit({ kind: "bg-cancel", id, removed: hit.length, cwd: ctx.cwd });
				return { content: [{ type: "text" as const, text: `已取消 ${hit.length} 条后台命令（${id}）` }], details: { id } };
			}

			if (action !== "run") return fail(`未知 action：${action}（run | list | tail | cancel）`);
			const command = String(p.command ?? "").trim();
			if (!command) return fail('run 需要 command');
			if (!fs.existsSync(ctx.cwd) || !fs.statSync(ctx.cwd).isDirectory()) return fail(`cwd 不存在：${ctx.cwd}`);
			const id = `bg-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
			const dir = path.join(bgRoot(), id);
			let job: BgJob;
			try {
				fs.mkdirSync(dir, { recursive: true });
				const log = path.join(dir, "out.log");
				const rcFile = path.join(dir, "rc");
				const fd = fs.openSync(log, "a");
				// 用子 shell 包住：命令自己 `exit N`/`set -e` 只退子 shell，不会跳过写 rc
				const child = spawn("/bin/bash", ["-c", `( ${command}\n) ; printf '%s' "$?" > ${shellQuote(rcFile)}`], {
					cwd: ctx.cwd,
					detached: true,
					stdio: ["ignore", fd, fd],
					env: process.env,
				});
				child.unref();
				fs.closeSync(fd);
				job = { id, pid: child.pid ?? -1, command, cwd: ctx.cwd, log, rcFile, startedAt: new Date().toISOString() };
			} catch (error) {
				return fail(`起后台命令失败：${String(error)}`);
			}
			writeJobs([...readJobs(), job]);
			rt.refreshBgPoller();
			rt.paintStatus(ctx);
			audit({ kind: "bg-start", id, pid: job.pid, command: command.slice(0, 160), cwd: ctx.cwd });
			return {
				content: [
					{
						type: "text" as const,
						text:
							`后台命令已起：${id}（pid=${job.pid}，cwd=${job.cwd}）\n` +
							`  日志：${job.log}\n` +
							"  结束时会用 pi-mailbox 叫醒本会话（rc + 日志尾）；现在可以结束这一轮。",
					},
				],
				details: { job },
			};
		},
	});

	pi.registerCommand("auto", {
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

	pi.registerCommand("timer", {
		description: "会话内计时器（不做 loop）：/timer 25m 看批进度 | /timer list | /timer cancel <id|all>",
		handler: async (args, ctx) => {
			const raw = String(args ?? "").trim();
			const parts = raw.split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "").toLowerCase();
			if (!raw || sub === "list" || sub === "ls") {
				const list = readTimers();
				ctx.ui?.notify?.(
					list.length
						? `本会话计时器（${list.length} 个）：\n${list.map((t) => `${t.id}  ${formatLocal(new Date(t.dueAt))}  ${t.note}`).join("\n")}`
						: "本会话没有计时器（/timer 25m 备注）",
					"info",
				);
				return;
			}
			if (sub === "cancel" || sub === "rm") {
				const id = parts[1] ?? "all";
				const before = readTimers();
				const after = id === "all" ? [] : before.filter((t) => t.id !== id);
				writeTimers(after);
				rt.reconcileTimers();
				audit({ kind: "timer-cancel", id, source: "tui", removed: before.length - after.length, cwd: ctx.cwd });
				ctx.ui?.notify?.(`已取消 ${before.length - after.length} 条计时器（${id}）`, "info");
				return;
			}
			let due: Date;
			try {
				due = parseAfter(sub);
			} catch {
				ctx.ui?.notify?.("用法：/timer 25m 备注 | /timer list | /timer cancel <id|all>", "error");
				return;
			}
			if (due.getTime() - Date.now() > MAX_TIMER_MS) {
				ctx.ui?.notify?.("上限 7 天；跟进程走的计时器不适合跨天，跨天开工请用 auto_schedule / pi-auto schedule", "error");
				return;
			}
			rt.touch(ctx);
			const entry: TimerEntry = {
				id: `tm-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
				dueAt: due.getTime(),
				note: parts.slice(1).join(" ") || "（TUI 计时器）",
				createdAt: new Date().toISOString(),
				source: "tui",
			};
			writeTimers([...readTimers(), entry]);
			rt.reconcileTimers();
			audit({ kind: "timer-set", id: entry.id, dueAt: formatLocal(due), note: entry.note.slice(0, 120), source: "tui", cwd: ctx.cwd });
			ctx.ui?.notify?.(`计时器已排：${formatLocal(due)}（${entry.id}）${entry.note}\n到点会经 pi-mailbox 叫醒本会话。`, "info");
		},
	});

	// ---------------------------------------------------------------- 续轮
	pi.on("agent_before_settle", async (event, ctx) => {
		if (rt.inflight) return;
		rt.inflight = true;
		try {
			// 开关以磁盘为准：外部 pi-auto done / 手动改状态要在下一轮生效
			const disk = readState(process.pid);
			const cached = rt.state;
			if (disk && cached && disk.keepAlive !== cached.keepAlive) {
				rt.state = { ...cached, keepAlive: disk.keepAlive, rounds: disk.rounds ?? cached.rounds };
			}
			rt.lastOutcome = event.outcome;
			const now = rt.touch(ctx, { phase: "settle", outcome: event.outcome });
			const pct = rt.contextPercent(ctx);
			const hMode = handoffMode();
			const hAt = handoffThreshold();
			if (pct !== null) {
				rt.touch(ctx, { handoffPercent: pct, contextPercentMax: Math.max(pct, now.contextPercentMax ?? 0) });
			}
			if (!now.keepAlive) {
				// 手开会话：到线只提一句（不注入消息、不触发新一轮），同一条线只提醒一次
				// 已经自己的收工的不再提醒（off 之后 keepAlive=false，别在收工后弹一句「该交接了」）
				if (hMode !== "off" && !retiredToday(now.cwd) && pct !== null && pct >= hAt && (now.handoffStage ?? 0) === 0) {
					rt.touch(ctx, { handoffStage: 1, handoffReminders: 1 });
					try {
						ctx.ui?.notify?.(
							`上下文 ${pct.toFixed(1)}% ≥ ${hAt}%：按规则 23 该准备/执行交接（session_handoff），或把这一轮收口到可交接状态`,
							"info",
						);
					} catch {
						/* print/json 模式没有 UI */
					}
					audit({ kind: "handoff-notify", percent: pct, threshold: hAt, cwd: now.cwd });
				}
				audit({ kind: "skip", reason: "off", cwd: now.cwd, rounds: now.rounds });
				return;
			}
			if (rt.pendingHandoff) {
				// 交棒待发：这一轮结束就会被 /handoff-new 换掉会话，别排 idle 轻推
				rt.clearIdle();
				return;
			}
			if (retiredToday(now.cwd)) {
				rt.setKeepAlive(ctx, false, "retired", "retired file");
				return;
			}
			// 不做 loop：settle 时不再 continue。下面只决定「排不排 idle 轻推 / 发不发交接提醒」。
			if (event.outcome !== "completed") {
				// aborted/error：不改开关，交给 agent_settled 用 mailbox 轻推
				rt.clearIdle();
				return;
			}
			const round = now.rounds + 1;
			const cur = rt.touch(ctx, { rounds: round, phase: "settle" });
			// 交接线：到线用 mailbox 提醒（提醒，不强制续轮）；auto 模式仍按 opt-in 自动派 handoff
			if (hMode !== "off" && pct !== null) {
				if (pct < hAt - HANDOFF_REARM_DROP && (cur.handoffStage ?? 0) > 0) {
					rt.touch(ctx, { handoffStage: 0, handoffReminders: 0 });
					audit({ kind: "handoff-rearm", percent: pct, threshold: hAt, cwd: cur.cwd });
				}
				const stage = handoffStage(pct, hAt, cur.handoffReminders ?? 0);
				const cooldownRaw = String(process.env.PI_AUTO_HANDOFF_COOLDOWN_MS ?? "").trim();
				// 注意：`Number("") === 0`。未设置环境变量时必须回落到默认 10 分钟，不能静默变成「无冷却」
				const cooldownNum = Number(cooldownRaw);
				const cooldown = cooldownRaw === "" || !Number.isFinite(cooldownNum) || cooldownNum < 0 ? HANDOFF_COOLDOWN_MS : cooldownNum;
				if (stage > 0 && handoffCoolingDown(cur.lastHandoffAt, Date.now(), cooldown)) {
					// 刚交接完（同一进程换会话）就别再提醒一次
					audit({ kind: "handoff-cooldown", percent: pct, threshold: hAt, lastHandoffAt: cur.lastHandoffAt, cwd: cur.cwd });
				} else if (stage > 0) {
					const auto = hMode === "auto" && rt.handoffExtensionInstalled();
					rt.touch(ctx, {
						phase: "handoff",
						handoffStage: stage,
						handoffReminders: (cur.handoffReminders ?? 0) + 1,
						handoffPercent: pct,
						lastHandoffAt: new Date().toISOString(),
					});
					rt.clearIdle();
					rt.nudgeAttempts = 0;
					audit({ kind: "handoff-nudge", percent: pct, threshold: hAt, stage, mode: hMode, auto, round, cwd: cur.cwd });
					if (auto) {
						// 直接自动化交接：brief 由插件按仓内事实拼，settle 后派 /handoff-new，不需要模型再跑一轮
						rt.pendingHandoff = {
							kind: "auto",
							text: mechanicalBrief(ctx.cwd, ctx.sessionManager?.getSessionId?.() ?? "unknown", pct, hAt),
						};
						audit({ kind: "handoff-auto-pending", percent: pct, threshold: hAt, stage, briefBytes: Buffer.byteLength(rt.pendingHandoff.text, "utf8") });
						return;
					}
					// handoff 要等这一轮干完才交接：steer 会在下一窗口插进来，等于让 agent 半途扔下手上的活去写 brief。
					enqueueMailbox(handoffNudgeText(pct, hAt, stage), { cwd: cur.cwd, kind: "handoff", deliverAs: "followUp" });
					return;
				}
			}
			// 有排着的计时器/后台命令 ⇒ 它们到点会叫醒，不再叠一次 idle 轻推
			const pendingTimers = readTimers();
			const pendingJobs = readJobs();
			if (pendingTimers.length || pendingJobs.length) {
				rt.clearIdle();
				const nextDue = pendingTimers.length ? Math.min(...pendingTimers.map((t) => t.dueAt)) : 0;
				audit({
					kind: "timer-wait",
					cwd: cur.cwd,
					timers: pendingTimers.length,
					jobs: pendingJobs.length,
					next: nextDue ? formatLocal(new Date(nextDue)) : null,
				});
				return;
			}
			// 没有等待件：不续轮，排一次 idle 轻推（当天有界，到点由 pi-mailbox 叫醒）
			rt.armIdle(rt.touch(ctx, { phase: "idle-wait" }));
			return;
		} finally {
			rt.inflight = false;
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		// 用户在 agent 宣布交棒之后按了 Esc（aborted）⇒ 撤回这次交棒：换会话是重动作，不能拿被中断的意图去执行。
		if (rt.pendingHandoff && event.aborted) {
			audit({ kind: "renew-cancelled", reason: "aborted", kindPrev: rt.pendingHandoff.kind, cwd: ctx.cwd });
			rt.pendingHandoff = undefined;
			return;
		}
		if (rt.pendingHandoff) {
			const { text: brief, kind } = rt.pendingHandoff;
			rt.pendingHandoff = undefined;
			try {
				pi.sendUserMessage(`/handoff-new ${brief}`, { expandPromptTemplates: true });
				audit({
					kind: kind === "renew" ? "renew-handoff" : "handoff-auto",
					cwd: ctx.cwd,
					percent: rt.contextPercent(ctx),
					briefBytes: Buffer.byteLength(brief, "utf8"),
				});
			} catch (error) {
				audit({ kind: kind === "renew" ? "renew-handoff-failed" : "handoff-auto-failed", cwd: ctx.cwd, error: String(error) });
				// 交棒发不出去就不能把目录留在「on 但没人在跑」：退化成正常收工（写 retired，服务今晚不再拉起）
				if (kind === "renew") rt.setKeepAlive(ctx, false, "agent", "交棒失败，退回收工");
			}
			return;
		}
		const now = rt.touch(ctx, { phase: "settled" });
		if (!now.keepAlive) return;
		if (retiredToday(now.cwd)) {
			rt.setKeepAlive(ctx, false, "retired", "retired file");
			return;
		}
		if (rt.lastOutcome === "completed" && !event.aborted) return;
		if (event.aborted && !nudgeOnAbort()) {
			// 人按 Esc / 宿主主动 abort：这是「停」的信号，不是「接着干」。
			// 以前对 aborted 也轻推 ⇒ 用户按 Esc 恰好换来 15s 后一条「继续推进」，越按越推。
			// 现在默认不推，并把错误轻推的计数清零（人就在键盘前，不能算失败退避）。
			rt.nudgeAttempts = 0;
			// aborted 会跳过 agent_before_settle，这里补一下：别让早先排着的 idle watchdog 5 分钟后又把会话推起来。
			rt.clearIdle();
			if (rt.nudgeTimer) {
				// 已经排着的错误轻推也作废：人已经回来接手了。
				clearTimeout(rt.nudgeTimer);
				rt.nudgeTimer = undefined;
				audit({ kind: "nudge-cancelled", reason: "aborted", cwd: now.cwd });
			}
			audit({ kind: "nudge-skip", reason: "aborted", cwd: now.cwd });
			return;
		}
		rt.scheduleNudge(now, event.aborted ? "aborted" : "error");
	});

	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome === "completed") rt.nudgeAttempts = 0;
		rt.touch(ctx, { outcome: event.outcome });
	});

	pi.on("session_start", async (_event, ctx) => {
		const now = rt.touch(ctx, { phase: "start" });
		audit({ kind: "session-start", cwd: now.cwd, boot: now.boot, keepAlive: now.keepAlive, firstInstall: rt.ensureFirstRun().justInstalled });
		// 首装提醒 + 守护进程体检（底栏 svc! 用；提醒只发一次）
		rt.checkDaemonOnce(ctx, now);
		// 恢复磁盘上的计时器（跨 /new、/resume 与崩溃重启）；过期的立即叫一次
		const pruned = pruneDeadTimerFiles();
		if (pruned) audit({ kind: "timer-prune", removed: pruned, cwd: now.cwd });
		// 磁盘是权威：恢复计时器、接管外部请求（`/timer` / `pi-auto timer`）
		rt.reconcileTimers();
		rt.refreshTimerPoller();
		rt.drainTimerRequests();
		// 跨 /new / 交接残留的 idle 句柄一律作废（下一轮 settle 重新排）
		rt.clearIdle();
		rt.refreshBgPoller();
		rt.paintStatus(ctx);
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (rt.idleTimer) {
			clearTimeout(rt.idleTimer);
			rt.idleTimer = undefined;
		}
		if (rt.timerPoller) {
			clearInterval(rt.timerPoller);
			rt.timerPoller = undefined;
		}
		if (rt.nudgeTimer) {
			clearTimeout(rt.nudgeTimer);
			rt.nudgeTimer = undefined;
		}
		for (const h of rt.timerHandles.values()) clearTimeout(h);
		rt.timerHandles.clear();
		if (rt.bgPoller) {
			clearInterval(rt.bgPoller);
			rt.bgPoller = undefined;
		}
		// 进程真退出（quit）才丢计时器；`/reload`、`/new`、交接、resume/fork 都是同一进程换实例，
		// 计时器要留着：新实例的 session_start 从磁盘重新 arm（reload 曾把计时器拆掉）。
		if (event.reason === "quit") writeTimers([]);
		const state = rt.state;
		if (!state) return;
		audit({ kind: "session-end", cwd: state.cwd, rounds: state.rounds, keepAlive: state.keepAlive, reason: event.reason });
		if (!state.keepAlive) {
			if (state.boot) {
				retire(state.cwd, `session_shutdown:${event.reason}`, { sessionId: state.sessionId, pid: state.pid, boot: state.boot });
			}
			try {
				fs.rmSync(statePath(state.pid), { force: true });
			} catch {
				/* ignore */
			}
		}
	});
}
