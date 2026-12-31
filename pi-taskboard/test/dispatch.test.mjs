import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import taskboardExtension from "../extensions/pi-taskboard.ts";
import { cli, tempBoard, waitForFile, writeFakePi } from "./helpers.mjs";
import { main } from "../src/cli.mjs";
import { openDb } from "../src/db.mjs";
import { inspectContent } from "pi-auto-core/model-policy";
import { kickoffPointerBody } from "pi-plugin-kit";
import {
	brief,
	createTask,
	dispatchTasks,
	listResources,
	listTasks,
	progressTask,
	reapExpired,
	reopenTask,
	setBoardConfig,
	showTask,
	claimTask as coreClaim,
} from "../src/core.mjs";

function ctx(t) {
	const g = tempBoard();
	t.after(() => g.cleanup());
	return g;
}

function checkWorkerKickoff(prompt, file) {
	assert.match(prompt, /^【pi:taskboard:task】[^\n]{1,60}\n/);
	assert.equal(prompt.slice(prompt.indexOf("\n") + 1), kickoffPointerBody(file));
	assert.doesNotMatch(prompt, /--worker|--gate/);
}

function checkWorkerBrief(g, entry, ...outputs) {
	const db = new DatabaseSync(path.join(g.env.PI_TASKBOARD_STATE, "board.db"), { readOnly: true });
	const lease = db.prepare("SELECT * FROM leases WHERE task_id = ?").get(entry.taskId);
	db.close();
	const body = fs.readFileSync(entry.brief_path, "utf8");
	assert.ok(lease.token && !JSON.stringify([entry, body, outputs]).includes(lease.token));
	assert.equal(inspectContent({ task: body }).decision.category, null);
	assert.doesNotMatch(body, /token=|--token|claim|--wait/);
	const refs = [...body.matchAll(/--worker (\S+)/g)].map(m => m[1]);
	assert.equal(refs.length, 1);
	assert.ok(body.includes(`id=${entry.taskId}`));
	assert.equal(body.indexOf(entry.taskId), body.lastIndexOf(entry.taskId));
	assert.ok(body.includes(`<动作> --worker ${refs[0]} [参数]`));
	assert.ok(body.includes(path.resolve(import.meta.dirname, "../bin/taskboard.mjs")));
	assert.match(body, /progress --percent .* --note .*heartbeat/);
	assert.match(body, /done --gate pass --summary .* --evidence /);
	assert.match(body, /fail --error .*block --needs /);
	assert.match(body, /非 doing.*停手/);
	assert.match(refs[0], /^a\d+-[0-9a-f]{24}$/);
	return { ref: refs[0], body, fence: lease.token };
}

function childEnv(g, runId) {
	return { ...g.env, PI_SUBAGENT_CHILD: "1", PI_SESSION_ID: "child-session",
		PI_SESSION_FILE: path.join(g.dir, runId, "run-0", "session.jsonl") };
}

async function worker(env, now, action, id, ref, ...args) {
	const result = await main([action, ...(id === undefined ? [] : [id]), "--worker", ref, ...args, "--json"], { env, now });
	assert.equal(result.stderr, "");
	return JSON.parse(result.stdout);
}

function fakeSpawn(handler) {
	const calls = [];
	const fn = async (name, args) => {
		calls.push({ name, args });
		if (typeof handler === "function") return handler(name, args, calls.length);
		if (handler && typeof handler === "object" && typeof handler.then !== "function") return handler;
		return { content: [{ type: "text", text: "Run run-default" }], details: { runIds: ["run-default"] } };
	};
	return { fn, calls };
}

function writeBin(g, name, body) {
	const file = path.join(g.dir, name);
	fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return file;
}

function setProcessEnv(env) {
	const saved = {};
	for (const key of [
		"PI_TASKBOARD_STATE",
		"PI_CODING_AGENT_DIR",
		"PI_TASKBOARD_ALLOW_FILE",
		"PI_TASKBOARD_MAX_PARALLEL",
		"PI_TASKBOARD_BUILD_SLOT_BIN",
		"PI_TASKBOARD_MAILBOX_BIN",
		"PI_TASKBOARD_PI_BIN",
		"PI_SESSION_ID",
		"FAKE_PI_OUT",
		"PI_MAILBOX_DIR",
		"PI_SUBAGENT_CHILD",
		"PI_SUBAGENT_DEPTH",
		"PI_SUBAGENT_PARENT_SESSION",
		"PI_ASYNC_NATIVE_RUNNER",
		"PI_FABRIC_DEPTH",
		"PI_FABRIC_AGENT_NAME",
	]) {
		saved[key] = process.env[key];
		if (env[key] === undefined) delete process.env[key];
		else process.env[key] = env[key];
	}
	return () => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

test("dispatch eligibility: deps/lock/constraint/stale/concurrency skip without spawn and record queue_reason", async (t) => {
	const g = ctx(t);
	const now = 1_700_000_000_000;
	g.env.PI_TASKBOARD_BUILD_SLOT_BIN = writeBin(g, "fake-build-slot", 'printf "0\\n"');
	const draft = createTask({ title: "dep-root", cwd: g.cwd, draft: true }, { env: g.env, now }).task;
	const dep = createTask({ title: "dep-task", cwd: g.cwd, deps: [draft.id] }, { env: g.env, now }).task;
	const holder = createTask({ title: "holder", cwd: g.cwd, locks: ["repo:shared"] }, { env: g.env, now }).task;
	assert.equal(coreClaim({ id: holder.id }, { env: g.env, now }).ok, true);
	const locked = createTask({ title: "locked", cwd: g.cwd, locks: ["repo:shared"] }, { env: g.env, now }).task;
	const constrained = createTask({ title: "constrained", cwd: g.cwd, constraints: ["cpu:8"] }, { env: g.env, now }).task;
	const stale = createTask({ title: "stale", cwd: g.cwd, expiresAt: new Date(now - 1000).toISOString() }, { env: g.env, now }).task;
	const spawn = fakeSpawn();
	const res = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawn.fn, host: "h" });
	assert.equal(res.ok, true);
	assert.equal(res.dispatched.length, 0);
	assert.equal(spawn.calls.length, 0);
	for (const task of [dep, locked, constrained, stale]) {
		const shown = showTask(task.id, { env: g.env, now }).task;
		assert.equal(shown.state, "todo", `${task.title} stays todo`);
		assert.ok(shown.queue_reason, `${task.title} has queue_reason`);
	}
	assert.equal(showTask(dep.id, { env: g.env, now }).task.queue_reason, "deps-unmet");
	assert.equal(showTask(locked.id, { env: g.env, now }).task.queue_reason, "lock-busy");
	assert.equal(showTask(constrained.id, { env: g.env, now }).task.queue_reason, "resource-blocked");
	assert.equal(showTask(stale.id, { env: g.env, now }).task.queue_reason, "task-stale");

	// concurrency cap: only one slot; second stays todo with max-parallel
	const g2 = ctx(t);
	const b = createTask({ title: "cap", cwd: g2.cwd }, { env: g2.env, now }).task;
	setBoardConfig(b.board, { maxParallel: 1 }, { env: g2.env, now });
	const t2 = createTask({ title: "cap2", cwd: g2.cwd }, { env: g2.env, now }).task;
	const spawn2 = fakeSpawn();
	const r2 = await dispatchTasks({ cwd: g2.cwd, transport: "subagent" }, { env: g2.env, now, executeTool: spawn2.fn, host: "h" });
	assert.equal(r2.ok, true);
	assert.equal(spawn2.calls.length, 1);
	const states = [showTask(b.id, { env: g2.env, now }).task, showTask(t2.id, { env: g2.env, now }).task];
	const pending = states.find((s) => s.state === "todo");
	assert.ok(pending, "one task stays todo when max_parallel=1");
	assert.equal(pending.queue_reason, "max-parallel");
});

