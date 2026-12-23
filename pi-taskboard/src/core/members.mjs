// core/members.mjs —— 成员槽声明校验/CRUD/事务内聚合（多方任务；单方任务完全不走这里）。
import fs from "node:fs";

import { openDb, withRead } from "../db.mjs";
import { inputError, stateError } from "../errors.mjs";
import { realCwd } from "../paths.mjs";
import {
	LIMITS,
	MEMBER_ID_RE,
	ROLES,
	iso,
	parseLockSpecs,
	parseLocksJson,
	clampSummary,
	appendEvent,
	decorate,
	decorateMember,
	requireTask,
	memberRows,
	membersSummary,
	parseMemberResult,
} from "./state.mjs";
import { runWrite } from "./tx.mjs";

function resolveMemberCwd(rawCwd, taskCwd) {
	const candidate = rawCwd === undefined || rawCwd === null || String(rawCwd).trim() === "" ? taskCwd : String(rawCwd);
	try {
		const real = realCwd(candidate);
		if (!fs.statSync(real).isDirectory()) throw new Error("not a directory");
		const taskReal = realCwd(taskCwd);
		if (real !== taskReal) return { error: `cwd must match task project cwd (project-scoped taskboard): ${real}` };
		return { cwd: real };
	} catch (error) {
		return { error: `cwd is not an existing directory: ${String(error?.message ?? error)}` };
	}
}

export function mergeLocks(base, extra) {
	if (!extra || extra.length === 0) return Array.isArray(base) ? base.map((l) => ({ ...l })) : [];
	const map = new Map();
	for (const lock of [...(base ?? []), ...(extra ?? [])]) {
		const cur = map.get(lock.resource);
		if (!cur || lock.amount > cur.amount) map.set(lock.resource, { resource: lock.resource, amount: lock.amount });
	}
	return [...map.values()];
}

/**
 * 解析/校验成员声明（create --members 的 JSON 字符串或数组，或单个 member add spec）。
 * fail-closed：坏 JSON / 重复 id / 非法 id / cwd 不存在或非目录 / role 非法 / 超上限一律返回 error（调用方转 exit 2）。
 */
export function validateMembers(raw, { taskCwd, defaultRole = "worker", defaultMaxAttempts = 3, existingIds = [], existingCount = 0 } = {}) {
	if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return { members: [], locks: [] };
	let value = raw;
	if (typeof raw === "string") {
		try {
			value = JSON.parse(raw);
		} catch {
			return { error: "members must be a valid JSON array" };
		}
	}
	if (!Array.isArray(value)) return { error: "members must be a JSON array" };
	if (existingCount + value.length > LIMITS.membersMax) {
		return { error: `task can have at most ${LIMITS.membersMax} members` };
	}
	const seen = new Set(existingIds);
	const members = [];
	const locks = [];
	for (let i = 0; i < value.length; i += 1) {
		const item = value[i];
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			return { error: `members[${i}] must be an object` };
		}
		const id = typeof item.id === "string" ? item.id.trim() : "";
		if (!id || !MEMBER_ID_RE.test(id)) return { error: `members[${i}].id must match ${MEMBER_ID_RE}` };
		if (seen.has(id)) return { error: `duplicate member id: ${id}` };
		seen.add(id);
		const cwdAns = resolveMemberCwd(item.cwd, taskCwd);
		if (cwdAns.error) return { error: `member ${id}: ${cwdAns.error}` };
		const role = item.role === undefined || item.role === null || item.role === "" ? defaultRole : String(item.role);
		if (!ROLES.includes(role)) return { error: `member ${id}: role must be one of ${ROLES.join("|")}` };
		const acceptance = typeof item.acceptance === "string" ? item.acceptance.trim() : "";
		if (Buffer.byteLength(acceptance, "utf8") > LIMITS.acceptanceBytes) {
			return { error: `member ${id}: acceptance must be ≤${LIMITS.acceptanceBytes} bytes` };
		}
		const maRaw = item.maxAttempts ?? item.max_attempts;
		let maxAttempts = defaultMaxAttempts;
		if (maRaw !== undefined && maRaw !== null && maRaw !== "") {
			const n = Number(maRaw);
			if (!Number.isInteger(n) || n < 1 || n > 20) return { error: `member ${id}: maxAttempts must be 1..20` };
			maxAttempts = n;
		}
		const parsedLocks = parseLockSpecs(item.locks ?? item.lock);
		if (parsedLocks.error) return { error: `member ${id}: ${parsedLocks.error}`, lockError: true };
		locks.push(...parsedLocks.locks);
		members.push({ id, cwd: cwdAns.cwd, role, acceptance, maxAttempts, locks: parsedLocks.locks });
	}
	return { members, locks: mergeLocks([], locks) };
}

