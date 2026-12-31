/**
 * settle 判据（交接线 + 交棒 + 收工）：`agent_before_settle` / `agent_settled` 的身体。
 *
 * 只决定「续不续一轮 loop / 发不发交接提醒 / 派不派交棒」；状态在 runtime 里，唤醒经 runtime.wake，
 * loop 走 `agent_before_settle` 边界返回（追加 `custom_message` 草稿 + `continue:true`，不是 wake 系统消息），
 * 交接文案、loop 文案与 brief 在 `src/policy/`（纯函数，无状态，不 import 任何 unit）。
 */
import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit, cancel, formatLocal, guard, once, readState } from "pi-auto-core";
import { classifyError, errorNudgeMode } from "../../policy/error-class.ts";
import { HANDOFF_COOLDOWN_MS, HANDOFF_DEFAULT_AT, handoffMode, handoffThresholds, handoffUnavailableText } from "../../policy/handoff-policy.ts";
import { loopEnabled, loopText } from "../../policy/loop.ts";
import { evaluateHandoff, reminderInput } from "../../policy/reminder.ts";
import type { ReminderOutcome } from "../../policy/reminder.ts";
import type { AutoState } from "pi-auto-core";
import { handoffCapability, handoffProvider, handoffSubmit } from "./handoff-bridge.ts";
import { nudgeOnAbort } from "./nudge.ts";
import { continuationDraft } from "pi-session-inject";
import type { PolicyHooks } from "./model-policy.ts";
import { scheduleModelNudge } from "./model-nudge.ts";
import type { SessionRuntime } from "./runtime.ts";

/** `agent_settled` 只看是否被人按了 Esc / 被宿主 abort。 */
export interface SettledEvent {
	aborted: boolean;
}

/** 开关以磁盘为准（外部手改 JSON 要在下一跳生效），读不到才回落内存快照。 */
function keepAliveNow(rt: SessionRuntime): boolean {
	return readState(process.pid)?.keepAlive ?? rt.state?.keepAlive ?? false;
}

/**
 * settle 兜底（A1-F3）：`outcome!=completed` 支等 `agent_settled` 接手，但宿主在 abort/崩溃路径上
 * 可能只走 beforeSettle。到点若 `phase` 仍停在 `settle`（没人接手）且 keepAlive 还开着，就补一次
 * `touch(idle-wait)`；已收工只留一条审计。
 */
const DEFAULT_SETTLE_FALLBACK_MS = 30_000;

function settleFallbackMs(): number {
	const raw = String(process.env.PI_AUTO_SETTLE_FALLBACK_MS ?? "").trim();
	const n = Number(raw);
	return raw === "" || !Number.isFinite(n) || n <= 0 ? DEFAULT_SETTLE_FALLBACK_MS : n;
}

function armSettleFallback(rt: SessionRuntime, ctx: ExtensionContext): void {
	cancel(rt.settleTimer);
	rt.settleTimer = once(settleFallbackMs(), () =>
		guard(() => {
		rt.settleTimer = undefined;
		const live = rt.ctxRef ?? ctx;
		if ((rt.state?.phase ?? "") !== "settle") return;
		if (!keepAliveNow(rt)) {
			audit({ kind: "skip", reason: "settle-fallback-off", cwd: live.cwd });
			return;
		}
		rt.touch(live, { phase: "idle-wait" });
		}));
}

/** 交棒冷却窗：`PI_AUTO_HANDOFF_COOLDOWN_MS` 可覆盖（默认 10 分钟）。 */
function handoffCooldownMs(): number {
	const raw = String(process.env.PI_AUTO_HANDOFF_COOLDOWN_MS ?? "").trim();
	// 注意：`Number("") === 0`。未设置环境变量时必须回落到默认 10 分钟，不能静默变成「无冷却」
	const n = Number(raw);
	return raw === "" || !Number.isFinite(n) || n < 0 ? HANDOFF_COOLDOWN_MS : n;
}

