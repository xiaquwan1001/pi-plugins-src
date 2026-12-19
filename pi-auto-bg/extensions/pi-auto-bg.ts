/**
 * pi-auto-bg —— 独立 L2 插件包：`auto_bg` 工具（后台长命令，完成/超时叫醒本会话）。
 *
 * 状态根 `<agentDir>/state/auto/bg/**`（本包是唯一写方；`PI_AUTO_AGENT_STATE` 可覆盖根）。
 * 共享运行时来自 `pi-auto-core`；消息注入走 `pi-session-inject`。
 *
 * 与 `pi-auto` 的关系：同一宿主进程里两者各自是独立扩展；本包把编译好的 bg 单元注册到 core 的
 * 进程内 waiting port，`pi-auto` 的 `auto_switch off/on`、底栏计数与 lease 心跳通过它查询/清场/刷新。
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

import { createBgUnit } from "../src/index.ts";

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
	const bg = createBgUnit(pi, wake, notifyWaitingChange, selfScope, receiving);
	registerWaitingUnit("bg", bg);

	pi.on("session_start", async (event, ctx) => {
		try {
			fallbackSessionId = ctx.sessionManager?.getSessionId?.() ?? fallbackSessionId;
			fallbackStartedAt ??= new Date().toISOString();
		} catch {
			/* 旧 ctx/stale 场景：沿用已有兜底 */
		}
		const reason = String((event as { reason?: string } | undefined)?.reason ?? "startup");
		const policy = inheritPolicyFor(reason, parentSessionOf(ctx));
		if (policy === "adopt") bg.adoptWaiting(reason);
		const pruned = bg.prune();
		if (pruned.jobs || pruned.dirs) audit({ kind: "bg-prune", jobs: pruned.jobs, dirs: pruned.dirs, cwd: ctx.cwd });
		bg.refresh();
	});

	pi.on("session_shutdown", async () => {
		bg.dispose();
		clearWaitingUnit("bg", bg);
		if (getSharedWaker() === ownWaker) clearSharedWaker(ownWaker);
		ownWaker.dispose();
	});
}
