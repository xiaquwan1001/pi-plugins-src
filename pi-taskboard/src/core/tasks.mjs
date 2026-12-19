// core/tasks.mjs —— 任务生命周期写路径与查询（事务内状态迁移）。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { procStart } from "pi-plugin-kit";

import { openDb, withRead, withTx } from "../db.mjs";
import { inputError, stateError } from "../errors.mjs";
import { parseNotifyInput } from "../mailbox.mjs";
import { realCwd } from "../paths.mjs";
import { reapInTx } from "./reap.mjs";
import {
	TERMINAL,
	ROLES,
	DEFAULT_LEVEL,
	LIMITS,
	ORDER_SQL,
	DEFAULT_TTL_SEC,
	iso,
	hostName,
	newTaskId,
	boardForCwd,
	parseTtlSec,
	parseLevel,
	parseWhen,
	normalizeEvidence,
	clampSummary,
	parseLocksJson,
	parseLockSpecs,
	appendEvent,
	validateNotifyOverride,
	notifyOfTask,
	waitingOn,
	leaseOf,
	decorate,
	requireTask,
	requireLease,
	locksAvailable,
	boardEnabled,
	capacityCheck,
	depsOf,
	safeJson,
} from "./state.mjs";
import { defaults, runWrite, refreshPointers } from "./tx.mjs";

