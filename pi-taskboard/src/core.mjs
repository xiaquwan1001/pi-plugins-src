// core.mjs —— 任务板机械核心的对外 barrel：实现在 src/core/ 子模块，导出名与行为保持不变。
export {
	STATES,
	TERMINAL,
	ROLES,
	LEVELS,
	DEFAULT_LEVEL,
	LIMITS,
	iso,
	hostName,
	boardForCwd,
	parseTtlSec,
	parseLevel,
	parseWhen,
	normalizeEvidence,
	clampSummary,
	parseLockSpecs,
	boardMaxParallel,
	boardEnabled,
	createTask,
	listTasks,
	showTask,
	claimTask,
	heartbeatTask,
	handoffTask,
	progressTask,
	completeTask,
	failTask,
	blockTask,
	releaseTask,
	promoteTask,
	reopenTask,
	cancelTask,
	updateTask,
	rotateTasks,
	depTask,
	setBoardConfig,
	boardAutoDispatch,
	setResourceCapacity,
	listResources,
	setResourceProbe,
	listResourceProbes,
	removeResourceProbe,
	checkTask,
	checkTaskConstraints,
	brief,
	touchSessionLeases,
} from "./core/lifecycle.mjs";
export { flushNotifications, NOTIFY_OUTBOX_DEADLINE_MS } from "./core/notify.mjs";
export { advanceTask, continueTask } from "./core/tasks-write/rounds.mjs";
export { reviewTask } from "./core/review.mjs";
export { resumeTask } from "./core/worker-resume.mjs";
export { reapExpired, reclaimTask } from "./core/reap.mjs";
export { dispatchTasks, buildWorkerBrief, AUTO_DISPATCH_ACTIONS, autoDispatchAfterWrite } from "./core/dispatch.mjs";
export { reportRefForDispatch, reportForTask, taskReportRef, readTaskReport } from "./core/report.mjs";
export { formatTaskTag, formatClaimText, formatListText, formatShowText, formatResultText, formatDispatchText } from "./core/format.mjs";
export { openDb } from "./db.mjs";
