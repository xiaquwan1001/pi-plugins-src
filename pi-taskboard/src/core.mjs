// core.mjs —— 任务板机械核心：所有写操作在 SQLite BEGIN IMMEDIATE 事务内完成。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { pidAlive, procStart } from "pi-plugin-kit";

import { openDb, withRead, withTx } from "./db.mjs";
import { inputError, stateError } from "./errors.mjs";
import { parseNotifyInput, sendTaskNotification } from "./mailbox.mjs";
import { nextMarkerDir, realCwd } from "./paths.mjs";
import { syncPointers } from "./pointer.mjs";

export const STATES = ["new", "todo", "reserved", "doing", "blocked", "done", "failed", "cancelled"];
export const TERMINAL = new Set(["done", "failed", "cancelled"]);
export const ROLES = ["worker", "researcher", "reviewer"];
export const LEVELS = ["p0", "p1", "p2", "p3"];
export const DEFAULT_LEVEL = "p2";
const LEVEL_ORDER_SQL = "CASE level WHEN 'p0' THEN 0 WHEN 'p1' THEN 1 WHEN 'p2' THEN 2 WHEN 'p3' THEN 3 ELSE 9 END";
const ORDER_SQL = `priority DESC, ${LEVEL_ORDER_SQL} ASC, seq ASC`;
export const LIMITS = {
	titleChars: 160,
	specBytes: 12 * 1024,
	acceptanceBytes: 4 * 1024,
	summaryChars: 600,
	summaryLines: 6,
	roleChars: 32,
	lockKeyMax: 64,
};
const DEFAULT_TTL_SEC = 30 * 60;
const RESERVATION_TTL_SEC = 5 * 60;
const DEAD_PID_GRACE_MS = 5000;
// 0 = 不限制（默认）；正数才启用全局并发上限。
const DEFAULT_MAX_PARALLEL = 0;

export const iso = (now = Date.now()) => new Date(now).toISOString();

export function hostName() {
	return os.hostname();
}

function newTaskId(now = Date.now()) {
	const d = new Date(now);
	const y = d.getUTCFullYear();
	const m = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	return `t-${y}${m}${day}-${crypto.randomBytes(3).toString("hex")}`;
}

function sha256(text) {
	return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

export function boardForCwd(cwd) {
	const real = realCwd(cwd);
	const base = path.basename(real).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "board";
	return `${base}-${sha256(real).slice(0, 8)}`;
}

export function parseTtlSec(raw, fallback = DEFAULT_TTL_SEC) {
	if (raw === undefined || raw === null || raw === "") return fallback;
	if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(1, Math.min(86400, Math.floor(raw)));
	const text = String(raw).trim();
	const m = /^(\d+)\s*(s|m|h)?$/i.exec(text);
	if (!m) return fallback;
	const n = Number(m[1]);
	const unit = (m[2] ?? "s").toLowerCase();
	const sec = n * (unit === "h" ? 3600 : unit === "m" ? 60 : 1);
	return Math.max(1, Math.min(86400, sec));
}

export function parseLevel(raw) {
	if (raw === undefined || raw === null || raw === "") return { level: DEFAULT_LEVEL };
	const text = String(raw).trim().toLowerCase();
	if (!LEVELS.includes(text)) return { error: `level must be one of ${LEVELS.join("|")}` };
	return { level: text };
}

/**
 * 时效时间解析：ISO 8601 或日期 YYYY-MM-DD（按 UTC 00:00 归一）；"none"/"-"/空串 表示清空（null）。
 * undefined 表示本次不改（调用方决定默认值）。
 */
export function parseWhen(raw, field = "due-at") {
	if (raw === undefined) return { value: undefined };
	if (raw === null || raw === "" || String(raw).trim() === "" || ["none", "-", "null"].includes(String(raw).trim().toLowerCase())) {
		return { value: null };
	}
	const text = String(raw).trim();
	if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(text)) {
		return { error: `invalid ${field}: expected ISO 8601 or YYYY-MM-DD, got ${text}` };
	}
	const ms = Date.parse(text.length === 10 ? `${text}T00:00:00.000Z` : text);
	if (!Number.isFinite(ms)) return { error: `invalid ${field}: ${text}` };
	return { value: iso(ms) };
}

