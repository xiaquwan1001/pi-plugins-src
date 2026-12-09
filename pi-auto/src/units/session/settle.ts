/**
 * settle 判据（交接线 + 交棒 + 收工）：`agent_before_settle` / `agent_settled` 的身体。
 *
 * 只决定「排不排 idle 轻推 / 发不发交接提醒 / 派不派交棒」；状态在 runtime 里，投递只经 runtime.wake，
 * 交接文案与 brief 在 `src/policy/`（纯函数，无状态，不 import 任何 unit）。
 */
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { agentDir, audit, formatLocal } from "../../kit/paths.ts";
import { cancel, every, once } from "../../kit/schedule.ts";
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

/**
 * 换手确认的轮询窗口（毫秒）：`newSession` 会在几帧内跑完 `session_shutdown` + `session_start`。
 * 必须大于第三方 session-switch 的 `promptTimeoutMs`（本机 5000）：有后台工作时它要等满 5s 才判定换手，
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

/**
 * pendingHandoff 悬挂兜底（P2-4）：默认 60s。
 *
 * `pendingHandoff` 的正常生命周期是「beforeSettle / switch 置位 → afterSettled 派发并清掉」。
 * 但 `agent_settled` 不一定到（宿主在流式/abort/崩溃路径上可能只走 beforeSettle），此前 pending 一直挂着 ⇒
 * beforeSettle 那次 `clearIdle()` 之后谁也不再排程：开关 on 却零事件，静默停住。
 * 超时只做三件事：审计（可查）→ 清 pending（别继续压着 settle）→ keepAlive 仍真就 `touch(idle-wait)` + `armIdle`。
 */
const DEFAULT_HANDOFF_PENDING_MS = 60_000;

function pendingTimeoutMs(): number {
	const raw = String(process.env.PI_AUTO_HANDOFF_PENDING_MS ?? "").trim();
	// `Number("") === 0`：未设置必须回落默认窗口，不能静默变成「零窗口」（那会把正常 pending 立刻判成悬挂）
	const n = Number(raw);
	return raw === "" || !Number.isFinite(n) || n <= 0 ? DEFAULT_HANDOFF_PENDING_MS : n;
}

/** 置位 pending 之后挂一次兜底（重复置位只是多挂一个句柄，谁先到都只看当前 pending）。 */
function armPendingTimeout(rt: SessionRuntime, ctx: ExtensionContext): void {
	const ms = pendingTimeoutMs();
	once(ms, () => {
		const pending = rt.pendingHandoff;
		if (!pending) return;
		const live = rt.ctxRef ?? ctx;
		rt.pendingHandoff = undefined;
		audit({ kind: "handoff-pending-lost", cwd: live.cwd, kindPrev: pending.kind, afterMs: ms });
		const keepAlive = readState(process.pid)?.keepAlive ?? rt.state?.keepAlive ?? false;
		if (keepAlive) {
			rt.armIdle(rt.touch(live, { phase: "idle-wait" }));
		}
	});
}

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
 *   - 再失败就退回 `armIdle`（幂等、当天有界）：宁可 5 分钟后被轻推，也不要停在既没交棒也没排程的死状态。
 * 回调不 await：`sendUserMessage` 在 `agent_settled` 里是**延后执行**的，同步等只会等到「还没派发」。
 */
function watchHandoff(rt: SessionRuntime, ctx: ExtensionContext, kind: "auto" | "renew", before: string | null): void {
	const deadline = Date.now() + swapConfirmMs();
	const confirmed = (): boolean => {
		const now = readState(process.pid)?.sessionId ?? null;
		return Boolean(before && now && now !== before);
	};
	const handle = every(SWAP_POLL_MS, () => {
		if (confirmed()) {
			cancel(handle);
			audit({ kind: "renew-handoff-done", cwd: ctx.cwd, from: before, to: readState(process.pid)?.sessionId ?? null });
			return;
		}
		if (Date.now() < deadline) return;
		cancel(handle);
		audit({ kind: "renew-handoff-unconfirmed", cwd: ctx.cwd, kindPrev: kind, from: before });
		const live = rt.ctxRef ?? ctx;
		try {
			live.ui?.notify?.(
				`pi-auto：交棒没换手（/handoff-new 被拒收或取消，细节见 ${handoffAuditLogPath()}）。` +
					(rt.handoffRetries < 1 ? "已叫醒本会话重试一次。" : "重试也没成 ⇒ 退回 idle 轻推，收工请用 auto_switch off。"),
				"warning",
			);
		} catch {
			/* print/json 模式没有 UI */
		}
		if (rt.handoffRetries < 1) {
			rt.handoffRetries += 1;
			rt.wake({
				text:
					`【pi-auto】上一轮的交棒**没有生效**（\`/handoff-new\` 被拒收/取消，会话还在原地）。先看 \`${handoffAuditLogPath()}\` 末几行确认原因，` +
					"再重试一次 `auto_switch({action:\"handoff\"})`；仍然不行就用 `auto_switch({action:\"off\", note:\"交棒通道故障\"})` 收工并把原因写进审计。",
				cwd: live.cwd,
				kind: "handoff",
				deliverAs: "followUp",
			});
			return;
		}
		const cur = rt.touch(live, { phase: "idle-wait" });
		rt.armIdle(cur);
	});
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
			// 交棒待发：这一轮结束就会被 /handoff-new 换掉会话，别排 idle 轻推。
			// 再挂一次悬挂兜底：switch 置位的 pending 也可能等不到 agent_settled（P2-4）。
			rt.clearIdle();
			armPendingTimeout(rt, ctx);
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
				armPendingTimeout(rt, ctx);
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
		// `switch` 已 clearPendingForOff（撤计时器）、`beforeSettle` 已 clearIdle()：keepAlive 还开着就必须
		// 重新排程，否则 phase=renew 且零排程 = 静默死状态（P1-2）。keepAlive=false 是收工意图，只清不排。
		if (rt.state?.keepAlive) {
			const cur = rt.touch(ctx, { phase: "idle-wait" });
			rt.armIdle(cur);
			audit({ kind: "renew-cancelled-rearmed", cwd: ctx.cwd });
		}
		return;
	}
	if (rt.pendingHandoff) {
		const { text: brief, kind } = rt.pendingHandoff;
		rt.pendingHandoff = undefined;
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
