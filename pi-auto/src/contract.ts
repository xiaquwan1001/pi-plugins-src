/**
 * 稳定公共出口：测试与跨仓契约门只认这里（文件内部结构可以动，这里的面尽量不动）。
 *
 * 这里只导出**纯函数 / 文件契约**（不导出 pi 宿主对象，也不导出单元闭包）。
 *
 * 2026-12-09 收窄（PLAN S2）：不再整片 re-export，只列**当前实际被消费**的名字
 * （pi-auto/test/**、pi-mailbox/bin/contract-check.mjs；跨仓 `pi-hub` 未 import 本包）。
 * 加新名字前先确认消费方，别再把内部类型整片漏出去。
 */
export { audit, autoRoot, bootConsumedRoot, formatLocal, inChildProcess, localDate, shellQuote, statePath } from "./kit/paths.ts";
export { initialKeepAlive, pruneDeadSessionStates } from "./kit/state.ts";
export { coalesceMs, createWaker, mergeWakes } from "./kit/wake.ts";
export { parseAfter } from "./kit/duration.ts";
export { HANDOFF_DEFAULT_AT, handoffCoolingDown, handoffMode, handoffStage, handoffThreshold } from "./policy/handoff-policy.ts";
export { mechanicalBrief, renewBrief } from "./policy/handoff-brief.ts";
export { evaluateHandoff, evaluateNight, nextNightAt, nightMinute, nightText, reminderInput, todayKey } from "./policy/reminder.ts";
export { classifyError, errorNudgeMode, gatewayNudgeDelayMs, lastAssistantError } from "./policy/error-class.ts";
export { assembleBootBrief, headLines, parseBootPointers } from "./policy/boot-brief.ts";
export {
	IDLE_NUDGE_DEFAULT_MS,
	errorNudgeText,
	idleNudgeDelay,
	idleNudgeMax,
	idleNudgeMs,
	nudgeDelay,
} from "./units/session/idle.ts";
export { MAX_TIMER_MS, readTimers, timersPath } from "./units/timer/store.ts";
export { bgDeadlineAt, bgIndexPath, bgRoot, bgTimeoutMs, DEFAULT_BG_TIMEOUT_MS, readJobs, writeJobs } from "./units/bg/store.ts";
