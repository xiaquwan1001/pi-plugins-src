/**
 * 只读「判活」契约（`pi-auto-unattended/contract`）出口：
 * 实现已随共享运行时移到 `pi-auto-core/contract`，这里按原 ABI 显式转出（v3 additive：waiting/expectWake；
 * v4 additive：判活/回收派生层 normalizeAutoDetail/parkedStateOf/... 与 PARKED_GRACE_MS/WAITING_GRACE_MS/OFF_IDLE_MS；
 * v1/v2/v3 字段/形状不变）。
 */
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
} from "pi-auto-core/contract";
export {
	WAITING_GRACE_MS,
	WAITING_SOURCES,
	WAITING_CONTRACT_VERSION,
	pruneWaiting,
	readWaitingBySessionEnvelope,
	readWaitingEnvelope,
	readWaitingEntries,
	readWaitingEntriesForSession,
	removeWaitingEntries,
	resolveSessionPid,
	sortEntries,
	validExpectWake,
	waitingBySessionDir,
	waitingBySessionPath,
	waitingRoot,
	writeWaitingEntry,
	writeWaitingForSession,
} from "pi-auto-core/contract";
