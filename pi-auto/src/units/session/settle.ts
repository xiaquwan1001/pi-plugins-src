/**
 * settle 判据（交接线 + 交棒 + 收工）：`agent_before_settle` / `agent_settled` 的身体。
 *
 * 只决定「排不排 idle 轻推 / 发不发交接提醒 / 派不派交棒」；状态在 runtime 里，投递只经 runtime.wake，
 * 交接文案与 brief 在 `src/policy/`（纯函数，无状态，不 import 任何 unit）。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit, formatLocal } from "../../kit/paths.ts";
import { mechanicalBrief } from "../../policy/handoff-brief.ts";
import {
	HANDOFF_COOLDOWN_MS,
	HANDOFF_REARM_DROP,
	handoffCoolingDown,
	handoffMode,
	handoffNotifyText,
	handoffNudgeText,
	handoffStage,
	handoffThreshold,
} from "../../policy/handoff-policy.ts";
import { nudgeOnAbort } from "./idle.ts";
import { readState } from "../../kit/state.ts";
import type { SessionRuntime } from "./runtime.ts";

/** `agent_before_settle` 只看本轮结局（其余字段本插件不用）。 */
export interface SettleEvent {
	outcome: string;
}

/** `agent_settled` 只看是否被人按了 Esc / 被宿主 abort。 */
export interface SettledEvent {
	aborted: boolean;
}

function handoffCooldownMs(): number {
	const raw = String(process.env.PI_AUTO_HANDOFF_COOLDOWN_MS ?? "").trim();
	// 注意：`Number("") === 0`。未设置环境变量时必须回落到默认 10 分钟，不能静默变成「无冷却」
	const n = Number(raw);
	return raw === "" || !Number.isFinite(n) || n < 0 ? HANDOFF_COOLDOWN_MS : n;
}

export async function beforeSettle(rt: SessionRuntime, event: SettleEvent, ctx: ExtensionContext): Promise<void> {
	if (rt.inflight) return;
	rt.inflight = true;
	try {
		// 开关以磁盘为准：外部改状态（手改 JSON）要在下一轮生效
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
			// 已经自己收工的不再提醒（off 之后 keepAlive=false，别在收工后弹一句「该交接了」）
			if (hMode !== "off" && pct !== null && pct >= hAt && (now.handoffStage ?? 0) === 0) {
				rt.touch(ctx, { handoffStage: 1, handoffReminders: 1 });
				try {
					ctx.ui?.notify?.(handoffNotifyText(pct, hAt), "info");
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
		// 不做 loop：settle 时不再 continue。下面只决定「排不排 idle 轻推 / 发不发交接提醒」。
		if (event.outcome !== "completed") {
			// aborted/error：不改开关，交给 agent_settled 用 wake 轻推
			rt.clearIdle();
			return;
		}
		const round = now.rounds + 1;
		const cur = rt.touch(ctx, { rounds: round, phase: "settle" });
		// 交接线：到线递一条提醒（提醒，不强制续轮）；auto 模式按仓内事实自动派 /handoff-new
		if (hMode !== "off" && pct !== null) {
			if (pct < hAt - HANDOFF_REARM_DROP && (cur.handoffStage ?? 0) > 0) {
				rt.touch(ctx, { handoffStage: 0, handoffReminders: 0 });
				audit({ kind: "handoff-rearm", percent: pct, threshold: hAt, cwd: cur.cwd });
			}
			const stage = handoffStage(pct, hAt, cur.handoffReminders ?? 0);
			const cooldown = handoffCooldownMs();
			if (stage > 0 && handoffCoolingDown(cur.lastHandoffAt, Date.now(), cooldown)) {
				// 刚交接完（同一进程换会话）就别再提醒一次
				audit({ kind: "handoff-cooldown", percent: pct, threshold: hAt, lastHandoffAt: cur.lastHandoffAt, cwd: cur.cwd });
			} else if (stage > 0) {
				const auto = hMode === "auto" && rt.handoffCommandAvailable();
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
					audit({
						kind: "handoff-auto-pending",
						percent: pct,
						threshold: hAt,
						stage,
						briefBytes: Buffer.byteLength(rt.pendingHandoff.text, "utf8"),
					});
					return;
				}
				// handoff 要等这一轮干完才交接：steer 会在下一窗口插进来，等于让 agent 半途扔下手上的活去写 brief。
				rt.wake({ text: handoffNudgeText(pct, hAt, stage), cwd: cur.cwd, kind: "handoff", deliverAs: "followUp" });
				return;
			}
		}
		// 有排着的计时器/后台命令 ⇒ 它们到点会叫醒，不再叠一次 idle 轻推
		const waiting = rt.pending();
		if (waiting.timers || waiting.jobs) {
			rt.clearIdle();
			audit({
				kind: "timer-wait",
				cwd: cur.cwd,
				timers: waiting.timers,
				jobs: waiting.jobs,
				next: waiting.nextDue ? formatLocal(new Date(waiting.nextDue)) : null,
			});
			return;
		}
		// 没有等待件：不续轮，排一次 idle 轻推（当天有界，到点才叫醒）
		rt.armIdle(rt.touch(ctx, { phase: "idle-wait" }));
		return;
	} finally {
		rt.inflight = false;
	}
}

export async function afterSettled(rt: SessionRuntime, event: SettledEvent, ctx: ExtensionContext): Promise<void> {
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
			rt.pi.sendUserMessage(`/handoff-new ${brief}`, { deliverAs: "followUp", expandPromptTemplates: true });
			audit({
				kind: kind === "renew" ? "renew-handoff" : "handoff-auto",
				cwd: ctx.cwd,
				percent: rt.contextPercent(ctx),
				briefBytes: Buffer.byteLength(brief, "utf8"),
			});
		} catch (error) {
			audit({ kind: kind === "renew" ? "renew-handoff-failed" : "handoff-auto-failed", cwd: ctx.cwd, error: String(error) });
			// 交棒发不出去就不能停在「on 却没人接手」：退化成正常收工
			if (kind === "renew") rt.setKeepAlive(ctx, false, "agent", "交棒失败，退回收工");
		}
		return;
	}
	const now = rt.touch(ctx, { phase: "settled" });
	if (!now.keepAlive) return;
	if (rt.lastOutcome === "completed" && !event.aborted) return;
	if (event.aborted && !nudgeOnAbort()) {
		// 人按 Esc / 宿主主动 abort：这是「停」的信号，不是「接着干」。
		// 以前对 aborted 也轻推 ⇒ 用户按 Esc 恰好换来 15s 后一条「继续推进」，越按越推。
		// 现在默认不推，并把错误轻推的计数清零（人就在键盘前，不能算失败退避）。
		rt.nudgeAttempts = 0;
		// aborted 会跳过 agent_before_settle，这里补一下：别让早先排着的 idle watchdog 5 分钟后又把会话推起来。
		rt.clearIdle();
		rt.cancelNudge("aborted");
		audit({ kind: "nudge-skip", reason: "aborted", cwd: now.cwd });
		return;
	}
	rt.scheduleNudge(now, event.aborted ? "aborted" : "error");
}
