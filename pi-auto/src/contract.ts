/**
 * 稳定公共出口：测试与跨仓契约门只认这里（文件内部结构可以动，这里的面尽量不动）。
 *
 * 这里只导出**纯函数 / 文件契约**（不导出 pi 宿主对象，也不导出单元闭包）。
 * 共享运行时（状态根/会话状态/唤醒合并/判活契约）已迁到 `pi-auto-core`，这里按原名字转出；
 * 包对外 ABI 出口仍是 `pi-auto-unattended/contract`（`src/contract.mjs`）。
 * 加新名字前先确认消费方，别再把内部类型整片漏出去。
 */
export {
	AUTO_API_VERSION,
	CONTRACT_VERSION,
	DEFAULT_BG_TIMEOUT_MS,
	REHYDRATE_MAX_AGE_MS,
	agentDirOf,
	audit,
	autoRoot,
	bgIndexPath,
	bootConsumedRoot,
	coalesceMs,
	createWaker,
	cwdTag,
	describeSession,
	formatLocal,
	inChildProcess,
	inheritPolicyFor,
	initialKeepAlive,
	localDate,
	mergeWakes,
	nextMarkerPath,
	nextMarkerRoot,
	parentSessionOf,
	parseAfter,
	procStartTime,
	pruneDeadSessionStates,
	readAutoState,
	readBgEntries,
	readJson,
	readState,
	readTimerEntries,
	rehydrateState,
	removeState,
	sessionParked,
	shellQuote,
	statePath,
	timersPath,
	waitingPath,
	WAITING_SOURCES,
	WAITING_CONTRACT_VERSION,
	readWaitingEnvelope,
	readWaitingEntries,
	readWaitingEntriesForSession,
	removeWaitingEntries,
	resolveSessionPid,
	sortEntries,
	validExpectWake,
	waitingRoot,
	writeWaitingEntry,
	writeWaitingForSession,
	writeJsonAtomic,
	writeState,
} from "pi-auto-core";
export {
	HANDOFF_DEFAULT_AT,
	HANDOFF_DEFAULT_THRESHOLDS,
	handoffCoolingDown,
	handoffMode,
	handoffStage,
	handoffThreshold,
	handoffThresholds,
} from "./policy/handoff-policy.ts";
export { evaluateHandoff, evaluateNight, nextNightAt, nightMinute, nightText, reminderInput, todayKey } from "./policy/reminder.ts";
export { classifyError, errorNudgeMode, gatewayNudgeDelayMs, lastAssistantError } from "./policy/error-class.ts";
export {
	IDLE_NUDGE_DEFAULT_MS,
	errorNudgeText,
	idleNudgeDelay,
	idleNudgeMax,
	idleNudgeMs,
	nudgeDelay,
} from "./units/session/idle.ts";
