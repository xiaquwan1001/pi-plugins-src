/**
 * pi-auto-lease —— 等待件心跳（hub 代管会话续 lease）的独立 L2 扩展。
 *
 * 拆自 `pi-auto` 的 `units/lease`：只做「本会话有等待件时周期续 hub lease」这一件事，
 * 不注册工具/命令、不依赖 pi-session-inject。
 *   - 经 `pi.auto.runtime.v1` 共享槽的 waiting port 查 timer/bg 计数；
 *   - 经共享槽的 change listeners 跟随等待件/开关变化（`addWaitingChangeListener`）；
 *   - 只读盘上的 `session-<pid>.json`（keepAlive/sessionId），不写状态根。
 * 严格门槛安全阀（`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN` + http(s)）见 `src/lease.ts`，保留原语义。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { addWaitingChangeListener, getWaitingUnit, inChildProcess, readState, readWaitingEntriesForSession, validExpectWake } from "pi-auto-core";

import { createLeaseUnit } from "../src/lease.ts";
import { createSessionLivenessRegistration } from "../src/liveness.ts";

interface CountableWaitingUnit {
	count?: () => number;
}

export default function (pi: ExtensionAPI) {
	// 子代理 / async runner 不续 lease（与 pi-auto 的早退同口径）。
	if (inChildProcess()) return;

	const timerCount = (): number => (getWaitingUnit("timer") as CountableWaitingUnit | undefined)?.count?.() ?? 0;
	const bgCount = (): number => (getWaitingUnit("bg") as CountableWaitingUnit | undefined)?.count?.() ?? 0;
	const currentSessionId = (): string => readState(process.pid)?.sessionId ?? "unknown";
	// Q5：keepAlive && timer+bg>0 或有效 expectWake>0（keepAlive=false 也续租；过期/撤回即停）。
	const hasWaiting = (): boolean => {
		const state = readState(process.pid);
		if (state?.keepAlive === true && timerCount() + bgCount() > 0) return true;
		const sid = typeof state?.sessionId === "string" ? state.sessionId.trim() : "";
		if (!sid) return false;
		const entries = readWaitingEntriesForSession(process.pid, sid);
		return validExpectWake(entries, Date.now()).length > 0;
	};
	const lease = createLeaseUnit({ sessionId: currentSessionId, hasWaiting });
	// A2：新宿主走通用后台工作 provider（按会话注册/注销）；旧宿主才回退 HTTP lease。
	const liveness = createSessionLivenessRegistration({ sessionId: currentSessionId, isActive: hasWaiting });

	const refresh = (): void => {
		const livenessState = liveness.sync();
		if (livenessState.available) {
			// 宿主有通用 provider：由它保持后台工作状态，不再额外发 HTTP lease。
			lease.dispose();
			return;
		}
		lease.refresh();
	};

	// 等待件变化（timer/bg 注册的 onChange 与 pi-auto 的状态变化点都走共享槽）⇒ 刷新注册/心跳句柄。
	const unsubscribe = addWaitingChangeListener(() => refresh());

	pi.on("session_start", async () => {
		refresh();
	});

	// waiting 文件可能由外部进程/taskboard CLI 写：会话边界/工具轮末再对齐一次（幂等）。
	pi.on("turn_end", async () => {
		refresh();
	});
	pi.on("agent_settled", async () => {
		refresh();
	});

	pi.on("session_shutdown", async () => {
		unsubscribe();
		liveness.dispose();
		lease.dispose();
	});
}
