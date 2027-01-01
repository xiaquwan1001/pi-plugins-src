// core/tasks-write/member-run.mjs —— 成员槽级生命周期（heartbeat/progress/note/done/fail/block/release）；槽级回收在 reap.mjs。
import { inputError, stateError } from "../../errors.mjs";
import {
	iso,
	parseTtlSec,
	parseCheckpointsInput,
	normalizeEvidence,
	clampSummary,
	appendEvent,
	decorate,
	decorateMember,
	requireTask,
	requireMemberLease,
	memberRows,
	checkExpectedVersion,
} from "../state.mjs";
import {
	aggregateTaskAfterMemberDone,
	failTaskFast,
	blockTaskForMember,
	releaseTaskLocksAndLeases,
} from "../members.mjs";

function rawMember(db, taskId, memberId) {
	return db.prepare("SELECT * FROM task_members WHERE task_id = ? AND member_id = ?").get(taskId, String(memberId));
}

function freshPair(db, taskId, memberId, now) {
	const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
	const member = rawMember(db, taskId, memberId);
	return { task: task ? decorate(db, task, { now }) : undefined, member: member ? decorateMember(member) : undefined };
}

export function heartbeatMemberInTx(db, { id, memberId, token, ttl, now }) {
	const found = requireTask(db, id);
	if (found.error) return found.error;
	const ans = requireMemberLease(db, found.task, memberId, token);
	if (ans.error) return ans.error;
	const ttlSec = parseTtlSec(ttl, Number(ans.member.ttl_sec) || undefined);
	const expires = iso(now + ttlSec * 1000);
	db.prepare(
		"UPDATE task_members SET heartbeat_at = ?, expires_at = ?, ttl_sec = ?, updated_at = ?, version = version + 1 WHERE task_id = ? AND member_id = ?",
	).run(iso(now), expires, ttlSec, iso(now), id, String(memberId));
	return { ok: true, id, memberId: String(memberId), attempt: ans.member.attempt, expiresAt: expires, ttlSec };
}

export function progressMemberInTx(db, { id, memberId, token, input = {}, now, expectedVersion }) {
	const found = requireTask(db, id);
	if (found.error) return found.error;
	const versionErr = checkExpectedVersion(found.task, input.expectedVersion ?? expectedVersion);
	if (versionErr) return versionErr;
	const ans = requireMemberLease(db, found.task, memberId, token);
	if (ans.error) return ans.error;
	const member = ans.member;
	let percent = Number(member.progress ?? 0);
	if (input.percent !== undefined && input.percent !== null) {
		const p = Number(input.percent);
		if (!Number.isFinite(p) || p < 0 || p > 100) return inputError("invalid-percent", "percent must be 0..100");
		percent = Math.round(p);
	}
	const note = typeof input.note === "string" ? input.note.slice(0, 1000) : null;
	let checkpoints = null;
	if (input.checkpoints !== undefined) {
		const parsed = parseCheckpointsInput(input.checkpoints);
		if (parsed.error) return inputError("invalid-checkpoints", parsed.error);
		checkpoints = parsed.checkpoints;
	}
	const checkpointsJson = checkpoints === null ? null : JSON.stringify(checkpoints);
	db.prepare(
		`UPDATE task_members SET progress = ?, progress_note = COALESCE(?, progress_note),
		 checkpoints_json = COALESCE(?, checkpoints_json), updated_at = ?, version = version + 1
		 WHERE task_id = ? AND member_id = ?`,
	).run(percent, note, checkpointsJson, iso(now), id, String(memberId));
	const rows = memberRows(db, id);
	const taskProgress = Math.round(rows.reduce((sum, r) => sum + Number(r.progress ?? 0), 0) / Math.max(1, rows.length));
	db.prepare("UPDATE tasks SET progress = ?, updated_at = ?, version = version + 1 WHERE id = ?").run(taskProgress, iso(now), id);
	const event = input.percent !== undefined ? "member.progress" : input.checkpoints !== undefined ? "member.checkpoints" : "member.note";
	appendEvent(db, {
		now,
		board: found.task.board,
		taskId: id,
		attempt: member.attempt,
		event,
		actor: member.owner ?? null,
		memberId: String(memberId),
		detail: { percent, note, ...(checkpoints === null ? {} : { checkpoints }) },
	});
	const pair = freshPair(db, id, memberId, now);
	return { ok: true, task: pair.task, member: pair.member };
}