test("dispatch dry-run plans without reservation, brief write or spawn", async (t) => {
	const g = ctx(t);
	const now = 1000;
	const task = createTask({ title: "dry", cwd: g.cwd, acceptance: "ok" }, { env: g.env, now }).task;
	const spawn = fakeSpawn();
	const res = await dispatchTasks({ cwd: g.cwd, dryRun: true, transport: "subagent" }, { env: g.env, now, executeTool: spawn.fn });
	assert.equal(res.ok, true);
	assert.equal(res.dryRun, true);
	assert.equal(spawn.calls.length, 0);
	assert.equal(res.dispatched.length, 0);
	assert.deepEqual(res.wouldDispatch.map((w) => w.taskId), [task.id]);
	const shown = showTask(task.id, { env: g.env, now }).task;
	assert.equal(shown.state, "todo");
	assert.equal(shown.attempt, 0);
	assert.equal(fs.existsSync(path.join(g.env.PI_TASKBOARD_STATE, "briefs")), false);
});

test("dispatch never sends a pointer if the brief could not be written", async (t) => {
	const g = ctx(t);
	const opts = { env: g.env, now: 10_000 };
	const task = createTask({ title: "no file", cwd: g.cwd }, opts).task;
	fs.writeFileSync(path.join(g.env.PI_TASKBOARD_STATE, "briefs"), "not a directory");
	const spawn = fakeSpawn();
	const res = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { ...opts, executeTool: spawn.fn });
	assert.equal(spawn.calls.length, 0);
	assert.equal(res.failed[0].reason, "brief-write-failed");
	assert.equal(showTask(task.id, opts).task.lease, undefined);
});

test("dispatch success: subagent receives a pointer, bound CLI renews and finishes", async (t) => {
	const g = ctx(t);
	const now = 10_000;
	const task = createTask(
		{ title: "review changes", cwd: g.cwd, role: "researcher", spec: "do the thing\n".repeat(300), acceptance: "npm test rc=0" },
		{ env: g.env, now },
	).task;
	const spawn = fakeSpawn({ content: [{ type: "text", text: "started Run run-abc" }], details: { runIds: ["run-abc"] } });
	const res = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawn.fn, host: "h" });
	assert.equal(res.ok, true, JSON.stringify(res));
	assert.equal(spawn.calls.length, 1);
	assert.equal(spawn.calls[0].name, "subagent");
	const args = spawn.calls[0].args;
	assert.equal(args.agent, "researcher");
	assert.equal(args.label, task.id);
	assert.equal(args.cwd, task.cwd);
	assert.equal(args.async, true);
	assert.equal(args.context, "fresh");
	assert.equal(inspectContent(args).decision.category, null);
	assert.equal(res.dispatched[0].runId, "run-abc");
	assert.equal(res.dispatched[0].attempt, 1);

	const shown = showTask(task.id, { env: g.env, now }).task;
	assert.equal(shown.state, "doing");
	assert.equal(shown.attempt, 1);
	assert.equal(shown.dispatch.transport, "subagent");
	assert.equal(shown.dispatch.run_id, "run-abc");
	assert.equal(shown.dispatch.agent, "researcher");
	assert.equal(shown.dispatch.dispatch_state, "spawned");
	assert.equal(shown.dispatch.token, undefined);
	assert.equal(shown.lease.token, undefined, "show lease must not leak token");
	const { ref, body, fence } = checkWorkerBrief(g, res.dispatched[0], spawn.calls, res, shown);
	checkWorkerKickoff(args.task, shown.dispatch.brief_path);
	for (const field of [task.title, task.spec, task.acceptance]) {
		assert.ok(body.includes(field));
		assert.ok(!args.task.includes(field));
	}
	for (const field of [task.cwd, task.role, "attempt=1"]) assert.ok(body.includes(field));
	const env = childEnv(g, "run-abc");
	const before = shown.lease.expires_at;
	const prog = await worker(env, now + 1000, "progress", task.id, ref, "--percent", "50", "--note", "half");
	assert.equal(prog.ok, true, JSON.stringify(prog));
	const afterProg = showTask(task.id, { env: g.env, now: now + 1000 }).task;
	assert.equal(afterProg.lease.heartbeat_at, new Date(now + 1000).toISOString());
	assert.ok(Date.parse(afterProg.lease.expires_at) > Date.parse(before));
	const note = await worker(env, now + 2000, "note", task.id, ref, "still running");
	assert.equal(note.ok, true);
	const omitted = await worker(env, now + 2100, "note", undefined, ref, "new", "message");
	assert.equal(omitted.task.progress_note, "new message");
	const corrected = await worker(env, now + 2200, "note", task.id.slice(0, -1), ref, "next step");
	assert.equal(corrected.task.progress_note, "next step");
	assert.equal(progressTask(task.id, ref, { percent: 80 }, { env, now: now + 2000 }).reason, "invalid-token");
	const done = await worker(env, now + 3000, "done", undefined, ref, "--gate", "pass", "--summary", "ok", "--evidence", "tests");
	assert.equal(done.ok, true);
	assert.equal(done.task.state, "done");
	assert.ok(!JSON.stringify([prog, note, done]).includes(fence));
});

