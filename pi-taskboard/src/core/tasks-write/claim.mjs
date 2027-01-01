// 探针在写事务外执行；拿到写锁后重新核对版本、状态、期限与资源条件。
import crypto from "node:crypto";

import { procStart } from "pi-plugin-kit";

import { openWriteDb } from "../../db.mjs";
import { hasMemberInput, retiredMembers, inputError, stateError } from "../../errors.mjs";
import { reapExpired, runLeaseWrite } from "../reap.mjs";
import { checkTaskConstraints, probeConfigFingerprint } from "../constraints.mjs";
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
	hasMembers,
	locksAvailable,
	boardEnabled,
	capacityCheck,
	resolveClock,
} from "../state.mjs";

const MAX_CLAIM_ATTEMPTS = 3;

function constraintBlockedError(check) {
	return stateError(
		"resource-blocked",
		`resource constraints not satisfied: ${check.blocked.map((b) => `${b.spec} (${b.reason})`).join("; ")}`,
		{ constraints: check.results, blocked: check.blocked },
	);
}

function makeSnapshot(task, check) {
	return {
		taskVersion: Number(task.version),
		constraintsJson: task.constraints_json,
		configFingerprint: check?.configFingerprint,
		configChanged: check?.configChanged === true,
	};
}

function snapshotMismatch(db, task, snapshot) {
	if (!snapshot) return null;
	if (snapshot.taskVersion !== Number(task.version) || snapshot.constraintsJson !== task.constraints_json) {
		return stateError("claim-race", `task ${task.id} changed while checking constraints`);
	}
	if (snapshot.configChanged) return stateError("claim-race", `probe config changed while checking task ${task.id}`);
	if (snapshot.configFingerprint !== undefined) {
		const fresh = probeConfigFingerprint(db, task.board, task);
		if (fresh !== snapshot.configFingerprint) return stateError("claim-race", `probe config changed while checking task ${task.id}`);
	}
	return null;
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

function claimSingleInTx(db, { task, env, now, host, pid, proc, ttlSec, sessionId, owner, force, constraintCheck, snapshot }) {
	if (hasMembers(db, task.id)) return retiredMembers();
	if (force !== true && snapshot) {
		const mismatch = snapshotMismatch(db, task, snapshot);
		if (mismatch) return mismatch;
	}
	const forceTakeover = force === true && task.state === "doing";
	if (task.state === "reserved") return stateError("task-reserved", `task ${task.id} is reserved for a dispatched worker`);
	if (task.state !== "todo" && !forceTakeover) {
		return stateError("invalid-state", `task ${task.id} is ${task.state}, not claimable`);
	}
	if (!boardEnabled(db, task.board)) return stateError("board-disabled", `board ${task.board} is disabled`);
	if (task.archived_at) return stateError("task-archived", `task ${task.id} is archived (rotated); not claimable`);
	if (task.expires_at && Date.parse(task.expires_at) <= now && force !== true) {
		return stateError("task-stale", `task ${task.id} expired at ${task.expires_at} (stale; renew with taskboard update ${task.id} --expires-at <when>)`);
	}
	const waiting = waitingOn(db, task.id);
	if (waiting.length > 0) {
		return stateError("deps-unmet", `dependencies not done: ${waiting.map((w) => w.id).join(",")}`, { waiting });
	}
	if (force !== true) {
		if (!constraintCheck) {
			return stateError("resource-blocked", "resource constraints were not evaluated outside the write transaction");
		}
		if (!constraintCheck.ok) return constraintBlockedError(constraintCheck);
	}
	const capErr = capacityCheck(db, env, task.board, task.id, force === true);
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
		actor: owner,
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
}

export function claimTask(input = {}, opts = {}) {
	if (hasMemberInput(input, opts)) return retiredMembers();
	const env = opts.env ?? process.env;
	const clock = resolveClock(opts);
	const host = opts.host ?? hostName();
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	try {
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
		const sessionId = input.sessionId ?? env.PI_SESSION_ID ?? null;
		const owner = input.owner ?? sessionId ?? (pid === null ? "cli" : `pid:${pid}`);
		const force = input.force === true;

		// 回收在独立短写事务内完成；探针与候选求值都在任何写事务之外。
		const reaped = reapExpired({ env, clock, host, db });
		if (reaped?.ok === false) return reaped;

		// 显式任务领取。
		if (input.id) {
			const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(input.id);
			if (!row) return stateError("task-not-found", `task not found: ${input.id}`);
			const scopeError = explicitScopeError(row, input);
			if (scopeError) return scopeError;
			if (hasMembers(db, row.id)) return retiredMembers();
			if (row.state === "reserved") return stateError("task-reserved", `task ${row.id} is reserved for a dispatched worker`);
			const prelimNow = clock();
			const forceTakeover = force === true && row.state === "doing";
			if (row.state !== "todo" && !forceTakeover) {
				return stateError("invalid-state", `task ${row.id} is ${row.state}, not claimable`);
			}
			if (!boardEnabled(db, row.board)) return stateError("board-disabled", `board ${row.board} is disabled`);
			if (row.archived_at) return stateError("task-archived", `task ${row.id} is archived (rotated); not claimable`);
			if (row.expires_at && Date.parse(row.expires_at) <= prelimNow && !force) {
				return stateError("task-stale", `task ${row.id} expired at ${row.expires_at} (stale; renew with taskboard update ${row.id} --expires-at <when>)`);
			}
			const waiting = waitingOn(db, row.id);
			if (waiting.length > 0) {
				return stateError("deps-unmet", `dependencies not done: ${waiting.map((w) => w.id).join(",")}`, { waiting });
			}
			let check = null;
			if (force !== true) {
				check = checkTaskConstraints(db, row, { env, cache: new Map(), clock });
				if (check.configChanged) return stateError("claim-race", `probe config changed while checking task ${row.id}`);
				if (!check.ok) return constraintBlockedError(check);
			}
			const snapshot = force === true ? null : makeSnapshot(row, check);
			return runLeaseWrite(db, env, { clock, host }, (_, now) => {
				const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(input.id);
				if (!fresh) return stateError("task-not-found", `task not found: ${input.id}`);
				const scopeErr = explicitScopeError(fresh, input);
				if (scopeErr) return scopeErr;
				return claimSingleInTx(db, {
					task: fresh,
					env,
					now,
					host,
					pid,
					proc,
					ttlSec,
					sessionId,
					owner,
					force,
					constraintCheck: check,
					snapshot,
				});
			});
		}

		// 自动领取：必须限定 --cwd 或 --board。
		if (!input.board && !input.cwd) {
			return inputError("invalid-scope", "claim requires --cwd or --board (refusing to claim across all boards)");
		}
		let board = input.board;
		if (input.cwd) {
			try {
				board = board ?? boardForCwd(input.cwd);
			} catch (error) {
				if (!input.board) return inputError("invalid-cwd", String(error?.message ?? error));
			}
		}
		let lastRace = null;
		for (let attemptNo = 0; attemptNo < MAX_CLAIM_ATTEMPTS; attemptNo += 1) {
			const where = ["state = 'todo'", "board = ?", "NOT EXISTS (SELECT 1 FROM task_members m WHERE m.task_id = tasks.id)"];
			const args = [board];
			if (input.role) {
				where.push("role = ?");
				args.push(String(input.role));
			}
			const rows = db.prepare(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY ${ORDER_SQL}`).all(...args);
			const capErr = capacityCheck(db, env, board, null, force);
			if (capErr && rows.length) return capErr;
			const blocked = [];
			let selected = null;
			for (const row of rows) {
				const now = clock();
				if (!boardEnabled(db, row.board)) continue;
				if (row.archived_at) continue;
				if (row.expires_at && Date.parse(row.expires_at) <= now && !force) continue;
				if (waitingOn(db, row.id).length > 0) continue;
				const locks = parseLocksJson(row.locks_json);
				if (!locksAvailable(db, locks).ok) continue;
				let check = null;
				if (!force) {
					check = checkTaskConstraints(db, row, { env, cache: new Map(), clock });
					if (check.configChanged) continue;
					if (!check.ok) {
						blocked.push({ id: row.id, constraints: check.blocked });
						continue;
					}
				}
				selected = { task: row, constraintCheck: check, snapshot: force ? null : makeSnapshot(row, check) };
				break;
			}
			if (!selected) {
				if (blocked.length > 0) {
					const summary = blocked
						.map((b) => `${b.id}: ${(b.constraints ?? []).map((c) => `${c.spec} (${c.reason})`).join(", ")}`)
						.join("; ");
					return stateError("resource-blocked", `resource constraints not satisfied: ${summary}`, { blocked });
				}
				return stateError("no-ready", "no claimable task ready");
			}
			const result = runLeaseWrite(db, env, { clock, host }, (_, now) => {
				const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(selected.task.id);
				if (!fresh) return stateError("claim-race", `task ${selected.task.id} disappeared while checking constraints`);
				return claimSingleInTx(db, {
					task: fresh,
					env,
					now,
					host,
					pid,
					proc,
					ttlSec,
					sessionId,
					owner,
					force,
					constraintCheck: selected.constraintCheck,
					snapshot: selected.snapshot,
				});
			});
			if (
				result &&
				result.ok === false &&
				(result.reason === "claim-race" || (result.reason === "task-stale" && !force)) &&
				attemptNo + 1 < MAX_CLAIM_ATTEMPTS
			) {
				lastRace = result;
				continue;
			}
			return result;
		}
		return lastRace ?? stateError("claim-race", "claim changed concurrently");
	} finally {
		if (own) db.close();
	}
}

export function heartbeatTask(id, token, opts = {}) {
	if (hasMemberInput(opts)) return retiredMembers();
	const env = opts.env ?? process.env;
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	try {
		return runLeaseWrite(db, env, opts, (_, now) => {
			const found = requireTask(db, id);
			if (found.error) return found.error;
			const leaseAns = requireLease(db, found.task, token);
			if (leaseAns.error) return leaseAns.error;
			const ttlSec = parseTtlSec(opts.ttl, leaseAns.lease.ttl_sec);
			const expires = iso(now + ttlSec * 1000);
			db.prepare("UPDATE leases SET heartbeat_at = ?, expires_at = ?, ttl_sec = ? WHERE task_id = ?").run(iso(now), expires, ttlSec, id);
			return { ok: true, id, attempt: found.task.attempt, expiresAt: expires, ttlSec };
		});
	} finally {
		if (own) db.close();
	}
}
