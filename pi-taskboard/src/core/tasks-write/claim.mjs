// core/tasks-write/claim.mjs —— 认领、租约与心跳续租。
import crypto from "node:crypto";

import { procStart } from "pi-plugin-kit";

import { openDb } from "../../db.mjs";
import { inputError, stateError } from "../../errors.mjs";
import { reapInTx } from "../reap.mjs";
import {
	DEFAULT_TTL_SEC,
	ORDER_SQL,
	iso,
	hostName,
	boardForCwd,
	parseTtlSec,
	parseLocksJson,
	appendEvent,
	waitingOn,
	leaseOf,
	decorate,
	requireTask,
	requireLease,
	locksAvailable,
	boardEnabled,
	capacityCheck,
} from "../state.mjs";
import { runWrite, syncTaskWaiting } from "../tx.mjs";

export function claimTask(input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const host = opts.host ?? hostName();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host, notifications: pending });
			const ttlSec = parseTtlSec(input.ttl, DEFAULT_TTL_SEC);
			const reserveToken = input.reserve ? String(input.reserve) : null;
			// pid===null 表示不记录 pid（独立 CLI 短命进程：只按 TTL 回收）；未提供时保持 process.pid 默认。
			let pid;
			if (input.pid === null) {
				pid = null;
			} else {
				const candidate = Number(input.pid ?? process.pid);
				pid = Number.isInteger(candidate) ? candidate : process.pid;
			}
			const proc = pid === null ? undefined : (input.procStart ?? (pid === process.pid ? procStart(process.pid) : undefined));

			let task;
			let reservation = null;
			if (reserveToken) {
				const res = db.prepare("SELECT * FROM reservations WHERE token = ?").get(reserveToken);
				if (!res) return stateError("reservation-invalid", "reservation token is invalid or expired");
				if (input.id && input.id !== res.task_id) return stateError("reservation-invalid", "reservation belongs to another task");
				const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(res.task_id);
				if (!row) return stateError("task-not-found", `task not found: ${res.task_id}`);
				if (row.state !== "reserved") return stateError("reservation-invalid", `task ${row.id} is ${row.state}, not reserved`);
				if (Date.parse(res.expires_at) <= now) return stateError("reservation-invalid", "reservation expired");
				reservation = res;
				task = row;
			} else if (input.id) {
				const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(input.id);
				if (!row) return stateError("task-not-found", `task not found: ${input.id}`);
				if (row.state === "reserved") return stateError("task-reserved", `task ${row.id} is reserved for a dispatched worker`);
				task = row;
			} else {
				let board = input.board;
				if (!board && input.cwd) {
					try {
						board = boardForCwd(input.cwd);
					} catch (error) {
						return inputError("invalid-cwd", String(error?.message ?? error));
					}
				}
				const where = ["state = 'todo'"];
				const args = [];
				if (board) {
					where.push("board = ?");
					args.push(board);
				}
				if (input.role) {
					where.push("role = ?");
					args.push(String(input.role));
				}
				const rows = db
					.prepare(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY ${ORDER_SQL}`)
					.all(...args);
				const capErr = capacityCheck(db, env, board ?? rows[0]?.board ?? "", null, input.force === true);
				if (capErr && rows.length > 0) return capErr;
				for (const row of rows) {
					if (!boardEnabled(db, row.board)) continue;
					if (row.archived_at) continue;
					if (row.expires_at && Date.parse(row.expires_at) <= now && input.force !== true) continue;
					if (waitingOn(db, row.id).length > 0) continue;
					const locks = parseLocksJson(row.locks_json);
					if (!locksAvailable(db, locks).ok) continue;
					task = row;
					break;
				}
				if (!task) return stateError("no-ready", "no claimable task ready");
			}
			if (!task) return stateError("no-ready", "no claimable task ready");
			// pump 派出的 worker 走 CLI 时拿不到 hub 会话 env：reservation 上已有 spawn 返回的 worker_session_id，
			// 用它补 lease.session_id，后续同会话调用 taskboard 工具时 touchSessionLeases 才能命中续租。
			const sessionId = input.sessionId ?? env.PI_SESSION_ID ?? reservation?.worker_session_id ?? null;
			const owner = input.owner ?? sessionId ?? (pid === null ? "cli" : `pid:${pid}`);
			const actor = owner;
			if (task.state !== "todo" && task.state !== "reserved") {
				return stateError("invalid-state", `task ${task.id} is ${task.state}, not claimable`);
			}
			if (!boardEnabled(db, task.board)) return stateError("board-disabled", `board ${task.board} is disabled`);
			if (task.archived_at) return stateError("task-archived", `task ${task.id} is archived (rotated); not claimable`);
			if (task.expires_at && Date.parse(task.expires_at) <= now && input.force !== true) {
				return stateError("task-stale", `task ${task.id} expired at ${task.expires_at} (stale; renew with taskboard update ${task.id} --expires-at <when>)`);
			}
			const waiting = waitingOn(db, task.id);
			if (waiting.length > 0) {
				return stateError("deps-unmet", `dependencies not done: ${waiting.map((w) => w.id).join(",")}`, { waiting });
			}
			const capErr = capacityCheck(db, env, task.board, task.id, input.force === true);
			if (capErr) return capErr;
			const locks = parseLocksJson(task.locks_json);
			const lockCheck = locksAvailable(db, locks);
			if (!lockCheck.ok) {
				return stateError("lock-busy", `resource ${lockCheck.resource} busy (${lockCheck.used}/${lockCheck.cap})`, { lock: lockCheck });
			}
			const nextAttempt = task.attempt + 1;
			if (reservation && reservation.attempt !== nextAttempt) {
				return stateError("reservation-invalid", "reservation attempt no longer matches task");
			}
			const token = crypto.randomBytes(16).toString("hex");
			const changed = db
				.prepare(
					"UPDATE tasks SET state = 'doing', attempt = ?, last_token = ?, version = version + 1, updated_at = ?, queue_reason = NULL WHERE id = ? AND version = ?",
				)
				.run(nextAttempt, token, iso(now), task.id, task.version);
			if (changed.changes !== 1) return stateError("claim-race", "task changed concurrently");
			db.prepare(
				"INSERT INTO leases(task_id, attempt, token, owner, session_id, pid, proc_start, host, claimed_at, heartbeat_at, expires_at, ttl_sec) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
			).run(
				task.id,
				nextAttempt,
				token,
				owner,
				sessionId,
				pid,
				proc ?? null,
				host,
				iso(now),
				iso(now),
				iso(now + ttlSec * 1000),
				ttlSec,
			);
			for (const lock of locks) {
				db.prepare("INSERT INTO resource_locks(resource, task_id, token, amount) VALUES (?,?,?,?)").run(
					lock.resource,
					task.id,
					token,
					lock.amount,
				);
			}
			if (reservation) db.prepare("DELETE FROM reservations WHERE task_id = ?").run(task.id);
			appendEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: nextAttempt,
				event: "claim",
				actor,
				detail: { owner, sessionId, ttlSec, reserved: Boolean(reservation), locks },
			});
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
			const lease = leaseOf(db, task.id);
			const decorated = decorate(db, fresh, { now });
			decorated.token = token;
			decorated.lease = lease;
			return { ok: true, task: decorated, token, attempt: nextAttempt, ttlSec };
		});
	} finally {
		if (own) db.close();
	}
}

export function heartbeatTask(id, token, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const host = opts.host ?? hostName();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const result = runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host, notifications: pending });
			const found = requireTask(db, id);
			if (found.error) return found.error;
			const leaseAns = requireLease(db, found.task, token);
			if (leaseAns.error) return leaseAns.error;
			const ttlSec = parseTtlSec(opts.ttl, leaseAns.lease.ttl_sec);
			const expires = iso(now + ttlSec * 1000);
			db.prepare("UPDATE leases SET heartbeat_at = ?, expires_at = ?, ttl_sec = ? WHERE task_id = ?").run(iso(now), expires, ttlSec, id);
			return { ok: true, id, attempt: found.task.attempt, expiresAt: expires, ttlSec };
		});
		if (result?.ok) {
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			if (fresh) syncTaskWaiting(env, now, decorate(db, fresh, { now }));
		}
		return result;
	} finally {
		if (own) db.close();
	}
}

