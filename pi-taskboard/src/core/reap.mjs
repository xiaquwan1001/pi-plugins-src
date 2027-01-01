// Revoke expired leases atomically. A detached worker or an ambiguous spawn
// can outlive its lease: never free its locks based on a timeout alone.
import { openDb } from "../db.mjs";
import { stateError } from "../errors.mjs";
import { appendEvent, checkExpectedVersion, decorate, hostName, iso, resolveClock } from "./state.mjs";
import { freezeWriters, localWriterGone } from "./review.mjs";
import { runWrite } from "./tx.mjs";

const DEAD_PID_GRACE_MS = 5000;

function expiry(row, now, host) {
	const reserved = row.state === "reserved";
	const deadline = reserved ? row.reserve_expires_at : row.expires_at;
	if (!(Date.parse(deadline) > now)) return "expired";
	if (!reserved && (!row.dispatch_state || (["spawned", "resumed"].includes(row.dispatch_state) && row.transport === "headless")) &&
		now - Date.parse(row.claimed_at) > DEAD_PID_GRACE_MS && localWriterGone(row, host)) return "pid-gone";
}

function reapLeaseInTx(db, task, lease, { now, host, actor, notifications, reason }) {
	// Only an exited manual claimant with no shared resources may use the
	// original automatic retry path. A dispatcher PID is never exit evidence.
	if (task.state === "reserved" || lease.dispatch_state || lease.transport || !localWriterGone(lease, host) ||
		db.prepare("SELECT 1 FROM resource_locks WHERE task_id=? LIMIT 1").get(task.id)) {
		return freezeWriters(db, task, [lease], { now, actor, reason, notifications });
	}
	const exhausted = task.attempt >= task.max_attempts;
	const state = exhausted ? "blocked" : "todo";
	const needs = exhausted ? `max-attempts:${task.attempt}` : null;
	db.prepare("DELETE FROM leases WHERE task_id=?").run(task.id);
	db.prepare(`UPDATE tasks SET state=?, needs=?, queue_reason=?, last_token=NULL,
		updated_at=?, version=version+1 WHERE id=?`).run(state, needs, exhausted ? null : "lease-expired", iso(now), task.id);
	appendEvent(db, { now, board: task.board, taskId: task.id, attempt: lease.attempt,
		event: exhausted ? "lease.reaped.blocked" : "lease.reaped", actor,
		detail: { reason, attempt: lease.attempt, owner: lease.owner, sessionId: lease.session_id, exhausted } });
	if (exhausted) notifications?.push({ task: db.prepare("SELECT * FROM tasks WHERE id=?").get(task.id),
		attempt: task.attempt, event: "blocked", summary: needs, input: null });
	return { task_id: task.id, reason, state };
}

export function reapInTx(db, { now, host, actor = "reap", notifications, force = false }) {
	const reaped = [];
	for (const lease of db.prepare("SELECT * FROM leases").all()) {
		const task = db.prepare("SELECT * FROM tasks WHERE id=?").get(lease.task_id);
		if (!task) {
			db.prepare("DELETE FROM leases WHERE task_id=?").run(lease.task_id);
			continue;
		}
		const reason = expiry(lease, now, host) ?? (force && lease.dispatch_state === "unknown" ? "force" : null);
		if (!reason) continue;
		reaped.push(reapLeaseInTx(db, task, lease, { now, host, actor, notifications, reason }));
	}
	// Member slots share a single lock set. Fence the group together, including
	// siblings still working: none may release those locks by finishing late.
	const groups = new Map();
	for (const row of db.prepare("SELECT * FROM task_members WHERE state IN ('doing','reserved') ORDER BY task_id, member_id").all()) {
		if (!groups.has(row.task_id)) groups.set(row.task_id, []);
		groups.get(row.task_id).push(row);
	}
	for (const [id, rows] of groups) {
		const index = rows.findIndex(row => expiry(row, now, host));
		if (index < 0) continue;
		const member = rows[index];
		const reason = Date.parse(member.expires_at) > now && member.state === "doing" ? "pid-gone" : "expired";
		const task = db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
		if (!task || !["doing", "reserved"].includes(task.state)) continue;
		const hold = freezeWriters(db, task, rows, { now, actor, reason, notifications });
		reaped.push({ ...hold, member_id: member.member_id });
	}
	return reaped;
}

export function reclaimTask(id, opts = {}) {
	const env = opts.env ?? process.env;
	const host = opts.host ?? hostName();
	const db = opts.db ?? openDb({ env });
	try {
		return runWrite(db, env, resolveClock(opts), (pending, now) => {
			const task = db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
			if (!task) return stateError("task-not-found", `task not found: ${id}`);
			const versionErr = checkExpectedVersion(task, opts.expectedVersion, { required: true });
			if (versionErr) return versionErr;
			const lease = db.prepare("SELECT * FROM leases WHERE task_id=?").get(id);
			if (!lease) return stateError("no-active-lease", `task ${id} has no active lease`);
			const reason = expiry(lease, now, host);
			if (!reason) return stateError("lease-not-expired", `lease for ${id} is not expired`);
			const reaped = reapLeaseInTx(db, task, lease, {
				now, host, actor: opts.actor ?? "reclaim", notifications: pending, reason,
			});
			const fresh = db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
			return { ok: true, task: decorate(db, fresh, { now }), reaped };
		});
	} finally {
		if (!opts.db) db.close();
	}
}

// Commit any reaps BEFORE attempting the caller's write. A rejected stale
// heartbeat/finish rolls back only its own transaction. Recheck after each
// BEGIN IMMEDIATE (including time spent waiting for another SQLite writer).
export function runLeaseWrite(db, env, opts, write) {
	const clock = resolveClock(opts);
	const host = opts.host ?? hostName();
	for (;;) {
		let retry = false;
		const result = runWrite(db, env, clock, (pending, now) => {
			const reaped = reapInTx(db, { now, host, notifications: pending });
			if (!reaped.length) return write(pending, now);
			retry = true;
			return { ok: true, reaped };
		});
		if (!retry) return result;
	}
}

export function reapExpired(opts = {}) {
	const env = opts.env ?? process.env;
	const host = opts.host ?? hostName();
	const db = opts.db ?? openDb({ env });
	try {
		return runWrite(db, env, resolveClock(opts), (pending, now) => ({
			ok: true, reaped: reapInTx(db, { now, host, notifications: pending, force: opts.force === true }),
		}));
	} finally {
		if (!opts.db) db.close();
	}
}