function timelinessOf(row, now) {
	const terminal = TERMINAL.has(row.state) || Boolean(row.archived_at);
	const due = row.due_at ? Date.parse(row.due_at) : null;
	const exp = row.expires_at ? Date.parse(row.expires_at) : null;
	return {
		overdue: !terminal && due !== null && now > due,
		stale: !terminal && exp !== null && now > exp,
	};
}

export function normalizeEvidence(value) {
	if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
	const text = String(value ?? "").trim();
	return text ? [text] : [];
}

export function clampSummary(text) {
	let s = String(text ?? "").trim();
	if (!s) s = "(empty summary)";
	const lines = s.split(/\r?\n/).filter((line) => line.trim() !== "");
	if (lines.length > LIMITS.summaryLines) s = lines.slice(0, LIMITS.summaryLines).join("\n");
	if (s.length > LIMITS.summaryChars) s = `${s.slice(0, LIMITS.summaryChars - 1)}…`;
	return s;
}

function parseLocksJson(raw) {
	try {
		const p = JSON.parse(raw ?? "[]");
		return Array.isArray(p) ? p : [];
	} catch {
		return [];
	}
}

export function parseLockSpecs(list) {
	if (!list) return { locks: [] };
	const arr = Array.isArray(list) ? list : String(list).split(",");
	const out = [];
	for (const raw of arr) {
		const item = String(raw ?? "").trim();
		if (!item) continue;
		const idx = item.lastIndexOf(":");
		const hasAmount = idx > 0 && /^\d+$/.test(item.slice(idx + 1));
		const key = hasAmount ? item.slice(0, idx) : item;
		const amtRaw = hasAmount ? item.slice(idx + 1) : "1";
		const amount = Number(amtRaw);
		if (!/^[a-zA-Z0-9_.:/-]+$/.test(key) || key.length > LIMITS.lockKeyMax) {
			return { error: `invalid lock key: ${key}` };
		}
		if (!Number.isInteger(amount) || amount < 1) return { error: `invalid lock amount for ${key}: ${amtRaw}` };
		out.push({ resource: key, amount });
	}
	// 同一 resource 合并
	const merged = new Map(out.map((l) => [l.resource, l]));
	return { locks: [...merged.values()] };
}

function defaults({ env, now = Date.now() } = {}) {
	return { env, now, host: hostName(), actor: null };
}

function appendEvent(db, { now, board, taskId, attempt, event, actor, detail }) {
	db.prepare("INSERT INTO events(ts, board, task_id, attempt, event, actor, detail) VALUES (?,?,?,?,?,?,?)").run(
		iso(now),
		board ?? null,
		taskId ?? null,
		attempt ?? null,
		event,
		actor ?? null,
		detail === undefined ? null : JSON.stringify(detail),
	);
}

function notifyTargetFor(db, task, input = {}) {
	const override = parseNotifyInput(input ?? {});
	if (!override.error) {
		if (override.session) return { session: override.session, label: null };
		if (override.label) return { session: null, label: override.label };
	}
	const stored = notifyOfTask(db, task.id);
	if (stored.session) return { session: stored.session, label: null };
	if (stored.label) return { session: null, label: stored.label };
	return null;
}

function validateNotifyOverride(input) {
	if (!input) return null;
	if (
		input.notifySession === undefined &&
		input.notifyLabel === undefined &&
		input.notify_session === undefined &&
		input.notify_label === undefined
	) {
		return null;
	}
	const parsed = parseNotifyInput(input);
	return parsed.error ? inputError("invalid-notify", parsed.error) : null;
}

/**
 * 可丢旁路：终态/blocked 后按任务目标（或本次覆盖）调 mailbox-send。
 * 在事务提交后执行外部副作用，失败只记 `notify.failed` event（不重试、不影响板状态与结果 ok）。
 */