test("worker binding: no cross-task, identity override, stale generation or manual takeover", async t => {
	const g = ctx(t);
	const now = 20_000;
	const opts = { env: g.env, now };
	const id = createTask({ title: "first", cwd: g.cwd }, opts).task.id;
	// A dropped character can form an existing id. Never redirect that command.
	const other = createTask({ id: id.slice(0, -1), title: "second", cwd: g.cwd }, opts).task.id;
	const spawn = fakeSpawn((_name, _args, n) => ({ details: { runId: `child-${n}` } }));
	const run = () => dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { ...opts, executeTool: spawn.fn });
	const res = await run();
	const [first, second] = res.dispatched;
	const { ref, fence } = checkWorkerBrief(g, first, spawn.calls, res);
	const env = childEnv(g, first.runId);
	const beat = (caller, task, key, ...extra) => worker(caller, now, "heartbeat", task, key, ...extra);
	for (const caller of [g.env, childEnv(g, second.runId), { ...env, PI_SUBAGENT_CHILD: "0" }, { ...env, PI_SESSION_FILE: "" }]) {
		assert.equal((await beat(caller, id, ref)).reason, "invalid-token");
	}
	assert.equal((await beat(childEnv(g, second.runId), other, ref)).reason, "invalid-token");
	assert.equal((await beat(env, other, ref)).reason, "invalid-token");
	assert.equal((await beat(env, "unrelated", ref)).reason, "invalid-worker");
	assert.equal((await beat(childEnv(g, second.runId), undefined, ref)).reason, "invalid-worker");
	const missing = path.join(g.dir, "missing-state");
	assert.equal((await beat({ ...env, PI_TASKBOARD_STATE: missing }, undefined, ref)).reason, "invalid-worker");
	assert.equal(fs.existsSync(missing), false);
	for (const bad of [ref.replace(/^a1/, "a2"), "../board.db", "", fence]) {
		const denied = await beat(env, id, bad);
		assert.equal(denied.reason, "invalid-token");
		assert.ok(!JSON.stringify(denied).includes(fence));
	}
	for (const extra of [["--force"], ["--token", "wrong"], ["--session-id", "other"], ["--session-file", "/tmp/not-used"], ["--owner", "other"], ["--pid", "1"]]) {
		assert.equal((await worker(env, now, "fail", id, ref, ...extra)).reason, "invalid-worker");
	}
	assert.equal((await worker(env, now, "release", id, ref)).reason, "invalid-worker");
	assert.equal((await beat(env, undefined, ref)).ok, true);
	// Simulate two valid leases with identical generation and run. No first-row fallback.
	const db = openDb(opts);
	try {
		db.prepare("UPDATE leases SET brief_path = ?, run_id = ? WHERE task_id = ?")
			.run(path.join(path.dirname(first.brief_path), `${other}-${ref}.md`), first.runId, other);
		assert.equal((await beat(env, undefined, ref)).reason, "invalid-worker");
	} finally {
		db.close();
	}
	assert.equal((await beat(env, id, ref)).ok, true);
	assert.equal(reopenTask(id, "retry", { ...opts, force: true }).ok, true);
	const [fresh] = (await run()).dispatched;
	assert.equal(fresh.attempt, first.attempt);
	assert.notEqual(fresh.brief_path, first.brief_path);
	const next = checkWorkerBrief(g, fresh, spawn.calls);
	const current = childEnv(g, fresh.runId);
	assert.equal((await beat(current, id, ref)).reason, "invalid-token"); // even with the new run
	assert.equal((await beat(current, undefined, ref)).reason, "invalid-worker");
	assert.equal((await beat(env, id, next.ref)).reason, "invalid-token"); // even with the new public ref
	assert.equal(progressTask(id, fence, {}, opts).reason, "invalid-token");
	assert.equal((await beat(current, id, next.ref)).ok, true);
	const manual = coreClaim({ id, force: true }, opts);
	assert.equal(manual.ok, true);
	assert.equal((await beat(current, id, next.ref)).reason, "invalid-token");
	assert.equal(progressTask(id, manual.token, { percent: 30 }, opts).ok, true);
});

test("worker binding: a live run still requires matching DB fences and an unexpired doing lease", async t => {
	const g = ctx(t);
	const now = 90_000;
	const opts = { env: g.env, now };
	const id = createTask({ title: "fence", cwd: g.cwd }, opts).task.id;
	const [entry] = (await dispatchTasks({ cwd: g.cwd, transport: "subagent", ttl: "1s" }, { ...opts, executeTool: fakeSpawn().fn })).dispatched;
	const { ref, fence } = checkWorkerBrief(g, entry);
	const env = childEnv(g, entry.runId);
	const fail = at => worker(env, at, "fail", id, ref, "--error", "fixture");
	const db = new DatabaseSync(path.join(g.env.PI_TASKBOARD_STATE, "board.db"));
	try {
		db.prepare("UPDATE tasks SET last_token = ? WHERE id = ?").run("wrong", id);
		assert.equal((await fail(now)).reason, "invalid-token");
		db.prepare("UPDATE tasks SET last_token = ? WHERE id = ?").run(fence, id);
		db.prepare("UPDATE leases SET attempt = 2 WHERE task_id = ?").run(id);
		assert.equal((await fail(now)).reason, "invalid-token");
		db.prepare("UPDATE leases SET attempt = 1 WHERE task_id = ?").run(id);
	} finally {
		db.close();
	}
	assert.equal((await worker(env, now + 1000, "heartbeat", undefined, ref)).reason, "invalid-worker");
	assert.equal(showTask(id, opts).task.state, "doing", "failed lookup must not reap the expired lease");
	// The lease can expire after read-only resolution, before BEGIN IMMEDIATE.
	let tick = now + 999;
	const late = await worker(env, () => tick++, "fail", undefined, ref, "--error", "too late");
	assert.equal(late.reason, "review-required");
	// The failed write must not roll back the prior expiry transaction.
	assert.equal(reapExpired({ ...opts, now: now + 1000 }).reaped.length, 0);
	assert.equal((await fail(now + 1001)).ok, false);
	const expired = showTask(id, opts).task;
	assert.equal(expired.state, "review-required");
	const reviewed = await main(["review", id, "--event", String(expired.review.eventId), "--owner", "tester", "--evidence", "fake runner stopped"], opts);
	assert.equal(reviewed.code, 0, reviewed.stderr);
	assert.equal(reopenTask(id, "unblock", opts).ok, true);
	const [retry] = (await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { ...opts, now: now + 2000, executeTool: fakeSpawn().fn })).dispatched;
	const next = checkWorkerBrief(g, retry);
	const failed = await worker(childEnv(g, retry.runId), now + 2001, "fail", id, next.ref, "--error", "fixture");
	assert.equal(failed.task.state, "failed");
	assert.ok(!JSON.stringify(failed).includes(next.fence));
});

test("unidentified subagent remains reserved and cannot write via the brief", async t => {
	const g = ctx(t);
	const opts = { env: g.env, now: 8000 };
	const id = createTask({ title: "no run", cwd: g.cwd }, opts).task.id;
	const spawn = fakeSpawn({ content: [{ type: "text", text: "accepted" }] });
	const result = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { ...opts, executeTool: spawn.fn });
	assert.equal(result.queued[0].reason, "spawn-unknown");
	const { brief_path } = showTask(id, opts).task.dispatch;
	checkWorkerKickoff(spawn.calls[0].args.task, brief_path);
	const { ref } = checkWorkerBrief(g, { taskId: id, brief_path }, spawn.calls);
	assert.equal((await worker(childEnv(g, "missing"), opts.now, "heartbeat", id, ref)).ok, false);
	assert.equal(showTask(id, opts).task.state, "reserved");
});

