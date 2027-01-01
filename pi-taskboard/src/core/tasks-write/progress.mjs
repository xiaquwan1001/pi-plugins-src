// core/tasks-write/progress.mjs —— 进度/检查点/备注更新。
import { openDb } from "../../db.mjs";
import { inputError } from "../../errors.mjs";
import { runLeaseWrite } from "../reap.mjs";
import {
	iso,
	parseCheckpointsInput,
	appendEvent,
	decorate,
	requireTask,
	requireLease,
	checkExpectedVersion,
} from "../state.mjs";
import { defaults } from "../tx.mjs";
import { progressMemberInTx } from "./member-run.mjs";

function progressInner(db, id, token, input, ctx) {
	const { now } = ctx;
	const found = requireTask(db, id);
	if (found.error) return found.error;
	const versionErr = checkExpectedVersion(found.task, input.expectedVersion ?? ctx.expectedVersion);
	if (versionErr) return versionErr;
	const leaseAns = requireLease(db, found.task, token);
	if (leaseAns.error) return leaseAns.error;
	let percent = found.task.progress;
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
	// progress/note 带有效 token 时顺带续租（heartbeat 仍是显式续租入口）。
	const leaseTtlSec = Math.max(1, Number(leaseAns.lease.ttl_sec) || 1800);
	db.prepare("UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE task_id = ?").run(iso(now), iso(now + leaseTtlSec * 1000), id);
	db.prepare(
		"UPDATE tasks SET progress = ?, progress_note = COALESCE(?, progress_note), checkpoints_json = COALESCE(?, checkpoints_json), updated_at = ?, version = version + 1 WHERE id = ?",
	).run(percent, note, checkpointsJson, iso(now), id);
	const event = input.percent !== undefined ? "progress" : input.checkpoints !== undefined ? "checkpoints" : "note";
	appendEvent(db, {
		now,
		board: found.task.board,
		taskId: id,
		attempt: found.task.attempt,
		event,
		actor: leaseAns.lease.owner,
		detail: { percent, note, ...(checkpoints === null ? {} : { checkpoints }) },
	});
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
	return { ok: true, task: decorate(db, fresh, { now }) };
}

export function progressTask(id, token, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const memberId = opts.member ?? input.member;
		return runLeaseWrite(db, env, opts, (pending, now) => {

			if (memberId !== undefined && memberId !== null && String(memberId).trim() !== "") {
				return progressMemberInTx(db, { id, memberId: String(memberId).trim(), token, input, now, expectedVersion: input.expectedVersion ?? opts.expectedVersion });
			}
			return progressInner(db, id, token, input, defaults({ env, now, expectedVersion: input.expectedVersion ?? opts.expectedVersion }));
		});
	} finally {
		if (own) db.close();
	}
}