export function flushNotifications(db, { env, now }, notifications = []) {
	const outcomes = [];
	for (const item of notifications) {
		const target = notifyTargetFor(db, item.task, item.input);
		if (!target) continue;
		const attempt = item.attempt ?? item.task.attempt;
		const outcome = sendTaskNotification({
			env,
			taskId: item.task.id,
			attempt,
			event: item.event,
			version: item.task.version,
			summary: item.summary,
			session: target.session,
			label: target.label,
		});
		try {
			withTx(db, () => {
				appendEvent(db, {
					now,
					board: item.task.board ?? null,
					taskId: item.task.id,
					attempt,
					event: outcome.ok ? "notify.sent" : "notify.failed",
					actor: "taskboard",
					detail: {
						id: outcome.id,
						event: item.event,
						target: `${outcome.target.kind}:${outcome.target.value}`,
						...(outcome.ok
							? {}
							: { reason: outcome.reason, ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}), message: outcome.message }),
					},
				});
				return { ok: true };
			});
		} catch {
			/* 记 event 失败也不能反过来影响板结果 */
		}
		outcomes.push(outcome);
	}
	return outcomes;
}

function runWrite(db, env, now, fn) {
	const pending = [];
	const result = withTx(db, () => fn(pending));
	if (result && result.ok !== false && pending.length > 0) {
		const outcomes = flushNotifications(db, { env, now }, pending);
		if (outcomes.length > 0) result.notifications = outcomes;
	}
	if (result && result.ok !== false) refreshPointers(db, env, now);
	return result;
}

/** 写路径收口后的指针自动刷新（旁路：失败不影响板结果）。 */
function refreshPointers(db, env, now) {
	try {
		syncPointers(db, { env, now });
	} catch {
		/* ignore */
	}
}

function depsOf(db, taskId) {
	return db
		.prepare("SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY depends_on")
		.all(taskId)
		.map((r) => r.depends_on);
}

function waitingOn(db, taskId) {
	const deps = depsOf(db, taskId);
	if (deps.length === 0) return [];
	const rows = db.prepare("SELECT id, state FROM tasks").all();
	const byId = new Map(rows.map((r) => [r.id, r.state]));
	return deps.filter((d) => byId.get(d) !== "done").map((d) => ({ id: d, state: byId.get(d) ?? "missing" }));
}

function leaseOf(db, taskId) {
	const row = db.prepare("SELECT * FROM leases WHERE task_id = ?").get(taskId);
	return row ? { ...row } : null;
}

function reservationOf(db, taskId) {
	const row = db.prepare("SELECT * FROM reservations WHERE task_id = ?").get(taskId);
	return row ? { ...row } : null;
}

function locksOfTask(db, taskId) {
	return db
		.prepare("SELECT resource, amount FROM resource_locks WHERE task_id = ? ORDER BY resource")
		.all(taskId)
		.map((r) => ({ resource: r.resource, amount: r.amount }));
}

function notifyOfTask(db, taskId) {
	const row = db.prepare("SELECT session, label FROM task_notify WHERE task_id = ?").get(taskId);
	return { session: row?.session ?? null, label: row?.label ?? null };
}

function decorate(db, row, { withToken = false, now = Date.now() } = {}) {
	if (!row) return undefined;
	const t = { ...row };
	const flags = timelinessOf(row, now);
	t.level = t.level ?? DEFAULT_LEVEL;
	t.archived = Boolean(row.archived_at);
	t.overdue = flags.overdue;
	t.stale = flags.stale;
	t.locks = parseLocksJson(t.locks_json);
	delete t.locks_json;
	t.notify_session = null;
	t.notify_label = null;
	if (row.id) {
		const notify = notifyOfTask(db, row.id);
		t.notify_session = notify.session;
		t.notify_label = notify.label;
	}
	t.deps = depsOf(db, t.id);
	const waiting = waitingOn(db, t.id);
	t.waiting_on = waiting;
	t.ready = t.state === "todo" && waiting.length === 0 && !t.stale && !t.archived;
	if (row.result_json) {
		try {
			const parsed = JSON.parse(row.result_json);
			if (parsed && typeof parsed === "object") {
				t.gate = parsed.gate ?? null;
				t.evidence = Array.isArray(parsed.evidence) ? parsed.evidence : [];
				t.artifacts = Array.isArray(parsed.artifacts) ? parsed.artifacts : [];
			}
		} catch {
			/* 坏 result_json 不影响读任务 */
		}
	}
	const lease = leaseOf(db, t.id);
	if (lease) {
		const { token, ...withoutToken } = lease;
		t.lease = withToken ? lease : withoutToken;
	}
	const res = reservationOf(db, t.id);
	if (res) {
		const { token, brief, ...withoutSecret } = res;
		t.reservation = withToken ? res : withoutSecret;
	}
	return t;
}

