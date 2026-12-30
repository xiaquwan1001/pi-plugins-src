/**
 * pi-taskboard 的只读契约出口（`pi-taskboard/contract`）：
 * 「这个会话正在认领/持有哪条任务」——给 pi-mailbox 等外部只读消费方用，不写库、不建库、不改租约。
 *
 * 真源是任务板 SQLite（`<stateRoot>/board.db`，stateRoot 与 `paths.mjs` 同口径：`PI_TASKBOARD_STATE`
 * > `<agentDir>/state/taskboard`），来源两张表：
 *   - `leases`（单方任务的 doing/reserved 租约，`session_id`/`pid`/`proc_start` 指向认领会话）；
 *   - `task_members`（多方任务里 `state='doing'` 的成员槽，同样带 `session_id`/`pid`/`proc_start`）。
 * 只返回未终态且未归档任务；先按 sessionId 精确匹配，没命中才按 pid + procStart 兜底
 * （presence 缺 sessionId 时也用；pid 命中但 procStart 不符视为 pid 复用，不猜）。
 * 任何读失败/表缺失/坏数据一律返回 `[]` / `null`（fail-open，调用方按旧模式处理）。
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { agentDir, expandHome } from "pi-plugin-kit";

export const TASKBOARD_CONTRACT_API_VERSION = 1;

/** 与 paths.mjs#stateRoot 同口径：`PI_TASKBOARD_STATE` 覆盖，否则 `<agentDir>/state/taskboard`。 */
export function taskboardStateRoot(env = process.env) {
	const override = typeof env?.PI_TASKBOARD_STATE === "string" ? env.PI_TASKBOARD_STATE.trim() : "";
	return path.resolve(override ? expandHome(override, env) : path.join(agentDir(env), "state", "taskboard"));
}

export function taskboardDbFile(env = process.env) {
	return path.join(taskboardStateRoot(env), "board.db");
}

const LEASE_COLUMNS = `l.task_id, l.attempt, l.session_id, l.pid, l.proc_start, l.owner,
	l.claimed_at, l.transport, l.run_id,
	t.title, t.state AS task_state, t.board, t.cwd, t.progress, t.updated_at`;
const MEMBER_COLUMNS = `m.task_id, m.member_id, m.attempt, m.session_id, m.pid, m.proc_start, m.owner,
	m.progress, m.claimed_at, m.state AS member_state,
	t.title, t.state AS task_state, t.board, t.cwd, t.updated_at`;
const ACTIVE_TASK = "t.state NOT IN ('done','failed','cancelled') AND t.archived_at IS NULL";

function leaseClaims(db, where, args) {
	const sql = `SELECT ${LEASE_COLUMNS}
		FROM leases l JOIN tasks t ON t.id = l.task_id
		WHERE ${ACTIVE_TASK} AND ${where}
		ORDER BY CASE t.state WHEN 'doing' THEN 0 WHEN 'reserved' THEN 1 ELSE 2 END,
			COALESCE(t.updated_at, '') DESC, COALESCE(l.claimed_at, '') DESC`;
	return db.prepare(sql).all(...args).map((row) => ({
		source: "taskboard",
		taskId: String(row.task_id),
		memberId: null,
		title: String(row.title ?? "").trim(),
		state: String(row.task_state ?? ""),
		claimState: String(row.task_state ?? ""),
		attempt: Number(row.attempt) || 0,
		sessionId: typeof row.session_id === "string" && row.session_id ? row.session_id : null,
		pid: row.pid === null || row.pid === undefined ? null : Number(row.pid),
		progress: Number(row.progress) || 0,
		board: row.board ?? null,
		cwd: row.cwd ?? null,
		updatedAt: row.updated_at ?? null,
		...(row.transport ? { transport: row.transport } : {}),
	}));
}