test("dispatch spawn failure branches: non-retryable failed, retryable cooldown, max_attempts terminal, unknown reserved until TTL", async (t) => {
	const g = ctx(t);
	const now = 20_000;
	// non-retryable
	const bad = createTask({ title: "bad", cwd: g.cwd, locks: ["r:one"] }, { env: g.env, now }).task;
	const spawnBad = fakeSpawn({ isError: true, content: [{ type: "text", text: "unknown agent: nope" }] });
	const rBad = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawnBad.fn, host: "h" });
	assert.equal(rBad.ok, true);
	const badAfter = showTask(bad.id, { env: g.env, now }).task;
	assert.equal(badAfter.state, "failed");
	assert.match(badAfter.last_error, /unknown agent/);
	assert.equal(badAfter.lease, undefined);
	assert.equal(listResources({ env: g.env }).resources.find((r) => r.resource === "r:one")?.holders.length ?? 0, 0);
	assert.ok(showTask(bad.id, { env: g.env, now }).events.some((e) => e.event === "dispatch.spawn_failed"));

	// retryable -> todo + cooldown, no immediate re-dispatch
	const retry = createTask({ title: "retry", cwd: g.cwd, locks: ["r:two"] }, { env: g.env, now }).task;
	const spawnRetry = fakeSpawn({ isError: true, content: [{ type: "text", text: "too many concurrent runs" }] });
	const rRetry = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawnRetry.fn, host: "h" });
	assert.equal(rRetry.ok, true);
	const retryAfter = showTask(retry.id, { env: g.env, now }).task;
	assert.equal(retryAfter.state, "todo");
	assert.match(retryAfter.queue_reason, /^spawn:.*@\d+$/);
	assert.equal(retryAfter.lease, undefined);
	assert.equal(listResources({ env: g.env }).resources.find((r) => r.resource === "r:two")?.holders.length ?? 0, 0);
	// cooldown blocks next dispatch
	const spawnRetry2 = fakeSpawn();
	const rRetry2 = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now: now + 1000, executeTool: spawnRetry2.fn, host: "h" });
	assert.equal(spawnRetry2.calls.length, 0, "cooldown prevents immediate re-dispatch");
	assert.ok(rRetry2.queued.some((q) => q.taskId === retry.id && q.reason === "spawn-cooldown"));

	// max_attempts terminal on retryable
	const maxed = createTask({ title: "maxed", cwd: g.cwd, maxAttempts: 1 }, { env: g.env, now }).task;
	const spawnMax = fakeSpawn({ isError: true, content: [{ type: "text", text: "runner unavailable" }] });
	const rMax = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawnMax.fn, host: "h" });
	assert.equal(rMax.ok, true);
	const maxedAfter = showTask(maxed.id, { env: g.env, now }).task;
	assert.equal(maxedAfter.state, "failed");
	assert.match(maxedAfter.last_error, /runner unavailable/);

	// unknown/timeout: never infer writer exit from reservation expiry.
	const g2 = ctx(t);
	const unknown = createTask({ title: "unknown", cwd: g2.cwd, locks: ["r:unk"] }, { env: g2.env, now }).task;
	g2.env.PI_TASKBOARD_RESERVATION_TTL_MS = "1000";
	const spawnUnk = fakeSpawn(() => {
		throw new Error("spawn timed out");
	});
	const rUnk = await dispatchTasks({ cwd: g2.cwd, transport: "subagent" }, { env: g2.env, now, executeTool: spawnUnk.fn, host: "h" });
	assert.equal(rUnk.ok, true);
	assert.equal(spawnUnk.calls.length, 1);
	const unkShown = showTask(unknown.id, { env: g2.env, now }).task;
	assert.equal(unkShown.state, "reserved");
	assert.equal(unkShown.lease.dispatch_state, "unknown");
	assert.equal(listResources({ env: g2.env }).resources.find((r) => r.resource === "r:unk").holders.length, 1);
	// still reserved: next dispatch must not spawn again
	const spawnUnk2 = fakeSpawn();
	const rUnk2 = await dispatchTasks({ cwd: g2.cwd, transport: "subagent" }, { env: g2.env, now: now + 500, executeTool: spawnUnk2.fn, host: "h" });
	assert.equal(spawnUnk2.calls.length, 0);
	assert.equal(showTask(unknown.id, { env: g2.env, now }).task.state, "reserved");
	const reaped = reapExpired({ env: g2.env, now: now + 2000, host: "h" });
	assert.equal(reaped.ok, true);
	const afterReap = showTask(unknown.id, { env: g2.env, now: now + 2000 }).task;
	assert.equal(afterReap.state, "review-required");
	assert.equal(afterReap.review.writers[0].dispatchState, "unknown");
	assert.equal(afterReap.lease, undefined);
	assert.equal(listResources({ env: g2.env }).resources.find((r) => r.resource === "r:unk").holders.length, 1);
});

test("dispatch reap: hold reservations and dispatched writers regardless of attempt budget", async (t) => {
	const g = ctx(t);
	const now = 30_000;
	g.env.PI_TASKBOARD_RESERVATION_TTL_MS = "1000";
	const locked = createTask({ title: "res-exp", cwd: g.cwd, locks: ["res:lock"] }, { env: g.env, now }).task;
	// reserve via dry spawn that returns no recognizable payload -> unknown? Use throw timeout to stay reserved
	const spawn = fakeSpawn(() => {
		throw new Error("timed out");
	});
	await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawn.fn, host: "h" });
	assert.equal(listResources({ env: g.env, resources: [] }).resources.find((r) => r.resource === "res:lock").holders.length, 1);
	reapExpired({ env: g.env, now: now + 2000, host: "h" });
	assert.equal(showTask(locked.id, { env: g.env, now: now + 2000 }).task.state, "review-required");
	assert.equal(listResources({ env: g.env }).resources.find((r) => r.resource === "res:lock")?.holders.length ?? 0, 1);

	const g2 = ctx(t);
	const doing = createTask({ title: "doing", cwd: g2.cwd }, { env: g2.env, now }).task;
	const spawnOk = fakeSpawn({ details: { runIds: ["run-d"] } });
	await dispatchTasks({ cwd: g2.cwd, ttl: "1s", transport: "subagent" }, { env: g2.env, now, executeTool: spawnOk.fn, host: "h" });
	assert.equal(showTask(doing.id, { env: g2.env, now }).task.state, "doing");
	reapExpired({ env: g2.env, now: now + 2000, host: "h" });
	const retried = showTask(doing.id, { env: g2.env, now: now + 2000 }).task;
	assert.equal(retried.state, "review-required");
	assert.equal(retried.review.writers[0].runId, "run-d");
	assert.equal(retried.lease, undefined);

	const maxed = createTask({ title: "doing-max", cwd: g2.cwd, maxAttempts: 1 }, { env: g2.env, now }).task;
	await dispatchTasks({ cwd: g2.cwd, ttl: "1s", transport: "subagent" }, { env: g2.env, now, executeTool: spawnOk.fn, host: "h" });
	reapExpired({ env: g2.env, now: now + 2000, host: "h" });
	const failed = showTask(maxed.id, { env: g2.env, now: now + 2000 }).task;
	assert.equal(failed.state, "review-required");
	assert.equal(failed.review.reason, "expired");
});

test("dispatch concurrency: two concurrent dispatches reserve/spawn the same task only once", async (t) => {
	const g = ctx(t);
	const now = 40_000;
	const task = createTask({ title: "race", cwd: g.cwd }, { env: g.env, now }).task;
	let calls = 0;
	const executeTool = async () => {
		calls += 1;
		await new Promise((r) => setTimeout(r, 20));
		return { details: { runIds: ["run-race"] }, content: [{ type: "text", text: "ok" }] };
	};
	const [a, b] = await Promise.all([
		dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool, host: "h" }),
		dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool, host: "h" }),
	]);
	assert.equal(calls, 1);
	assert.equal((a.dispatched?.length ?? 0) + (b.dispatched?.length ?? 0), 1);
	assert.equal(showTask(task.id, { env: g.env, now }).task.state, "doing");
});