/** 租约回收：TTL 到期 / 本机 pid 已死（超 5s 宽限，pidAlive 核 procStart）/ 跨 host 只按 TTL。 */
function reapInTx(db, { now, host, actor = "reap", notifications }) {
	const reaped = [];
	const leases = db.prepare("SELECT * FROM leases").all();
	for (const lease of leases) {
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(lease.task_id);
		if (!task) {
			db.prepare("DELETE FROM leases WHERE task_id = ?").run(lease.task_id);
			continue;
		}
		const expired = Date.parse(lease.expires_at) <= now;
		const age = now - Date.parse(lease.claimed_at);
		let gone = false;
		if (!expired && lease.host === host && lease.pid && age > DEAD_PID_GRACE_MS) {
			try {
				gone = !pidAlive(Number(lease.pid), lease.proc_start || undefined);
			} catch {
				gone = false;
			}
		}
		if (!expired && !gone) continue;
		const reason = expired ? "expired" : "pid-gone";
		db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(task.id);
		db.prepare("DELETE FROM leases WHERE task_id = ?").run(task.id);
		const exhausted = task.attempt >= task.max_attempts;
		const nextState = exhausted ? "blocked" : "todo";
		db.prepare("UPDATE tasks SET state = ?, needs = ?, version = version + 1, updated_at = ? WHERE id = ?").run(
			nextState,
			exhausted ? `max-attempts:${task.attempt}` : null,
			iso(now),
			task.id,
		);
		appendEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt: lease.attempt,
			event: exhausted ? "lease.reaped.blocked" : "lease.reaped",
			actor,
			detail: { reason, attempt: lease.attempt },
		});
		if (exhausted && Array.isArray(notifications)) {
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
			notifications.push({
				task: fresh ?? { ...task, state: nextState, version: task.version + 1 },
				attempt: lease.attempt,
				event: "blocked",
				summary: `max-attempts:${task.attempt}`,
				input: null,
			});
		}
		reaped.push({ task_id: task.id, reason, state: nextState });
	}
	const reservations = db.prepare("SELECT * FROM reservations").all();
	for (const res of reservations) {
		if (Date.parse(res.expires_at) > now) continue;
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(res.task_id);
		db.prepare("DELETE FROM reservations WHERE task_id = ?").run(res.task_id);
		if (task && task.state === "reserved") {
			db.prepare("UPDATE tasks SET state = 'todo', queue_reason = 'reservation-expired', version = version + 1, updated_at = ? WHERE id = ?").run(
				iso(now),
				task.id,
			);
			appendEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: res.attempt,
				event: "reservation.expired",
				actor,
				detail: { reason: "expired" },
			});
			reaped.push({ task_id: task.id, reason: "reservation-expired", state: "todo" });
		}
	}
	return reaped;
}

function requireTask(db, id) {
	const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
	if (!task) return { error: stateError("task-not-found", `task not found: ${id}`) };
	return { task };
}

function requireLease(db, task, token) {
	const lease = db.prepare("SELECT * FROM leases WHERE task_id = ?").get(task.id);
	if (!lease || !token || lease.token !== token) {
		return { error: stateError("invalid-token", `invalid or stale token for task ${task.id}`) };
	}
	if (task.state !== "doing") return { error: stateError("invalid-state", `task ${task.id} is ${task.state}, not doing`) };
	if (task.attempt !== lease.attempt) return { error: stateError("invalid-token", `stale attempt for task ${task.id}`) };
	return { lease };
}

