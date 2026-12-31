/** One extension instance owns one session, one wake queue and both waiting units. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { injectUserMessage } from "pi-session-inject";
import { audit, createWaker, inChildProcess } from "pi-auto-core";
import { cancel } from "pi-auto-core/schedule";
import { clearAutoControl, offerAutoControl } from "pi-auto-core/ports";
import { pruneDeadSessionStates, readState, removeState } from "pi-auto-core/state";
import { sessionStartAudit, sessionStartPolicy, statePruneAudit } from "pi-auto-core/policy";
import { installBoot } from "../src/units/boot/install.ts";
import { broadcastBootDone } from "../src/units/boot/broadcast.ts";
import { createWaitingUnits } from "../src/units/waiting.ts";
import { createWaitingRegistration } from "../src/units/lease/liveness.ts";

import { installCompletionAdmission } from "../src/units/session/completion-admission.ts";
import { installModelPolicy } from "../src/units/session/model-policy.ts";
import { handoffProvider } from "../src/units/session/handoff-bridge.ts";
import { classifyError, lastAssistantTurn } from "../src/policy/error-class.ts";
import { createNightUnit } from "../src/units/night.ts";
import { createSessionRuntime } from "../src/units/session/runtime.ts";
import type { SessionRuntime } from "../src/units/session/runtime.ts";
import { afterSettled, beforeSettle } from "../src/units/session/settle.ts";
import { clearNextMarker, listNextMarkers, touchTakeoverTrigger } from "../src/units/session/marker.ts";
import { rearmAfterStart } from "../src/units/session/start.ts";
import { registerSwitch } from "../src/units/session/switch.ts";

export default function (pi: ExtensionAPI) {
	installAuto(pi);
}

export function installAuto(pi: ExtensionAPI) {
	// Child processes still need request checks and one stage report, never the Auto runtime.
	if (inChildProcess()) {
		installModelPolicy(pi);
		return;
	}

	const waker = createWaker((text, options) => injectUserMessage(pi, text, { deliverAs: options.deliverAs }));
	const night = createNightUnit(waker.wake);
	const units = createWaitingUnits(pi, waker.wake, () => rt.state, () => {
		if (rt.idleTimer) {
			const { timers, jobs } = rt.pending();
			if (timers || jobs) rt.cancelIdle("waiting");
		}
		liveness.sync();
		rt.paintStatus();
	});
	const liveness = createWaitingRegistration(() => rt.state, units.pending);
	const rt: SessionRuntime = createSessionRuntime(pi, {
		wake: waker,
		...units,
		syncWaiting: () => liveness.sync(),
	});
	// Q8：失败/拒收路径的「清 keepAlive」经本控制面走 runtime（更新缓存 + 写盘 + 审计），不直写状态文件。
	const autoControl = {
		syncWaiting: () => liveness.sync(),
		clearKeepAlive: (ctx: unknown, note?: string): boolean => {
			const cur = rt.state ?? readState(process.pid);
			if (cur?.keepAlive !== true) return false;
			const target = (ctx as { cwd?: string; sessionManager?: unknown } | undefined)?.cwd ? ctx : rt.ctxRef;
			if (!target) return false;
			rt.setKeepAlive(target as Parameters<SessionRuntime["setKeepAlive"]>[0], false, "agent", note ?? "handoff-refused");
			return true;
		},
	};
	offerAutoControl(autoControl);

	// 只有显式 off 提交收工事实；开机判定、幂等与异步发送归 Boot。
	registerSwitch(rt, broadcastBootDone);

	const policy = installModelPolicy(pi, {}, ctx => {
		const waiting = rt.pending();
		if (handoffProvider()?.pending?.()?.cwd === ctx.cwd || (!rt.state?.keepAlive && rt.lastCleared)) return "paused";
		if (waiting.jobs || waiting.timers) return "wait";
		return rt.state?.keepAlive ? "active" : "passive";
	});
	// The policy's settlement hook finalizes provider evidence before admission reads it.
	const observeOutcome = installCompletionAdmission(pi, policy);
	pi.on("agent_before_settle", async (event, ctx) => {
		observeOutcome(event.outcome);
		return beforeSettle(rt, event, ctx, policy);
	});
	pi.on("agent_settled", async (event, ctx) => {
		liveness.sync();
		return afterSettled(rt, event, ctx, policy);
	});

	pi.on("model_select", (event) => {
		rt.cancelIdle("model-select");
		if (policy?.controlled(event.model) || policy?.controlled(event.previousModel)) {
			rt.cancelNudge("model-policy");
			rt.resetErrorChain("model-policy");
		}
	});

	// 错误轻推要分类（连接断流 vs 预算耗尽 vs 其它）：错误文本只在 agent_end 的 messages 里。
	// 原生 retry 每失败一次也会发 agent_end ⇒ 这里同时累计整条错误链的失败模型调用数（总预算）。
	pi.on("agent_end", async (event, ctx) => {
		const owned = policy?.ownsBoundary(ctx.model);
		if (owned && !policy?.effective(ctx.model).errorNudge?.enabled) return;
		const last = lastAssistantTurn(event.messages);
		if (!last) return;
		if (last.stopReason === "error") {
			rt.errorAttempts += 1;
			rt.modelErrorClass = owned ? classifyError(last.errorMessage) : undefined;
			rt.lastError = !owned && last.errorMessage?.trim() ? last.errorMessage : undefined;
			rt.lastErrorSource = "turn";
			rt.lastSummaryError = undefined;
			return;
		}
		// 成功的 assistant 回复（含原生 retry 成功）或 aborted：错误链断开（aborted 另由 settle 审计）。
		rt.resetErrorChain(last.stopReason === "aborted" ? "assistant-aborted" : "assistant-completed");
	});

	// 触发点区分：压缩/分支摘要走 `retryAssistantCall`（另一条重试路径，不经模型回合 agent_end）。
	// 摘要失败单独记源，避免在 settle 时被当成「网关断流重发上一步」。
	pi.on("session_compact_failed", async (event, ctx) => {
		if (event.aborted || !event.errorMessage) return;
		if (policy?.ownsBoundary(ctx.model)) {
			if (policy.effective(ctx.model).errorNudge?.enabled) rt.lastErrorSource = "summary";
			return;
		}
		rt.lastSummaryError = event.errorMessage;
		rt.lastErrorSource = "summary";
		audit({ kind: "summary-failure", reason: event.reason, error: event.errorMessage.slice(0, 200), cwd: ctx.cwd });
	});

	pi.on("session_compact", async () => {
		rt.lastSummaryError = undefined;
		if (rt.lastErrorSource === "summary") rt.lastErrorSource = rt.lastError ? "turn" : undefined;
	});

	// 人/外部重新输入 = 回到键盘前：不止重排，还要把 3s 窗口里待响的旧轻推作废。
	// `source === "extension"` 是 pi-auto 自己的唤醒/轻推投递，不算人工输入（不能重置 nudgeAttempts）。
	pi.on("input", async (event) => {
		rt.cancelIdle("user-input");
		if (event.source === "extension") return;
		rt.cancelNudge("user-input");
		rt.resetErrorChain("user-input");
	});

	pi.on("agent_start", () => {
		rt.cancelIdle("agent-start");
		if (rt.modelErrorClass) rt.cancelNudge("agent-start");
	});

	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome === "completed") rt.resetErrorChain("turn-completed");
		rt.touch(ctx, { outcome: event.outcome });
		liveness.sync();
	});

	// 回滚（`/undo`、`/tree` 选回旧点）＝人已经回到键盘前：以回滚这一刻为新起点。
	pi.on("session_tree", async (event, ctx) => {
		const cancelled = rt.cancelNudge("session-tree");
		rt.cancelIdle("session-tree");
		cancel(rt.settleTimer);
		rt.settleTimer = undefined;
		rt.resetErrorChain("session-tree");
		const now = rt.touch(ctx, { phase: "idle-wait" });
		audit({
			kind: "tree-navigate",
			leaf: event.newLeafId ?? null,
			oldLeaf: event.oldLeafId ?? null,
			cancelled,
			fromExtension: Boolean(event.fromExtension),
			keepAlive: now.keepAlive,
			cwd: now.cwd,
		});
	});

	// 一次工具调用开始 = 一次活动刷新（节流；长命令期间也留「会话还活着」的时间戳）。
	pi.on("tool_execution_start", async (_event, ctx) => {
		rt.touchActivity(ctx);
	});

	pi.on("session_start", async (event, ctx) => {
		// 归谁：宿主给的 reason + 新会话头的 parentSession（`/handoff-new` 也是 reason:"new"）。
		const { reason, parentSession, policy } = sessionStartPolicy(event, ctx);
		// 换会话（/new、交棒、/reload）只 reload 扩展实例，pid 不变：先按 pid 回灌跨会话字段再写盘。
		const prior = readState(process.pid);
		const resumed = rt.rehydrate(ctx, prior);
		const now = rt.touch(ctx, { phase: "start" });
		audit(sessionStartAudit({ cwd: now.cwd, resumed, sessionId: now.sessionId, policy, parentSession }));
		// 同 cwd 换上了新会话（`/new`、`/fork`、交棒）且开关还开着 = 盘上那个「下一批」意图已经由这个会话
		// 兑现 ⇒ 销 marker，否则进程外 watcher 会给同一目录再开一个（双开）。`startup`/`reload` 不动它。
		if ((event.reason === "new" || event.reason === "fork") && now.keepAlive) clearNextMarker(now.cwd);
		// 跨 /new / 交棒残留的待响错误轻推一律作废
		rt.cancelNudge("session-start");
		rt.cancelIdle("session-start");
		rt.resetErrorChain("session-start");
		// 仅使用本次通过 pid、cwd、进程身份校验的回灌来源；touch 已写入新会话。
		const source = resumed && prior?.sessionId !== "unknown" && now.sessionId !== "unknown" ? prior?.sessionId : null;
		units.start(reason, policy, now.cwd, source ?? null);
		// 死进程留下的 session-<pid>.json 无人回收（实测样本里绝大多数是死件）：起始时扫一次，跳过本进程。
		const statePruned = pruneDeadSessionStates();
		const statePrune = statePruneAudit(statePruned.removed, ctx.cwd);
		if (statePrune) audit(statePrune);
		liveness.sync();
		// 换实例只对齐等待相位；没有等待件时不会主动触发模型。
		rearmAfterStart(rt, event, ctx);
		night.arm();
		rt.paintStatus(ctx);
	});

	pi.on("session_shutdown", async (event) => {
		rt.cancelNudge("shutdown");
		rt.cancelIdle("shutdown");
		// 交接状态机（pending/换手确认）已移出，本包只剩 settle 兜底句柄要撤。
		cancel(rt.settleTimer);
		rt.settleTimer = undefined;
		night.dispose();
		clearAutoControl(autoControl);
		try {
			units.dispose(event);
		} finally {
			liveness.dispose();
			waker.dispose();
		}
		const state = rt.state;
		if (!state) return;
		audit({ kind: "session-end", cwd: state.cwd, rounds: state.rounds, keepAlive: state.keepAlive, reason: event.reason });
		// 事件驱动 handoff-watch：存在 next marker 时 touch `<state>/takeover/trigger`（失败静默）。
		// 无 marker 的普通退出不触发，避免 handoff-watch 空跑与审计噪音。
		if (listNextMarkers().length > 0) touchTakeoverTrigger();
		// 只有进程真退出（quit）才丢状态：`/reload`、`/new`、交棒、resume/fork 都是同一进程换实例，文件要留着给新实例回灌。
		if (event.reason === "quit" && !state.keepAlive) removeState(state.pid);
	});
	installBoot(pi, waker.wake);
	return { ...units, waker };
}
