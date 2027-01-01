// core/tasks-write.mjs —— 任务生命周期写路径显式 barrel：实现拆在 tasks-write/*.mjs（导出名保持不变）。
export { createTask } from "./tasks-write/create.mjs";

export { claimTask, heartbeatTask } from "./tasks-write/claim.mjs";
export { handoffTask } from "./tasks-write/handoff.mjs";
export { progressTask } from "./tasks-write/progress.mjs";
export { completeTask, failTask, blockTask } from "./tasks-write/finish.mjs";
export { releaseTask, promoteTask, reopenTask, cancelTask } from "./tasks-write/lifecycle.mjs";
export { updateTask, rotateTasks } from "./tasks-write/meta.mjs";
export { depTask } from "./tasks-write/deps.mjs";