function resourceUsage(db, resource) {
	const row = db.prepare("SELECT COALESCE(SUM(amount), 0) AS used FROM resource_locks WHERE resource = ?").get(resource);
	return Number(row?.used ?? 0);
}

function lockCapacity(db, resource) {
	const row = db.prepare("SELECT capacity FROM resource_caps WHERE resource = ?").get(resource);
	return row ? Number(row.capacity) : 1;
}

function locksAvailable(db, locks) {
	for (const lock of locks ?? []) {
		const used = resourceUsage(db, lock.resource);
		const cap = lockCapacity(db, lock.resource);
		if (used + lock.amount > cap) {
			return { ok: false, resource: lock.resource, used, cap, need: lock.amount };
		}
	}
	return { ok: true };
}

export function boardMaxParallel(db, board) {
	const row = db.prepare("SELECT max_parallel FROM board_config WHERE board = ?").get(board);
	return row ? Number(row.max_parallel) : 0;
}

export function boardEnabled(db, board) {
	const row = db.prepare("SELECT enabled FROM board_config WHERE board = ?").get(board);
	return row ? Number(row.enabled) === 1 : true;
}

function globalMaxParallel(env) {
	const raw = env?.PI_TASKBOARD_MAX_PARALLEL;
	if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_MAX_PARALLEL;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_PARALLEL;
}

function activeCounts(db, board, excludeTaskId = null) {
	const exclude = excludeTaskId ?? "";
	const boardRow = db
		.prepare("SELECT COUNT(*) AS n FROM tasks WHERE board = ? AND state IN ('doing','reserved') AND id != ?")
		.get(board, exclude);
	const globalRow = db
		.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state IN ('doing','reserved') AND id != ?")
		.get(exclude);
	return { board: Number(boardRow.n), global: Number(globalRow.n) };
}

function capacityCheck(db, env, board, excludeTaskId, force) {
	if (force) return null;
	const counts = activeCounts(db, board, excludeTaskId);
	const boardMax = boardMaxParallel(db, board);
	const globalMax = globalMaxParallel(env);
	if (boardMax > 0 && counts.board >= boardMax) {
		return stateError("max_parallel", `board ${board} at max_parallel ${boardMax} (active=${counts.board})`);
	}
	if (globalMax > 0 && counts.global >= globalMax) {
		return stateError("max_parallel", `global max_parallel ${globalMax} reached (active=${counts.global})`);
	}
	return null;
}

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

/** 只读 pi-auto 的 next marker：返回与本 cwd 匹配的那条（没有/坏 JSON 返回 null）。 */
function nextMarkerFor(cwd, env) {
	try {
		const dir = nextMarkerDir(env);
		const files = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
		for (const name of files) {
			try {
				const rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
				if (rec && typeof rec === "object" && path.resolve(String(rec.cwd ?? "")) === path.resolve(cwd)) {
					return {
						next: String(rec.next ?? ""),
						todo: String(rec.todo ?? ""),
						human: String(rec.human ?? ""),
						at: String(rec.at ?? ""),
						sessionId: String(rec.sessionId ?? ""),
					};
				}
			} catch {
				/* 坏 marker 跳过 */
			}
		}
	} catch {
		/* 目录不存在 = 没有 marker */
	}
	return null;
}

function safeJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return text;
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

export function setBoardConfig(board, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const result = withTx(db, () => {
			if (input.maxParallel !== undefined) {
				const n = Number(input.maxParallel);
				if (!Number.isInteger(n) || n < 0) return inputError("invalid-max-parallel", "maxParallel must be >= 0 (0 = unlimited)");
				db.prepare(
					"INSERT INTO board_config(board, max_parallel) VALUES (?, ?) ON CONFLICT(board) DO UPDATE SET max_parallel = excluded.max_parallel",
				).run(board, n);
			}
			if (input.enabled !== undefined) {
				db.prepare(
					"INSERT INTO board_config(board, enabled) VALUES (?, ?) ON CONFLICT(board) DO UPDATE SET enabled = excluded.enabled",
				).run(board, input.enabled ? 1 : 0);
			}
			if (input.pointerFile !== undefined || input.pointer_file !== undefined) {
				const raw = input.pointerFile ?? input.pointer_file;
				const file = raw === null || raw === "" || String(raw).trim().toLowerCase() === "none" ? null : path.resolve(String(raw));
				db.prepare(
					"INSERT INTO board_config(board, pointer_file) VALUES (?, ?) ON CONFLICT(board) DO UPDATE SET pointer_file = excluded.pointer_file",
				).run(board, file);
			}
			const row = db.prepare("SELECT * FROM board_config WHERE board = ?").get(board);
			return { ok: true, board, config: row ? { ...row } : { board, max_parallel: 0, enabled: 1, pointer_file: null } };
		});
		if (result && result.ok !== false) refreshPointers(db, env, now);
		return result;
	} finally {
		if (own) db.close();
	}
}

