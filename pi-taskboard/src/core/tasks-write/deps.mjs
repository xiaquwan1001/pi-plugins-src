// core/tasks-write/deps.mjs —— 任务依赖增删与环检测。
import { openWriteDb, withTx } from "../../db.mjs";
import { inputError } from "../../errors.mjs";
import {
	iso,
	appendEvent,
	decorate,
	requireTask,
	depsOf,
} from "../state.mjs";
import { refreshPointers } from "../tx.mjs";

function depCycle(db, taskId, newDep) {
	// 新加 taskId -> newDep 后是否有环：从 newDep 出发沿 depends_on 能否回到 taskId。
	const seen = new Set();
	const stack = [newDep];
	while (stack.length) {
		const cur = stack.pop();
		if (cur === taskId) return true;
		if (seen.has(cur)) continue;
		seen.add(cur);
		for (const d of depsOf(db, cur)) stack.push(d);
	}
	return false;
}

export function depTask(id, depId, action, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	try {
		const result = withTx(db, () => {
			const found = requireTask(db, id);
			if (found.error) return found.error;
			if (action === "add") {
				if (id === depId) return inputError("invalid-deps", "task cannot depend on itself");
				if (!db.prepare("SELECT id FROM tasks WHERE id = ?").get(depId)) return inputError("invalid-deps", `dependency not found: ${depId}`);
				if (depCycle(db, id, depId)) return inputError("invalid-deps", `dependency cycle: ${id} -> ${depId}`);
				db.prepare("INSERT OR IGNORE INTO task_deps(task_id, depends_on) VALUES (?,?)").run(id, depId);
			} else {
				db.prepare("DELETE FROM task_deps WHERE task_id = ? AND depends_on = ?").run(id, depId);
			}
			db.prepare("UPDATE tasks SET updated_at = ?, version = version + 1 WHERE id = ?").run(iso(now), id);
			appendEvent(db, { now, board: found.task.board, taskId: id, event: `dep.${action}`, actor: opts.actor ?? null, detail: { dep: depId } });
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
		if (result && result.ok !== false) refreshPointers(db, env, now, result.task?.board ? { board: result.task.board } : {});
		return result;
	} finally {
		if (own) db.close();
	}
}
