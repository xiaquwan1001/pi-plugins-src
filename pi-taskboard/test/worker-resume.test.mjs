import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pidAlive, procStart } from "pi-plugin-kit";
import { createTask, dispatchTasks, heartbeatTask, hostName, listResources, openDb, progressTask, reapExpired, resumeTask, showTask } from "../src/core.mjs";
import { main } from "../src/cli.mjs";
import { runWrite } from "../src/core/tx.mjs";
import { freezeWriters } from "../src/core/review.mjs";
import { tempBoard, waitForFile, writeFakePi } from "./helpers.mjs";

const start = 100_000;

async function waitDead(pid, proc, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!pidAlive(pid, proc)) return;
		await new Promise(r => setTimeout(r, 20));
	}
	throw new Error(`pid ${pid} did not exit`);
}

function sessionFileFor(g, sessionId, cwd = g.cwd) {
	const file = path.join(g.dir, `${sessionId}.jsonl`);
	fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd })}\n`);
	return file;
}

function hostFor(g, sessionId, sessionFile, extra = {}) {
	return { sessionId, sessionFile, cwd: g.cwd, pid: process.pid, procStart: procStart(), ...extra };
}

async function frozenFixture(t) {
	const g = tempBoard();
	t.after(g.cleanup);
	const fake = writeFakePi(g, 0);
	const created = createTask({ cwd: g.cwd, title: "resume me", spec: "scope", acceptance: "gate",
		locks: ["exclusive"], notifySession: "scheduler" }, { env: g.env, now: start }).task;
	const [entry] = (await dispatchTasks({ cwd: g.cwd, transport: "headless", sessionId: "scheduler", ttl: "1m" }, { env: g.env, now: start })).dispatched;
	await waitForFile(fake.out);
	const rec = JSON.parse(fs.readFileSync(fake.out, "utf8"));
	await waitDead(rec.pid, procStart(rec.pid));
	const db = openDb({ env: g.env });
	t.after(() => db.close());
	const lease = db.prepare("SELECT * FROM leases WHERE task_id=?").get(created.id);
	assert.ok(progressTask(created.id, lease.token, { percent: 42, note: "halfway",
		checkpoints: [{ id: "c1", title: "read", status: "done" }] }, { env: g.env, now: start + 1000 }).ok);
	const reaped = reapExpired({ env: g.env, now: start + 10_000 });
	const hit = reaped.reaped.find(r => r.task_id === created.id);
	assert.equal(hit.reason, "pid-gone");
	const frozen = showTask(created.id, { env: g.env, now: start + 10_000 }).task;
	assert.equal(frozen.state, "review-required");
	const sessionFile = sessionFileFor(g, entry.runId);
	return { g, id: created.id, entry, oldLease: lease, oldToken: lease.token, eventId: frozen.review.eventId,
		sessionFile, db, sessionId: entry.runId };
}

test("explicit resume binds a new process generation, preserves work/locks, rotates token and ref", async t => {
	const { g, id, entry, oldToken, eventId, sessionFile, db, sessionId } = await frozenFixture(t);
	const host = hostFor(g, sessionId, sessionFile);
	const resumed = resumeTask(id, { eventId, host }, { env: g.env, now: start + 10_000 });
	assert.equal(resumed.ok, true, JSON.stringify(resumed));
	assert.notEqual(resumed.token, oldToken);
	assert.match(resumed.workerRef, /^a1-[0-9a-f]{24}$/);
	assert.notEqual(resumed.workerRef, /--worker (\S+)/.exec(fs.readFileSync(entry.brief_path, "utf8"))[1]);
	const shown = showTask(id, { env: g.env, now: start + 10_000 }).task;
	assert.equal(shown.state, "doing");
	assert.equal(shown.attempt, 1);
	assert.equal(shown.progress, 42);
	assert.equal(shown.checkpoints[0].status, "done");
	assert.equal(shown.notify_session, "scheduler");
	assert.equal(shown.dispatch.dispatch_state, "resumed");
	assert.equal(shown.dispatch.run_id, sessionId);
	assert.equal(shown.lease.pid, process.pid);
	assert.equal(shown.lease.proc_start, procStart());
	assert.equal(shown.lease.host, host.host ?? shown.lease.host);
	const locks = listResources({ env: g.env }).resources;
	const holder = locks.find(r => r.resource === "exclusive").holders[0];
	assert.equal(holder.task_id, id);
	assert.equal(holder.amount, 1);
	assert.equal(db.prepare("SELECT token FROM resource_locks WHERE task_id=?").get(id).token, resumed.token);
	const body = fs.readFileSync(resumed.briefFile, "utf8");
	assert.equal(fs.statSync(resumed.briefFile).mode & 0o777, 0o600);
	assert.ok(body.includes(`--worker ${resumed.workerRef}`));
	assert.ok(body.includes(`事件 ${eventId}`));
	assert.ok(body.includes("进度 42%"));
	assert.ok(!body.includes(resumed.token) && !body.includes("--token"));
	const event = db.prepare("SELECT * FROM events WHERE task_id=? ORDER BY id DESC LIMIT 1").get(id);
	assert.equal(event.event, "dispatch.resumed");
	assert.ok(!event.detail.includes(resumed.token));
	assert.ok(!JSON.stringify(shown).includes(resumed.token));
	assert.ok(heartbeatTask(id, resumed.token, { env: g.env, now: start + 11_000 }).ok);
	assert.equal(heartbeatTask(id, oldToken, { env: g.env, now: start + 11_000 }).reason, "invalid-token");
	const second = resumeTask(id, { eventId, host }, { env: g.env, now: start + 11_000 });
	assert.equal(second.ok, false);
	assert.equal(second.reason, "not-frozen");
});

test("resumed binding accepts --worker only from the exact session file and host ancestry", async t => {
	const { g, id, entry, eventId, sessionFile, sessionId } = await frozenFixture(t);
	const oldRef = /--worker (\S+)/.exec(fs.readFileSync(entry.brief_path, "utf8"))[1];
	const host = hostFor(g, sessionId, sessionFile);
	const resumed = resumeTask(id, { eventId, host }, { env: g.env, now: start + 10_000 });
	assert.equal(resumed.ok, true, JSON.stringify(resumed));
	assert.notEqual(resumed.workerRef, oldRef);
	const env = { ...g.env, PI_SESSION_ID: sessionId, PI_SESSION_FILE: sessionFile };
	const now = start + 11_000;
	const ok = await main(["heartbeat", id, "--worker", resumed.workerRef, "--json"], { env, now });
	assert.equal(ok.code, 0, ok.stderr);
	const wrongFile = sessionFileFor(g, sessionId, g.dir);
	const wrong = await main(["heartbeat", id, "--worker", resumed.workerRef, "--json"], { env: { ...env, PI_SESSION_FILE: wrongFile }, now });
	assert.equal(JSON.parse(wrong.stdout).reason, "invalid-token");
	const old = await main(["heartbeat", id, "--worker", oldRef, "--json"], { env, now });
	assert.equal(JSON.parse(old.stdout).reason, "invalid-token");
});

test("resume refuses wrong event, session, cwd, expired lease and non-pid-gone holds", async t => {
	const { g, id, eventId, sessionFile, sessionId } = await frozenFixture(t);
	const host = hostFor(g, sessionId, sessionFile);
	assert.equal(resumeTask(id, { eventId: eventId + 1, host }, { env: g.env, now: start + 10_000 }).reason, "stale-review");
	const otherSession = sessionFileFor(g, "other-session");
	assert.equal(resumeTask(id, { eventId, host: hostFor(g, sessionId, otherSession) }, { env: g.env, now: start + 10_000 }).reason, "session-mismatch");
	assert.equal(resumeTask(id, { eventId, host: hostFor(g, sessionId, sessionFile, { cwd: g.dir }) }, { env: g.env, now: start + 10_000 }).reason, "cwd-mismatch");
	assert.equal(resumeTask(id, { eventId, host: hostFor(g, sessionId, sessionFile) }, { env: g.env, now: start + 62_000 }).reason, "resume-expired");
});

test("expired manual hold and live writer are never resumed", async t => {
	const g = tempBoard();
	t.after(g.cleanup);
	const { claimTask } = await import("../src/core.mjs");
	const manual = createTask({ cwd: g.cwd, title: "manual" }, { env: g.env, now: start }).task;
	claimTask({ id: manual.id, pid: null, ttl: "1s", sessionId: "manual-session" }, { env: g.env, now: start });
	const [hold] = reapExpired({ env: g.env, now: start + 2000 }).reaped;
	const manualFile = sessionFileFor(g, "manual-session");
	const reason = resumeTask(manual.id, { eventId: hold.eventId, host: hostFor(g, "manual-session", manualFile) }, { env: g.env, now: start + 2000 });
	assert.equal(reason.reason, "resume-reason");

	const g2 = tempBoard();
	t.after(g2.cleanup);
	const fake = writeFakePi(g2, 5000);
	const live = createTask({ cwd: g2.cwd, title: "live" }, { env: g2.env, now: start }).task;
	const [entry] = (await dispatchTasks({ cwd: g2.cwd, transport: "headless", sessionId: "scheduler", ttl: "1m" }, { env: g2.env, now: start })).dispatched;
	await waitForFile(fake.out);
	const rec = JSON.parse(fs.readFileSync(fake.out, "utf8"));
	t.after(() => { try { process.kill(rec.pid, "SIGTERM"); } catch { /* already exited */ } });
	const db = openDb({ env: g2.env });
	t.after(() => db.close());
	const lease = db.prepare("SELECT * FROM leases WHERE task_id=?").get(live.id);
	const task = db.prepare("SELECT * FROM tasks WHERE id=?").get(live.id);
	const frozen = runWrite(db, g2.env, start + 1000, (_, now) => freezeWriters(db, task, [lease], { now, actor: "test", reason: "pid-gone" }));
	const liveFile = sessionFileFor(g2, entry.runId);
	const refused = resumeTask(live.id, { eventId: frozen.eventId, host: hostFor(g2, entry.runId, liveFile) }, { env: g2.env, now: start + 1000 });
	assert.equal(refused.reason, "writer-live");
});

test("implicit renewal requires the bound host process for dispatched headless leases", async t => {
	const g = tempBoard();
	t.after(g.cleanup);
	const fake = writeFakePi(g, 0);
	const task = createTask({ cwd: g.cwd, title: "touch" }, { env: g.env, now: start }).task;
	const [entry] = (await dispatchTasks({ cwd: g.cwd, transport: "headless", sessionId: "scheduler", ttl: "1m" }, { env: g.env, now: start })).dispatched;
	await waitForFile(fake.out);
	const db = openDb({ env: g.env });
	t.after(() => db.close());
	const lease = db.prepare("SELECT * FROM leases WHERE task_id=?").get(task.id);
	const board = await import("../src/core.mjs");
	assert.equal(board.touchSessionLeases(entry.runId, { env: g.env, now: start + 1000, identity: { pid: lease.pid + 1, procStart: lease.proc_start } }).renewed, 0);
	assert.equal(board.touchSessionLeases(entry.runId, { env: g.env, now: start + 1000, identity: { pid: lease.pid, procStart: lease.proc_start } }).renewed, 1);
});

test("CLI resume requires the live host identity and reports host-required standalone", async t => {
	const { g, id, eventId, sessionFile, sessionId } = await frozenFixture(t);
	const standalone = await main(["resume", id, "--event", String(eventId), "--json"], { env: g.env, now: start + 10_000 });
	assert.equal(standalone.code, 2);
	assert.equal(JSON.parse(standalone.stdout).reason, "host-required");
	const host = hostFor(g, sessionId, sessionFile);
	const result = await main(["resume", id, "--event", String(eventId), "--json"], { env: g.env, now: start + 10_000, hostIdentity: host });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(JSON.parse(result.stdout).task.state, "doing");
});
