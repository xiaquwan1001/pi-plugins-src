// core/tasks-write/claim.mjs —— 认领、租约与心跳续租（旧单方路径 + 成员槽路径）。
import crypto from "node:crypto";

import { procStart } from "pi-plugin-kit";

import { openDb } from "../../db.mjs";
import { inputError, stateError } from "../../errors.mjs";
import { realCwd } from "../../paths.mjs";
import { reapInTx } from "../reap.mjs";
import { checkTaskConstraints } from "../constraints.mjs";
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
	decorateMember,
	requireTask,
	requireLease,
	requireMember,
	hasMembers,
	locksAvailable,
	boardEnabled,
	capacityCheck,
} from "../state.mjs";
import { runWrite, syncTaskWaiting } from "../tx.mjs";
import { heartbeatMemberInTx } from "./member-run.mjs";

function performMemberClaim(db, { task, member, env, now, host, input, pid, proc, ttlSec, sessionId, owner, force, cache }) {
	if (!["todo", "doing"].includes(task.state)) {
		return stateError("invalid-state", `task ${task.id} is ${task.state}, not claimable`);
	}
	if (!boardEnabled(db, task.board)) return stateError("board-disabled", `board ${task.board} is disabled`);
	if (task.archived_at) return stateError("task-archived", `task ${task.id} is archived (rotated); not claimable`);
	if (task.expires_at && Date.parse(task.expires_at) <= now && !force) {
		return stateError(
			"task-stale",
			`task ${task.id} expired at ${task.expires_at} (stale; renew with taskboard update ${task.id} --expires-at <when>)`,
		);
	}
	const waiting = waitingOn(db, task.id);
	if (waiting.length > 0) {
		return stateError("deps-unmet", `dependencies not done: ${waiting.map((w) => w.id).join(",")}`, { waiting });
	}
	const memberTakeover = force === true && member.state === "doing";
	if (member.state !== "todo" && !memberTakeover) {
		return stateError("member-not-ready", `member ${member.member_id} is ${member.state}, not claimable`);
	}
	if (force !== true) {
		const check = checkTaskConstraints(db, task, { env, cache });
		if (!check.ok) {
			return stateError(
				"resource-blocked",
				`resource constraints not satisfied: ${check.blocked.map((b) => `${b.spec} (${b.reason})`).join("; ")}`,
				{ constraints: check.results, blocked: check.blocked },
			);
		}
	}
	const capErr = capacityCheck(db, env, task.board, null, force === true);
	if (capErr) return capErr;
	const locks = parseLocksJson(task.locks_json);
	const acquireLocks = task.state === "todo";
	if (acquireLocks) {
		const lockCheck = locksAvailable(db, locks);
		if (!lockCheck.ok) {
			return stateError("lock-busy", `resource ${lockCheck.resource} busy (${lockCheck.used}/${lockCheck.cap})`, { lock: lockCheck });
		}
	}
	const token = crypto.randomBytes(16).toString("hex");
	const memberAttempt = Number(member.attempt) + 1;
	const expiresAt = iso(now + ttlSec * 1000);
	const priorMember = memberTakeover
		? { previousOwner: member.owner ?? null, previousSessionId: member.session_id ?? null, previousPid: member.pid ?? null, previousExpiresAt: member.expires_at ?? null }
		: null;
	const memberChanged = db
		.prepare(
			`UPDATE task_members SET state = 'doing', attempt = ?, token = ?, owner = ?, session_id = ?, pid = ?, proc_start = ?,
			 host = ?, claimed_at = ?, heartbeat_at = ?, expires_at = ?, ttl_sec = ?, updated_at = ?, version = version + 1
			 WHERE task_id = ? AND member_id = ? AND state = ? AND version = ?`,
		)
		.run(
			memberAttempt,
			token,
			owner,
			sessionId,
			pid,
			proc ?? null,
			host,
			iso(now),
			iso(now),
			expiresAt,
			ttlSec,
			iso(now),
			task.id,
			member.member_id,
			member.state,
			member.version,
		);
	if (memberChanged.changes !== 1) return stateError("claim-race", "member slot changed concurrently");
	let taskAttempt = Number(task.attempt);
	if (task.state === "todo") {
		taskAttempt = taskAttempt + 1;
		const changed = db
			.prepare(
				"UPDATE tasks SET state = 'doing', attempt = ?, version = version + 1, updated_at = ?, queue_reason = NULL WHERE id = ? AND version = ?",
			)
			.run(taskAttempt, iso(now), task.id, task.version);
		if (changed.changes !== 1) return stateError("claim-race", "task changed concurrently");
		for (const lock of locks) {
			db.prepare("INSERT INTO resource_locks(resource, task_id, token, amount) VALUES (?,?,?,?)").run(
				lock.resource,
				task.id,
				token,
				lock.amount,
			);
		}
	} else {
		db.prepare("UPDATE tasks SET updated_at = ?, version = version + 1 WHERE id = ?").run(iso(now), task.id);
	}
	appendEvent(db, {
		now,
		board: task.board,
		taskId: task.id,
		attempt: memberAttempt,
		event: "member.claim",
		actor: owner,
		memberId: member.member_id,
		detail: {
			owner,
			sessionId,
			ttlSec,
			locks: acquireLocks ? locks : [],
			memberId: member.member_id,
			attempt: memberAttempt,
			taskAttempt,
			...(memberTakeover ? { takeover: priorMember } : {}),
		},
	});
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
	const freshMember = db.prepare("SELECT * FROM task_members WHERE task_id = ? AND member_id = ?").get(task.id, member.member_id);
	return {
		ok: true,
		task: decorate(db, fresh, { now }),
		token,
		attempt: memberAttempt,
		ttlSec,
		memberId: member.member_id,
		member: decorateMember(freshMember),
	};
}

