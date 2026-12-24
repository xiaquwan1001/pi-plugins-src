/**
 * pi-bash-timeout 阶段 2 的 tool 侧接线：idle 看门狗计时核心与共享包装 `withIdleWatchdog`
 * 在 `idle-watchdog.ts`；本文件保留原导出路径（显式再导出），供扩展与测试继续从 `watchdog.ts` 导入。
 */
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import type { PolicyAuditEvent } from "./policy.ts";
import { IDLE_EXIT_CODE, withIdleWatchdog } from "./idle-watchdog.ts";
import type { IdleEventInfo, IdleLimits, WatchdogClock } from "./idle-watchdog.ts";

export {
	createIdleWatchdog,
	formatIdleKillText,
	formatIdleRecoveryNote,
	formatIdleWarnText,
	IDLE_EXIT_CODE,
	IDLE_KILL_PREFIX,
	IDLE_KILL_RE,
	IDLE_WARN_PREFIX,
	idleLimitsFromConfig,
	systemClock,
} from "./idle-watchdog.ts";
export type {
	IdleEventInfo,
	IdleLimits,
	IdleWatchdog,
	IdleWatchdogInfo,
	IdleWatchdogOptions,
	WatchdogClock,
} from "./idle-watchdog.ts";

export interface WatchdogOperationsOptions {
	base: BashOperations;
	via: "tool" | "user_bash";
	/** 每次 exec 时读取当前配置的 idle 限制（热改环境变量/配置即时生效）；undefined = 本次不启看门狗。 */
	resolveIdle: (context: { command: string; cwd: string }) => IdleLimits | undefined;
	clock?: WatchdogClock;
	onAudit?: (event: PolicyAuditEvent) => void;
	onEvent?: (event: IdleEventInfo) => void;
}

/**
 * 包装任意 `BashOperations`：合并外层 signal 到内部 AbortController，加 idle 看门狗。
 *
 * 原生 local operations 收到 abort 会 `killProcessTree`；这里不自己 spawn/kill。
 * idle kill 时返回 `{exitCode: 137}`（不抛 `timeout:N`），外层 abort 仍原样抛 `aborted`。
 */
export function createWatchdogOperations(options: WatchdogOperationsOptions): BashOperations {
	return {
		exec: async (command, cwd, execOptions) =>
			withIdleWatchdog({
				command,
				cwd,
				via: options.via,
				outer: execOptions.signal,
				onData: execOptions.onData,
				limits: options.resolveIdle({ command, cwd }),
				clock: options.clock,
				onAudit: options.onAudit,
				onEvent: options.onEvent,
				idleKillResult: { exitCode: IDLE_EXIT_CODE },
				run: ({ onData, signal }) => options.base.exec(command, cwd, { ...execOptions, onData, signal }),
			}),
	};
}
