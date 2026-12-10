/**
 * settle 判据（交接线 + 交棒 + 收工）：`agent_before_settle` / `agent_settled` 的身体。
 *
 * 只决定「排不排 idle 轻推 / 发不发交接提醒 / 派不派交棒」；状态在 runtime 里，投递只经 runtime.wake，
 * 交接文案与 brief 在 `src/policy/`（纯函数，无状态，不 import 任何 unit）。
 */
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { agentDir, audit, formatLocal } from "../../kit/paths.ts";
import { cancel, every, guard, once } from "../../kit/schedule.ts";
import { classifyError, errorNudgeMode } from "../../policy/error-class.ts";
import { mechanicalBrief } from "../../policy/handoff-brief.ts";
import { handoffChannel, handoffChannelUnavailableText } from "../../policy/handoff-channel.ts";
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

/**
 * 换手确认的轮询窗口（毫秒）：`newSession` 会在几帧内跑完 `session_shutdown` + `session_start`。
 * 必须大于第三方 session-switch 的 `promptTimeoutMs`（第三方默认 5 s 量级）：有后台工作时它要等满 5s 才判定换手，
 * 窗口比它短就会把合法交接误判成「没换手」。15s 只是失败判定的上界，轮询一落盘 150ms 内就能确认。
 */
const DEFAULT_SWAP_CONFIRM_MS = 15_000;
/** 轮询步长。 */
const SWAP_POLL_MS = 150;

/**
 * 交手审计日志的落点口径：pi-agent-handoff 自己写的那份 `audit.log`。
 *
 * 不硬编码 `~/.pi`：`agentDir()` 优先 `PI_CODING_AGENT_DIR`（测试/多实例各有一份 agent 目录，
 * 运维也可能整体搬走），用户可见文案与代码取同一个来源，不再出现两套路径。
 */
function handoffAuditLogPath(): string {
	return path.join(agentDir(), "state", "agent-handoff", "audit.log");
}

// pendingHandoff 悬挂兜底的句柄与代际号都在 runtime（`setPendingHandoff` / `armPendingTimeout` /
// `clearPendingHandoff`）：置位、派发、换手三处都要撤句柄，只留一个挂点才不会漏（A1-F2）。

function swapConfirmMs(): number {
	const raw = String(process.env.PI_AUTO_HANDOFF_CONFIRM_MS ?? "").trim();
	// `Number("") === 0`：未设置必须回落到默认窗口，不能静默变成「零窗口」（那会把成功也判成没换手）
	const n = Number(raw);
	return raw === "" || !Number.isFinite(n) || n <= 0 ? DEFAULT_SWAP_CONFIRM_MS : n;
}

/**
 * 交棒派发后的**落地确认**：pi-auto 的 `renew-handoff` 审计只证明「命令派出去了」，不证明会话真换了。
 *
 * `session_start(reason=new)` 会把本进程的状态文件改写成新 sessionId，所以「state 里的 sessionId 变了」是换手成功的
 * 现场证据（不需要 pi-agent-handoff 配合）。窗口内没变 ⇒ 交棒被拒收/取消/抛错：
 *   - 审计 `renew-handoff-unconfirmed`（带 before/after），让「交棒没生效」可查；
 *   - 第一次失败叫醒本会话重试一次（pi-agent-handoff 失败会回滚去抖与同会话窗，所以马上重试是允许的）；
 *   - **两支都**退回 `armIdle`（幂等、当天有界）：wake 可能整批丢（`kit/wake.ts` 先清队列再 send），
 *     不排程就等于「既没交棒也没排程」的死状态。`keepAlive=false` 是收工意图，只留 `idle-skip`。
 * 回调不 await：`sendUserMessage` 在 `agent_settled` 里是**延后执行**的，同步等只会等到「还没派发」。
 */
function watchHandoff(rt: SessionRuntime, ctx: ExtensionContext, kind: "auto" | "renew", before: string | null): void {
	const deadline = Date.now() + swapConfirmMs();
	const confirmed = (): boolean => {
		const now = readState(process.pid)?.sessionId ?? null;
		return Boolean(before && now && now !== before);
	};
	const handle = every(SWAP_POLL_MS, () =>
		guard(() => {
		// 代际守卫（第 7 轮回归）：`session_shutdown` 之后残留的轮询（同一进程里下一个用例/新会话已换过
		// agentDir）绝不能把 `idle-wait` 写进别人的状态文件。句柄被替换或已撤 ⇒ 本 tick 什么也不做。
		if (rt.watchTimer !== handle) return;
		if (confirmed()) {
			cancel(handle);
			rt.watchTimer = undefined;
			audit({ kind: "renew-handoff-done", cwd: ctx.cwd, from: before, to: readState(process.pid)?.sessionId ?? null });
			return;
		}
		if (Date.now() < deadline) return;
		cancel(handle);
		rt.watchTimer = undefined;
		audit({ kind: "renew-handoff-unconfirmed", cwd: ctx.cwd, kindPrev: kind, from: before });
		const live = rt.ctxRef ?? ctx;
		notifyHandoffUnconfirmed(rt, live);
		if (rt.handoffRetries < 1) {
			rt.handoffRetries += 1;
			rt.wake({ text: handoffRetryText(), cwd: live.cwd, kind: "handoff", deliverAs: "followUp" });
		}
		// 两支都重新武装（A1-F5/F7）：第二次没成也要有人再叫一次；armIdle 单槽幂等，下一轮 settle 会覆盖。
		if (keepAliveNow(rt)) rt.armIdle(rt.touch(live, { phase: "idle-wait" }));
		else audit({ kind: "idle-skip", reason: "off-at-handoff-fallback", cwd: live.cwd });
		}));
	rt.watchTimer = handle;
}