function pickMemberSlot(db, { env, now, cwdReal, role, board, force, cache }) {
	const args = [cwdReal];
	let sql = `SELECT m.task_id AS task_id, m.member_id AS member_id
		FROM task_members m JOIN tasks t ON t.id = m.task_id
		WHERE m.cwd = ? AND m.state = 'todo' AND t.state IN ('todo','doing') AND t.archived_at IS NULL`;
	if (role) {
		sql += " AND m.role = ?";
		args.push(String(role));
	}
	if (board) {
		sql += " AND t.board = ?";
		args.push(String(board));
	}
	sql +=
		" ORDER BY t.priority DESC, CASE t.level WHEN 'p0' THEN 0 WHEN 'p1' THEN 1 WHEN 'p2' THEN 2 WHEN 'p3' THEN 3 ELSE 9 END ASC, t.seq ASC, m.member_id ASC";
	const candidates = db.prepare(sql).all(...args);
	const blocked = [];
	for (const candidate of candidates) {
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(candidate.task_id);
		if (!task) continue;
		if (!boardEnabled(db, task.board)) continue;
		const expiresMs = task.expires_at ? Date.parse(task.expires_at) : Number.NaN;
		if (Number.isFinite(expiresMs) && expiresMs <= now && force !== true) continue;
		if (waitingOn(db, task.id).length > 0) continue;
		if (task.state === "todo") {
			const locks = parseLocksJson(task.locks_json);
			if (!locksAvailable(db, locks).ok) continue;
		}
		if (force !== true) {
			const check = checkTaskConstraints(db, task, { env, cache });
			if (!check.ok) {
				blocked.push({ id: task.id, member: candidate.member_id, constraints: check.blocked });
				continue;
			}
		}
		const capErr = capacityCheck(db, env, task.board, null, force === true);
		if (capErr) return { error: capErr };
		const member = db.prepare("SELECT * FROM task_members WHERE task_id = ? AND member_id = ?").get(task.id, candidate.member_id);
		if (!member || member.state !== "todo") continue;
		return { task, member: { ...member } };
	}
	return { task: null, blocked };
}

