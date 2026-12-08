/**
 * settle 判据（交接线 + 交棒 + 收工）：`agent_before_settle` / `agent_settled` 的身体。
 *
 * 只决定「排不排 idle 轻推 / 发不发交接提醒 / 派不派交棒」；状态在 runtime 里，投递只经 runtime.wake，
 * 交接文案与 brief 在 `src/policy/`（纯函数，无状态，不 import 任何 unit）。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit, formatLocal } from "../../kit/paths.ts";
import { classifyError, errorNudgeMode } from "../../policy/error-class.ts";
import { mechanicalBrief } from "../../policy/handoff-brief.ts";
import { HANDOFF_COOLDOWN_MS, handoffMode, handoffThreshold } from "../../policy/handoff-policy.ts";
import { evaluateHandoff, reminderInput } from "../../policy/reminder.ts";
import type { ReminderOutcome } from "../../policy/reminder.ts";
import { readState } from "../../kit/state.ts";
import type { AutoState } from "../../kit/state.ts";
import { nudgeOnAbort } from "./idle.ts";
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

/** 交接提醒求值：判据/文案在 `policy/reminder.ts`，这里只凑事实。 */
function handoffInput(state: AutoState, percent: number | null, keepAlive: boolean) {
	return reminderInput({
		now: new Date(),
		keepAlive,
		cwd: state.cwd,
		percent,
		handoffMode: handoffMode(),
		handoffThreshold: handoffThreshold(),
		handoffStage: state.handoffStage ?? 0,
		handoffReminders: state.handoffReminders ?? 0,
		lastHandoffAt: state.lastHandoffAt ?? null,
		handoffCooldownMs: handoffCooldownMs(),
	});
}

/** 落求值结果：状态补丁回写 + 审计（policy 只声明事件名，写盘归这里）。 */
function applyHandoffOutcome(
	rt: SessionRuntime,
	ctx: ExtensionContext,
	out: ReminderOutcome,
	cwd: string,
	extra: Record<string, string | number | boolean | null> = {},
): void {
	if (out.hit) rt.touch(ctx, { phase: "handoff", ...(out.patch ?? {}) });
	else if (out.patch) rt.touch(ctx, out.patch);
	if (out.audit) audit({ kind: out.audit.kind, ...(out.audit.detail ?? {}), ...extra, cwd });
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
			const out = evaluateHandoff(handoffInput(now, pct, false));
			applyHandoffOutcome(rt, ctx, out, now.cwd);
			if (out.hit?.hint === "notify") {
				try {
					ctx.ui?.notify?.(out.hit.text, "info");
				} catch {
					/* print/json 模式没有 UI */
				}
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
		// 交接线：到线递一条提醒（提醒，不强制续轮）。判据/文案在 policy/reminder.ts，这里只凑事实、
		// 选通道；`auto`（换会话）留在本文件：它要 beforeSettle 排 brief → afterSettled 派命令的两阶段状态。
		const out = evaluateHandoff(handoffInput(cur, pct, true));
		const auto = hMode === "auto" && rt.handoffCommandAvailable() && Boolean(out.hit);
		applyHandoffOutcome(rt, ctx, out, cur.cwd, out.hit ? { auto, round } : {});
		if (out.hit) {
			// hit 只在 percent 非 null 时出现（policy 保证），这里取同一份 detail 避免再猜
			const hitPct = Number(out.hit.detail?.percent ?? pct);
			const stage = Number(out.hit.detail?.stage ?? 1);
			rt.clearIdle();
			rt.nudgeAttempts = 0;
			if (auto) {
				// 直接自动化交接：brief 由插件按仓内事实拼，settle 后派 /handoff-new，不需要模型再跑一轮
				rt.pendingHandoff = {
					kind: "auto",
					text: mechanicalBrief(ctx.cwd, ctx.sessionManager?.getSessionId?.() ?? "unknown", hitPct, hAt),
				};
				audit({
					kind: "handoff-auto-pending",
					percent: hitPct,
					threshold: hAt,
					stage,
					briefBytes: Buffer.byteLength(rt.pendingHandoff.text, "utf8"),
				});
				return;
			}
			// handoff 要等这一轮干完才交接：steer 会在下一窗口插进来，等于让 agent 半途扔下手上的活去写 brief。
			rt.wake({ text: out.hit.text, cwd: cur.cwd, kind: "handoff", deliverAs: "followUp" });
			return;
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
	// 错误轻推的启用口径独立于 auto_switch（`PI_ERROR_NUDGE`）：
	//   auto（默认）= 仅 keepAlive 会话推；always = 人工会话也推；off = 一律不推。
	const mode = errorNudgeMode();
	if (mode === "off") {
		audit({ kind: "nudge-skip", reason: "mode-off", cwd: now.cwd });
		return;
	}
	if (!now.keepAlive && mode !== "always") return;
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
	// 分类：quota/billing 是终态，重推只会再撞一次（与 pi 的 NON_RETRYABLE 列表对齐）
	const kind = event.aborted ? "generic" : classifyError(rt.lastError);
	if (kind === "quota") {
		audit({
			kind: "nudge-skip",
			reason: "quota",
			cwd: now.cwd,
			error: (rt.lastError ?? "").slice(0, 200),
		});
		return;
	}
	rt.scheduleNudge(now, event.aborted ? "aborted" : "error", { kind, errorText: rt.lastError });
}
