/**
 * 内部测试/仓内契约门面：测试与跨仓契约门只认这里（文件内部结构可以动，这里的面尽量不动）。
 *
 * 这里只导出**纯函数 / 文件契约**（不导出 pi 宿主对象，也不导出单元闭包）。
 * 共享运行时（状态根/会话状态/唤醒合并/判活契约）已迁到 `pi-auto-core`，这里按原名字转出；
 * 对外发布的只读判活契约出口是 `pi-auto-core/contract`（`pi-auto-unattended/contract` 已退役删除，
 * 本文件仅作内部测试/仓内契约门面，不再经 `package.json` exports 暴露）。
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
	waitingBySessionDir,
	waitingBySessionPath,
	waitingPath,
	WAITING_GRACE_MS,
	WAITING_SOURCES,
	WAITING_CONTRACT_VERSION,
	readWaitingBySessionEnvelope,
	readWaitingEnvelope,
	readWaitingEntries,
	readWaitingEntriesForSession,
	resolveSessionPid,
	sortEntries,
	validExpectWake,
	waitingRoot,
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
export {
	classifyError,
	errorNudgeMode,
	gatewayNudgeDelayMs,
	lastAssistantError,
	lastAssistantTurn,
	lastTurnError,
} from "./policy/error-class.ts";
export {
	ERROR_ATTEMPT_BUDGET_DEFAULT,
	errorAttemptBudget,
	errorNudgeText,
	nudgeDelay,
} from "./units/session/nudge.ts";