function explicitScopeError(row, input) {
	const boardInput = input.board === undefined || input.board === null ? "" : String(input.board).trim();
	let cwdBoard = null;
	if (input.cwd !== undefined && input.cwd !== null && String(input.cwd).trim() !== "") {
		try {
			cwdBoard = boardForCwd(input.cwd);
		} catch (error) {
			return inputError("invalid-cwd", String(error?.message ?? error));
		}
	}
	if (boardInput && cwdBoard && boardInput !== cwdBoard) {
		return inputError("scope-mismatch", `--board ${boardInput} conflicts with --cwd ${input.cwd} (derives board ${cwdBoard})`);
	}
	const expectedBoard = boardInput || cwdBoard;
	if (expectedBoard && row.board !== expectedBoard) {
		return inputError("board-mismatch", `task ${row.id} belongs to board ${row.board}, not ${expectedBoard}`);
	}
	return null;
}

export function claimTask(input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const host = opts.host ?? hostName();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host, notifications: pending });
			const constraintCache = new Map();
			const ttlSec = parseTtlSec(input.ttl, DEFAULT_TTL_SEC);
			// pid===null 表示不记录 pid（独立 CLI 短命进程：只按 TTL 回收）；未提供时保持 process.pid 默认。
			let pid;
			if (input.pid === null) {
				pid = null;
			} else {
				const candidate = Number(input.pid ?? process.pid);
				pid = Number.isInteger(candidate) ? candidate : process.pid;
			}
			const proc = pid === null ? undefined : (input.procStart ?? (pid === process.pid ? procStart(process.pid) : undefined));
			const memberIdInput = input.member === undefined || input.member === null ? "" : String(input.member).trim();

			// 显式成员槽领取：claim <taskId> --member <id>。
			if (memberIdInput) {
				if (!input.id) return inputError("invalid-input", "claim --member requires a task id");
				const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(input.id);
				if (!row) return stateError("task-not-found", `task not found: ${input.id}`);
				const scopeError = explicitScopeError(row, input);
				if (scopeError) return scopeError;
				if (!hasMembers(db, row.id)) return inputError("member-unknown", `task ${row.id} has no member slots`);
				const found = requireMember(db, row.id, memberIdInput);
				if (found.error) return found.error;
				const sessionId = input.sessionId ?? env.PI_SESSION_ID ?? null;
				const owner = input.owner ?? sessionId ?? (pid === null ? "cli" : `pid:${pid}`);
				return performMemberClaim(db, {
					task: row,
					member: found.member,
					env,
					now,
					host,
					input,
					pid,
					proc,
					ttlSec,
					sessionId,
					owner,
					force: input.force === true,
					cache: constraintCache,
				});
			}

			let task;
			if (input.id) {
				const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(input.id);
				if (!row) return stateError("task-not-found", `task not found: ${input.id}`);
				const scopeError = explicitScopeError(row, input);
				if (scopeError) return scopeError;
				if (hasMembers(db, row.id)) {
					return stateError("member-required", `task ${row.id} has member slots; claim with --member <id>`);
				}
				if (row.state === "reserved") return stateError("task-reserved", `task ${row.id} is reserved for a dispatched worker`);
				task = row;
			} else {
				// 防御跨项目泄露：自动领取必须限定 --cwd 或 --board；显式 task id 不受此限。
				if (!input.board && !input.cwd) {
					return inputError("invalid-scope", "claim requires --cwd or --board (refusing to claim across all boards)");
				}
				let board = input.board;
				let cwdReal = null;
				if (input.cwd) {
					try {
						board = board ?? boardForCwd(input.cwd);
						cwdReal = realCwd(input.cwd);
					} catch (error) {
						if (!input.board) return inputError("invalid-cwd", String(error?.message ?? error));
					}
				}
				const where = ["state = 'todo'", "NOT EXISTS (SELECT 1 FROM task_members m WHERE m.task_id = tasks.id)"];
				const args = [];
				if (board) {
					where.push("board = ?");
					args.push(board);
				}
				if (input.role) {
					where.push("role = ?");
					args.push(String(input.role));
				}
				const rows = db.prepare(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY ${ORDER_SQL}`).all(...args);
				const capErr = capacityCheck(db, env, board ?? rows[0]?.board ?? "", null, input.force === true);
				if (capErr && rows.length > 0) return capErr;
				const blocked = [];
				for (const row of rows) {
					if (!boardEnabled(db, row.board)) continue;
					if (row.archived_at) continue;
					if (row.expires_at && Date.parse(row.expires_at) <= now && input.force !== true) continue;
					if (waitingOn(db, row.id).length > 0) continue;
					const locks = parseLocksJson(row.locks_json);
					if (!locksAvailable(db, locks).ok) continue;
					if (input.force !== true) {
						const check = checkTaskConstraints(db, row, { env, cache: constraintCache });
						if (!check.ok) {
							blocked.push({ id: row.id, constraints: check.blocked });
							continue;
						}
					}
					task = row;
					break;
				}
				let memberBlocked = [];
				if (!task && cwdReal) {
					const found = pickMemberSlot(db, {
						env,
						now,
						cwdReal,
						role: input.role,
						board: input.board ?? null,
						force: input.force === true,
						cache: constraintCache,
					});
					if (found.error) return found.error;
					memberBlocked = found.blocked ?? [];
					if (found.task) {
						const sessionId = input.sessionId ?? env.PI_SESSION_ID ?? null;
						const owner = input.owner ?? sessionId ?? (pid === null ? "cli" : `pid:${pid}`);
						return performMemberClaim(db, {
							task: found.task,
							member: found.member,
							env,
							now,
							host,
							input,
							pid,
							proc,
							ttlSec,
							sessionId,
							owner,
							force: input.force === true,
							cache: constraintCache,
						});
					}
				}
				if (!task) {
					const allBlocked = [...blocked, ...memberBlocked];
					if (allBlocked.length > 0) {
						const summary = allBlocked
							.map((b) => `${b.id}${b.member ? `/${b.member}` : ""}: ${(b.constraints ?? []).map((c) => `${c.spec} (${c.reason})`).join(", ")}`)
							.join("; ");
						return stateError("resource-blocked", `resource constraints not satisfied: ${summary}`, { blocked: allBlocked });
					}
					return stateError("no-ready", "no claimable task ready");
				}
			}
			if (!task) return stateError("no-ready", "no claimable task ready");
			const sessionId = input.sessionId ?? env.PI_SESSION_ID ?? null;
			const owner = input.owner ?? sessionId ?? (pid === null ? "cli" : `pid:${pid}`);
			const actor = owner;
			const forceTakeover = input.force === true && task.state === "doing";
			if (task.state !== "todo" && task.state !== "reserved" && !forceTakeover) {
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
			if (input.force !== true) {
				const check = checkTaskConstraints(db, task, { env, cache: constraintCache });
				if (!check.ok) {
					return stateError(
						"resource-blocked",
						`resource constraints not satisfied: ${check.blocked.map((b) => `${b.spec} (${b.reason})`).join("; ")}`,
						{ constraints: check.results, blocked: check.blocked },
					);
				}
			}
			const capErr = capacityCheck(db, env, task.board, task.id, input.force === true);
			if (capErr) return capErr;
			const locks = parseLocksJson(task.locks_json);
			const lockCheck = forceTakeover ? { ok: true } : locksAvailable(db, locks);
			if (!lockCheck.ok) {
				return stateError("lock-busy", `resource ${lockCheck.resource} busy (${lockCheck.used}/${lockCheck.cap})`, { lock: lockCheck });
			}
			const priorLease = forceTakeover ? leaseOf(db, task.id) : null;
			if (forceTakeover) {
				db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(task.id);
				db.prepare("DELETE FROM leases WHERE task_id = ?").run(task.id);
			}
			const nextAttempt = task.attempt + 1;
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
			appendEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: nextAttempt,
				event: "claim",
				actor,
				detail: {
					owner,
					sessionId,
					ttlSec,
					locks,
					...(forceTakeover
						? {
								takeover: {
									previousOwner: priorLease?.owner ?? null,
									previousSessionId: priorLease?.session_id ?? null,
									previousPid: priorLease?.pid ?? null,
									previousExpiresAt: priorLease?.expires_at ?? null,
								},
							}
						: {}),
				},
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
			if (opts.member !== undefined && opts.member !== null && String(opts.member).trim() !== "") {
				return heartbeatMemberInTx(db, { id, memberId: String(opts.member).trim(), token, ttl: opts.ttl, now });
			}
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
