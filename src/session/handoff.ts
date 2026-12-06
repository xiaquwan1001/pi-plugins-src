/**
 * settle 判据（交接线 + 交棒 + 收工）：`agent_before_settle` / `agent_settled` 的身体。
 *
 * 语义拆分 step 4 从 `extensions/pi-auto.ts` 原样搬出，钩子注册处只留装配（`pi.on(..., beforeSettle)`）。
 * 判据与文案不变：交接线 `handoffStage/handoffThreshold`、自动交接 `mechanicalBrief`、批次交棒 `renewBrief`；
 * 交棒/收工状态都在传进来的 `runtime` 里，投递仍只走 pi-mailbox。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	audit,
	enqueueMailbox,
	formatLocal,
	HANDOFF_COOLDOWN_MS,
	HANDOFF_REARM_DROP,
	handoffCoolingDown,
	handoffMode,
	handoffNudgeText,
	handoffStage,
	handoffThreshold,
	mechanicalBrief,
	nudgeOnAbort,
	readJobs,
	readState,
	readTimers,
	retiredToday,
} from "../state.ts";
import type { Runtime } from "./runtime.ts";

/** `agent_before_settle` 只看本轮结局（其余字段本插件不用）。 */
export interface SettleEvent {
	outcome: string;
}

/** `agent_settled` 只看是否被人按了 Esc / 被宿主 abort。 */
export interface SettledEvent {
	aborted: boolean;
}

export async function beforeSettle(rt: Runtime, event: SettleEvent, ctx: ExtensionContext): Promise<void> {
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
}

export async function afterSettled(rt: Runtime, event: SettledEvent, ctx: ExtensionContext): Promise<void> {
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
			rt.pi.sendUserMessage(`/handoff-new ${brief}`, { expandPromptTemplates: true });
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
}