export function setResourceCapacity(resource, capacity, opts = {}) {
	const env = opts.env ?? process.env;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withTx(db, () => {
			const key = String(resource ?? "").trim();
			const n = Number(capacity);
			if (!key || !/^[a-zA-Z0-9_.:/-]+$/.test(key) || key.length > LIMITS.lockKeyMax) return inputError("invalid-resource", "invalid resource key");
			if (!Number.isInteger(n) || n < 1 || n > 1_000_000_000) return inputError("invalid-capacity", "capacity must be 1..1000000000");
			db.prepare("INSERT INTO resource_caps(resource, capacity) VALUES (?, ?) ON CONFLICT(resource) DO UPDATE SET capacity = excluded.capacity").run(key, n);
			return { ok: true, resource: key, capacity: n };
		});
	} finally {
		if (own) db.close();
	}
}

export function listResources(opts = {}) {
	const env = opts.env ?? process.env;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withRead(db, () => {
			const caps = db.prepare("SELECT resource, capacity FROM resource_caps ORDER BY resource").all();
			const locks = db.prepare("SELECT resource, task_id, amount FROM resource_locks ORDER BY resource, task_id").all();
			const names = new Set([...caps.map((c) => c.resource), ...locks.map((l) => l.resource)]);
			const out = [];
			for (const name of [...names].sort()) {
				const capRow = caps.find((c) => c.resource === name);
				const holders = locks.filter((l) => l.resource === name);
				const used = holders.reduce((s, l) => s + Number(l.amount), 0);
				out.push({ resource: name, capacity: capRow ? Number(capRow.capacity) : 1, used, free: (capRow ? Number(capRow.capacity) : 1) - used, holders });
			}
			return { ok: true, resources: out };
		});
	} finally {
		if (own) db.close();
	}
}

export function reapForPump(db, ctx) {
	return reapInTx(db, ctx);
}

export function reapExpired(opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const host = opts.host ?? hostName();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, (pending) => {
			const reaped = reapInTx(db, { now, host, notifications: pending });
			return { ok: true, reaped };
		});
	} finally {
		if (own) db.close();
	}
}