function memberLocked(db, task) {
	const summary = membersSummary(db, task.id);
	const activated = summary.rows.some(
		(r) => r.state !== "todo" || Number(r.attempt) > 0 || Boolean(r.token) || Boolean(r.reserve_token),
	);
	return !["new", "todo"].includes(task.state) || Number(task.attempt) > 0 || activated;
}

function memberInputError(parsed) {
	return parsed.lockError ? inputError("invalid-lock", parsed.error) : inputError("invalid-member", parsed.error);
}

export function addTaskMember(taskId, memberId, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, () => {
			const found = requireTask(db, taskId);
			if (found.error) return found.error;
			const task = found.task;
			if (task.archived_at) return stateError("task-archived", `task ${taskId} is archived; cannot add members`);
			if (memberLocked(db, task)) {
				return stateError("member-locked", `task ${taskId} is locked; members can only be changed before any slot is activated`);
			}
			const existing = membersSummary(db, taskId);
			const spec = {
				id: memberId,
				cwd: input.cwd,
				role: input.role,
				acceptance: input.acceptance,
				locks: input.locks ?? input.lock,
				maxAttempts: input.maxAttempts ?? input.max_attempts,
			};
			const parsed = validateMembers([spec], {
				taskCwd: task.cwd,
				defaultRole: "worker",
				defaultMaxAttempts: Number(task.max_attempts) || 3,
				existingIds: existing.rows.map((r) => r.member_id),
				existingCount: existing.total,
			});
			if (parsed.error) return memberInputError(parsed);
			const m = parsed.members[0];
			const mergedLocks = mergeLocks(parseLocksJson(task.locks_json), parsed.locks);
			db.prepare(
				`INSERT INTO task_members(task_id, member_id, cwd, role, acceptance, state, max_attempts, created_at, updated_at, version)
				 VALUES (?,?,?,?,?,'todo',?,?,?,0)`,
			).run(task.id, m.id, m.cwd, m.role, m.acceptance, m.maxAttempts, iso(now), iso(now));
			db.prepare("UPDATE tasks SET locks_json = ?, updated_at = ?, version = version + 1 WHERE id = ?").run(
				JSON.stringify(mergedLocks),
				iso(now),
				task.id,
			);
			appendEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				event: "member.add",
				actor: opts.actor ?? input.actor ?? null,
				memberId: m.id,
				detail: { member_id: m.id, cwd: m.cwd, role: m.role, acceptance: m.acceptance, maxAttempts: m.maxAttempts, locks: m.locks },
			});
			const freshTask = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
			const freshMember = db.prepare("SELECT * FROM task_members WHERE task_id = ? AND member_id = ?").get(task.id, m.id);
			return { ok: true, task: decorate(db, freshTask, { now }), member: decorateMember(freshMember), memberId: m.id };
		});
	} finally {
		if (own) db.close();
	}
}

export function removeTaskMember(taskId, memberId, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, () => {
			const found = requireTask(db, taskId);
			if (found.error) return found.error;
			const task = found.task;
			if (task.archived_at) return stateError("task-archived", `task ${taskId} is archived; cannot remove members`);
			if (memberLocked(db, task)) {
				return stateError("member-locked", `task ${taskId} is locked; members can only be changed before any slot is activated`);
			}
			const row = db.prepare("SELECT * FROM task_members WHERE task_id = ? AND member_id = ?").get(taskId, String(memberId));
			if (!row) return inputError("member-unknown", `member ${memberId} not found on task ${taskId}`);
			db.prepare("DELETE FROM task_members WHERE task_id = ? AND member_id = ?").run(taskId, String(memberId));
			db.prepare("UPDATE tasks SET updated_at = ?, version = version + 1 WHERE id = ?").run(iso(now), taskId);
			appendEvent(db, {
				now,
				board: task.board,
				taskId,
				event: "member.rm",
				actor: opts.actor ?? null,
				memberId: String(memberId),
				detail: { member_id: String(memberId) },
			});
			const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
			return { ok: true, task: decorate(db, fresh, { now }), memberId: String(memberId), removed: true };
		});
	} finally {
		if (own) db.close();
	}
}

