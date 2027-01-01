// core/lifecycle.mjs —— 任务板生命周期 barrel：实现拆在 state/tx/tasks/board 子模块，导出名保持不变。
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
	appendEvent,
	notifyOfTask,
	boardMaxParallel,
	boardEnabled,
} from "./state.mjs";
export { runWrite } from "./tx.mjs";
export {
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
} from "./tasks.mjs";
export { setBoardConfig, boardAutoDispatch, setResourceCapacity, listResources, brief, touchSessionLeases } from "./board.mjs";
export { dispatchTasks, buildWorkerBrief } from "./dispatch.mjs";
export { setResourceProbe, listResourceProbes, removeResourceProbe, checkTask, checkTaskConstraints } from "./constraints.mjs";
