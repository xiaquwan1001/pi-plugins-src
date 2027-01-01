// core/state.mjs —— 生命周期常量、值解析、事件写入与任务读模型（不依赖事务/通知/回收）。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CHECKPOINT_STATUSES, parseCheckpoint, projectNextMarker } from "pi-auto-core/next-marker";
import { sha256Hex } from "pi-plugin-kit";

import { inputError, stateError } from "../errors.mjs";
import { parseNotifyInput } from "../mailbox.mjs";
import { nextMarkerDir, realCwd } from "../paths.mjs";
import { currentReportRef } from "./report.mjs";
import { WorkerBinding } from "./worker-binding.mjs";

export const STATES = ["new", "todo", "reserved", "doing", "review-required", "blocked", "done", "failed", "cancelled"];
export const TERMINAL = new Set(["done", "failed", "cancelled"]);
export const MEMBER_STATES = ["todo", "reserved", "doing", "blocked", "done", "failed", "cancelled"];
export const MEMBER_TERMINAL = new Set(["done", "failed", "cancelled"]);
export const MEMBER_ID_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
export const ROLES = ["worker", "researcher", "reviewer"];
export const LEVELS = ["p0", "p1", "p2", "p3"];
export const DEFAULT_LEVEL = "p2";
const LEVEL_ORDER_SQL = "CASE level WHEN 'p0' THEN 0 WHEN 'p1' THEN 1 WHEN 'p2' THEN 2 WHEN 'p3' THEN 3 ELSE 9 END";
export const ORDER_SQL = `priority DESC, ${LEVEL_ORDER_SQL} ASC, seq ASC`;
export const LIMITS = {
	titleChars: 160,
	specBytes: 12 * 1024,
	acceptanceBytes: 4 * 1024,
	summaryChars: 600,
	summaryLines: 6,
	roleChars: 32,
	lockKeyMax: 64,
	constraintCountMax: 16,
	constraintArgMax: 512,
	probeCmdMax: 4096,
	membersMax: 8,
};
export const DEFAULT_TTL_SEC = 30 * 60;
export const DEFAULT_RESERVATION_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_SPAWN_COOLDOWN_MS = 60 * 1000;
const RESERVATION_TTL_SEC = 5 * 60;
const DEAD_PID_GRACE_MS = 5000;
// 0 = 不限制（默认）；正数才启用全局并发上限。
const DEFAULT_MAX_PARALLEL = 0;

export const iso = (now = Date.now()) => new Date(now).toISOString();

/**
 * 可注入时钟：优先 opts.clock（或函数形式的 opts.now），否则数值 opts.now 作为确定性固定时钟，
 * 生产默认 Date.now。调用方应在每次准入判断/事务入口重新调用，不得在批次入口冻结。
 */
export function resolveClock(opts = {}) {
	const source = typeof opts?.clock === "function" ? opts.clock : typeof opts?.now === "function" ? opts.now : null;
	if (source) {
		return () => {
			const value = Number(source());
			return Number.isFinite(value) ? value : Date.now();
		};
	}
	if (opts?.now !== undefined && opts?.now !== null) {
		const fixed = Number(opts.now);
		if (Number.isFinite(fixed)) return () => fixed;
	}
	return () => Date.now();
}

export function hostName() {
	return os.hostname();
}

export function newTaskId(now = Date.now()) {
	const d = new Date(now);
	const y = d.getUTCFullYear();
	const m = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	return `t-${y}${m}${day}-${crypto.randomBytes(3).toString("hex")}`;
}