export function brief(opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withRead(db, () => {
			let board = opts.board;
			if (!board && opts.cwd) board = boardForCwd(opts.cwd);
			const all = db.prepare("SELECT * FROM tasks").all();
			const rows = board ? all.filter((r) => r.board === board) : all;
			const active = rows.filter((r) => !r.archived_at);
			const counts = {};
			for (const r of active) counts[r.state] = (counts[r.state] ?? 0) + 1;
			const stateById = new Map(rows.map((r) => [r.id, r.state]));
			const nowIso = iso(now);
			const notTerminal = (r) => !TERMINAL.has(r.state);
			const readyRows = active
				.filter((r) => r.state === "todo" && waitingOn(db, r.id).length === 0 && !(r.expires_at && r.expires_at <= nowIso))
				.sort((a, b) => Number(b.priority) - Number(a.priority) || (LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level)) || Number(a.seq) - Number(b.seq));
			const overdue = active.filter((r) => notTerminal(r) && r.due_at && r.due_at <= nowIso);
			const stale = active.filter((r) => notTerminal(r) && r.expires_at && r.expires_at <= nowIso);
			const blockedRows = active.filter((r) => r.state === "blocked");
			const archived = rows.length - active.length;
			const parts = STATES.filter((s) => counts[s]).map((s) => `${s}=${counts[s]}`);
			const total = active.length;
			const line =
				`taskboard total=${total}${parts.length ? ` ${parts.join(" ")}` : ""} ready=${readyRows.length}` +
				`${readyRows[0] ? ` next=${readyRows[0].id}` : ""}` +
				` overdue=${overdue.length} stale=${stale.length} blocked=${blockedRows.length} archived=${archived}`;
			const focus = opts.cwd ? (() => {
		try {
			return realCwd(opts.cwd);
		} catch {
			return opts.cwd;
		}
	})() : null;
	return {
				ok: true,
				line,
				counts,
				nextMarker: focus ? nextMarkerFor(focus, env) : null,
				ready: readyRows.length,
				next: readyRows[0]
					? {
							id: readyRows[0].id,
							title: readyRows[0].title,
							level: readyRows[0].level,
							priority: readyRows[0].priority,
							acceptance: readyRows[0].acceptance ?? "",
						}
					: null,
				overdue: overdue.map((r) => ({ id: r.id, due_at: r.due_at, level: r.level, title: r.title })),
				stale: stale.map((r) => ({ id: r.id, expires_at: r.expires_at, level: r.level, title: r.title })),
				blocked: blockedRows.map((r) => ({ id: r.id, needs: r.needs, title: r.title })),
				active: active
					.filter(notTerminal)
					.sort((a, b) => Number(b.priority) - Number(a.priority) || LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || Number(a.seq) - Number(b.seq))
					.map((r) => ({
						id: r.id,
						state: r.state,
						title: r.title,
						level: r.level ?? DEFAULT_LEVEL,
						priority: r.priority,
						acceptance: r.acceptance ?? "",
					})),
				unaccepted: active.filter((r) => notTerminal(r) && !String(r.acceptance ?? "").trim()).length,
				archived,
			};
		});
	} finally {
		if (own) db.close();
	}
}

export function formatTaskTag({ task, token }) {
	return `【pi:taskboard:task】 id=${task.id} attempt=${task.attempt} token=${token}`;
}

export function formatClaimText(result) {
	const t = result.task;
	const lines = [
		formatTaskTag({ task: t, token: result.token }),
		`id: ${t.id}  state: ${t.state}  attempt: ${result.attempt}/${t.max_attempts}  ttl: ${result.ttlSec}s`,
		`board: ${t.board}  cwd: ${t.cwd}  role: ${t.role}`,
		`title: ${t.title}`,
	];
	if (t.acceptance) lines.push(`acceptance: ${t.acceptance}`);
	if (t.spec) lines.push("spec:", t.spec);
	if (Array.isArray(t.locks) && t.locks.length) lines.push(`locks: ${t.locks.map((l) => `${l.resource}:${l.amount}`).join(", ")}`);
	lines.push(`next: taskboard progress/done/heartbeat ${t.id} --token ${result.token}`);
	return lines.join("\n");
}

export function formatListText(result) {
	if (!result.ok) return `${result.reason}: ${result.message}`;
	if (!result.tasks.length) return "(no tasks)";
	const lines = ["ID                 STATE      LVL PRI ATT  PROG  BOARD                TITLE"];
	for (const t of result.tasks) {
		const flags = [
			t.overdue ? "OVERDUE" : null,
			t.stale ? "STALE" : null,
			t.archived ? "ARCHIVED" : null,
			t.state === "done" && t.gate === "unverified" ? "UNVERIFIED" : null,
			!TERMINAL.has(t.state) && !String(t.acceptance ?? "").trim() ? "NO_ACCEPTANCE" : null,
		]
			.filter(Boolean)
			.join(",");
		lines.push(
			`${t.id.padEnd(18)} ${t.state.padEnd(10)} ${String(t.level ?? "p2").padEnd(3)} ${String(t.priority).padStart(3)} ${String(t.attempt).padStart(2)}/${String(t.max_attempts).padEnd(2)} ${String(t.progress).padStart(3)}%  ${t.board.slice(0, 20).padEnd(20)} ${t.title}${flags ? ` [${flags}]` : ""}`,
		);
	}
	return lines.join("\n");
}

