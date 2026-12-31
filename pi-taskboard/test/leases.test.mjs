import test from "node:test";
import assert from "node:assert/strict";

import { deadPid, tempBoard } from "./helpers.mjs";
import {
	claimTask,
	completeTask,
	createTask,
	heartbeatTask,
	reapExpired,
	showTask,
} from "../src/core.mjs";

test("lease expiry requeues and invalidates old token; max_attempts blocks", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const task = createTask({ title: "lease", cwd: g.cwd, maxAttempts: 1 }, { env: g.env, now: 1000 }).task;
	const claimed = claimTask({ id: task.id, pid: deadPid(), ttl: "1s" }, { env: g.env, now: 2000 });
	assert.equal(claimed.ok, true);
	const reaped = reapExpired({ env: g.env, now: 4000 });
	assert.equal(reaped.reaped.length, 1);
	const after = showTask(task.id, { env: g.env });
	assert.equal(after.task.state, "blocked");
	assert.equal(after.task.needs, "max-attempts:1");
	const stale = completeTask(task.id, claimed.token, { summary: "late" }, { env: g.env, now: 4100 });
	assert.equal(stale.ok, false);
	assert.equal(stale.reason, "invalid-token");
});

test("lease expiry without exhausting attempts returns to todo and next claim increments", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const task = createTask({ title: "lease2", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const c1 = claimTask({ id: task.id, pid: deadPid(), ttl: "1s" }, { env: g.env, now: 2000 });
	assert.equal(c1.attempt, 1);
	const reaped = reapExpired({ env: g.env, now: 3005 });
	assert.equal(reaped.reaped.length, 1);
	const after = showTask(task.id, { env: g.env });
	assert.equal(after.task.state, "todo");
	const stale = completeTask(task.id, c1.token, { summary: "late" }, { env: g.env, now: 3100 });
	assert.equal(stale.ok, false);
	assert.equal(stale.reason, "invalid-token");
	const c2 = claimTask({ id: task.id }, { env: g.env, now: 3200 });
	assert.equal(c2.ok, true);
	assert.equal(c2.attempt, 2);
	assert.notEqual(c2.token, c1.token);
});

test("heartbeat extends lease; dead pid is reaped after grace; ttl fallback for foreign host", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const task = createTask({ title: "hb", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const claimed = claimTask({ id: task.id, ttl: "2s", pid: deadPid() }, { env: g.env, now: 2000, host: "other-host" });
	assert.equal(claimed.ok, true);
	// 其他 host 只按 TTL：未过期不被 reap
	assert.equal(reapExpired({ env: g.env, now: 3000, host: "this-host" }).reaped.length, 0);
	const hb = heartbeatTask(task.id, claimed.token, { env: g.env, now: 3000, ttl: "10m" });
	assert.equal(hb.ok, true);
	assert.equal(reapExpired({ env: g.env, now: 5000, host: "this-host" }).reaped.length, 0);

	// 本机死 pid：超过 5s 宽限回收
	const t2 = createTask({ title: "dead", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const c2 = claimTask({ id: t2.id, ttl: "10m", pid: deadPid(), procStart: "0" }, { env: g.env, now: 2000, host: "local-test" });
	assert.equal(c2.ok, true);
	assert.equal(reapExpired({ env: g.env, now: 4000, host: "local-test" }).reaped.length, 0);
	const reaped = reapExpired({ env: g.env, now: 9000, host: "local-test" });
	assert.equal(reaped.reaped.length, 1);
	assert.equal(showTask(t2.id, { env: g.env }).task.state, "todo");
});

test("claimTask: omitted pid keeps process.pid default; pid=null disables pid-gone reap", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const t1 = createTask({ title: "default-pid", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const c1 = claimTask({ id: t1.id, ttl: "10m" }, { env: g.env, now: 2000, host: "local-null" });
	assert.equal(c1.ok, true);
	assert.equal(c1.task.lease.pid, process.pid);
	assert.notEqual(c1.task.lease.proc_start, null);

	const t2 = createTask({ title: "null-pid", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const c2 = claimTask({ id: t2.id, ttl: "10m", pid: null }, { env: g.env, now: 2000, host: "local-null" });
	assert.equal(c2.ok, true);
	assert.equal(c2.task.lease.pid, null);
	assert.equal(c2.task.lease.proc_start, null);
	const reaped = reapExpired({ env: g.env, now: 9000, host: "local-null" });
	assert.equal(reaped.reaped.length, 0);
	const done = completeTask(t2.id, c2.token, { summary: "still mine" }, { env: g.env, now: 9500, host: "local-null" });
	assert.equal(done.ok, true);
	assert.equal(done.task.state, "done");
});
