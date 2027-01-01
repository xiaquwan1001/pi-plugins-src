// core/tasks-write/meta.mjs —— 元数据更新与已完成任务轮回归档。
import { parseKickoffModel } from "pi-plugin-kit";
import { openWriteDb, withTx } from "../../db.mjs";
import { hasMemberInput, retiredMembers, inputError, stateError } from "../../errors.mjs";
import {
	LIMITS,
	iso,
	boardForCwd,
	parseLevel,
	parseWhen,
	parseConstraintSpecs,
	appendEvent,
	decorate,
	requireTask,
} from "../state.mjs";
import { refreshPointers } from "../tx.mjs";

export function updateTask(id, input = {}, opts = {}) {
	if (hasMemberInput(input, opts)) return retiredMembers();
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	try {
		const result = withTx(db, () => {
			const found = requireTask(db, id, { allowReserved: true });
			if (found.error) return found.error;
			if (found.task.archived_at) return stateError("task-archived", `task ${id} is archived; cannot update`);
			const sets = [];
			const args = [];
			const changed = {};
			if (input.model !== undefined) {
				if (!["new", "todo", "follow-up", "blocked", "failed"].includes(found.task.state)) {
					return stateError("invalid-state", "model can only change before a dispatch or retry");
				}
				if (input.model !== "none" && !parseKickoffModel(input.model)) {
					return inputError("invalid-model", "expected exact provider/model ID or none");
				}
				const model = input.model === "none" ? null : input.model;
				sets.push("model = ?");
				args.push(model);
				changed.model = model;
			}
			if (input.level !== undefined) {
				const parsed = parseLevel(input.level);
				if (parsed.error) return inputError("invalid-level", parsed.error);
				sets.push("level = ?");
				args.push(parsed.level);
				changed.level = parsed.level;
			}
			if (input.priority !== undefined) {
				const p = Number(input.priority);
				if (!Number.isInteger(p)) return inputError("invalid-priority", "priority must be an integer");
				sets.push("priority = ?");
				args.push(p);
				changed.priority = p;
			}
			if (input.title !== undefined) {
				const title = String(input.title).trim();
				if (!title || title.length > LIMITS.titleChars) return inputError("invalid-title", `title must be 1..${LIMITS.titleChars} chars`);
				sets.push("title = ?");
				args.push(title);
				changed.title = title;
			}
			if (input.acceptance !== undefined) {
				const acceptance = String(input.acceptance ?? "").trim();
				if (Buffer.byteLength(acceptance, "utf8") > LIMITS.acceptanceBytes) {
					return inputError("invalid-acceptance", `acceptance must be ≤${LIMITS.acceptanceBytes} bytes`);
				}
				sets.push("acceptance = ?");
				args.push(acceptance);
				changed.acceptance = acceptance;
			}
			if (input.dueAt !== undefined || input.expiresAt !== undefined) {
				if (input.dueAt !== undefined) {
					const parsed = parseWhen(input.dueAt, "due-at");
					if (parsed.error) return inputError("invalid-due-at", parsed.error);
					sets.push("due_at = ?");
					args.push(parsed.value);
					changed.dueAt = parsed.value;
				}
				if (input.expiresAt !== undefined) {
					const parsed = parseWhen(input.expiresAt, "expires-at");
					if (parsed.error) return inputError("invalid-expires-at", parsed.error);
					sets.push("expires_at = ?");
					args.push(parsed.value);
					changed.expiresAt = parsed.value;
				}
			}
			if (input.constraints !== undefined || input.requires !== undefined) {
				const parsed = parseConstraintSpecs(input.constraints ?? input.requires);
				if (parsed.error) return inputError("invalid-constraint", parsed.error);
				sets.push("constraints_json = ?");
				args.push(JSON.stringify(parsed.constraints));
				changed.constraints = parsed.constraints;
			}
			if (sets.length === 0) return inputError("invalid-input", "update requires at least one of: level, priority, dueAt, expiresAt, title, acceptance, constraints, model");
			sets.push("updated_at = ?", "version = version + 1");
			args.push(iso(now));
			db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
			appendEvent(db, { now, board: found.task.board, taskId: id, event: "update", actor: input.actor ?? input.owner ?? null, detail: changed });
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
		if (result && result.ok !== false) refreshPointers(db, env, now, result.task?.board ? { board: result.task.board } : {});
		return result;
	} finally {
		if (own) db.close();
	}
}

/**
 * 轮回已完成任务：把终态任务按保留策略移出活跃面（只置 archived_at，不删行、不删 events）。
 * 默认策略：每 board 保留最近 10 条已完成，且完成超过 3 天才归档（两者同时满足才归档）。
 * 只给 --keep 或只给 --older-than 时，另一条件退化为 0（即只按该条判）。
 */
export function rotateTasks(input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	const hasKeep = input.keep !== undefined && input.keep !== null && input.keep !== "";
	const hasOlder = (input.olderThan !== undefined && input.olderThan !== null && input.olderThan !== "") || (input.olderThanDays !== undefined && input.olderThanDays !== null && input.olderThanDays !== "");
	let keep = hasKeep ? Number(input.keep) : 10;
	let olderDays = hasOlder ? Number(input.olderThan ?? input.olderThanDays) : 3;
	if (!hasKeep && !hasOlder) {
		keep = 10;
		olderDays = 3;
	} else if (hasKeep && !hasOlder) olderDays = 0;
	else if (!hasKeep && hasOlder) keep = 0;
	if (!Number.isInteger(keep) || keep < 0) return inputError("invalid-keep", "keep must be a non-negative integer");
	if (!Number.isFinite(olderDays) || olderDays < 0) return inputError("invalid-older-than", "older-than must be a non-negative number of days");
	try {
		const result = withTx(db, () => {
			let board = input.board;
			if (!board && input.cwd) {
				try {
					board = boardForCwd(input.cwd);
				} catch (error) {
					return inputError("invalid-cwd", String(error?.message ?? error));
				}
			}
			// 防御跨项目泄露：缺 board/cwd 时绝不轮转全库各板。
			if (!board) return inputError("invalid-scope", "rotate requires --cwd or --board (refusing to rotate all boards)");
			const args = [];
			let sql = "SELECT * FROM tasks WHERE archived_at IS NULL AND state IN ('done','failed','cancelled') AND NOT EXISTS (SELECT 1 FROM task_members m WHERE m.task_id=tasks.id)";
			if (board) {
				sql += " AND board = ?";
				args.push(board);
			}
			const rows = db.prepare(sql).all(...args);
			const byBoard = new Map();
			for (const row of rows) {
				if (!byBoard.has(row.board)) byBoard.set(row.board, []);
				byBoard.get(row.board).push(row);
			}
			const cutoff = now - olderDays * 86400 * 1000;
			const rotated = [];
			for (const list of byBoard.values()) {
				list.sort((a, b) => {
					const ta = Date.parse(a.finished_at ?? a.updated_at ?? a.created_at ?? 0) || 0;
					const tb = Date.parse(b.finished_at ?? b.updated_at ?? b.created_at ?? 0) || 0;
					return tb - ta || Number(b.seq) - Number(a.seq);
				});
				for (let i = 0; i < list.length; i += 1) {
					const row = list[i];
					if (i < keep) continue;
					const finished = Date.parse(row.finished_at ?? row.updated_at ?? row.created_at ?? 0) || 0;
					if (olderDays > 0 && finished > cutoff) continue;
					db.prepare("UPDATE tasks SET archived_at = ?, updated_at = ?, version = version + 1 WHERE id = ?").run(iso(now), iso(now), row.id);
					appendEvent(db, {
						now,
						board: row.board,
						taskId: row.id,
						attempt: null,
						event: "rotate",
						actor: input.actor ?? null,
						detail: { archivedAt: iso(now), finishedAt: row.finished_at ?? null, keep, olderDays },
					});
					rotated.push(row.id);
				}
			}
			return { ok: true, rotated, count: rotated.length, policy: { keep, olderDays } };
		});
		if (result && result.ok !== false && result.rotated?.length) {
			const boards = new Set();
			for (const id of result.rotated) {
				const row = db.prepare("SELECT board FROM tasks WHERE id = ?").get(id);
				if (row?.board) boards.add(row.board);
			}
			refreshPointers(db, env, now, { boards: [...boards] });
		}
		return result;
	} finally {
		if (own) db.close();
	}
}

