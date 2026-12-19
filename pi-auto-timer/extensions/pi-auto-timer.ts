/**
 * pi-auto-timer —— 独立 L2 插件包：`auto_timer` 工具 + `/timer` 命令。
 *
 * 状态根 `<agentDir>/state/auto/timers/**`（本包是唯一写方；`PI_AUTO_AGENT_STATE` 可覆盖根）。
 * 共享运行时（状态根/唤醒合并/会话归属/共享槽）来自 `pi-auto-core`；消息注入走 `pi-session-inject`。
 *
 * 与 `pi-auto` 的关系：同一宿主进程里两者各自是独立扩展；本包把编译好的 timer 单元注册到 core 的
 * 进程内 waiting port，`pi-auto` 的 `auto_switch off/on`、底栏计数与 lease 心跳通过它查询/清场/重武装。
 * 不装 `pi-auto` 时本包仍可独立注册工具并在 `session_start` 自行对齐磁盘条目。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { injectUserMessage } from "pi-session-inject";
import {
	audit,
	clearSharedWaker,
	clearWaitingUnit,
	createWaker,
	getSharedWaker,
	inheritPolicyFor,
	notifyWaitingChange,
	offerSharedWaker,
	parentSessionOf,
	readState,
	registerWaitingUnit,
} from "pi-auto-core";
import type { WakeMessage, WaitScope } from "pi-auto-core";

import { createTimerUnit } from "../src/index.ts";

export default function (pi: ExtensionAPI) {
	const ownWaker = createWaker((text, options) => injectUserMessage(pi, text, { deliverAs: options.deliverAs }));
	offerSharedWaker(ownWaker);
	let fallbackSessionId: string | undefined;
	let fallbackStartedAt: string | undefined;

	const selfScope = (): WaitScope => {
		const state = readState(process.pid);
		return {
			sessionId: state?.sessionId ?? fallbackSessionId ?? "unknown",
			startedAt: state?.startedAt ?? fallbackStartedAt ?? "",
		};
	};
	const receiving = (): boolean => {
		const state = readState(process.pid);
		return state ? state.keepAlive === true : true;
	};
	const wake = (message: WakeMessage): void => {
		(getSharedWaker() ?? ownWaker).wake(message);
	};
	const timer = createTimerUnit(pi, wake, notifyWaitingChange, selfScope, receiving);
	registerWaitingUnit("timer", timer);

	pi.on("session_start", async (event, ctx) => {
		try {
			fallbackSessionId = ctx.sessionManager?.getSessionId?.() ?? fallbackSessionId;
			fallbackStartedAt ??= new Date().toISOString();
		} catch {
			/* 旧 ctx/stale 场景：沿用已有兜底 */
		}
		const reason = String((event as { reason?: string } | undefined)?.reason ?? "startup");
		const policy = inheritPolicyFor(reason, parentSessionOf(ctx));
		if (policy === "adopt") timer.adoptWaiting(reason);
		const pruned = timer.prune();
		if (pruned) audit({ kind: "timer-prune", removed: pruned, cwd: ctx.cwd });
		timer.reconcile();
	});

	pi.on("session_shutdown", async (event) => {
		timer.dispose((event as { reason?: string } | undefined) ?? {});
		clearWaitingUnit("timer", timer);
		if (getSharedWaker() === ownWaker) clearSharedWaker(ownWaker);
		ownWaker.dispose();
	});
}