test("dispatch board backoff: provider rate-limit failure skips remaining candidates in the same pass", async (t) => {
	const g = ctx(t);
	const now = 55_000;
	const a = createTask({ title: "a", cwd: g.cwd }, { env: g.env, now }).task;
	const b = createTask({ title: "b", cwd: g.cwd }, { env: g.env, now }).task;
	const spawn = fakeSpawn({ isError: true, content: [{ type: "text", text: "too many concurrent runs" }] });
	const res = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawn.fn, host: "h" });
	assert.equal(res.ok, true);
	assert.equal(spawn.calls.length, 1, "only first candidate hits rate-limited provider");
	assert.equal(res.failed.length, 1);
	assert.ok(res.queued.some((q) => q.reason === "board-backoff"));
	const other = [a, b].find((x) => x.id !== res.failed[0].taskId);
	assert.equal(showTask(other.id, { env: g.env, now }).task.state, "todo");
	assert.match(showTask(other.id, { env: g.env, now }).task.queue_reason, /^spawn:board-backoff@\d+$/);
});

test("auto_dispatch is off by default; config on makes extension create auto-dispatch via ctx.executeTool", async (t) => {
	const g = ctx(t);
	const now = 50_000;
	const created = createTask({ title: "manual", cwd: g.cwd, draft: true }, { env: g.env, now }).task;
	const cfgDefault = setBoardConfig(created.board, {}, { env: g.env, now });
	assert.equal(cfgDefault.config.auto_dispatch, 0);
	const off = await dispatchTasks({ cwd: g.cwd, dryRun: true, transport: "subagent" }, { env: g.env, now, executeTool: fakeSpawn().fn });
	assert.equal(off.ok, true);

	// extension path with process.env pointed at the temp board
	for (const key of ["PI_SUBAGENT_CHILD", "PI_SUBAGENT_DEPTH", "PI_FABRIC_DEPTH", "PI_FABRIC_AGENT_NAME", "PI_SUBAGENT_PARENT_SESSION", "PI_ASYNC_NATIVE_RUNNER"]) delete g.env[key];
	const restore = setProcessEnv(g.env);
	t.after(() => restore());
	const tools = [];
	const pi = { registerTool: (def) => tools.push(def), registerCommand: () => {}, on: () => {} };
	taskboardExtension(pi);
	const def = tools[0];
	const cfg = await def.execute("id", { action: "config", board: created.board, autoDispatch: true }, null, null, {
		cwd: g.cwd,
		sessionId: "sess-auto",
		executeTool: async () => {
			throw new Error("should not dispatch from config");
		},
	});
	assert.equal(cfg.details.ok, true);
	assert.equal(cfg.details.config.auto_dispatch, 1);

	const spawn = fakeSpawn({ details: { runIds: ["run-auto"] }, content: [{ type: "text", text: "ok" }] });
	const out = await def.execute(
		"id",
		{ action: "create", title: "auto", cwd: g.cwd, acceptance: "x", dispatchProvider: "subagent" },
		null,
		null,
		{ cwd: g.cwd, sessionId: "sess-auto", executeTool: spawn.fn },
	);
	assert.equal(out.isError, undefined);
	assert.equal(spawn.calls.length, 1);
	assert.equal(spawn.calls[0].name, "subagent");
	assert.equal(spawn.calls[0].args.async, true);
	const taskId = out.details.task.id;
	assert.equal(spawn.calls[0].args.label, taskId);
	const shown = showTask(taskId, { env: g.env, now: Date.now() }).task;
	assert.equal(shown.state, "doing");
	assert.equal(shown.dispatch.run_id, "run-auto");
});

test("CLI dispatch: subagent rejected; peer uses peer-agent binary and rolls back on retryable failure", async (t) => {
	const g = ctx(t);
	const fake = path.join(g.dir, "fake-peer-agent.mjs");
	const cfgFile = path.join(g.dir, "peer-cfg.json");
	const logFile = path.join(g.dir, "peer-calls.jsonl");
	const script = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgFile)}, "utf8"));
