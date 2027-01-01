// core/tasks-write/finish.mjs —— 完成/失败/阻塞的终态迁移与验收门禁。
import { openDb } from "../../db.mjs";
import { inputError, stateError } from "../../errors.mjs";
import { runLeaseWrite } from "../reap.mjs";
import {
	TERMINAL,
	iso,
	clampSummary,
	normalizeEvidence,
	appendEvent,
	decorate,
	requireTask,
	requireLease,
	leaseOf,
	validateNotifyOverride,
	checkExpectedVersion,
} from "../state.mjs";
import { defaults } from "../tx.mjs";
import { doneMemberInTx, failMemberInTx, blockMemberInTx } from "./member-run.mjs";

function finishInner(db, id, token, input, ctx, mode, pending = []) {
	const { now } = ctx;

	const found = requireTask(db, id);
	if (found.error) return found.error;
	const versionErr = checkExpectedVersion(found.task, input.expectedVersion ?? ctx.expectedVersion);
	if (versionErr) return versionErr;
	const task = found.task;
	if (mode === "done") {
		if (task.state === "done" && task.last_token === token) {
			return { ok: true, idempotent_replay: true, task: decorate(db, task) };
		}
		if (TERMINAL.has(task.state)) return stateError("invalid-state", `task ${id} is already ${task.state}`);
	}
	if (mode !== "done" && TERMINAL.has(task.state)) return stateError("invalid-state", `task ${id} is already ${task.state}`);
	const force = input.force === true;
	const priorLease = leaseOf(db, id);
	let leaseAns = requireLease(db, task, token);
	let forced = false;
	if (leaseAns.error) {
		if (!force) return leaseAns.error;
		forced = true;
		leaseAns = { lease: priorLease ?? null };
	}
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
		actor: leaseAns.lease?.owner ?? input.actor ?? "force",
		detail: {
			gate,
			summary,
			...(forced
				? {
						forced: true,
						previousOwner: priorLease?.owner ?? null,
						previousSessionId: priorLease?.session_id ?? null,
						previousExpiresAt: priorLease?.expires_at ?? null,
					}
				: {}),
		},
	});
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
	pending.push({ task: fresh, attempt: fresh.attempt, event: status, summary, input });
	return { ok: true, task: decorate(db, fresh, { now }), result };
}

export function completeTask(id, token, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const invalidNotify = validateNotifyOverride(input);
	if (invalidNotify) return invalidNotify;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const memberId = opts.member ?? input.member;
		return runLeaseWrite(db, env, opts, (pending, now) => {
			const ctx = defaults({ env, now, expectedVersion: input.expectedVersion ?? opts.expectedVersion });
			if (memberId !== undefined && memberId !== null && String(memberId).trim() !== "") {

				const found = requireTask(db, id);
				if (found.error) return found.error;
				const mid = String(memberId).trim();
				const memberRow = db.prepare("SELECT * FROM task_members WHERE task_id = ? AND member_id = ?").get(id, mid);
				if (!memberRow) return inputError("member-unknown", `member ${mid} not found on task ${id}`);
				return doneMemberInTx(db, { id, memberRow: { ...memberRow }, memberId: mid, token, input, ctx, pending });
			}
			return finishInner(db, id, token, input, ctx, "done", pending);
		});
	} finally {
		if (own) db.close();
	}
}

export function failTask(id, token, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const invalidNotify = validateNotifyOverride(input);
	if (invalidNotify) return invalidNotify;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const memberId = opts.member ?? input.member;
		return runLeaseWrite(db, env, opts, (pending, now) => {
			const ctx = defaults({ env, now, expectedVersion: input.expectedVersion ?? opts.expectedVersion });
			if (memberId !== undefined && memberId !== null && String(memberId).trim() !== "") {

				const found = requireTask(db, id);
				if (found.error) return found.error;
				const mid = String(memberId).trim();
				const memberRow = db.prepare("SELECT * FROM task_members WHERE task_id = ? AND member_id = ?").get(id, mid);
				if (!memberRow) return inputError("member-unknown", `member ${mid} not found on task ${id}`);
				return failMemberInTx(db, { id, memberRow: { ...memberRow }, memberId: mid, token, input, ctx, pending });
			}
			return finishInner(db, id, token, input, ctx, "fail", pending);
		});
	} finally {
		if (own) db.close();
	}
}

export function blockTask(id, token, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const invalidNotify = validateNotifyOverride(input);
	if (invalidNotify) return invalidNotify;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const memberId = opts.member ?? input.member;
		return runLeaseWrite(db, env, opts, (pending, now) => {
			const ctx = defaults({ env, now, expectedVersion: input.expectedVersion ?? opts.expectedVersion });

			if (memberId !== undefined && memberId !== null && String(memberId).trim() !== "") {
				return blockMemberInTx(db, { id, memberId: String(memberId).trim(), token, input, ctx, pending });
			}
			const found = requireTask(db, id);
			if (found.error) return found.error;
			const versionErr = checkExpectedVersion(found.task, input.expectedVersion ?? ctx.expectedVersion);
			if (versionErr) return versionErr;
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