export function formatShowText(result) {
	if (!result.ok) return `${result.reason}: ${result.message}`;
	const t = result.task;
	const lines = [
		`id: ${t.id}  state: ${t.state}  board: ${t.board}  cwd: ${t.cwd}`,
		`title: ${t.title}`,
		`role: ${t.role}  level: ${t.level ?? "p2"}  priority: ${t.priority}  attempt: ${t.attempt}/${t.max_attempts}  progress: ${t.progress}%`,
		`deps: ${t.deps.length ? t.deps.join(",") : "-"}  waiting_on: ${t.waiting_on.length ? t.waiting_on.map((w) => `${w.id}(${w.state})`).join(",") : "-"}`,
		`locks: ${t.locks.length ? t.locks.map((l) => `${l.resource}:${l.amount}`).join(",") : "-"}`,
	];
	if (t.due_at) lines.push(`due_at: ${t.due_at}${t.overdue ? " (OVERDUE)" : ""}`);
	if (t.expires_at) lines.push(`expires_at: ${t.expires_at}${t.stale ? " (STALE)" : ""}`);
	if (t.archived_at) lines.push(`archived_at: ${t.archived_at} (rotated)`);
	if (t.progress_note) lines.push(`progress_note: ${t.progress_note.replace(/\n/g, " ⏎ ")}`);
	if (t.lease) lines.push(`lease: ${t.lease.owner ?? "?"} session=${t.lease.session_id ?? "-"} pid=${t.lease.pid ?? "-"} expires=${t.lease.expires_at}`);
	if (t.reservation) lines.push(`reservation: worker_session=${t.reservation.worker_session_id ?? "-"} expires=${t.reservation.expires_at}`);
	if (t.notify_session || t.notify_label) lines.push(`notify: session=${t.notify_session ?? "-"} label=${t.notify_label ?? "-"}`);
	if (t.queue_reason) lines.push(`queue_reason: ${t.queue_reason}`);
	if (t.needs) lines.push(`needs: ${t.needs}`);
	if (t.last_error) lines.push(`last_error: ${t.last_error}`);
	if (t.acceptance) lines.push(`acceptance: ${t.acceptance.replace(/\n/g, " ⏎ ")}`);
	if (t.result_summary) lines.push(`result: ${t.result_summary.replace(/\n/g, " ⏎ ")}`);
	if (t.gate) lines.push(`gate: ${t.gate}`);
	if (Array.isArray(t.evidence) && t.evidence.length) lines.push(`evidence: ${t.evidence.join(" ; ")}`);
	if (Array.isArray(t.artifacts) && t.artifacts.length) lines.push(`artifacts: ${t.artifacts.join(" ; ")}`);
	if (t.spec) lines.push("spec:", t.spec);
	if (result.events?.length) {
		lines.push("events:");
		for (const e of result.events.slice(-8)) lines.push(`  ${e.ts} ${e.event}${e.attempt ? ` a${e.attempt}` : ""}${e.actor ? ` by ${e.actor}` : ""}`);
	}
	return lines.join("\n");
}

export function formatResultText(result) {
	if (!result.ok) return `${result.reason}: ${result.message}`;
	return `${result.task.state} ${result.task.id} attempt=${result.task.attempt}${result.idempotent_replay ? " (replay)" : ""}`;
}

export { openDb };

/** 扩展自动续租：刷新本 session 持有的 doing 租约（每次调用 taskboard 工具前调用，不留心跳空窗）。 */
export function touchSessionLeases(sessionId, opts = {}) {
	if (!sessionId) return { ok: true, renewed: 0 };
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withTx(db, () => {
			const leases = db.prepare("SELECT * FROM leases WHERE session_id = ?").all(sessionId);
			let renewed = 0;
			for (const lease of leases) {
				const expires = iso(now + Number(lease.ttl_sec) * 1000);
				db.prepare("UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE task_id = ?").run(iso(now), expires, lease.task_id);
				renewed += 1;
			}
			return { ok: true, renewed };
		});
	} finally {
		if (own) db.close();
	}
}
