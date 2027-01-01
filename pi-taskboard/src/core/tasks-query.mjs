// core/tasks-query.mjs —— 任务查询路径（list/show，只读）。
import { withQueryDb, withRead } from "../db.mjs";
import { inputError, stateError } from "../errors.mjs";
import { realCwd } from "../paths.mjs";
import {
	ORDER_SQL,
	iso,
	boardForCwd,
	parseLevel,
	decorate,
	boardEnabled,
	safeJson,
	parseSpawnCooldown,
	locksAvailable,
	parseLocksJson,
	resolveClock,
} from "./state.mjs";
import { INTENTS, roundHistory } from "./rounds.mjs";
import { checkTaskConstraints } from "./constraints.mjs";

export function listTasks(filter = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const clock = resolveClock(opts);
	const now = clock();
	if (filter.intent !== undefined && !INTENTS.includes(filter.intent)) return inputError("invalid-intent", `intent must be ${INTENTS.join("|")}`);
	const constraintCache = new Map();
	return withQueryDb(opts, db => {
		const result = withRead(db, () => {
			let board = filter.board;
			let cwdReal = null;
			if (!board && filter.cwd) {
				try {
					board = boardForCwd(filter.cwd);
					cwdReal = realCwd(filter.cwd);
				} catch (error) {
					return inputError("invalid-cwd", String(error?.message ?? error));
				}
			}
			// 防御跨项目泄露：缺 board 且缺 cwd 时绝不返回全库任务。
			if (!board) return inputError("invalid-scope", "list requires --cwd or --board (refusing to list all boards)");
			const where = [];
			const args = [];
			if (board) {
				// `list --cwd DIR`：该 cwd 推导 board 的任务 + 在本仓有成员槽的任务（旧单方任务行为不变）。
				if (cwdReal) {
					where.push("(board = ? OR EXISTS (SELECT 1 FROM task_members m WHERE m.task_id = tasks.id AND m.cwd = ?))") ;
					args.push(board, cwdReal);
				} else {
					where.push("board = ?");
					args.push(board);
				}
			}
			if (filter.state) {
				where.push("state = ?");
				args.push(filter.state);
			}
			if (filter.role) {
				where.push("role = ?");
				args.push(filter.role);
			}
			if (filter.level) {
				const parsed = parseLevel(filter.level);
				if (parsed.error) return inputError("invalid-level", parsed.error);
				where.push("level = ?");
				args.push(parsed.level);
			}
			if (filter.archived !== true) {
				where.push("archived_at IS NULL");
			}
			if (filter.all !== true && !filter.state) {
				where.push("state NOT IN ('done','failed','cancelled')");
			}
			if (filter.due === true || filter.overdue === true) {
				where.push("due_at IS NOT NULL AND due_at <= ? AND state NOT IN ('done','failed','cancelled')");
				args.push(iso(now));
			}
			if (filter.stale === true) {
				where.push("expires_at IS NOT NULL AND expires_at <= ? AND state NOT IN ('done','failed','cancelled')");
				args.push(iso(now));
			}
			let sql = "SELECT * FROM tasks";
			if (where.length) sql += ` WHERE ${where.join(" AND ")}`;
			sql += ` ORDER BY ${ORDER_SQL}`;
			const rows = db?.prepare(sql).all(...args) ?? [];
			let tasks = rows.map((r) => decorate(db, r, { now }));
			if (filter.intent !== undefined) tasks = tasks.filter(t => t.followup?.intent === filter.intent);
			if (filter.ready === true) tasks = tasks.filter((t) => t.ready && boardEnabled(db, t.board));
			let pendingDispatchable = null;
			if (filter.dispatchable === true) {
				pendingDispatchable = [];
				for (const t of tasks) {
					if (!t.ready || !boardEnabled(db, t.board)) continue;
					if (parseSpawnCooldown(t.queue_reason, now)) continue;
					const row = rows.find((r) => r.id === t.id);
					const lockCheck = locksAvailable(db, parseLocksJson(row?.locks_json));
					t.locks_available = lockCheck.ok;
					if (!lockCheck.ok) continue;
					pendingDispatchable.push({ task: t, row });
				}
				tasks = [];
			}
			if (filter.new === true) tasks = tasks.filter((t) => t.state === "new");
			return { ok: true, tasks, now, ...(pendingDispatchable ? { pendingDispatchable } : {}) };
		});
		if (result.pendingDispatchable) {
			const out = [];
			for (const { task: t, row } of result.pendingDispatchable) {
				// 探针在只读事务之外求值。
				const check = checkTaskConstraints(db, row, { env, cache: constraintCache, clock });
				t.constraint_check = check;
				if (check.ok) out.push(t);
			}
			result.tasks = out;
			delete result.pendingDispatchable;
		}
		return result;
	});
}

export function showTask(id, opts = {}) {
	const now = opts.now ?? Date.now();
	return withQueryDb(opts, db => {
		return withRead(db, () => {
			const row = db?.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			if (!row) return stateError("task-not-found", `task not found: ${id}`);
			const task = decorate(db, row, { now });
			const events = db
				.prepare("SELECT id, ts, attempt, event, actor, detail, member_id FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 20")
				.all(id)
				.reverse()
				.map((e) => {
					const { member_id, ...rest } = e;
					const mapped = { ...rest, detail: e.detail ? safeJson(e.detail) : null };
					if (member_id) mapped.member_id = member_id;
					return mapped;
				});
			const rounds = roundHistory(db, id);
			return { ok: true, task, events, ...(rounds.length ? { roundHistory: rounds } : {}) };
		});
	});
}