function memberClaims(db, where, args) {
	const sql = `SELECT ${MEMBER_COLUMNS}
		FROM task_members m JOIN tasks t ON t.id = m.task_id
		WHERE ${ACTIVE_TASK} AND m.state = 'doing' AND ${where}
		ORDER BY CASE t.state WHEN 'doing' THEN 0 ELSE 1 END,
			COALESCE(t.updated_at, '') DESC, COALESCE(m.claimed_at, '') DESC`;
	return db.prepare(sql).all(...args).map((row) => ({
		source: "taskboard",
		taskId: String(row.task_id),
		memberId: String(row.member_id),
		title: String(row.title ?? "").trim(),
		state: String(row.task_state ?? ""),
		claimState: String(row.member_state ?? ""),
		attempt: Number(row.attempt) || 0,
		sessionId: typeof row.session_id === "string" && row.session_id ? row.session_id : null,
		pid: row.pid === null || row.pid === undefined ? null : Number(row.pid),
		progress: Number(row.progress) || 0,
		board: row.board ?? null,
		cwd: row.cwd ?? null,
		updatedAt: row.updated_at ?? null,
	}));
}

function dedupe(claims) {
	const seen = new Set();
	const out = [];
	for (const claim of claims) {
		const key = `${claim.taskId}:${claim.memberId ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(claim);
	}
	return out;
}

/**
 * 列出会话当前持有的任务（只读）。没有 sessionId 且没有正整数 pid ⇒ `[]`。
 * 先按 sessionId 查 leases/members；若一条都没有且给了 pid，再按 pid 查（带 procStart 防复用判断）。
 *
 * @param {{sessionId?:string, pid?:number, procStart?:string|null}} [target]
 * @param {{env?:Record<string,string|undefined>, file?:string, now?:number}} [opts]
 */
export function listTaskboardClaims(target = {}, opts = {}) {
	const sessionId = typeof target?.sessionId === "string" ? target.sessionId.trim() : "";
	const pid = Number.isInteger(target?.pid) && target.pid > 0 ? target.pid : null;
	const procStart = typeof target?.procStart === "string" && target.procStart.trim() ? target.procStart.trim() : "";
	if (!sessionId && !pid) return [];
	const env = opts.env ?? process.env;
	const file = typeof opts.file === "string" && opts.file.trim() ? opts.file : taskboardDbFile(env);
	if (!fs.existsSync(file)) return [];
	let db;
	try {
		db = new DatabaseSync(file, { readOnly: true });
	} catch {
		return [];
	}
	try {
		if (sessionId) {
			const where = "((l.session_id IS NOT NULL AND l.session_id <> '' AND l.session_id = ?))";
			const leases = leaseClaims(db, where, [sessionId]);
			const mWhere = "((m.session_id IS NOT NULL AND m.session_id <> '' AND m.session_id = ?))";
			const members = memberClaims(db, mWhere, [sessionId]);
			const combined = dedupe([...leases, ...members]);
			if (combined.length) return combined;
		}
		if (pid) {
			const extra = procStart ? " AND (l.proc_start IS NULL OR l.proc_start = '' OR l.proc_start = ?)" : "";
			const leaseArgs = procStart ? [pid, procStart] : [pid];
			const leases = leaseClaims(db, `l.pid = ?${extra}`, leaseArgs);
			const mExtra = procStart ? " AND (m.proc_start IS NULL OR m.proc_start = '' OR m.proc_start = ?)" : "";
			const mArgs = procStart ? [pid, procStart] : [pid];
			const members = memberClaims(db, `m.pid = ?${mExtra}`, mArgs);
			return dedupe([...leases, ...members]);
		}
		return [];
	} catch {
		return [];
	} finally {
		try {
			db.close();
		} catch {
			/* ignore */
		}
	}
}

/** 单条版本：第一条当前任务归属；查不到返回 `null`。 */
export function readTaskboardClaim(target = {}, opts = {}) {
	return listTaskboardClaims(target, opts)[0] ?? null;
}