/** 开关以磁盘为准（外部手改 JSON 要在下一跳生效），读不到才回落内存快照。 */
function keepAliveNow(rt: SessionRuntime): boolean {
	return readState(process.pid)?.keepAlive ?? rt.state?.keepAlive ?? false;
}

/**
 * settle 兜底（A1-F3）：`outcome!=completed` 支只清 idle、等 `agent_settled` 接手，但宿主在 abort/崩溃路径上
 * 可能只走 beforeSettle。到点若 `phase` 仍停在 `settle`（没人接手）且 keepAlive 还开着，就补一次
 * `touch(idle-wait)` + `armIdle`；已收工只留一条 `idle-skip`。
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
			audit({ kind: "idle-skip", reason: "settle-fallback-off", cwd: live.cwd });
			return;
		}
		rt.armIdle(rt.touch(live, { phase: "idle-wait" }));
		}));
}

/** 没换手时的 `ui.notify`：审计文件路径与代码同一来源，只在真宿主上有一行提示。 */
function notifyHandoffUnconfirmed(rt: SessionRuntime, live: ExtensionContext): void {
	try {
		live.ui?.notify?.(
			`pi-auto：交棒没换手（/handoff-new 被拒收或取消，细节见 ${handoffAuditLogPath()}）。` +
				(rt.handoffRetries < 1 ? "已叫醒本会话重试一次。" : "重试也没成 ⇒ 退回 idle 轻推，收工请用 auto_switch off。"),
			"warning",
		);
	} catch {
		/* print/json 模式没有 UI */
	}
}