function createTaskInner(db, input, ctx) {
	const { now, env } = ctx;
	const title = String(input.title ?? "").trim();
	if (!title) return inputError("invalid-title", "title is required");
	if (title.length > LIMITS.titleChars) return inputError("invalid-title", `title must be ≤${LIMITS.titleChars} chars`);
	if (!input.cwd) return inputError("invalid-cwd", "cwd is required");
	let cwd;
	try {
		cwd = realCwd(input.cwd);
		if (!fs.statSync(cwd).isDirectory()) throw new Error("not a directory");
	} catch (error) {
		return inputError("invalid-cwd", `cwd is not an existing directory: ${String(error?.message ?? error)}`);
	}
	let spec = typeof input.spec === "string" ? input.spec : "";
	let specPath = null;
	if (input.specFile) {
		try {
			specPath = path.resolve(String(input.specFile));
			spec = fs.readFileSync(specPath, "utf8");
		} catch (error) {
			return inputError("invalid-spec-file", `cannot read spec file: ${String(error?.message ?? error)}`);
		}
	}
	if (Buffer.byteLength(spec, "utf8") > LIMITS.specBytes) {
		return inputError("invalid-spec", `spec must be ≤${LIMITS.specBytes} bytes`);
	}
	const acceptance = typeof input.acceptance === "string" ? input.acceptance.trim() : "";
	if (Buffer.byteLength(acceptance, "utf8") > LIMITS.acceptanceBytes) {
		return inputError("invalid-acceptance", `acceptance must be ≤${LIMITS.acceptanceBytes} bytes`);
	}
	const role = input.role === undefined || input.role === null || input.role === "" ? "worker" : String(input.role);
	if (!ROLES.includes(role)) return inputError("invalid-role", `role must be one of ${ROLES.join("|")}`);
	const board = input.board ? String(input.board).trim() : boardForCwd(cwd);
	if (!board || board.length > 80 || !/^[a-zA-Z0-9._:-]+$/.test(board)) {
		return inputError("invalid-board", "board must be 1..80 chars [a-zA-Z0-9._:-]");
	}
	const locksParsed = parseLockSpecs(input.locks);
	if (locksParsed.error) return inputError("invalid-lock", locksParsed.error);
	const notify = parseNotifyInput(input);
	if (notify.error) return inputError("invalid-notify", notify.error);
	const deps = Array.isArray(input.deps)
		? [...new Set(input.deps.map((d) => String(d)).filter(Boolean))]
		: input.deps
			? String(input.deps).split(",").map((s) => s.trim()).filter(Boolean)
			: [];
	for (const d of deps) {
		if (d === input.id) return inputError("invalid-deps", "task cannot depend on itself");
		const exists = db.prepare("SELECT id FROM tasks WHERE id = ?").get(d);
		if (!exists) return inputError("invalid-deps", `dependency not found: ${d}`);
	}
	const priority = input.priority === undefined || input.priority === null || input.priority === "" ? 0 : Number(input.priority);
	if (!Number.isInteger(priority)) return inputError("invalid-priority", "priority must be an integer");
	const levelParsed = parseLevel(input.level);
	if (levelParsed.error) return inputError("invalid-level", levelParsed.error);
	const level = levelParsed.level;
	const dueParsed = parseWhen(input.dueAt ?? input.due_at, "due-at");
	if (dueParsed.error) return inputError("invalid-due-at", dueParsed.error);
	const dueAt = dueParsed.value ?? null;
	const expiresParsed = parseWhen(input.expiresAt ?? input.expires_at, "expires-at");
	if (expiresParsed.error) return inputError("invalid-expires-at", expiresParsed.error);
	const expiresAt = expiresParsed.value ?? null;
	const maxAttemptsRaw = input.maxAttempts === undefined ? 3 : Number(input.maxAttempts);
	if (!Number.isInteger(maxAttemptsRaw) || maxAttemptsRaw < 1 || maxAttemptsRaw > 20) {
		return inputError("invalid-max-attempts", "maxAttempts must be 1..20");
	}
	const state = input.draft === true ? "new" : "todo";
	const idemKey = input.key ? String(input.key) : null;
	if (idemKey) {
		const existing = db.prepare("SELECT * FROM tasks WHERE idem_key = ?").get(idemKey);
		if (existing) {
			const sameLocks = JSON.stringify(parseLocksJson(existing.locks_json)) === JSON.stringify(locksParsed.locks);
			const sameDeps = JSON.stringify(depsOf(db, existing.id)) === JSON.stringify([...deps].sort());
			const existingNotify = notifyOfTask(db, existing.id);
			const sameNotify = existingNotify.session === notify.session && existingNotify.label === notify.label;
			const same =
				existing.title === title &&
				existing.cwd === cwd &&
				existing.spec === spec &&
				(existing.acceptance ?? "") === acceptance &&
				existing.board === board &&
				(existing.level ?? DEFAULT_LEVEL) === level &&
				(existing.due_at ?? null) === dueAt &&
				(existing.expires_at ?? null) === expiresAt &&
				sameLocks &&
				sameDeps &&
				sameNotify;
			if (!same) return stateError("idem-conflict", `idempotency key ${idemKey} already used with different payload`, { taskId: existing.id });
			return { ok: true, idempotent_replay: true, task: decorate(db, existing, { now }) };
		}
	}
	const seqRow = db.prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM tasks").get();
	const seq = Number(seqRow.maxSeq) + 1;
	let id = input.id ? String(input.id) : newTaskId(now);
	while (db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(id)) id = newTaskId(now);
	const createdBy = input.createdBy ?? input.owner ?? input.sessionId ?? null;
	db.prepare(
		`INSERT INTO tasks(id, board, cwd, title, spec, spec_path, acceptance, role, state, priority, level, due_at, expires_at, seq, max_attempts, idem_key, created_by, created_at, updated_at, locks_json)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
	).run(
		id,
		board,
		cwd,
		title,
		spec,
		specPath,
		acceptance,
		role,
		state,
		priority,
		level,
		dueAt,
		expiresAt,
		seq,
		maxAttemptsRaw,
		idemKey,
		createdBy,
		iso(now),
		iso(now),
		JSON.stringify(locksParsed.locks),
	);
	for (const d of deps) db.prepare("INSERT OR IGNORE INTO task_deps(task_id, depends_on) VALUES (?,?)").run(id, d);
	if (notify.session || notify.label) {
		db.prepare("INSERT INTO task_notify(task_id, session, label) VALUES (?,?,?)").run(id, notify.session ?? null, notify.label ?? null);
	}
	appendEvent(db, {
		now,
		board,
		taskId: id,
		event: "create",
		actor: createdBy,
		detail: {
			state,
			deps,
			locks: locksParsed.locks,
			level,
			...(acceptance ? { hasAcceptance: true } : {}),
			...(dueAt ? { dueAt } : {}),
			...(expiresAt ? { expiresAt } : {}),
			...(notify.session || notify.label ? { notify: { session: notify.session, label: notify.label } } : {}),
		},
	});
	const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
	return { ok: true, idempotent_replay: false, task: decorate(db, row, { now }) };
}

export function createTask(input, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const result = withTx(db, () => createTaskInner(db, input, defaults({ env, now })));
		if (result && result.ok !== false) refreshPointers(db, env, now);
		return result;
	} finally {
		if (own) db.close();
	}
}

export function listTasks(filter = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withRead(db, () => {
			let board = filter.board;
			if (!board && filter.cwd) {
				try {
					board = boardForCwd(filter.cwd);
				} catch (error) {
					return inputError("invalid-cwd", String(error?.message ?? error));
				}
			}
			const where = [];
			const args = [];
			if (board) {
				where.push("board = ?");
				args.push(board);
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
			const rows = db.prepare(sql).all(...args);
			let tasks = rows.map((r) => decorate(db, r, { now }));
			if (filter.ready === true) tasks = tasks.filter((t) => t.ready && boardEnabled(db, t.board));
			if (filter.new === true) tasks = tasks.filter((t) => t.state === "new");
			return { ok: true, tasks, now };
		});
	} finally {
		if (own) db.close();
	}
}

export function showTask(id, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withRead(db, () => {
			const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			if (!row) return stateError("task-not-found", `task not found: ${id}`);
			const task = decorate(db, row, { now });
			const events = db
				.prepare("SELECT id, ts, attempt, event, actor, detail FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 20")
				.all(id)
				.reverse()
				.map((e) => ({ ...e, detail: e.detail ? safeJson(e.detail) : null }));
			return { ok: true, task, events };
		});
	} finally {
		if (own) db.close();
	}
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
		return runWrite(db, env, now, (pending) => {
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
	} finally {
		if (own) db.close();
	}
}

function progressInner(db, id, token, input, ctx) {
	const { now } = ctx;
	const found = requireTask(db, id);
	if (found.error) return found.error;
	const leaseAns = requireLease(db, found.task, token);
	if (leaseAns.error) return leaseAns.error;
	let percent = found.task.progress;
	if (input.percent !== undefined && input.percent !== null) {
		const p = Number(input.percent);
		if (!Number.isFinite(p) || p < 0 || p > 100) return inputError("invalid-percent", "percent must be 0..100");
		percent = Math.round(p);
	}
	const note = typeof input.note === "string" ? input.note.slice(0, 1000) : null;
	db.prepare("UPDATE tasks SET progress = ?, progress_note = COALESCE(?, progress_note), updated_at = ?, version = version + 1 WHERE id = ?").run(
		percent,
		note,
		iso(now),
		id,
	);
	appendEvent(db, {
		now,
		board: found.task.board,
		taskId: id,
		attempt: found.task.attempt,
		event: input.percent !== undefined ? "progress" : "note",
		actor: leaseAns.lease.owner,
		detail: { percent, note },
	});
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
	return { ok: true, task: decorate(db, fresh, { now }) };
}

export function progressTask(id, token, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host: opts.host ?? hostName(), notifications: pending });
			return progressInner(db, id, token, input, defaults({ env, now }));
		});
	} finally {
		if (own) db.close();
	}
}

function finishInner(db, id, token, input, ctx, mode, pending = []) {
	const { now, host } = ctx;
	reapInTx(db, { now, host, notifications: pending });
	const found = requireTask(db, id);
	if (found.error) return found.error;
	const task = found.task;
	if (mode === "done") {
		if (task.state === "done" && task.last_token === token) {
			return { ok: true, idempotent_replay: true, task: decorate(db, task) };
		}
		if (TERMINAL.has(task.state)) return stateError("invalid-state", `task ${id} is already ${task.state}`);
	}
	const leaseAns = requireLease(db, task, token);
	if (leaseAns.error) return leaseAns.error;
	let gate;
	if (mode === "done") {
		const rawGate = input.gate === undefined || input.gate === null || input.gate === "" ? "unverified" : String(input.gate).trim().toLowerCase();
		if (!["pass", "fail", "unverified"].includes(rawGate)) {
			return inputError("invalid-gate", "gate must be one of pass|fail|unverified");
		}
		gate = rawGate;
		if (gate === "pass") {
			const acceptance = String(task.acceptance ?? "").trim();
			const evidence = normalizeEvidence(input.evidence);
			const summaryText = String(input.summary ?? "").trim();
			if (!acceptance) {
				return stateError(
					"verification-required",
					`task ${id} has no acceptance criteria; set it with taskboard update ${id} --acceptance "..." before done --gate pass`,
				);
			}
			if (!evidence.length) {
				return stateError("verification-required", "done --gate pass requires --evidence (command/result output or file pointer)");
			}
			if (!summaryText) {
				return stateError("verification-required", "done --gate pass requires --summary");
			}
		} else if (gate === "unverified" && !String(input.summary ?? "").trim()) {
			return inputError("invalid-summary", "done requires --summary");
		}
	} else {
		gate = input.gate === "fail" ? "fail" : "pass";
	}
	const status = mode === "done" ? (gate === "fail" ? "failed" : "done") : "failed";
	const summary = clampSummary(input.summary ?? input.error ?? "(no error)");
	const result = {
		status,
		gate,
		summary,
		evidence: normalizeEvidence(input.evidence),
		artifacts: Array.isArray(input.artifacts) ? input.artifacts : input.artifacts ? [String(input.artifacts)] : [],
		...(input.result !== undefined ? { result: input.result } : {}),
	};
	db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
	db.prepare("DELETE FROM leases WHERE task_id = ?").run(id);
	db.prepare(
		`UPDATE tasks SET state = ?, progress = ?, result_summary = ?, result_json = ?, last_error = ?, needs = ?,
		 finished_at = ?, updated_at = ?, version = version + 1, queue_reason = NULL WHERE id = ?`,
	).run(
		status,
		status === "done" ? 100 : task.progress,
		summary,
		JSON.stringify(result),
		status === "failed" ? summary : null,
		null,
		iso(now),
		iso(now),
		id,
	);
	appendEvent(db, {
		now,
		board: task.board,
		taskId: id,
		attempt: task.attempt,
		event: status,
		actor: leaseAns.lease.owner,
		detail: { gate, summary },
	});
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
	pending.push({ task: fresh, attempt: fresh.attempt, event: status, summary, input });
	return { ok: true, task: decorate(db, fresh, { now }), result };
}

export function completeTask(id, token, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const invalidNotify = validateNotifyOverride(input);
	if (invalidNotify) return invalidNotify;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) =>
			finishInner(db, id, token, input, defaults({ env, now, host: opts.host ?? hostName() }), "done", pending),
		);
	} finally {
		if (own) db.close();
	}
}

export function failTask(id, token, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const invalidNotify = validateNotifyOverride(input);
	if (invalidNotify) return invalidNotify;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) =>
			finishInner(db, id, token, input, defaults({ env, now, host: opts.host ?? hostName() }), "fail", pending),
		);
	} finally {
		if (own) db.close();
	}
}

export function blockTask(id, token, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const invalidNotify = validateNotifyOverride(input);
	if (invalidNotify) return invalidNotify;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host: opts.host ?? hostName(), notifications: pending });
			const found = requireTask(db, id);
			if (found.error) return found.error;
			const leaseAns = requireLease(db, found.task, token);
			if (leaseAns.error) return leaseAns.error;
			const needs = String(input.needs ?? input.note ?? "").trim().slice(0, 500) || "(unspecified)";
			db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(id);
			db.prepare("UPDATE tasks SET state = 'blocked', needs = ?, updated_at = ?, version = version + 1 WHERE id = ?").run(needs, iso(now), id);
			appendEvent(db, {
				now,
				board: found.task.board,
				taskId: id,
				attempt: found.task.attempt,
				event: "blocked",
				actor: leaseAns.lease.owner,
				detail: { needs },
			});
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			pending.push({ task: fresh, attempt: fresh.attempt, event: "blocked", summary: needs, input });
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
	} finally {
		if (own) db.close();
	}
}

export function releaseTask(id, token, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host: opts.host ?? hostName(), notifications: pending });
			const found = requireTask(db, id);
			if (found.error) return found.error;
			const leaseAns = requireLease(db, found.task, token);
			if (leaseAns.error) return leaseAns.error;
			db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(id);
			db.prepare("UPDATE tasks SET state = 'todo', updated_at = ?, version = version + 1 WHERE id = ?").run(iso(now), id);
			appendEvent(db, {
				now,
				board: found.task.board,
				taskId: id,
				attempt: found.task.attempt,
				event: "release",
				actor: leaseAns.lease.owner,
				detail: null,
			});
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
	} finally {
		if (own) db.close();
	}
}

export function promoteTask(id, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const result = withTx(db, () => {
			const found = requireTask(db, id);
			if (found.error) return found.error;
			if (found.task.state !== "new") return stateError("invalid-state", `task ${id} is ${found.task.state}, not new`);
			db.prepare("UPDATE tasks SET state = 'todo', updated_at = ?, version = version + 1 WHERE id = ?").run(iso(now), id);
			appendEvent(db, { now, board: found.task.board, taskId: id, event: "promote", actor: opts.actor ?? null });
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
		if (result && result.ok !== false) refreshPointers(db, env, now);
		return result;
	} finally {
		if (own) db.close();
	}
}

export function reopenTask(id, mode, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host: opts.host ?? hostName(), notifications: pending });
			const found = requireTask(db, id);
			if (found.error) return found.error;
			if (found.task.archived_at) return stateError("task-archived", `task ${id} is archived; cannot reopen`);
			const state = found.task.state;
			if (mode === "unblock" && state !== "blocked") return stateError("invalid-state", `task ${id} is ${state}, not blocked`);
			if (mode === "retry" && !(state === "failed" || state === "blocked" || state === "cancelled")) {
				return stateError("invalid-state", `task ${id} is ${state}, not retryable`);
			}
			db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM reservations WHERE task_id = ?").run(id);
			const resetAttempt = mode === "retry" || String(found.task.needs ?? "").startsWith("max-attempts:");
			db.prepare(
				resetAttempt
					? "UPDATE tasks SET state = 'todo', attempt = 0, last_token = NULL, needs = NULL, last_error = NULL, finished_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?"
					: "UPDATE tasks SET state = 'todo', needs = NULL, last_error = NULL, finished_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?",
			).run(iso(now), id);
			appendEvent(db, { now, board: found.task.board, taskId: id, event: mode, actor: opts.actor ?? null });
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
	} finally {
		if (own) db.close();
	}
}

export function cancelTask(id, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const invalidNotify = validateNotifyOverride(input);
	if (invalidNotify) return invalidNotify;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			reapInTx(db, { now, host: opts.host ?? hostName(), notifications: pending });
			const found = requireTask(db, id);
			if (found.error) return found.error;
			const task = found.task;
			if (TERMINAL.has(task.state)) return stateError("invalid-state", `task ${id} is already ${task.state}`);
			const lease = leaseOf(db, id);
			const tokenOk = Boolean(input.token && task.last_token === input.token && lease?.token === input.token);
			const ownerOk = Boolean(input.owner && task.created_by && input.owner === task.created_by);
			if (!tokenOk && !ownerOk && input.force !== true) {
				return stateError("invalid-token", "cancel requires a matching token, the creator owner, or --force");
			}
			db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(id);
			db.prepare("DELETE FROM reservations WHERE task_id = ?").run(id);
			db.prepare("UPDATE tasks SET state = 'cancelled', finished_at = ?, updated_at = ?, version = version + 1 WHERE id = ?").run(
				iso(now),
				iso(now),
				id,
			);
			appendEvent(db, { now, board: task.board, taskId: id, attempt: task.attempt, event: "cancelled", actor: input.owner ?? null });
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			pending.push({ task: fresh, attempt: fresh.attempt, event: "cancelled", summary: "(cancelled)", input });
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
	} finally {
		if (own) db.close();
	}
}

/** 元数据更新（无需 token，recorded as `update` event）：等级/优先级/到期/失效/标题。 */
export function updateTask(id, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const result = withTx(db, () => {
			const found = requireTask(db, id);
			if (found.error) return found.error;
			if (found.task.archived_at) return stateError("task-archived", `task ${id} is archived; cannot update`);
			const sets = [];
			const args = [];
			const changed = {};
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
			if (sets.length === 0) return inputError("invalid-input", "update requires at least one of: level, priority, dueAt, expiresAt, title, acceptance");
			sets.push("updated_at = ?", "version = version + 1");
			args.push(iso(now));
			db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
			appendEvent(db, { now, board: found.task.board, taskId: id, event: "update", actor: input.actor ?? input.owner ?? null, detail: changed });
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }) };
		});
		if (result && result.ok !== false) refreshPointers(db, env, now);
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
	const db = opts.db ?? openDb({ env });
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
			const args = [];
			let sql = "SELECT * FROM tasks WHERE archived_at IS NULL AND state IN ('done','failed','cancelled')";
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
		if (result && result.ok !== false) refreshPointers(db, env, now);
		return result;
	} finally {
		if (own) db.close();
	}
}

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
	const db = opts.db ?? openDb({ env });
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
		if (result && result.ok !== false) refreshPointers(db, env, now);
		return result;
	} finally {
		if (own) db.close();
	}
}
