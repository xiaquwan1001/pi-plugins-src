// core/tasks-write/handoff.mjs —— 保留 attempt/进度/锁的原子换手：替换租约与 token，旧绑定立即失效。
import crypto from "node:crypto";

import { openWriteDb } from "../../db.mjs";
import { hasMemberInput, retiredMembers } from "../../errors.mjs";
import { runLeaseWrite } from "../reap.mjs";
import {
	iso,
	hostName,
	parseTtlSec,
	appendEvent,
	decorate,
	requireTask,
	requireLease,
	leaseOf,
	checkExpectedVersion,
} from "../state.mjs";
import { defaults } from "../tx.mjs";

function handoffInner(db, id, token, input, ctx) {
	const { now } = ctx;
	const found = requireTask(db, id);
	if (found.error) return found.error;
	const versionErr = checkExpectedVersion(found.task, input.expectedVersion ?? ctx.expectedVersion);
	if (versionErr) return versionErr;
	const leaseAns = requireLease(db, found.task, token);
	if (leaseAns.error) return leaseAns.error;
	const lease = leaseAns.lease;
	const ttlSec = parseTtlSec(input.ttl, Number(lease.ttl_sec) || 1800);
	const nextToken = crypto.randomBytes(16).toString("hex");
	const owner = input.owner ?? lease.owner ?? "handoff";
	const expiresAt = iso(now + ttlSec * 1000);
	db.prepare(
		"UPDATE leases SET token = ?, owner = ?, claimed_at = ?, heartbeat_at = ?, expires_at = ?, ttl_sec = ? WHERE task_id = ?",
	).run(nextToken, owner, iso(now), iso(now), expiresAt, ttlSec, id);
	db.prepare("UPDATE resource_locks SET token = ? WHERE task_id = ?").run(nextToken, id);
	db.prepare("UPDATE tasks SET last_token = ?, updated_at = ?, version = version + 1 WHERE id = ?").run(nextToken, iso(now), id);
	appendEvent(db, {
		now,
		board: found.task.board,
		taskId: id,
		attempt: found.task.attempt,
		event: "handoff",
		actor: owner,
		detail: {
			fromOwner: lease.owner ?? null,
			owner,
			ttlSec,
			attempt: found.task.attempt,
		},
	});
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
	const nextLease = leaseOf(db, id);
	const { token: _leaseToken, ...publicLease } = nextLease ?? {};
	const decorated = decorate(db, fresh, { now });
	decorated.token = nextToken;
	decorated.lease = publicLease;
	return {
		ok: true,
		task: decorated,
		token: nextToken,
		attempt: found.task.attempt,
		ttlSec,
		expiresAt,
	};
}

export function handoffTask(id, token, input = {}, opts = {}) {
	if (hasMemberInput(input, opts)) return retiredMembers();
	const env = opts.env ?? process.env;
	const host = opts.host ?? hostName();
	const { db, error } = openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	try {
		return runLeaseWrite(db, env, { ...opts, host }, (_pending, now) => handoffInner(db, id, token, input, defaults({
			env,
			now,
			expectedVersion: input.expectedVersion ?? opts.expectedVersion,
		})));
	} finally {
		if (own) db.close();
	}
}
