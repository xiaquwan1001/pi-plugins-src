/**
 * pi-auto-core —— pi-auto 家族的共享运行时（L1 库，非扩展：无 `pi.extensions`、不注册工具/命令/事件）。
 *
 * 承接 pi-auto / pi-auto-timer / pi-auto-bg / pi-auto-lease 共用的一套：
 *   - 状态根与审计（`autoRoot` / `statePath` / `audit`）
 *   - 会话状态契约（`AutoState` / `readState` / `writeState` / `pruneDeadSessionStates`）
 *   - 进程内投递（`createWaker` / 合并窗口）与定时句柄（`once`/`every`/`cancel`/`guard`）
 *   - 只读判活契约（`AUTO_API_VERSION=4` / `describeSession` / `sessionParked` / 判活派生层，见 `contract.mjs`）
 *   - 跨扩展共享槽（共享 waker、waiting port、等待件变化监听多播 + 旧 changeHandler 兼容），供各独立扩展在同一进程内协作。
 *   - `session_start` 的共享纯函数（策略判定 / 收养计划 / 审计载荷拼装，见 `src/session-start.mjs`）与
 *     等待件对齐单一入口 `reconcileWaitingUnits`（见 `src/reconcile.mjs`）。
 */
export {
	agentDir,
	audit,
	auditLegacyOnce,
	bootConsumedRoot,
	cwdTag,
	formatLocal,
	inChildProcess,
	localDate,
	nextMarkerPath,
	nextMarkerRoot,
	pidAlive,
	procStartTime,
	readJson,
	shellQuote,
	writeJsonAtomic,
} from "./src/paths.mjs";
export {
	REHYDRATE_MAX_AGE_MS,
	clearKeepAliveState,
	createSessionScope,
	initialKeepAlive,
	pruneDeadSessionStates,
	readState,
	removeState,
	rehydrateState,
	writeState,
} from "./src/state.mjs";
export { coalesceMs, createWaker, mergeWakes } from "./src/wake.mjs";
export { cancel, every, guard, once, unref } from "./src/schedule.mjs";
export { MAX_TIMEOUT_MS, parseAfter } from "./src/duration.mjs";
export { inheritPolicyFor, parentSessionOf } from "./src/session-policy.mjs";
export { reconcileWaitingUnits } from "./src/reconcile.mjs";
export { attachWaitingUnit } from "./src/waiting-unit.mjs";
export {
	bgAdoptedAudit,
	bgPruneAudit,
	planAdoptWaiting,
	sessionStartAudit,
	sessionStartPolicy,
	statePruneAudit,
	timerAdoptedAudit,
	timerPruneAudit,
	waitAdoptedAudit,
} from "./src/session-start.mjs";
export {
	addWaitingChangeListener,
	claimSessionStartOwner,
	clearAutoControl,
	clearSharedWaker,
	clearWaitingChangeHandler,
	clearWaitingUnit,
	createSharedWake,
	getAutoControl,
	getSharedWaker,
	getWaitingUnit,
	hasSessionStartOwner,
	notifyWaitingChange,
	offerAutoControl,
	offerSharedWaker,
	registerWaitingUnit,
	releaseSessionStartOwner,
	removeWaitingChangeListener,
	setWaitingChangeHandler,
} from "./src/ports.mjs";
export {
	AUTO_API_VERSION,
	CONTRACT_VERSION,
	DEFAULT_BG_TIMEOUT_MS,
	OFF_IDLE_MS,
	PARKED_GRACE_MS,
	activeExpectWakeOf,
	agentDirOf,
	autoRoot,
	bgIndexPath,
	describeSession,
	isStaleParked,
	isStaleWaiting,
	normalizeAutoDetail,
	parkedExemptOf,
	parkedStateOf,
	readAutoState,
	readBgEntries,
	readTimerEntries,
	sessionParked,
	statePath,
	timersPath,
	wakeTimesOf,
	waitingPath,
} from "./contract.mjs";
export {
	WAITING_GRACE_MS,
	WAITING_SOURCES,
	WAITING_CONTRACT_VERSION,
	isOwnWaitingEntry,
	pruneWaiting,
	readWaitingBySessionEnvelope,
	readWaitingEnvelope,
	readWaitingEntries,
	readWaitingEntriesForSession,
	removeWaitingEntries,
	removeWaitingForSession,
	resolveSessionPid,
	sortEntries,
	validExpectWake,
	waitingBySessionDir,
	waitingBySessionPath,
	waitingRoot,
	writeWaitingEntry,
	writeWaitingForSession,
} from "./src/waiting.mjs";