function markMemberFailed(db, { task, member, token, summary, evidence, artifacts, input, now, pending, actor }) {
	const result = { status: "failed", gate: "fail", summary, evidence, artifacts };
	db.prepare(
		`UPDATE task_members SET state = 'failed', result_json = ?, last_token = ?, token = NULL, reserve_token = NULL,
		 reserve_expires_at = NULL, finished_at = ?, updated_at = ?, version = version + 1 WHERE task_id = ? AND member_id = ?`,
	).run(JSON.stringify(result), token ?? null, iso(now), iso(now), task.id, member.member_id);
	appendEvent(db, {
		now,
		board: task.board,
		taskId: task.id,
		attempt: member.attempt,
		event: "member.failed",
		actor,
		memberId: member.member_id,
		detail: { gate: "fail", summary },
	});
	const agg = failTaskFast(db, task, {
		now,
		actor,
		failedMemberId: member.member_id,
		summary: `member ${member.member_id} failed: ${summary}`,
		input,
		pending,
	});
	const pair = freshPair(db, task.id, member.member_id, now);
	return {
		ok: true,
		task: pair.task,
		member: pair.member,
		result,
		aggregate: { state: "failed", gate: "fail", done: agg.done, total: agg.total },
	};
}

export function doneMemberInTx(db, { id, memberRow, memberId, token, input = {}, ctx, pending }) {
	const { now } = ctx;
	const found = requireTask(db, id);
	if (found.error) return found.error;
	const versionErr = checkExpectedVersion(found.task, input.expectedVersion ?? ctx.expectedVersion);
	if (versionErr) return versionErr;
	const task = found.task;
	const actor = memberRow.owner ?? ctx.actor ?? null;
	// 幂等重放：槽已 done/failed 且 token 与 last_token 相同（不重新写盘/通知/回调）。
	if (token && memberRow.last_token === token && (memberRow.state === "done" || memberRow.state === "failed")) {
		const pair = freshPair(db, id, memberId, now);
		let aggregate;
		if (memberRow.state === "done" && task.state === "done") {
			const rows = memberRows(db, id);
			const taskResult = task.result_json ? JSON.parse(task.result_json) : null;
			aggregate = {
				state: "done",
				gate: taskResult?.gate ?? null,
				done: rows.filter((r) => r.state === "done").length,
				total: rows.length,
			};
		}
		return { ok: true, idempotent_replay: true, task: pair.task, member: pair.member, ...(aggregate ? { aggregate } : {}) };
	}
	const ans = requireMemberLease(db, task, memberId, token);
	if (ans.error) return ans.error;
	const rawGate = input.gate === undefined || input.gate === null || input.gate === "" ? "unverified" : String(input.gate).trim().toLowerCase();
	if (!["pass", "fail", "unverified"].includes(rawGate)) return inputError("invalid-gate", "gate must be one of pass|fail|unverified");
	const summaryText = String(input.summary ?? "").trim();
	const evidence = normalizeEvidence(input.evidence);
	const artifacts = Array.isArray(input.artifacts) ? input.artifacts : input.artifacts ? [String(input.artifacts)] : [];
	const acceptance = String(memberRow.acceptance ?? "").trim() || String(task.acceptance ?? "").trim();
	if (rawGate === "pass") {
		if (!acceptance) {
			return stateError(
				"verification-required",
				`member ${memberId} / task ${id} has no acceptance criteria; set member or task acceptance before done --gate pass`,
			);
		}
		if (!evidence.length) return stateError("verification-required", "done --gate pass requires --evidence (command/result output or file pointer)");
		if (!summaryText) return stateError("verification-required", "done --gate pass requires --summary");
	} else if (rawGate === "unverified" && !summaryText) {
		return inputError("invalid-summary", "done requires --summary");
	}
	const summary = clampSummary(summaryText || input.error || "(no error)");
	if (rawGate === "fail") {
		return markMemberFailed(db, { task, member: memberRow, token, summary, evidence, artifacts, input, now, pending, actor });
	}
	const result = { status: "done", gate: rawGate, summary, evidence, artifacts };
	db.prepare(
		`UPDATE task_members SET state = 'done', progress = 100, result_json = ?, last_token = ?, token = NULL,
		 reserve_token = NULL, reserve_expires_at = NULL, needs = NULL, finished_at = ?, updated_at = ?,
		 version = version + 1 WHERE task_id = ? AND member_id = ?`,
	).run(JSON.stringify(result), token, iso(now), iso(now), task.id, memberId);
	appendEvent(db, {
		now,
		board: task.board,
		taskId: task.id,
		attempt: memberRow.attempt,
		event: "member.done",
		actor,
		memberId,
		detail: { gate: rawGate, summary },
	});
	const agg = aggregateTaskAfterMemberDone(db, task, { now, actor, input, pending });
	const pair = freshPair(db, task.id, memberId, now);
	return {
		ok: true,
		task: pair.task,
		member: pair.member,
		result,
		...(agg.terminal ? { aggregate: { state: "done", gate: agg.gate, done: agg.done, total: agg.total } } : {}),
	};
}