export function boardForCwd(cwd) {
	const real = realCwd(cwd);
	const base = path.basename(real).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "board";
	return `${base}-${sha256Hex(real).slice(0, 8)}`;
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

export function parseConstraintSpecs(list) {
	if (list === undefined || list === null) return { constraints: [] };
	const arr = Array.isArray(list) ? list : String(list).split(",");
	const out = [];
	for (const raw of arr) {
		const item = String(raw ?? "").trim();
		if (!item) continue;
		if (item.length > 600) return { error: "constraint spec too long" };
		const idx = item.indexOf(":");
		const name = (idx >= 0 ? item.slice(0, idx) : item).trim();
		const arg = idx >= 0 ? item.slice(idx + 1).trim() : "";
		if (!/^[a-zA-Z0-9_.-]+$/.test(name) || name.length > 64) return { error: `invalid constraint name: ${name}` };
		if (arg.length > LIMITS.constraintArgMax || /[\r\n\t]/.test(arg)) return { error: `invalid constraint arg for ${name}` };
		out.push(arg ? `${name}:${arg}` : name);
	}
	const uniq = [...new Set(out)].sort();
	if (uniq.length > LIMITS.constraintCountMax) return { error: `too many constraints (max ${LIMITS.constraintCountMax})` };
	return { constraints: uniq };
}

export function parseConstraintsJson(raw) {
	try {
		const p = JSON.parse(raw ?? "[]");
		return Array.isArray(p) ? p.filter((x) => typeof x === "string" && x.trim()) : [];
	} catch {
		return [];
	}
}

export function splitConstraint(spec) {
	const text = String(spec ?? "").trim();
	const idx = text.indexOf(":");
	return idx >= 0 ? { name: text.slice(0, idx).trim(), arg: text.slice(idx + 1).trim() } : { name: text, arg: "" };
}

export function parseLocksJson(raw) {
	try {
		const p = JSON.parse(raw ?? "[]");
		return Array.isArray(p) ? p : [];
	} catch {
		return [];
	}
}

export { CHECKPOINT_STATUSES };

/** 读出任务行的 checkpoints_json；旧行/坏 JSON 一律回退空数组。 */
export function parseCheckpointsJson(raw) {
	try {
		const p = JSON.parse(raw ?? "[]");
		return Array.isArray(p) ? p : [];
	} catch {
		return [];
	}
}

/** 校验 progress --checkpoints 输入（JSON 字符串或数组）：必须是数组，元素至少含 id/title/status。 */
export function parseCheckpointsInput(raw) {
	let value = raw;
	if (typeof raw === "string") {
		try {
			value = JSON.parse(raw);
		} catch {
			return { error: "checkpoints must be a valid JSON array" };
		}
	}
	if (!Array.isArray(value)) return { error: "checkpoints must be a JSON array" };
	const out = [];
	for (let i = 0; i < value.length; i += 1) {
		const { checkpoint, invalid } = parseCheckpoint(value[i]);
		if (invalid === "object") return { error: `checkpoints[${i}] must be an object` };
		if (invalid === "id" || invalid === "title") {
			return { error: `checkpoints[${i}].${invalid} must be a non-empty string` };
		}
		if (invalid === "status") {
			return { error: `checkpoints[${i}].status must be one of ${CHECKPOINT_STATUSES.join("|")}` };
		}
		if (invalid) return { error: `checkpoints[${i}].${invalid} must be a string` };
		out.push(checkpoint);
	}
	return { checkpoints: out };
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

export function appendEvent(db, { now, board, taskId, attempt, event, actor, detail, memberId }) {
	return db.prepare("INSERT INTO events(ts, board, task_id, attempt, event, actor, detail, member_id) VALUES (?,?,?,?,?,?,?,?)").run(
		iso(now),
		board ?? null,
		taskId ?? null,
		attempt ?? null,
		event,
		actor ?? null,
		detail === undefined ? null : JSON.stringify(detail),
		memberId ?? null,
	).lastInsertRowid;
}


export function validateNotifyOverride(input) {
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

export function depsOf(db, taskId) {
	return db
		.prepare("SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY depends_on")
		.all(taskId)
		.map((r) => r.depends_on);
}

export function waitingOn(db, taskId) {
	const deps = depsOf(db, taskId);
	if (deps.length === 0) return [];
	const rows = db.prepare("SELECT id, state FROM tasks").all();
	const byId = new Map(rows.map((r) => [r.id, r.state]));
	return deps.filter((d) => byId.get(d) !== "done").map((d) => ({ id: d, state: byId.get(d) ?? "missing" }));
}

export function leaseOf(db, taskId) {
	const row = db.prepare("SELECT * FROM leases WHERE task_id = ?").get(taskId);
	return row ? { ...row } : null;
}

function locksOfTask(db, taskId) {
	return db
		.prepare("SELECT resource, amount FROM resource_locks WHERE task_id = ? ORDER BY resource")
		.all(taskId)
		.map((r) => ({ resource: r.resource, amount: r.amount }));
}

export function notifyOfTask(db, taskId) {
	const row = db.prepare("SELECT session, label FROM task_notify WHERE task_id = ?").get(taskId);
	return { session: row?.session ?? null, label: row?.label ?? null };
}

export function memberRows(db, taskId) {
	return db.prepare("SELECT * FROM task_members WHERE task_id = ? ORDER BY member_id").all(taskId).map((r) => ({ ...r }));
}

export function hasMembers(db, taskId) {
	return Boolean(db.prepare("SELECT 1 AS x FROM task_members WHERE task_id = ? LIMIT 1").get(taskId));
}

export function parseMemberResult(row) {
	if (!row?.result_json) return null;
	try {
		const parsed = JSON.parse(row.result_json);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

/** 成员读模型：永不回显 token/last_token/reserve_token（即使 withToken 也剥，本次 token 只在 claim 顶层返回）。 */
export function decorateMember(row) {
	if (!row) return undefined;
	const m = { ...row };
	delete m.token;
	delete m.last_token;
	delete m.reserve_token;
	delete m.result_json;
	m.checkpoints = parseCheckpointsJson(m.checkpoints_json);
	delete m.checkpoints_json;
	const parsed = parseMemberResult(row);
	m.gate = parsed?.gate ?? null;
	m.summary = parsed?.summary ?? null;
	m.evidence = Array.isArray(parsed?.evidence) ? parsed.evidence : [];
	m.artifacts = Array.isArray(parsed?.artifacts) ? parsed.artifacts : [];
	return m;
}

export function membersSummary(db, taskId) {
	const rows = memberRows(db, taskId);
	return {
		rows,
		total: rows.length,
		done: rows.filter((r) => r.state === "done").length,
		open: rows.filter((r) => !MEMBER_TERMINAL.has(r.state)).length,
	};
}

export function latestReview(db, taskId) {
	const row = db.prepare("SELECT id, attempt, detail FROM events WHERE task_id=? AND event='lease.review_required' ORDER BY id DESC LIMIT 1").get(taskId);
	return row && { ...JSON.parse(row.detail), eventId: row.id, attempt: row.attempt };
}

export function decorate(db, row, { withToken = false, now = Date.now() } = {}) {
	if (!row) return undefined;
	const t = { ...row };
	const flags = timelinessOf(row, now);
	t.level = t.level ?? DEFAULT_LEVEL;
	t.archived = Boolean(row.archived_at);
	t.overdue = flags.overdue;
	t.stale = flags.stale;
	t.locks = parseLocksJson(t.locks_json);
	delete t.locks_json;
	t.constraints = parseConstraintsJson(t.constraints_json);
	delete t.constraints_json;
	t.checkpoints = parseCheckpointsJson(t.checkpoints_json);
	delete t.checkpoints_json;
	// token 只在 claim/派发返回面按需给出；读模型（show/list/brief）永不回显 last_token。
	delete t.last_token;
	t.notify_session = null;
	t.notify_label = null;
	if (row.id) {
		const notify = notifyOfTask(db, row.id);
		t.notify_session = notify.session;
		t.notify_label = notify.label;
		if (!notify.session && !notify.label) {
			try {
				const creation = db.prepare("SELECT detail FROM events WHERE task_id=? AND event='create' ORDER BY id LIMIT 1").get(row.id);
				const detail = safeJson(creation?.detail);
				if (detail?.notify?.delivery === "delivery-unbound") {
					t.notify_delivery = "delivery-unbound";
					t.notify_unbound_reason = detail.notify.reason ?? "no-session";
				}
			} catch {
				/* read model tolerates legacy/missing event tables */
			}
		}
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
	const memberSummary = membersSummary(db, t.id);
	if (memberSummary.total > 0) {
		// 多方任务：任务级无 lease/reservation；只增量注入 members*，旧单方任务的 JSON 形状不变。
		t.is_multi = true;
		t.members_total = memberSummary.total;
		t.members_done = memberSummary.done;
		t.members_open = memberSummary.open;
		t.members = memberSummary.rows.map(decorateMember);
	} else {
		const lease = leaseOf(db, t.id);
		if (lease) {
			const { token, ...withoutToken } = lease;
			t.lease = withToken ? lease : withoutToken;
			if (!(Date.parse(lease.expires_at) > now)) t.leaseExpired = true;
			if (lease.transport || lease.run_id || lease.agent || lease.brief_path || lease.dispatch_state || lease.spawn_error || lease.log_path) {
				t.dispatch = {
					transport: lease.transport ?? null,
					run_id: lease.run_id ?? null,
					agent: lease.agent ?? null,
					brief_path: lease.brief_path ?? null,
					dispatch_state: lease.dispatch_state ?? null,
					spawn_error: lease.spawn_error ?? null,
					log_path: lease.log_path ?? null,
				};
			}
		}
	}
	if (t.state === "review-required") t.review = latestReview(db, t.id);
	const report = currentReportRef(db, t.id);
	if (report) t.report = report;
	return t;
}


export function checkExpectedVersion(task, raw, { required = false } = {}) {
	if (raw === undefined || raw === null || raw === "") {
		return required ? inputError("invalid-expected-version", "expectedVersion is required") : null;
	}
	const value = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
	if (!Number.isInteger(value) || value < 0) {
		return inputError("invalid-expected-version", "expectedVersion must be a non-negative integer");
	}
	if (Number(task.version) !== value) {
		return stateError("version-conflict", `task ${task.id} version ${task.version}, expected ${value}`);
	}
	return null;
}

export function requireTask(db, id, { allowReserved = false } = {}) {
	const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
	if (!task) return { error: stateError("task-not-found", `task not found: ${id}`) };
	if (task.state === "review-required") return { error: stateError("review-required", "task is frozen; inspect taskboard show before review") };
	if (!allowReserved && task.state === "reserved") return { error: stateError("task-reserved", "dispatch outstanding; resolve with reap before changing ownership") };
	return { task };
}

export function requireLease(db, task, token) {
	if (hasMembers(db, task.id)) {
		return { error: stateError("member-required", `task ${task.id} has member slots; pass --member <id>`) };
	}
	const lease = db.prepare("SELECT * FROM leases WHERE task_id = ?").get(task.id);
	// Only a bound worker may use the task's local fence. The live lease must
	// still agree with both that fence and the task attempt.
	const proof = token instanceof WorkerBinding ? (token.matches(task, lease) ? task.last_token : null) : token;
	if (!lease || !proof || lease.token !== proof) {
		return { error: stateError("invalid-token", `invalid or stale token for task ${task.id}`) };
	}
	if (task.state !== "doing") return { error: stateError("invalid-state", `task ${task.id} is ${task.state}, not doing`) };
	if (task.attempt !== lease.attempt) return { error: stateError("invalid-token", `stale attempt for task ${task.id}`) };
	return { lease };
}

export function requireMember(db, taskId, memberId) {
	if (!memberId) return { error: inputError("member-required", `task ${taskId} requires --member <id>`) };
	const row = db.prepare("SELECT * FROM task_members WHERE task_id = ? AND member_id = ?").get(taskId, String(memberId));
	if (!row) return { error: inputError("member-unknown", `member ${memberId} not found on task ${taskId}`) };
	return { member: { ...row } };
}

export function requireMemberLease(db, task, memberId, token) {
	const found = requireMember(db, task.id, memberId);
	if (found.error) return found;
	const member = found.member;
	if (token && member.token && member.token === token) {
		if (task.state !== "doing") return { error: stateError("invalid-state", `task ${task.id} is ${task.state}, not doing`) };
		if (member.state !== "doing") return { error: stateError("invalid-state", `member ${memberId} is ${member.state}, not doing`) };
		return { member };
	}
	if (token && member.last_token === token && (member.state === "done" || member.state === "failed")) {
		return { error: stateError("invalid-state", `task ${task.id} / member ${memberId} is already ${member.state}`) };
	}
	return { error: stateError("invalid-token", `invalid or stale token for member ${memberId} of task ${task.id}`) };
}

function resourceUsage(db, resource) {
	const row = db.prepare("SELECT COALESCE(SUM(amount), 0) AS used FROM resource_locks WHERE resource = ?").get(resource);
	return Number(row?.used ?? 0);
}

function lockCapacity(db, resource) {
	const row = db.prepare("SELECT capacity FROM resource_caps WHERE resource = ?").get(resource);
	return row ? Number(row.capacity) : 1;
}

export function locksAvailable(db, locks) {
	for (const lock of locks ?? []) {
		const held = db.prepare("SELECT 1 FROM resource_locks l JOIN tasks t ON t.id=l.task_id WHERE l.resource=? AND t.state='review-required' LIMIT 1").get(lock.resource);
		const used = resourceUsage(db, lock.resource);
		const cap = lockCapacity(db, lock.resource);
		if (held || used + lock.amount > cap) {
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

function intEnvMs(env, key, fallback) {
	const raw = env?.[key];
	if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
	const n = Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(0, Math.floor(n));
}

export function reservationTtlMs(env) {
	const n = intEnvMs(env, "PI_TASKBOARD_RESERVATION_TTL_MS", DEFAULT_RESERVATION_TTL_MS);
	return n > 0 ? n : DEFAULT_RESERVATION_TTL_MS;
}

export function spawnCooldownMs(env) {
	return intEnvMs(env, "PI_TASKBOARD_SPAWN_COOLDOWN_MS", DEFAULT_SPAWN_COOLDOWN_MS);
}

export function dispatchLimit(env) {
	const raw = env?.PI_TASKBOARD_DISPATCH_LIMIT;
	if (raw === undefined || raw === null || String(raw).trim() === "") return 0;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** queue_reason 形如 spawn:<reason>@<epochMs>：未到期返回 cooldown 信息，否则 null。 */
export function parseSpawnCooldown(queueReason, now = Date.now()) {
	const m = /^spawn:([^@]+)@(\d+)$/.exec(String(queueReason ?? ""));
	if (!m) return null;
	const until = Number(m[2]);
	if (!Number.isFinite(until) || now >= until) return null;
	return { reason: m[1], until };
}

/** 派发槽位读数：板级/全局 max_parallel 与当前 占用=doing+reserved+review-required（含成员槽），remaining 为两者较小值。 */
export function dispatchSlots(db, env, board) {
	const counts = activeCounts(db, board, null);
	const boardMax = boardMaxParallel(db, board);
	const globalMax = globalMaxParallel(env);
	const boardRemaining = boardMax > 0 ? Math.max(0, boardMax - counts.board) : Number.POSITIVE_INFINITY;
	const globalRemaining = globalMax > 0 ? Math.max(0, globalMax - counts.global) : Number.POSITIVE_INFINITY;
	return {
		boardMax,
		globalMax,
		activeBoard: counts.board,
		activeGlobal: counts.global,
		remaining: Math.min(boardRemaining, globalRemaining),
	};
}

function globalMaxParallel(env) {
	const raw = env?.PI_TASKBOARD_MAX_PARALLEL;
	if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_MAX_PARALLEL;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_PARALLEL;
}

function activeCounts(db, board, excludeTaskId = null) {
	// 待核对不是有效执行，但仍占用原先的单方或成员槽预算。
	const exclude = excludeTaskId ?? "";
	const boardLegacy = db
		.prepare(
			"SELECT COUNT(*) AS n FROM tasks t WHERE t.board = ? AND t.state IN ('doing','reserved','review-required') AND t.id != ? AND NOT EXISTS (SELECT 1 FROM task_members m WHERE m.task_id = t.id)",
		)
		.get(board, exclude);
	const boardSlots = db
		.prepare(
			"SELECT COUNT(*) AS n FROM task_members m JOIN tasks t ON t.id = m.task_id WHERE t.board = ? AND m.state IN ('doing','reserved','review-required')",
		)
		.get(board);
	const globalLegacy = db
		.prepare(
			"SELECT COUNT(*) AS n FROM tasks t WHERE t.state IN ('doing','reserved','review-required') AND t.id != ? AND NOT EXISTS (SELECT 1 FROM task_members m WHERE m.task_id = t.id)",
		)
		.get(exclude);
	const globalSlots = db.prepare("SELECT COUNT(*) AS n FROM task_members m WHERE m.state IN ('doing','reserved','review-required')").get();
	return { board: Number(boardLegacy.n) + Number(boardSlots.n), global: Number(globalLegacy.n) + Number(globalSlots.n) };
}

export function capacityCheck(db, env, board, excludeTaskId, force) {
	if (force && !db.prepare("SELECT 1 FROM tasks WHERE state='review-required' LIMIT 1").get()) return null;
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

/** 只读 pi-auto 的 next marker：返回与本 cwd 匹配的那条（没有/坏 JSON 返回 null）。 */
export function nextMarkerFor(cwd, env) {
	try {
		const dir = nextMarkerDir(env);
		const files = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
		for (const name of files) {
			try {
				const rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
				if (typeof rec?.cwd !== "string" || !rec.cwd.trim() || path.resolve(rec.cwd) !== path.resolve(cwd)) continue;
				return projectNextMarker(rec);
			} catch {
				/* 坏 marker 跳过 */
			}
		}
	} catch {
		/* 目录不存在 = 没有 marker */
	}
	return null;
}

export function safeJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}
