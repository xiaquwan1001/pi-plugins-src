// core/tasks.mjs —— 任务生命周期 barrel：实现拆在 tasks-write.mjs / tasks-query.mjs（导出名保持不变）。
export {
	createTask,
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
} from "./tasks-write.mjs";
export { listTasks, showTask } from "./tasks-query.mjs";
