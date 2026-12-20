// core/tasks-write.mjs —— 任务生命周期写路径显式 barrel：实现拆在 tasks-write/*.mjs（导出名保持不变）。
// createTask 在这里加一层薄包装：它自己走 withTx（不经 runWrite），提交后按新 `create` event 投递回调旁路
// （幂等重放 / 无回调配置时零额外副作用；回调失败只审计不影响创建结果）。
import { openDb } from "../db.mjs";
import { dispatchCreateEvent } from "./callback.mjs";
import { createTask as createTaskCore } from "./tasks-write/create.mjs";

export function createTask(input, opts = {}) {
	const result = createTaskCore(input, opts);
	if (!result || result.ok === false || result.idempotent_replay) return result;
	try {
		const env = opts.env ?? process.env;
		const now = opts.now ?? Date.now();
		const db = opts.db ?? openDb({ env });
		try {
			dispatchCreateEvent(db, { env, now, taskId: result.task?.id });
		} finally {
			if (!opts.db) db.close();
		}
	} catch {
		/* 回调是旁路：失败不影响创建结果 */
	}
	return result;
}

export { claimTask, heartbeatTask } from "./tasks-write/claim.mjs";
export { progressTask } from "./tasks-write/progress.mjs";
export { completeTask, failTask, blockTask } from "./tasks-write/finish.mjs";
export { releaseTask, promoteTask, reopenTask, cancelTask } from "./tasks-write/lifecycle.mjs";
export { updateTask, rotateTasks } from "./tasks-write/meta.mjs";
export { depTask } from "./tasks-write/deps.mjs";