export function listTaskMembers(taskId, opts = {}) {
	const env = opts.env ?? process.env;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withRead(db, () => {
			const found = requireTask(db, taskId);
			if (found.error) return found.error;
			const summary = membersSummary(db, taskId);
			return {
				ok: true,
				taskId,
				members: summary.rows.map(decorateMember),
				members_total: summary.total,
				members_done: summary.done,
				members_open: summary.open,
				is_multi: summary.total > 0,
			};
		});
	} finally {
		if (own) db.close();
	}
}

/** 清理收口：任务级锁 + 遗留 leases/reservations（多方/单方共用；防止锁/租约泄漏）。 */
export function releaseTaskLocksAndLeases(db, taskId) {
	db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(taskId);
	db.prepare("DELETE FROM leases WHERE task_id = ?").run(taskId);
	db.prepare("DELETE FROM reservations WHERE task_id = ?").run(taskId);
}

function capList(items, cap = 32, maxChars = 600) {
	const out = [];
	const seen = new Set();
	for (const raw of items ?? []) {
		const text = String(raw ?? "").trim();
		if (!text) continue;
		const clipped = text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
		if (seen.has(clipped)) continue;
		seen.add(clipped);
		out.push(clipped);
		if (out.length >= cap) break;
	}
	return out;
}

function membersMetaOf(rows) {
	return rows.map((row) => {
		const res = parseMemberResult(row);
		return {
			member_id: row.member_id,
			state: row.state,
			gate: res?.gate ?? null,
			summary: res?.summary ?? null,
			evidence: Array.isArray(res?.evidence) ? res.evidence : [],
			artifacts: Array.isArray(res?.artifacts) ? res.artifacts : [],
		};
	});
}

/**
 * 槽 done 后的事务内聚合：
 * - 还有槽未 done/failed ⇒ 任务保持 doing（部分完成不算 done），只派生 task.progress；
 * - 全槽 done ⇒ 聚合 gate（任务 acceptance 非空 + 每槽 gate=pass + evidence 非空 ⇒ pass，否则 unverified），
 *   写任务终态 done + 一次终态通知。
 */
export function aggregateTaskAfterMemberDone(db, task, { now, actor, input, pending }) {
	const rows = memberRows(db, task.id);
	const total = rows.length;
	const done = rows.filter((r) => r.state === "done").length;
	if (done < total) {
		const progress = Math.round(rows.reduce((sum, r) => sum + Number(r.progress ?? 0), 0) / Math.max(1, total));
		db.prepare("UPDATE tasks SET progress = ?, updated_at = ?, version = version + 1 WHERE id = ?").run(progress, iso(now), task.id);
		const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
		return { terminal: false, state: fresh.state, done, total, progress, task: fresh };
	}
	const meta = membersMetaOf(rows);
	const taskAcceptance = String(task.acceptance ?? "").trim();
	const allPass = meta.every((m) => m.gate === "pass" && m.evidence.length > 0);
	const gate = taskAcceptance && allPass ? "pass" : "unverified";
	const evidence = capList(meta.flatMap((m) => m.evidence));
	const artifacts = capList(meta.flatMap((m) => m.artifacts));
	const summary = clampSummary(`members all done ${total}/${total}: ${rows.map((r) => r.member_id).join(",")}`);
	const result = { status: "done", gate, summary, evidence, artifacts, members: meta };
	releaseTaskLocksAndLeases(db, task.id);
	db.prepare(
		`UPDATE tasks SET state = 'done', progress = 100, result_summary = ?, result_json = ?, last_error = NULL, needs = NULL,
		 finished_at = ?, updated_at = ?, version = version + 1, queue_reason = NULL, last_token = NULL WHERE id = ?`,
	).run(summary, JSON.stringify(result), iso(now), iso(now), task.id);
	appendEvent(db, {
		now,
		board: task.board,
		taskId: task.id,
		attempt: task.attempt,
		event: "done",
		actor,
		detail: { gate, summary, aggregate: true, members: meta },
	});
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
	if (Array.isArray(pending)) pending.push({ task: fresh, attempt: fresh.attempt, event: "done", summary, input });
	return { terminal: true, state: "done", gate, summary, result, done, total, members: meta, task: fresh };
}