/** 交接提醒求值：判据/文案在 `policy/reminder.ts`，这里只凑事实。 */
function handoffInput(state: AutoState, percent: number | null, keepAlive: boolean) {
	const thresholds = handoffThresholds();
	return reminderInput({
		now: new Date(),
		keepAlive,
		cwd: state.cwd,
		percent,
		handoffMode: handoffMode(),
		handoffThreshold: thresholds[0] ?? HANDOFF_DEFAULT_AT,
		handoffThresholds: thresholds,
		handoffFired: state.handoffFired ?? [],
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

export async function beforeSettle(
	rt: SessionRuntime,
	event: AgentBeforeSettleEvent,
	ctx: ExtensionContext,
	policy?: PolicyHooks,
): Promise<AgentBeforeSettleEventResult | void> {
	if (rt.inflight) return;
	rt.inflight = true;
	try {
		rt.cancelIdle("settle");
		// 开关以磁盘为准：外部改状态（手改 JSON）要在下一轮生效
		const disk = readState(process.pid);
		const cached = rt.state;
		if (disk && cached && disk.keepAlive !== cached.keepAlive) {
			rt.state = { ...cached, keepAlive: disk.keepAlive, rounds: disk.rounds ?? cached.rounds };
		}
		rt.lastOutcome = event.outcome;
		const now = rt.touch(ctx, { phase: "settle", outcome: event.outcome });
		// session_handoff 的 terminate 仍经过本边界。续轮会挡住 agent_settled，
		// 再次自动提交则可能覆盖手写 brief；两条路都必须让给已排队的交接。
		if (handoffProvider()?.pending?.()?.cwd === now.cwd) {
			rt.cancelNudge("handoff");
			rt.touch(ctx, { phase: "handoff" });
			audit({ kind: "skip", reason: "handoff-pending", cwd: now.cwd });
			return;
		}
		const pct = rt.contextPercent(ctx);
		if (pct !== null) {
			rt.touch(ctx, { handoffPercent: pct, contextPercentMax: Math.max(pct, now.contextPercentMax ?? 0) });
		}
		// A matched policy replaces the generic loop and percentage handoff, not just its text.
		// A refusal, no evidence, or an exhausted budget must not fall through to another owner.
		if (policy?.ownsBoundary(ctx.model)) {
			rt.cancelNudge("model-policy");
			// 手动会话（keepAlive=false）也交给策略：策略只在被动边界决定短会话计数提醒，
			// 不给交接/任务证据续轮；其余静默路径与原来一样不续轮。
			const draft = policy.beforeSettle(event, ctx);
			const rounds = (now.keepAlive || draft?.continue) && event.outcome === "completed" ? now.rounds + 1 : now.rounds;
			rt.touch(ctx, { phase: draft?.continue ? "continue" : "idle-wait", rounds });
			if (draft?.continue) audit({ kind: "continue", reason: "model-policy", cwd: now.cwd, round: rounds });
			return draft;
		}
		if (!now.keepAlive) {
			// 手开会话：到线只提一句（不注入消息、不触发新一轮），同一条线只提醒一次
			// 已经自己收工的不再提醒（off 之后 keepAlive=false，别在收工后弹一句「该交接了」）
			// `PI_AUTO_HANDOFF=manual` 时这一句走 wake：默认的 notify 只上 UI，agent 永远看不到
			//（2026-12-10 y700-elden：35.4% 只闪在 footer 上）。仍然不排 idle、不续轮、不改开关。
			const out = evaluateHandoff(handoffInput(now, pct, false));
			applyHandoffOutcome(rt, ctx, out, now.cwd);
			if (out.hit?.hint === "notify") {
				try {
					ctx.ui?.notify?.(out.hit.text, "info");
				} catch {
					/* print/json 模式没有 UI */
				}
			}
			if (out.hit?.hint === "wake") {
				rt.cancelNudge("handoff");
				rt.wake({ text: out.hit.text, cwd: now.cwd, kind: "handoff", deliverAs: "steer" });
			}
			audit({ kind: "skip", reason: "off", cwd: now.cwd, rounds: now.rounds });
			return;
		}
		// 下面只决定「续不续 loop / 发不发交接提醒」；loop 也只在 completed 支才可能。
		if (event.outcome !== "completed") {
			// aborted/error：不改开关，交给 agent_settled 用 wake 轻推。但宿主在 abort/崩溃路径上可能只走
			// beforeSettle ⇒ 补一条观测 + 一条兜底相位推进（A1-F3）。
			audit({ kind: "settle", reason: "outcome", outcome: event.outcome, cwd: now.cwd });
			armSettleFallback(rt, ctx);
			return;
		}
		const round = now.rounds + 1;
		const cur = rt.touch(ctx, { rounds: round, phase: "settle" });
		// 到线判据和文案归 policy；换手与派发时机归交接 provider。
		const out = evaluateHandoff(handoffInput(cur, pct, true));
		// 到线 ≠ 能交棒：能力与原因由交接实现（`handoff-bridge` → provider）给，本文件不再自己猜命令表/模式。
		const capability = await handoffCapability(ctx);
		const auto = handoffMode() === "auto" && capability.available && Boolean(out.hit);
		applyHandoffOutcome(rt, ctx, out, cur.cwd, out.hit ? { auto, round } : {});
		if (out.hit) {
			// hit 只在 percent 非 null 时出现（policy 保证），这里取同一份 detail 避免再猜
			const hitPct = Number(out.hit.detail?.percent ?? pct);
			const hitThreshold = Number(out.hit.detail?.threshold ?? handoffThresholds()[0] ?? HANDOFF_DEFAULT_AT);
			const stage = Number(out.hit.detail?.stage ?? 1);
			rt.cancelNudge("handoff");
			rt.resetErrorChain("handoff");
			if (!capability.available) {
				// 结构性不可用（没装 / 非 TUI / 子进程）：只说一次「写 brief + 收工」，之后不再刷。
				const skip = { reason: capability.reason ?? "unknown", mode: capability.mode ?? ctx.mode, percent: hitPct, threshold: hitThreshold, stage, cwd: cur.cwd };
				if (!rt.channelWarned) {
					rt.channelWarned = true;
					audit({ kind: "handoff-skip", ...skip });
					rt.wake({ text: handoffUnavailableText(capability), cwd: cur.cwd, kind: "handoff", deliverAs: "steer" });
					return;
				}
				audit({ kind: "handoff-skip", ...skip, repeat: true });
				if (keepAliveNow(rt)) rt.touch(ctx, { phase: "idle-wait" });
				else audit({ kind: "skip", reason: "off-at-handoff-unavailable", cwd: cur.cwd });
				return;
			}
			if (auto) {
				// 直接自动化交接：brief 合成/归档/pending/派发全在交接包里，这里只要一句「收下了没」。
				const submitted = await handoffSubmit(ctx, { kind: "auto", percent: hitPct, threshold: hitThreshold });
				audit({
					kind: "handoff-auto-submitted",
					ok: submitted.ok,
					reason: submitted.reason ?? null,
					percent: hitPct,
					threshold: hitThreshold,
					stage,
					briefBytes: submitted.briefBytes ?? null,
				});
				if (submitted.ok) {
					rt.touch(ctx, { lastHandoffAt: new Date().toISOString() });
					return;
				}
				// 交接实现拒收（同一会话/去抖/hub 4xx…）：本包不再重试，退化成提醒让 agent 自己收口。
				rt.wake({ text: out.hit.text, cwd: cur.cwd, kind: "handoff", deliverAs: "steer" });
				return;
			}
			rt.wake({ text: out.hit.text, cwd: cur.cwd, kind: "handoff", deliverAs: "steer" });
			return;
		}
		// 有排着的计时器/后台命令 ⇒ 它们到点会叫醒
		const waiting = rt.pending();
		if (waiting.timers || waiting.jobs) {
			audit({
				kind: "timer-wait",
				cwd: cur.cwd,
				timers: waiting.timers,
				jobs: waiting.jobs,
				next: waiting.nextDue ? formatLocal(new Date(waiting.nextDue)) : null,
			});
			return;
		}
		// 最简 loop（旧 loop 正形，非 nudge）：keepAlive + completed + 无等待件 + 未到交接线
		// ⇒ 在 `agent_before_settle` 边界追加一条 `custom_message` 续轮草稿并 `continue:true`。
		if (loopEnabled()) {
			rt.cancelNudge("loop");
			rt.resetErrorChain("loop");
			const next = rt.touch(ctx, { phase: "continue" });
			audit({ kind: "continue", cwd: next.cwd, round });
			return continuationDraft(event.entries ?? [], "pi-auto-continuation", loopText(round));
		}
		// loop 关：不续轮，停在等待态（异步等待件由 auto_timer / auto_bg 负责叫醒）
		rt.touch(ctx, { phase: "idle-wait" });
		return;
	} finally {
		rt.inflight = false;
	}
}

export async function afterSettled(rt: SessionRuntime, event: SettledEvent, ctx: ExtensionContext, policy?: PolicyHooks): Promise<void> {
	const previousPhase = rt.state?.phase;
	const now = rt.touch(ctx, { phase: "settled" });
	if (policy?.ownsBoundary(ctx.model)) {
		if (event.aborted || previousPhase === "handoff") {
			rt.cancelIdle("aborted-or-handoff");
			rt.cancelNudge("aborted-or-handoff");
			rt.resetErrorChain("aborted-or-handoff");
			return;
		}
		// Pi is not idle at agent_before_settle. Arm only after the final host decision.
		if (previousPhase !== "idle-wait") return;
		if (rt.lastOutcome === "completed" || !rt.modelErrorClass) rt.resetErrorChain("model-policy");
		scheduleModelNudge(rt, ctx, policy, now);
		return;
	}
	// 错误轻推的启用口径独立于 auto_switch（`PI_ERROR_NUDGE`）：
	//   auto（默认）= 仅 keepAlive 会话推；always = 人工会话也推；off = 一律不推。
	const mode = errorNudgeMode();
	if (mode === "off") {
		rt.cancelNudge("mode-off");
		rt.resetErrorChain("mode-off");
		audit({ kind: "nudge-skip", reason: "mode-off", cwd: now.cwd });
		return;
	}
	if (!now.keepAlive && mode !== "always") {
		rt.cancelNudge("not-keepalive");
		rt.resetErrorChain("not-keepalive");
		return;
	}
	if (rt.lastOutcome === "completed" && !event.aborted) {
		// 成功轮 = 错误链断开：待响的旧轻推作废，计数归零（下一段错误重新给预算）。
		rt.cancelNudge("completed");
		rt.resetErrorChain("completed");
		return;
	}
	if (event.aborted && !nudgeOnAbort()) {
		// 人按 Esc / 宿主主动 abort：这是「停」的信号，不是「接着干」。
		// 以前对 aborted 也轻推 ⇒ 用户按 Esc 恰好换来 15s 后一条「继续推进」，越按越推。
		// 现在默认不推，并把错误链计数清零（人就在键盘前，不能算失败退避）。
		rt.resetErrorChain("aborted");
		// aborted 会跳过 agent_before_settle，这里补一下作废待响轻推。
		rt.cancelNudge("aborted");
		audit({ kind: "nudge-skip", reason: "aborted", cwd: now.cwd });
		return;
	}
	// 触发点区分：压缩/分支摘要的重试（retryAssistantCall）断流不是模型回合断流；
	// 摘要失败已在 `session_compact_failed` 里记源，这里不把它当「网关断流重发上一步」推。
	if (!event.aborted && rt.lastErrorSource === "summary") {
		audit({
			kind: "nudge-skip",
			reason: "summary",
			cwd: now.cwd,
			error: (rt.lastSummaryError ?? rt.lastError ?? "").slice(0, 200),
		});
		return;
	}
	// 分类：只有 gateway（连接层断流/5xx/429）值得轻推一次；
	// quota 是终态，generic（工具报错、模型输出坏、未知）不预注入、不重推。
	// aborted 归显式 opt-in（PI_AUTO_NUDGE_ON_ABORT=1），不受 gateway 闸门限制，仍按 generic 档推。
	const kind = event.aborted ? "generic" : classifyError(rt.lastError);
	if (!event.aborted && kind !== "gateway") {
		audit({
			kind: "nudge-skip",
			reason: kind,
			cwd: now.cwd,
			error: (rt.lastError ?? "").slice(0, 200),
		});
		return;
	}
	rt.scheduleNudge(now, event.aborted ? "aborted" : "error", { kind, errorText: rt.lastError });
}