if (cfg.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, cfg.sleepMs);
process.stdout.write(JSON.stringify(cfg.out) + "\\n");
process.exit(cfg.exit ?? (cfg.out.ok ? 0 : 3));
`;
	fs.writeFileSync(fake, script, { mode: 0o755 });
	g.env.PI_TASKBOARD_PEER_AGENT_BIN = fake;
	const setCfg = (obj) => fs.writeFileSync(cfgFile, JSON.stringify(obj));

	const created = cli(g.env, ["create", "peer task", "--cwd", g.cwd, "--json"]);
	assert.equal(created.code, 0, created.stderr);

	const rejected = cli(g.env, ["dispatch", "--cwd", g.cwd, "--transport", "subagent", "--json"]);
	assert.notEqual(rejected.code, 0);
	assert.match(rejected.json.reason, /transport-unavailable/);
	const rejectedHuman = cli(g.env, ["dispatch", "--cwd", g.cwd, "--transport", "subagent"]);
	assert.notEqual(rejectedHuman.code, 0);
	assert.match(rejectedHuman.stderr, /subagent/);

	setCfg({ out: { ok: true, sessionId: "peer-1" }, exit: 0 });
	const ok = cli(g.env, ["dispatch", "--cwd", g.cwd, "--transport", "peer", "--json"]);
	assert.equal(ok.code, 0, ok.stderr);
	assert.equal(ok.json.ok, true);
	assert.equal(ok.json.dispatched.length, 1);
	assert.equal(ok.json.dispatched[0].runId, "peer-1");
	const shown = cli(g.env, ["show", created.json.task.id, "--json"]);
	assert.equal(shown.json.task.state, "doing");
	assert.equal(shown.json.task.dispatch.transport, "peer");
	assert.equal(shown.json.task.dispatch.run_id, "peer-1");
	assert.equal(shown.json.task.lease.token, undefined);
	const callArgs = fs.readFileSync(logFile, "utf8").trim().split("\n").pop();
	const args = JSON.parse(callArgs);
	assert.equal(args[args.indexOf("--kickoff-file") + 1], ok.json.dispatched[0].brief_path);
	assert.ok(!args.includes("--kickoff"));
	const { ref, fence } = checkWorkerBrief(g, ok.json.dispatched[0], callArgs, shown, ok);
	const block = ["block", created.json.task.id, "--worker", ref, "--needs", "review", "--json"];
	assert.equal(cli({ ...g.env, PI_SESSION_ID: "other" }, block).code, 3);
	const result = cli({ ...g.env, PI_SESSION_ID: "peer-1" }, block);
	assert.equal(result.json.task.state, "blocked");
	assert.ok(!JSON.stringify(result).includes(fence));

	const g2 = ctx(t);
	g2.env.PI_TASKBOARD_PEER_AGENT_BIN = fake;
	// re-point fake config/log to shared file; second board uses same fake
	const created2 = cli(g2.env, ["create", "peer fail", "--cwd", g2.cwd, "--json"]);
	assert.equal(created2.code, 0, created2.stderr);
	setCfg({ out: { ok: false, reason: "hub_unreachable", message: "hub down", retryable: true }, exit: 4 });
	const rollback = cli(g2.env, ["dispatch", "--cwd", g2.cwd, "--transport", "peer", "--json"]);
	assert.equal(rollback.code, 0, rollback.stderr);
	assert.equal(rollback.json.failed.length, 1);
	const after = cli(g2.env, ["show", created2.json.task.id, "--json"]);
	assert.equal(after.json.task.state, "todo");
	assert.match(after.json.task.queue_reason, /^spawn:.*@\d+$/);
	assert.equal(after.json.task.lease, undefined);
});

test("read models: show dispatch fields, list --dispatchable queue_reason/constraint_check, brief queued summary", async (t) => {
	const g = ctx(t);
	const now = 60_000;
	const task = createTask({ title: "reading", cwd: g.cwd }, { env: g.env, now }).task;
	const spawn = fakeSpawn({
		isError: true,
		content: [{ type: "text", text: "too many concurrent runs" }],
	});
	await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawn.fn, host: "h" });
	const shown = showTask(task.id, { env: g.env, now }).task;
	assert.equal(shown.state, "todo");
	assert.match(shown.queue_reason, /^spawn:/);
	const listText = cli(g.env, ["list", "--cwd", g.cwd, "--dispatchable", "--json"]);
	assert.equal(listText.code, 0);
	// cooling down task is not dispatchable now, but queue_reason persists on the task view
	const all = listTasks({ cwd: g.cwd }, { env: g.env, now });
	assert.equal(all.tasks[0].queue_reason, shown.queue_reason);
	const br = brief({ env: g.env, now, cwd: g.cwd });
	assert.equal(br.ok, true);
	assert.ok(br.queued.some((q) => q.id === task.id && q.reason === shown.queue_reason));
	const brCli = cli(g.env, ["brief", "--cwd", g.cwd, "--json"]);
	assert.equal(brCli.code, 0);
	assert.ok(brCli.json.queued.some((q) => q.id === task.id));
});


test("headless transport: local Pi worker gets no raw fence, uses bound bash, reaped by pid", async (t) => {
	const g = ctx(t);
	const now = 70_000;
	g.env.PI_TASKBOARD_STATE = path.join(g.dir, "state with spaces");
	g.env.PI_SESSION_ID = "parent-session-must-not-leak";
	g.env.PI_TASKBOARD_TOKEN = "legacy";
	const fake = writeFakePi(g, 0);
	const task = createTask({ title: "headless work", cwd: g.cwd, locks: ["hl:lock"], acceptance: "ok" }, { env: g.env, now }).task;
	const res = await dispatchTasks({ cwd: g.cwd, transport: "headless" }, { env: g.env, now, host: "h" });
	assert.equal(res.ok, true, JSON.stringify(res));
	assert.equal(res.transport, "headless");
	assert.equal(res.dispatched.length, 1);
	const entry = res.dispatched[0];
	assert.match(entry.runId, /^tb-/);
	assert.ok(entry.log_path && fs.existsSync(entry.log_path), "log path recorded and file exists");
	assert.ok(entry.pid > 0);

	await waitForFile(fake.out);
	const rec = JSON.parse(fs.readFileSync(fake.out, "utf8"));
	const shown = showTask(task.id, { env: g.env, now }).task;
	assert.equal(shown.state, "doing");
	assert.equal(shown.dispatch.transport, "headless");
	assert.equal(shown.dispatch.dispatch_state, "spawned");
	assert.equal(shown.dispatch.run_id, entry.runId);
	assert.equal(shown.dispatch.log_path, entry.log_path);
	assert.equal(shown.lease.pid, rec.pid, "lease pid points at worker process, not dispatcher");
	assert.ok(shown.lease.proc_start, "worker proc_start captured for pid reuse safety");
	assert.equal(shown.lease.session_id, entry.runId);
	assert.equal(shown.lease.token, undefined);
	assert.equal(rec.pid, entry.pid);
	assert.equal(rec.cwd, fs.realpathSync(g.cwd));
	assert.equal(rec.env.PI_TASKBOARD_TASK_ID, task.id);
	assert.equal(rec.env.PI_TASKBOARD_ATTEMPT, "1");
	assert.equal(rec.env.PI_TASKBOARD_RUN_ID, entry.runId);
	assert.equal(rec.env.PI_TASKBOARD_WORKER, "1");
	assert.equal(rec.env.PI_SESSION_ID, null, "parent PI_SESSION_ID must not leak to worker");
	const briefPath = shown.dispatch.brief_path;
	assert.ok(rec.argv.includes("-p"));
	assert.ok(rec.argv.includes("--session-id"));
	assert.equal(rec.argv[rec.argv.indexOf("--session-id") + 1], entry.runId);
	assert.ok(!rec.argv.some(arg => arg.startsWith("@")), "Pi expands @file into the prompt");
	assert.ok(!rec.argv.some(arg => arg.includes(task.title)));
	checkWorkerKickoff(rec.argv.at(-1), briefPath);
	const { ref, fence } = checkWorkerBrief(g, entry, rec, shown, res);
	assert.equal(rec.env.PI_TASKBOARD_TOKEN, null);
	const env = { ...g.env, ...rec.env, PI_SESSION_ID: entry.runId };
	for (const field of ["PI_SESSION_ID", "PI_TASKBOARD_RUN_ID", "PI_TASKBOARD_TASK_ID", "PI_TASKBOARD_ATTEMPT", "PI_TASKBOARD_WORKER"]) {
		assert.equal((await worker({ ...env, [field]: "wrong" }, now, "heartbeat", task.id, ref)).ok, false);
	}
	for (const supplied of [task.id, undefined, task.id.slice(0, -1)]) {
		const beat = await worker(env, now + 1000, "heartbeat", supplied, ref);
		assert.equal(beat.ok, true);
		assert.equal(beat.id, task.id);
		assert.ok(!JSON.stringify(beat).includes(fence));
	}
	assert.equal(showTask(task.id, { env, now }).task.lease.heartbeat_at, new Date(now + 1000).toISOString());

	// PID exit fences the worker, but does not prove that all its children exited.
	await new Promise((r) => setTimeout(r, 150));
	const reaped = reapExpired({ env: g.env, now: now + 10_000, host: "h" });
	assert.equal(reaped.ok, true);
	const hit = reaped.reaped.find((r) => r.task_id === task.id);
	assert.ok(hit, "dead headless worker lease reaped by pid-gone");
	assert.equal(hit.reason, "pid-gone");
	const after = showTask(task.id, { env: g.env, now: now + 10_000 }).task;
	assert.equal(after.state, "review-required");
	assert.equal(after.lease, undefined);
	assert.equal(listResources({ env: g.env }).resources.find((r) => r.resource === "hl:lock")?.holders.length ?? 0, 1);
	assert.equal((await worker(env, now + 10_000, "heartbeat", task.id, ref)).reason, "review-required");
	assert.equal(progressTask(task.id, fence, { percent: 10 }, { env: g.env, now: now + 10_000 }).reason, "review-required");
});

test("auto transport prefers headless without executeTool; explicit headless rejects missing pi before reservation", async (t) => {
	const g = ctx(t);
	const now = 80_000;
	writeFakePi(g, 0);
	const task = createTask({ title: "auto-headless", cwd: g.cwd }, { env: g.env, now }).task;
	const res = await dispatchTasks({ cwd: g.cwd }, { env: g.env, now, host: "h" });
	assert.equal(res.ok, true, JSON.stringify(res));
	assert.equal(res.transport, "headless");
	assert.equal(res.dispatched.length, 1);
	assert.equal(showTask(task.id, { env: g.env, now }).task.state, "doing");

	const g2 = ctx(t);
	g2.env.PI_TASKBOARD_PI_BIN = path.join(g2.dir, "no-such-pi");
	const pending = createTask({ title: "missing", cwd: g2.cwd }, { env: g2.env, now }).task;
	const missing = await dispatchTasks({ cwd: g2.cwd, transport: "headless" }, { env: g2.env, now, host: "h" });
	assert.equal(missing.ok, false);
	assert.equal(missing.reason, "transport-unavailable");
	const shown = showTask(pending.id, { env: g2.env, now }).task;
	assert.equal(shown.state, "todo");
	assert.equal(shown.attempt, 0);
	assert.equal(shown.lease, undefined);
});

test("extension auto_dispatch works with headless transport even without ctx.executeTool", async (t) => {
	const g = ctx(t);
	const now = 90_000;
	writeFakePi(g, 0);
	delete g.env.PI_SUBAGENT_CHILD;
	delete g.env.PI_SUBAGENT_DEPTH;
	delete g.env.PI_FABRIC_DEPTH;
	delete g.env.PI_FABRIC_AGENT_NAME;
	delete g.env.PI_SUBAGENT_PARENT_SESSION;
	delete g.env.PI_ASYNC_NATIVE_RUNNER;
	const restore = setProcessEnv(g.env);
	t.after(() => restore());
	const tools = [];
	const pi = { registerTool: (def) => tools.push(def), registerCommand: () => {}, on: () => {} };
	taskboardExtension(pi);
	const def = tools[0];
	const draft = createTask({ title: "seed", cwd: g.cwd, draft: true }, { env: g.env, now }).task;
	const cfg = await def.execute("id", { action: "config", board: draft.board, autoDispatch: true }, null, null, { cwd: g.cwd, sessionId: "sess-hl" });
	assert.equal(cfg.details.ok, true);
	const out = await def.execute(
		"id",
		{ action: "create", title: "auto headless", cwd: g.cwd, acceptance: "x" },
		null,
		null,
		{ cwd: g.cwd, sessionId: "sess-hl" },
	);
	assert.equal(out.isError, undefined, JSON.stringify(out));
	assert.equal(out.details.autoDispatch.ok, true, JSON.stringify(out.details.autoDispatch));
	assert.equal(out.details.autoDispatch.transport, "headless");
	assert.equal(out.details.autoDispatch.dispatched.length, 1);
	const fresh = showTask(out.details.task.id, { env: g.env, now: Date.now() }).task;
	assert.equal(fresh.state, "doing");
	assert.equal(fresh.dispatch.transport, "headless");
});

test("CLI auto_dispatch: serial dep chain continues after headless-worker CLI done/fail (tool parity)", (t) => {
	const g = ctx(t);
	const now = 95_000;
	writeFakePi(g, 0);
	const a = createTask({ title: "serial A", cwd: g.cwd, acceptance: "x" }, { env: g.env, now }).task;
	const b = createTask({ title: "serial B", cwd: g.cwd, deps: [a.id], acceptance: "x" }, { env: g.env, now: now + 1 }).task;
	const c = createTask({ title: "serial C", cwd: g.cwd, deps: [b.id], acceptance: "x" }, { env: g.env, now: now + 2 }).task;
	setBoardConfig(a.board, { maxParallel: 1, autoDispatch: true }, { env: g.env, now });

	const claimed = cli(g.env, ["claim", a.id, "--json"]);
	assert.equal(claimed.code, 0, claimed.stderr);
	const done = cli(g.env, ["done", a.id, "--token", claimed.json.token, "--gate", "pass", "--summary", "A ok", "--evidence", "test", "--json"]);
	assert.equal(done.code, 0, done.stderr);
	assert.equal(done.json.task.state, "done");
	assert.equal(done.json.autoDispatch?.ok, true, JSON.stringify(done.json.autoDispatch));
	assert.equal(done.json.autoDispatch.dispatched.length, 1, "serial next task must be dispatched automatically");
	assert.equal(done.json.autoDispatch.dispatched[0].taskId, b.id);
	const bNow = showTask(b.id, { env: g.env, now: now + 3 }).task;
	assert.equal(bNow.state, "doing");
	assert.equal(bNow.dispatch.transport, "headless");
	assert.equal(showTask(c.id, { env: g.env, now: now + 3 }).task.state, "todo", "second hop still waits for B");

	// 默认 auto_dispatch=0 的板：CLI done 不得自动派发下一个任务。
	const g2 = ctx(t);
	writeFakePi(g2, 0);
	const x = createTask({ title: "off A", cwd: g2.cwd, acceptance: "x" }, { env: g2.env, now }).task;
	const y = createTask({ title: "off B", cwd: g2.cwd, deps: [x.id], acceptance: "x" }, { env: g2.env, now: now + 1 }).task;
	const claimed2 = cli(g2.env, ["claim", x.id, "--json"]);
	assert.equal(claimed2.code, 0, claimed2.stderr);
	const done2 = cli(g2.env, ["done", x.id, "--token", claimed2.json.token, "--gate", "pass", "--summary", "off ok", "--evidence", "test", "--json"]);
	assert.equal(done2.code, 0, done2.stderr);
	assert.equal(done2.json.autoDispatch, undefined, "auto_dispatch off must not dispatch");
	assert.equal(showTask(y.id, { env: g2.env, now: now + 3 }).task.state, "todo");
});

test("schema v7 -> v11 migration is idempotent and old tasks/leases stay readable", (t) => {
	const g = ctx(t);
	const stateDir = g.env.PI_TASKBOARD_STATE;
	fs.mkdirSync(stateDir, { recursive: true });
	const dbFile = path.join(stateDir, "board.db");
	const db = new DatabaseSync(dbFile);
	db.exec(`
		CREATE TABLE tasks (
			id TEXT PRIMARY KEY, board TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL, spec TEXT NOT NULL DEFAULT '',
			spec_path TEXT, acceptance TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'worker', state TEXT NOT NULL,
			priority INTEGER NOT NULL DEFAULT 0, level TEXT NOT NULL DEFAULT 'p2', due_at TEXT, expires_at TEXT,
			progress INTEGER NOT NULL DEFAULT 0, progress_note TEXT, checkpoints_json TEXT NOT NULL DEFAULT '[]', archived_at TEXT,
			seq INTEGER NOT NULL, max_attempts INTEGER NOT NULL DEFAULT 3, attempt INTEGER NOT NULL DEFAULT 0, last_token TEXT,
			version INTEGER NOT NULL DEFAULT 0, idem_key TEXT UNIQUE, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
			finished_at TEXT, result_summary TEXT, result_json TEXT, last_error TEXT, needs TEXT, queue_reason TEXT,
			locks_json TEXT NOT NULL DEFAULT '[]', constraints_json TEXT NOT NULL DEFAULT '[]'
		);
		CREATE TABLE leases (
			task_id TEXT PRIMARY KEY, attempt INTEGER NOT NULL, token TEXT NOT NULL UNIQUE, owner TEXT, session_id TEXT,
			pid INTEGER, proc_start TEXT, host TEXT, claimed_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, expires_at TEXT NOT NULL, ttl_sec INTEGER NOT NULL
		);
		CREATE TABLE board_config (board TEXT PRIMARY KEY, max_parallel INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, pointer_file TEXT);
	`);
	const ts = "2026-12-01T00:00:00.000Z";
	db.prepare(
		"INSERT INTO tasks(id, board, cwd, title, state, seq, created_at, updated_at) VALUES ('t-old','b',?,'old','todo',1,?,?)",
	).run(g.cwd, ts, ts);
	db.prepare(
		"INSERT INTO tasks(id, board, cwd, title, state, seq, attempt, created_at, updated_at) VALUES ('t-doing','b',?,'old doing','doing',2,1,?,?)",
	).run(g.cwd, ts, ts);
	db.prepare(
		"INSERT INTO leases(task_id, attempt, token, owner, claimed_at, heartbeat_at, expires_at, ttl_sec) VALUES ('t-doing',1,'tok-old','old-owner',?,?,?,1800)",
	).run(ts, ts, ts);
	db.prepare("INSERT INTO board_config(board, max_parallel, enabled) VALUES ('b', 2, 1)").run();
	db.exec("PRAGMA user_version = 7");
	db.close();

	const rejected = listTasks({ board: "b" }, { env: g.env, now: 1 });
	assert.equal(rejected.reason, "unsupported-schema");
	assert.equal(rejected.schemaVersion, 7);
	const legacy = new DatabaseSync(dbFile, { readOnly: true });
	assert.equal(legacy.prepare("PRAGMA user_version").get().user_version, 7);
	legacy.close();
	openDb({ env: g.env }).close(); // Only the write opener performs migration.
	const listed = listTasks({ board: "b" }, { env: g.env, now: 1 });
	assert.equal(listed.ok, true);
	assert.equal(listed.tasks.length, 2);
	const shown = showTask("t-doing", { env: g.env, now: 1 }).task;
	assert.equal(shown.state, "doing");
	assert.equal(shown.lease.transport ?? null, null);
	assert.equal(shown.dispatch, undefined);
	const check = new DatabaseSync(dbFile);
	const leaseCols = new Set(check.prepare("PRAGMA table_info(leases)").all().map((c) => c.name));
	for (const col of ["transport", "run_id", "agent", "brief_path", "dispatch_state", "spawn_error", "log_path"]) {
		assert.ok(leaseCols.has(col), `leases.${col} added`);
	}
	const cfgCols = new Set(check.prepare("PRAGMA table_info(board_config)").all().map((c) => c.name));
	assert.ok(cfgCols.has("auto_dispatch"));
	assert.equal(check.prepare("SELECT auto_dispatch FROM board_config WHERE board = 'b'").get().auto_dispatch, 0);
	assert.equal(check.prepare("PRAGMA user_version").get().user_version, 11);
	check.close();
	// idempotent reopen
	openDb({ env: g.env }).close();
	assert.equal(listTasks({ board: "b" }, { env: g.env, now: 2 }).ok, true);
	const check2 = new DatabaseSync(dbFile);
	assert.equal(check2.prepare("PRAGMA user_version").get().user_version, 11);
	check2.close();
});

test("dispatch error envelope: code/retryable/retryAfterMs win over text heuristics and drive cooldown", async (t) => {
	const g = ctx(t);
	const now = 200_000;
	const task = createTask({ title: "env-retry", cwd: g.cwd }, { env: g.env, now }).task;
	// pi-hub-client 错误形态：嵌套 {error:{code,message,retryable,retryAfterMs}}
	const spawn = fakeSpawn({
		isError: true,
		structuredContent: { error: { code: "rate_limited", message: "slow down", retryable: true, retryAfterMs: 5000 } },
	});
	const res = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawn.fn, host: "h" });
	assert.equal(res.ok, true);
	assert.equal(res.failed.length, 1);
	const entry = res.failed[0];
	assert.equal(entry.reason, "runner-unavailable");
	assert.equal(entry.retryable, true);
	assert.equal(entry.state, "todo");
	assert.equal(entry.boardBackoffUntil, now + 5000);
	const shown = showTask(task.id, { env: g.env, now }).task;
	assert.equal(shown.state, "todo");
	assert.equal(shown.queue_reason, `spawn:runner-unavailable@${now + 5000}`);
	const event = showTask(task.id, { env: g.env, now }).events.find((e) => e.event === "dispatch.spawn_failed");
	assert.equal(event.detail.cooldownMs, 5000);
	assert.equal(event.detail.boardBackoffUntil, now + 5000);
});

test("dispatch error envelope: explicit retryable:false overrides retryable-looking message", async (t) => {
	const g = ctx(t);
	const now = 210_000;
	const task = createTask({ title: "env-terminal", cwd: g.cwd }, { env: g.env, now }).task;
	// 扁平通用信封（pi-hub-client #hubErrorOf 也认扁平 {code,message}）
	const spawn = fakeSpawn({
		isError: true,
		structuredContent: { code: "busy", message: "too many concurrent runs", retryable: false },
	});
	const res = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawn.fn, host: "h" });
	assert.equal(res.ok, true);
	assert.equal(res.failed.length, 1);
	assert.equal(res.failed[0].retryable, false);
	assert.equal(res.failed[0].state, "failed");
	assert.equal(showTask(task.id, { env: g.env, now }).task.state, "failed");
});

test("dispatch classifies generic errors without a service-specific lookup table", async (t) => {
	const cases = [
		["unavailable", "runner-unavailable"],
		["capacity", "concurrency"],
		["prompt_rejected", "spawn-retryable"],
	];
	for (const [word, expectedReason] of cases) {
		const g = ctx(t);
		const now = 220_000;
		const task = createTask({ title: `envelope-${word}`, cwd: g.cwd }, { env: g.env, now }).task;
		const spawn = fakeSpawn({ isError: true, code: word, retryable: true, content: [{ type: "text", text: "failure" }] });
		const res = await dispatchTasks({ cwd: g.cwd, transport: "subagent" }, { env: g.env, now, executeTool: spawn.fn, host: "h" });
		assert.equal(res.ok, true, word);
		assert.equal(res.failed.length, 1, word);
		assert.equal(res.failed[0].retryable, true, `${word} stays retryable`);
		assert.equal(res.failed[0].reason, expectedReason, word);
		assert.equal(res.failed[0].state, "todo", word);
		assert.equal(showTask(task.id, { env: g.env, now }).task.state, "todo", word);
	}
});

test("dispatch peer outcome consumes generic error envelope (nested error + retryAfterMs)", async (t) => {
	const g = ctx(t);
	const now = 230_000;
	const task = createTask({ title: "peer-envelope", cwd: g.cwd }, { env: g.env, now }).task;
	const peerRun = () => ({
		status: 3,
		stdout: JSON.stringify({
			ok: false,
			error: { code: "unavailable", message: "unavailable", retryable: true, retryAfterMs: 3000 },
		}),
		stderr: "",
	});
	const res = await dispatchTasks(
		{ cwd: g.cwd, transport: "peer" },
		{ env: g.env, now, host: "h", peerRun },
	);
	assert.equal(res.ok, true);
	assert.equal(res.failed.length, 1);
	assert.equal(res.failed[0].reason, "runner-unavailable");
	assert.equal(res.failed[0].retryable, true);
	assert.equal(res.failed[0].state, "todo");
	const shown = showTask(task.id, { env: g.env, now }).task;
	assert.equal(shown.state, "todo");
	assert.equal(shown.queue_reason, `spawn:runner-unavailable@${now + 3000}`);
});