export function failMemberInTx(db, { id, memberRow, memberId, token, input = {}, ctx, pending }) {
	const { now } = ctx;
	const found = requireTask(db, id);
	if (found.error) return found.error;
	const versionErr = checkExpectedVersion(found.task, input.expectedVersion ?? ctx.expectedVersion);
	if (versionErr) return versionErr;
	const ans = requireMemberLease(db, found.task, memberId, token);
	if (ans.error) return ans.error;
	const actor = memberRow.owner ?? ctx.actor ?? null;
	const summary = clampSummary(input.error ?? input.summary ?? "(no error)");
	const evidence = normalizeEvidence(input.evidence);
	const artifacts = Array.isArray(input.artifacts) ? input.artifacts : input.artifacts ? [String(input.artifacts)] : [];
	return markMemberFailed(db, { task: found.task, member: ans.member, token, summary, evidence, artifacts, input, now, pending, actor });
}

export function blockMemberInTx(db, { id, memberId, token, input = {}, ctx, pending }) {
	const { now } = ctx;
	const found = requireTask(db, id);
	if (found.error) return found.error;
	const versionErr = checkExpectedVersion(found.task, input.expectedVersion ?? ctx.expectedVersion);
	if (versionErr) return versionErr;
	const ans = requireMemberLease(db, found.task, memberId, token);
	if (ans.error) return ans.error;
	const actor = ans.member.owner ?? ctx.actor ?? null;
	const needs = String(input.needs ?? input.note ?? "").trim().slice(0, 500) || "(unspecified)";
	const freshTask = blockTaskForMember(db, found.task, {
		now,
		actor,
		memberId: String(memberId),
		memberNeeds: needs,
		taskNeeds: `member:${memberId}: ${needs}`,
		memberEvent: "member.blocked",
		memberEventDetail: { needs },
		input,
		pending,
	});
	const pair = freshPair(db, id, memberId, now);
	return { ok: true, task: pair.task ?? decorate(db, freshTask, { now }), member: pair.member };
}

export function releaseMemberInTx(db, { id, memberId, token, ctx }) {
	const { now } = ctx;
	const found = requireTask(db, id);
	if (found.error) return found.error;
	const versionErr = checkExpectedVersion(found.task, ctx.expectedVersion);
	if (versionErr) return versionErr;
	const ans = requireMemberLease(db, found.task, memberId, token);
	if (ans.error) return ans.error;
	db.prepare(
		`UPDATE task_members SET state = 'todo', last_token = COALESCE(token, last_token), token = NULL,
		 reserve_token = NULL, reserve_expires_at = NULL, owner = NULL, session_id = NULL, pid = NULL, proc_start = NULL,
		 host = NULL, claimed_at = NULL, heartbeat_at = NULL, expires_at = NULL, ttl_sec = NULL,
		 updated_at = ?, version = version + 1 WHERE task_id = ? AND member_id = ?`,
	).run(iso(now), id, String(memberId));
	appendEvent(db, {
		now,
		board: found.task.board,
		taskId: id,
		attempt: ans.member.attempt,
		event: "member.release",
		actor: ans.member.owner ?? null,
		memberId: String(memberId),
		detail: null,
	});
	const activeOthers = db
		.prepare("SELECT COUNT(*) AS n FROM task_members WHERE task_id = ? AND member_id != ? AND state IN ('reserved','doing','blocked')")
		.get(id, String(memberId));
	if (Number(activeOthers.n) === 0 && found.task.state === "doing") {
		db.prepare("UPDATE tasks SET state = 'todo', updated_at = ?, version = version + 1 WHERE id = ?").run(iso(now), id);
		releaseTaskLocksAndLeases(db, id);
	}
	const pair = freshPair(db, id, memberId, now);
	return { ok: true, task: pair.task, member: pair.member };
}