/** 任一槽 failed ⇒ fail-fast：任务 failed、其余活跃槽 cancelled、锁释放、只通知一次。 */
export function failTaskFast(db, task, { now, actor, failedMemberId, summary, input, pending }) {
	const rows = memberRows(db, task.id);
	const cancelled = [];
	for (const row of rows) {
		if (row.member_id === failedMemberId) continue;
		if (["done", "failed", "cancelled"].includes(row.state)) continue;
		db.prepare(
			"UPDATE task_members SET state = 'cancelled', token = NULL, reserve_token = NULL, updated_at = ?, version = version + 1 WHERE task_id = ? AND member_id = ?",
		).run(iso(now), task.id, row.member_id);
		appendEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt: row.attempt,
			event: "member.cancelled",
			actor,
			memberId: row.member_id,
			detail: { reason: "task-failed" },
		});
		cancelled.push(row.member_id);
	}
	const freshRows = memberRows(db, task.id);
	const meta = membersMetaOf(freshRows);
	const resultSummary = clampSummary(summary);
	const evidence = capList(meta.flatMap((m) => m.evidence));
	const artifacts = capList(meta.flatMap((m) => m.artifacts));
	const result = { status: "failed", gate: "fail", summary: resultSummary, evidence, artifacts, members: meta };
	releaseTaskLocksAndLeases(db, task.id);
	db.prepare(
		`UPDATE tasks SET state = 'failed', result_summary = ?, result_json = ?, last_error = ?, needs = NULL, finished_at = ?,
		 updated_at = ?, version = version + 1, queue_reason = NULL, last_token = NULL WHERE id = ?`,
	).run(resultSummary, JSON.stringify(result), resultSummary, iso(now), iso(now), task.id);
	appendEvent(db, {
		now,
		board: task.board,
		taskId: task.id,
		attempt: task.attempt,
		event: "failed",
		actor,
		detail: { gate: "fail", summary: resultSummary, aggregate: true, failedMember: failedMemberId, members: meta },
	});
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
	if (Array.isArray(pending)) pending.push({ task: fresh, attempt: fresh.attempt, event: "failed", summary: resultSummary, input });
	return {
		terminal: true,
		state: "failed",
		gate: "fail",
		summary: resultSummary,
		result,
		members: meta,
		done: freshRows.filter((r) => r.state === "done").length,
		total: freshRows.length,
		cancelled,
		task: fresh,
	};
}

/**
 * 槽 block（缺外部条件）或槽回收超 max-attempts：
 * 该槽 → blocked（记 needs），其余活跃槽 → todo（清 token），任务 → blocked（needs 为任务级文案）、释放锁、通知一次。
 * memberEvent/memberEventDetail 由调用方决定（member.blocked / member.reaped.blocked）。
 */
export function blockTaskForMember(
	db,
	task,
	{ now, actor, memberId, memberNeeds, taskNeeds, memberEvent, memberEventDetail, input, pending },
) {
	const row = db.prepare("SELECT * FROM task_members WHERE task_id = ? AND member_id = ?").get(task.id, memberId);
	if (!row) return null;
	db.prepare(
		`UPDATE task_members SET state = 'blocked', needs = ?, last_token = COALESCE(token, last_token), token = NULL,
		 reserve_token = NULL, updated_at = ?, version = version + 1 WHERE task_id = ? AND member_id = ?`,
	).run(memberNeeds, iso(now), task.id, memberId);
	appendEvent(db, {
		now,
		board: task.board,
		taskId: task.id,
		attempt: row.attempt,
		event: memberEvent,
		actor,
		memberId,
		detail: memberEventDetail ?? { needs: memberNeeds },
	});
	const others = memberRows(db, task.id).filter(
		(r) => r.member_id !== memberId && r.state !== "todo" && !["done", "failed", "cancelled"].includes(r.state),
	);
	for (const other of others) {
		db.prepare(
			`UPDATE task_members SET state = 'todo', needs = NULL, token = NULL, reserve_token = NULL, reserve_expires_at = NULL,
			 updated_at = ?, version = version + 1 WHERE task_id = ? AND member_id = ?`,
		).run(iso(now), task.id, other.member_id);
	}
	releaseTaskLocksAndLeases(db, task.id);
	db.prepare(
		"UPDATE tasks SET state = 'blocked', needs = ?, last_error = NULL, updated_at = ?, version = version + 1, queue_reason = NULL WHERE id = ?",
	).run(taskNeeds, iso(now), task.id);
	appendEvent(db, {
		now,
		board: task.board,
		taskId: task.id,
		attempt: task.attempt,
		event: "blocked",
		actor,
		detail: { needs: taskNeeds, aggregate: true, memberId, ...(memberEventDetail ?? {}) },
	});
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
	if (Array.isArray(pending)) pending.push({ task: fresh, attempt: fresh.attempt, event: "blocked", summary: taskNeeds, input });
	return fresh;
}