/** 叫醒本会话重试一次交棒的那条消息（文案里给出审计文件路径）。 */
function handoffRetryText(): string {
	return (
		`【pi-auto】上一轮的交棒**没有生效**（\`/handoff-new\` 被拒收/取消，会话还在原地）。先看 \`${handoffAuditLogPath()}\` 末几行确认原因，` +
		"再重试一次 `auto_switch({action:\"handoff\"})`；仍然不行就用 `auto_switch({action:\"off\", note:\"交棒通道故障\"})` 收工并把原因写进审计。"
	);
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
			// 交棒待发：这一轮结束就会被 /handoff-new 换掉会话，别排 idle 轻推。
			// 再挂一次悬挂兜底：switch 置位的 pending 也可能等不到 agent_settled（先撑旧句柄再挂新句柄）。
			rt.clearIdle();
			rt.armPendingTimeout(ctx);
			return;
		}
		// 不做 loop：settle 时不再 continue。下面只决定「排不排 idle 轻推 / 发不发交接提醒」。
		if (event.outcome !== "completed") {
			// aborted/error：不改开关，交给 agent_settled 用 wake 轻推。但宿主在 abort/崩溃路径上可能只走
			// beforeSettle ⇒ clearIdle 之后既无排程也无痕迹；补一条观测 + 一条兜底重排（A1-F3）。
			rt.clearIdle();
			audit({ kind: "idle-cleared", reason: "outcome", outcome: event.outcome, cwd: now.cwd });
			armSettleFallback(rt, ctx);
			return;
		}
		const round = now.rounds + 1;
		const cur = rt.touch(ctx, { rounds: round, phase: "settle" });
		// 交接线：到线递一条提醒（提醒，不强制续轮）。判据/文案在 policy/reminder.ts，这里只凑事实、
		// 选通道；`auto`（换会话）留在本文件：它要 beforeSettle 排 brief → afterSettled 派命令的两阶段状态。
		const out = evaluateHandoff(handoffInput(cur, pct, true));
		// 到线 ≠ 能交棒：rpc/print 会话里 `/handoff-new` 只会以 reason=not-tui 拒收（hub 拉起的会话永远是 rpc）。
		// 以前这里只查命令表，于是派一次、60 s 后 unconfirmed、再叫醒重试、再拒收 —— 两次白跑才发现通道根本不存在。
		const channel = handoffChannel(ctx.mode);
		const auto = hMode === "auto" && rt.handoffCommandAvailable() && channel.ok && Boolean(out.hit);
		applyHandoffOutcome(rt, ctx, out, cur.cwd, out.hit ? { auto, round } : {});
		if (out.hit) {
			// hit 只在 percent 非 null 时出现（policy 保证），这里取同一份 detail 避免再猜
			const hitPct = Number(out.hit.detail?.percent ?? pct);
			const stage = Number(out.hit.detail?.stage ?? 1);
			rt.clearIdle();
			rt.nudgeAttempts = 0;
			if (!channel.ok) {
				const skip = { reason: channel.reason, mode: channel.mode, percent: hitPct, threshold: hAt, stage, cwd: cur.cwd };
				if (!rt.channelWarned) {
					// 只说一次：让 agent 把 brief 写进项目并收工（它自己决定 off）；不派命令、不留 pending。
					rt.channelWarned = true;
					audit({ kind: "handoff-skip", ...skip });
					rt.wake({ text: handoffChannelUnavailableText(channel.mode), cwd: cur.cwd, kind: "handoff", deliverAs: "followUp" });
					return;
				}
				// 已经提醒过一轮：不再刷同一条消息，只保证会话不静默停住。
				audit({ kind: "handoff-skip", ...skip, repeat: true });
				if (keepAliveNow(rt)) rt.armIdle(rt.touch(ctx, { phase: "idle-wait" }));
				else audit({ kind: "idle-skip", reason: "off-at-handoff-unavailable", cwd: cur.cwd });
				return;
			}
			if (auto) {
				// 直接自动化交接：brief 由插件按仓内事实拼，settle 后派 /handoff-new，不需要模型再跑一轮
				const pending = rt.setPendingHandoff(ctx, {
					kind: "auto",
					text: mechanicalBrief(ctx.cwd, ctx.sessionManager?.getSessionId?.() ?? "unknown", hitPct, hAt),
				});
				audit({
					kind: "handoff-auto-pending",
					percent: hitPct,
					threshold: hAt,
					stage,
					briefBytes: Buffer.byteLength(pending.text, "utf8"),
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
		rt.clearPendingHandoff();
		// `switch` 已 clearPendingForOff（撤计时器）、`beforeSettle` 已 clearIdle()：keepAlive 还开着就必须
		// 重新排程，否则 phase=renew 且零排程 = 静默死状态（P1-2）。keepAlive=false 是收工意图，只清不排。
		if (rt.state?.keepAlive) {
			const cur = rt.touch(ctx, { phase: "idle-wait" });
			rt.armIdle(cur);
			audit({ kind: "renew-cancelled-rearmed", cwd: ctx.cwd });
		}
		return;
	}
	// 派发前先撤兜底句柄：pending 已经交出去，早先挂的「悬挂」判断不能再动它
	const pending = rt.clearPendingHandoff();
	if (pending) {
		const { text: brief, kind } = pending;
		const before = rt.state?.sessionId ?? ctx.sessionManager?.getSessionId?.() ?? null;
		try {
			rt.pi.sendUserMessage(`/handoff-new ${brief}`, { deliverAs: "followUp", expandPromptTemplates: true });
			audit({
				kind: kind === "renew" ? "renew-handoff" : "handoff-auto",
				cwd: ctx.cwd,
				percent: rt.contextPercent(ctx),
				briefBytes: Buffer.byteLength(brief, "utf8"),
			});
			// **派发 ≠ 换手**：`/handoff-new` 有 5 条拒收路径 + `session_before_switch` 取消 + 抛错，
			// 全都只 `ui.notify` 一句（pi-agent-handoff 的 `audit.log` 才落盘）。以前这里记完
			// `renew-handoff` 就算完，还顺手 `clearIdle()` ⇒ 拒收后会话既不交棒、也不会再被叫醒，
			// 就这么静默停着（2026-12-08/09 两次实测）。派发后回读状态文件确认 sessionId 真换了。
			watchHandoff(rt, ctx, kind, before);
		} catch (error) {
			audit({ kind: kind === "renew" ? "renew-handoff-failed" : "handoff-auto-failed", cwd: ctx.cwd, error: String(error) });
			// 发不出去就不能停在「on 却没人接手」：
			//   renew ⇒ 退化成正常收工（交棒是 agent 显式动作，失败就该收）；
			//   auto  ⇒ 退化成 idle 轻推（开关是无人值守的授权，零排程 = 静默死状态，A1-F4）。
			if (kind === "renew") {
				rt.setKeepAlive(ctx, false, "agent", "交棒失败，退回收工");
			} else {
				audit({ kind: "handoff-dispatch-failed", cwd: ctx.cwd, percent: rt.contextPercent(ctx), reason: "auto" });
				rt.armIdle(rt.touch(ctx, { phase: "idle-wait" }));
			}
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
