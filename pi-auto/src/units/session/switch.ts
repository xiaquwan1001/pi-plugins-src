/**
 * `auto_switch` 工具 + `/auto` 命令：本会话的**开关/收工/状态**。
 *
 * 只通过 runtime 读写会话闭包，不自己持有状态、不发消息（投递只有 runtime.wake）。
 * 交棒入口**唯一**：`session_handoff`（pi-agent-handoff 注册）。本工具不再暴露 `action:"handoff"`；
 * 旧调用仍按原逻辑执行，但落一条 `handoff-deprecated-alias` 审计并在文案里指向新入口（下个 minor 删）。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit, nextMarkerPath, statePath } from "pi-auto-core";
import { notifyTag } from "pi-plugin-kit";
import { handoffThreshold, handoffUnavailableText } from "../../policy/handoff-policy.ts";
import type { AutoState } from "pi-auto-core";
import type { BootDoneUnit } from "./boot-done.ts";
import { handoffCapability, handoffSubmit } from "./handoff-bridge.ts";
import { clearNextMarker, clearOwnNextMarker, writeNextMarker } from "./marker.ts";
import type { NextMarkerCheckpoint } from "./marker.ts";
import type { ClearedPending, SessionRuntime } from "./runtime.ts";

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

/**
 * `on` 在**空闲**会话里立刻接上一轮时的文案（这就是 agent 收到的那条消息）。
 * `auto_switch` 工具与 `/auto on` 命令共用这一条路径，否则两条入口的「醒没醒」会不一致。
 */
export const IDLE_RESUME_TEXT = `${notifyTag("auto", "resume")} 开关已开（agent 自唤）：接着上一条线索继续；收工 auto_switch off。`;

/**
 * `on` 的两支语义：
 *   - 会话**空闲** ⇒ 立即 `wake` 一轮（kind=idle，steer）。只置位 keepAlive 的话 agent 以为醒了、其实没人叫
 *     （实测：on 之后 reload 结束，会话停在 start 零事件）；
 *   - 回合**进行中** ⇒ 只置位，由这一轮的 settle 排程（wake 会插进正在跑的这一轮，没必要）。
 * 返回是否真的叫醒了（工具文案必须把这一支说清，否则 agent 判断不出「到底醒没醒」）。
 */
function wakeIdleNow(rt: SessionRuntime, ctx: ExtensionContext): boolean {
	let idle = false;
	try {
		idle = ctx.isIdle?.() === true;
	} catch {
		idle = false;
	}
	if (!idle) return false;
	// 立即唤醒 ⇒ 原来排着的 idle 句柄作废（唤醒后这一轮结束时 settle 会重新排）
	rt.clearIdle();
	const now = rt.touch(ctx, { phase: "idle-wait" });
	rt.wake({ text: IDLE_RESUME_TEXT, cwd: now.cwd, kind: "idle", deliverAs: "steer" });
	audit({ kind: "on-wake-idle", cwd: now.cwd, rounds: now.rounds });
	return true;
}

export function registerSwitch(rt: SessionRuntime, bootDone?: BootDoneUnit): void {
	/**
	 * 开机会话收工播报（`PI_HUB_BOOT=1` 才发；顶层的 `bootDone` 自己判位、自己幂等、永不抛）。
	 * 只挂在 off 上：`on`/`status` 不是「干完了」，settle/session_end 会把 `/reload`、被杀也算成收工。
	 */
	const announceDone = (state: AutoState, note?: string, next?: string): void => {
		if (!bootDone) return;
		void bootDone
			.broadcast({ cwd: state.cwd, sessionId: state.sessionId, startedAt: state.startedAt, note, next })
			.catch(() => undefined);
	};
	rt.pi.registerTool({
		name: "auto_switch",
		label: "无人值守会话开关",
		description:
			"pi-auto 会话开关：on=允许自动唤醒（错误轻推/交接提醒）与 loop 续轮（settle 边界追加一条 custom_message 续轮草稿并 continue:true，不是 nudge/唤醒消息），空闲时立即接上一轮、回合中只置位；" +
			"off=收工（关掉 loop 续轮，撤本会话待响计时器/后台轮询/未投递唤醒，可带 next/todo/human/taskId/checkpoints）；status=读数。",
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["on", "off", "status"], description: "on | off | status" },
				note: { type: "string", description: "写进审计的一句话（收工原因/下一步）" },
				done: {
					type: "string",
					description:
						"已废弃：只给旧的 action:\"handoff\"（deprecated alias）用，本会话这批做完了什么；新交接请 session_handoff({done, todo, human})",
				},
				next: {
					type: "string",
					description:
						"off 可选：收工但留下下一批时填（一句话，非空才会在盘上写接手意图 marker，进程退出后由接手服务认领）；做完了就别填",
				},
				todo: { type: "string", description: "off+next 建议填：项目剩余的非人工待办（文件+章节指针，或一句具体任务）" },
				human: { type: "string", description: "off+next 可选：已实证且物理/权限上必须人做的阻塞项（新会话不要再试）；禁写推测——单次探测失败（如“设备没插/需上电”）不是已实证人工门，不确定的写 todo/next 并标待核实；必须写清证据与需要人做的具体动作" },
				taskId: { type: "string", description: "off+next 可选：关联的 taskboard 任务 id" },
				checkpoints: {
					type: "array",
					description: "off+next 可选：阶段检查点列表（进度/证据/提交）",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							title: { type: "string" },
							status: { type: "string", enum: ["pending", "doing", "done", "failed", "unverified"] },
							evidence: { type: "string" },
							commit: { type: "string" },
							verifiedBy: { type: "string" },
							at: { type: "string" },
						},
						required: ["id", "title", "status"],
						additionalProperties: false,
					},
				},
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as {
				action?: string;
				note?: string;
				done?: string;
				next?: string;
				todo?: string;
				human?: string;
				taskId?: string;
				checkpoints?: NextMarkerCheckpoint[];
			};
			const action = String(p.action ?? "status");
			const note = String(p.note ?? "").trim();
			// 工具结果契约要求 details（AgentToolResult）；失败路径没有结构性数据，给空对象而不是省略字段。
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

			// 批次交接的旧入口（deprecated alias）：语义已迁到 `session_handoff({done,todo,human})`。
			// 拍 1 只从 enum/description/guidelines 摘掉它，执行分支原样保留 + 落一条别名审计，供 14 天零命中后删。
			if (action === "handoff") {
				audit({ kind: "handoff-deprecated-alias", cwd: ctx.cwd, hasTodo: Boolean(String(p.todo ?? "").trim()) });
				const done = String(p.done ?? "").trim();
				if (!done) {
					return fail(
						'action:"handoff" 已废弃：改用 session_handoff({done, todo, human})——done 是本会话这批做完了什么（1-3 行，新会话的「不要重做」清单）。只收工用 auto_switch({action:"off"})。',
					);
				}
				// 能力与原因由交接实现给（`handoff-bridge` → provider）：没装/非 TUI/去抖/同会话窗都如实报。
				// 早先这里只查命令表，于是 rpc 会话里返回「已接受」、settle 时才被拒 ⇒ 白等 15 s + 一次重试。
				const capability = await handoffCapability(ctx);
				if (!capability.available) {
					audit({ kind: "renew-refused", reason: capability.reason ?? "unknown", mode: capability.mode ?? ctx.mode, cwd: ctx.cwd });
					return fail(handoffUnavailableText(capability));
				}
				const todo = String(p.todo ?? "").trim();
				const human = String(p.human ?? "").trim();
				const now = rt.touch(ctx);
				// brief 合成、归档、去抖时钟与 pending 都在实现方；这里只传三段事实。
				const submitted = await handoffSubmit(ctx, { kind: "renew", done, todo, human });
				if (!submitted.ok) {
					// 审计单点：这次拒收已由 handoff-bridge 落 `handoff-refused`，这里不再记第二份。
					return fail(
						`pi-auto：交接实现拒收这次交棒（reason=${submitted.reason ?? "unknown"}）：${submitted.message ?? ""}` +
							(submitted.retryable ? "\n  这条可能是时序（旧会话正忙）：错开 1–2 s 再交一次。" : "") +
							(submitted.briefFile ? `\n  brief 已归档：${submitted.briefFile}` : "") +
							'\n  交棒入口是 session_handoff({done, todo, human})；只收工用 auto_switch({action:"off"})。',
					);
				}
				// 交棒成功 = 接手已经有了：本 cwd 的「下一批」意图已被这份 brief 兑现，marker 必须销掉
				// （否则进程外的接手服务会再建一个会话，同一个 cwd 双开）。
				const markerCleared = clearNextMarker(now.cwd);
				// 交棒前清场：计时器/未投递唤醒都是本会话的等待，新会话自己会重排
				const cleared = rt.clearPendingForOff(now.cwd);
				rt.touch(ctx, { phase: "renew", lastHandoffAt: new Date().toISOString() });
				// 审计单点：这一笔交棒已由 handoff-bridge 落 `handoff-submitted kindWanted:"renew"`，
				// 这里不再记第二份 `renew-requested`（同一操作两条账 ⇒ 事后对不上）。
				return {
					content: [
						{
							type: "text" as const,
							text:
								`pi-auto：本轮结束后交棒给新会话（目录不收、开关保持 on）。\n` +
								'  ⚠ action:"handoff" 已废弃：新交接请用 session_handoff({done, todo, human})（同一件事、brief 由交接实现合成）。\n' +
								`  brief ${submitted.briefBytes ?? "?"} 字节：已完成（不要重做）+ 项目剩余（先核实）+ 卡人项 + 最近提交/工作树。\n` +
								(todo ? `  剩余待办：${todo.slice(0, 120)}\n` : "  ⚠ 没写 todo：新会话会自己按 AGENTS/TODO/PLAN 找，找不到就按收工处理。\n") +
								(cleared.timers || cleared.files
									? `  顺手清场：撤掉 ${cleared.timers} 个计时器、扣下 ${cleared.files} 条未投递消息（新会话会重排）。\n`
									: "") +
								(markerCleared ? "  顺手销掉本目录的「下一批」意图 marker（这次交棒就是它的接手）。\n" : "") +
								"  现在结束这一轮即可，不要再开新活；交棒由交接实现（TUI 换会话 / hub 交接服务）在本轮结束后完成。",
						},
					],
					details: { briefFile: submitted.briefFile, cleared, markerCleared },
				};
			}

			if (action === "on" || action === "off") {
				rt.lastCleared = null;
				const now = rt.setKeepAlive(ctx, action === "on", "agent", note);
				const cleared = rt.lastCleared as ClearedPending | null;
				// off + next：收工但留下下一批（`next` 空白 = 裸 off：不写新 marker，只清本会话之前留下的旧 marker）。
				// 写盘不是为了自己用：本进程退出后只有盘上的意图能被别人认。
				const marker =
					action === "off"
						? writeNextMarker({
								cwd: now.cwd,
								next: String(p.next ?? ""),
								todo: p.todo,
								human: p.human,
								taskId: p.taskId,
								checkpoints: p.checkpoints,
								sessionId: now.sessionId,
								pid: now.pid,
								procStart: now.procStart,
							})
						: null;
				// 裸 off（next 空）：清掉本会话之前留下的同 cwd marker；别人的 marker 不动。
				// 不走 `!marker`：next 非空但写盘失败时不能把旧 marker 当成裸 off 顺手清掉。
				const ownMarkerCleared =
					action === "off" && !String(p.next ?? "").trim() ? clearOwnNextMarker(now.cwd, now.sessionId) : false;
				// off 分支短路（off 绝不唤醒）；on 且空闲才真的叫醒
				const resumed = now.keepAlive && wakeIdleNow(rt, ctx);
				// 收工播报：只有真 off 才发（不 await；网关慢/挂了都不拖住 off）
				if (action === "off") announceDone(now, note, String(p.next ?? ""));
				// 收工读数（2026-12-12 观察后改成纯事实）：只在「裸 off」时附一行实测余量，
				// 让「还有非人工待办就继续做 / 要交棒就 off 带 next」变成看得见的选项，不训人。
				const pct = rt.contextPercent(ctx);
				const threshold = handoffThreshold();
				const earlyExitHint =
					action === "off" && !marker && pct !== null && pct < threshold - 10
						? `\n  上下文实测 ${pct.toFixed(1)}% 已用（交接线 ${threshold}%）：还有非人工待办就继续做；要留给下个会话就 session_handoff 或 off 带 next。`
						: "";
				return {
					content: [
						{
							type: "text" as const,
							text:
								`pi-auto：keepAlive=${now.keepAlive}（本轮计数 ${now.rounds}）。` +
								(now.keepAlive
									? resumed
										? "本会话当时空闲 ⇒ **已经叫醒了**：上面那条「开关已开（agent 自唤）」就是新一轮，接着干；收工记得 off。"
										: "本会话当时在回合中 ⇒ 只置了开关、没有额外唤醒：这一轮 settle 时按等待件排程（idle 轻推已废弃默认关闭）。等东西用 auto_timer/auto_bg，收工记得 off。"
									: "本会话已收工：不再被轻推。" +
										(marker
											? `\n  已留下下一批的接手意图：${nextMarkerPath(marker.cwd)}（进程退出后由接手服务认领；同一 cwd 再 on 或交棒成功会销掉。）`
											: ownMarkerCleared
												? "\n  已销掉本会话之前留下的旧 marker（裸 off）。"
												: "") +
										(cleared && (cleared.timers || cleared.files)
											? `\n  顺手清场：撤掉 ${cleared.timers} 个待响计时器、扣下 ${cleared.files} 条未投递消息（收工后不会再被旧指令叫醒）。`
											: "") +
										(cleared?.jobs
											? `\n  后台命令的唤醒已停（${cleared.jobs} 条）：进程照跑、out.log/rc 照留，on 或下一个会话重新装载。`
											: "") +
										(cleared?.keptShared
											? `\n  保留 ${cleared.keptShared} 条显式共享等待件（/timer 或 shared 计时器/后台命令）：本会话已收工，它们只会在本 pid 的下一个会话里叫醒（要一起撤就 /timer cancel 或 auto_timer cancel）。`
											: "")) +
								earlyExitHint,
						},
					],
					details: { state: now, cleared, resumed, marker, markerCleared: ownMarkerCleared },
				};
			}

			const now = rt.touch(ctx);
			return { content: [{ type: "text" as const, text: `pi-auto：${statusLine(now, rt.pending())}` }], details: { state: now } };
		},
	});

	rt.pi.registerCommand("auto", {
		description: "pi-auto 开关：/auto on|off|status（默认 off；显式 on 或 PI_AUTO_DEFAULT_ON=1 才开）",
		handler: async (args, ctx) => {
			const action = String(args ?? "").trim() || "status";
			if (action === "on" || action === "off") {
				rt.lastCleared = null;
				const next = rt.setKeepAlive(ctx, action === "on", "command");
				const cleared = rt.lastCleared as ClearedPending | null;
				// 与工具分支同口径：裸 off（command 没有 next）清本会话之前留下的同 cwd marker。
				if (action === "off") clearOwnNextMarker(next.cwd, next.sessionId);
				// 与工具分支同一口径（否则 `/auto on` 只是置位、人却以为会话已经在跑下一轮）：
				// off 短路；on 且会话空闲才真的叫醒，回合中只置位。
				const resumed = next.keepAlive && wakeIdleNow(rt, ctx);
				// 与工具分支同一口径：`/auto off` 也是收工，开机会话同样播报一次（无 note/next）
				if (action === "off") announceDone(next);
				ctx.ui?.notify?.(
					`pi-auto：keepAlive=${next.keepAlive}` +
						(next.keepAlive
							? resumed
								? "（会话空闲 ⇒ 已叫醒：上面那条「开关已开（agent 自唤）」就是新一轮）"
								: "（回合进行中 ⇒ 只置位；idle 轻推已废弃默认关闭，等东西用 auto_timer/auto_bg）"
							: cleared && (cleared.timers || cleared.files || cleared.keptShared || cleared.jobs)
								? `（清场：撤 ${cleared.timers} 个计时器 / 扣 ${cleared.files} 条消息` +
									(cleared.keptShared ? ` / 保留 ${cleared.keptShared} 条显式共享等待件` : "") +
									(cleared.jobs ? ` / 停 ${cleared.jobs} 条后台命令的唤醒` : "") +
									"）"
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
