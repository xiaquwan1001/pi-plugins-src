import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { procStart } from "pi-plugin-kit";
import { createTask, dispatchTasks, heartbeatTask, openDb, progressTask, reportForTask, showTask } from "../src/core.mjs";
import { readTaskboardClaim } from "../src/contract.mjs";
import { workspaceInbox } from "../src/core/inbox.mjs";
import { workerHandoff } from "../src/core/worker-handoff.mjs";
import { main } from "../src/cli.mjs";
import { tempBoard, waitForFile, writeFakeMailbox, writeFakePi } from "./helpers.mjs";

const input = { model: { provider: "fixture", id: "same-model" }, brief: "resume from checkpoint 7" };
const start = Date.now();

async function fixture(t) {
	const g = tempBoard();
	t.after(g.cleanup);
	const { env, cwd } = g;
	const mailbox = writeFakeMailbox(g);
	const first = writeFakePi(g);
	const { task: { id } } = createTask({ cwd, title: "one", spec: "original scope", acceptance: "original gate", role: "reviewer",
		locks: ["exclusive"], notifySession: "scheduler", maxAttempts: 1 }, { env, now: start });
	const [entry] = (await dispatchTasks({ cwd, transport: "headless", sessionId: "scheduler", ttl: "1m" }, { env, now: start })).dispatched;
	await waitForFile(first.out);
	const { runId: sessionId } = entry;
	const db = openDb({ env });
	t.after(() => db.close());
	const lease = () => db.prepare("SELECT * FROM leases WHERE task_id=?").get(id);
	const bind = () => {
		// This test process plays the current Pi host. Only the replacement runs out-of-process.
		db.prepare("UPDATE leases SET pid=?, proc_start=? WHERE task_id=?").run(process.pid, procStart(), id);
		const current = lease();
		return { ...env, PI_TASKBOARD_WORKER: "1", PI_TASKBOARD_TASK_ID: id, PI_TASKBOARD_ATTEMPT: "1",
			PI_TASKBOARD_WORKER_REF: /--worker (\S+)/.exec(readFileSync(current.brief_path, "utf8"))[1],
			PI_TASKBOARD_RUN_ID: current.run_id, PI_SESSION_ID: current.session_id };
	};
	env.PI_TASKBOARD_PI_BIN = join(g.dir, "replacement.mjs");
	writeFileSync(env.PI_TASKBOARD_PI_BIN, `#!/usr/bin/env node
import fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8");
const { PI_TASKBOARD_RUN_ID: run, PI_TASKBOARD_WORKER_REF: ref, PI_TASKBOARD_TOKEN: fence, PI_SESSION_ID: parent } = process.env;
const file = ${JSON.stringify(g.dir)} + "/receipt-" + run;
fs.writeFileSync(file + ".tmp", JSON.stringify({argv:process.argv.slice(2),pid:process.pid,prompt,run,ref,parent,fence}));
fs.renameSync(file + ".tmp", file);
`, { mode: 0o700 });
	const source = { mode: "print", sessionId, cwd };
	const receipts = () => readdirSync(g.dir).filter(f => f.startsWith("receipt-") && !f.endsWith(".tmp"))
		.map(f => JSON.parse(readFileSync(join(g.dir, f), "utf8")));
	return { ...g, id, mailbox, db, lease, bind, source, receipts };
}

async function report(env, action, ref = env.PI_TASKBOARD_WORKER_REF) {
	const args = action === "done" ? ["--gate", "pass", "--summary", "verified", "--evidence", "proof"] : [];
	return JSON.parse((await main([action, env.PI_TASKBOARD_TASK_ID, "--worker", ref, ...args, "--json"], { env, now: start + 4000 })).stdout);
}

test("two transfers from one generation: one kickoff, no release or extra claim, old CLI and raw fence invalid, next handoff works", async t => {
	const { env, source, id, lease, db, bind, receipts, dir, mailbox } = await fixture(t);
	const old = bind();
	const before = lease();
	assert.ok(progressTask(id, before.token, { percent: 67, note: "progress", checkpoints: [{ id: "a", title: "first", status: "done" }] }, { env, now: start }).ok);
	const transfer = workerHandoff(source, { env: old, clock: () => start + 1000 });
	const results = await Promise.all([transfer(input), transfer(input)]);
	assert.equal(results.filter(r => r.ok).length, 1);
	assert.equal(results.find(r => !r.ok).reason, "worker-stale");
	const moved = results.find(r => r.ok);
	assert.ok(moved.delivered);
	await waitForFile(join(dir, "receipt-" + moved.sessionId));
	for (let i = 0; i < 100 && receipts().length < 2; i++) await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(receipts().length, 2);
	assert.equal(receipts().filter(r => r.prompt === "").length, 1);
	const next = receipts().find(r => r.prompt);
	assert.equal(next.run, moved.sessionId);
	assert.ok(next.prompt.endsWith(moved.briefFile));
	assert.equal(next.fence, undefined);
	assert.equal(next.parent, undefined);
	assert.deepEqual(next.argv.slice(-4), ["--provider", "fixture", "--model", "same-model"]);
	const after = lease();
	assert.equal(after.pid, next.pid);
	assert.equal(after.owner, before.owner);
	assert.equal(after.run_id, moved.sessionId);
	assert.equal(after.session_id, moved.sessionId);
	assert.equal(after.expires_at, new Date(start + 61000).toISOString());
	assert.equal(after.log_path, before.log_path);
	assert.notEqual(after.token, before.token);
	assert.equal(db.prepare("SELECT count(*) AS n FROM resource_locks WHERE task_id=? AND token=?").get(id, after.token).n, 1);
	const shown = showTask(id, { env, now: start + 2000 }).task;
	assert.equal(shown.state, "doing");
	assert.equal(shown.attempt, 1);
	assert.equal(shown.progress, 67);
	assert.equal(shown.checkpoints[0].status, "done");
	assert.equal(shown.notify_session, "scheduler");
	assert.equal(shown.report.session, next.run);
	assert.equal(readTaskboardClaim(source, { env, now: start + 2000 }), null);
	assert.equal(readTaskboardClaim({ sessionId: next.run }, { env, now: start + 2000 }).taskId, id);
	const body = readFileSync(moved.briefFile, "utf8");
	assert.equal(statSync(moved.briefFile).mode & 0o777, 0o600);
	assert.match(body, /reviewer.*original scope.*original gate.*67%.*checkpoint 7/s);
	assert.equal(body.split("--worker ").length, 2);
	assert.ok(body.includes(`--worker ${next.ref}`) && !body.includes(old.PI_TASKBOARD_WORKER_REF));
	for (const value of [before.token, after.token]) assert.ok(!JSON.stringify([next, body, shown, results, db.prepare("SELECT detail FROM events").all()]).includes(value));
	assert.equal((await report(old, "done")).reason, "invalid-token");
	assert.equal((await report(old, "heartbeat", next.ref)).reason, "invalid-token");
	assert.equal(heartbeatTask(id, before.token, { env, now: start + 3000 }).reason, "invalid-token");
	assert.equal(workerHandoff(source, { env: old }), undefined);
	assert.deepEqual(mailbox.sends(), []);
	const second = bind();
	assert.equal((await report(second, "heartbeat", old.PI_TASKBOARD_WORKER_REF)).reason, "invalid-token");
	assert.ok((await report(second, "heartbeat")).ok);
	const last = await workerHandoff({ ...source, sessionId: next.run }, { env: second, clock: () => start + 20000 })({ ...input, brief: "final checkpoint" });
	assert.ok(last.delivered);
	await waitForFile(join(dir, "receipt-" + last.sessionId));
	assert.doesNotMatch(readFileSync(last.briefFile, "utf8"), /checkpoint 7/);
	assert.ok((await report(bind(), "done")).ok);
	assert.equal(lease(), undefined);
	assert.equal(db.prepare("SELECT COUNT(*) n FROM resource_locks").get().n, 0);
	assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE event='dispatch.spawned'").get().n, 1);
	assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE event='dispatch.handoff'").get().n, 2);
	assert.equal(reportForTask(db, id, { attempt: 1 }).session, last.sessionId);
	assert.equal((await workspaceInbox({ cwd: source.cwd }, { env })).items[0].session, last.sessionId);
	assert.equal(mailbox.sends().length, 1);
	assert.ok(mailbox.sends()[0].includes("scheduler"));
	assert.ok(mailbox.sends()[0].at(-1).includes(last.sessionId));
});

test("only exact live headless writer can transfer; cancellation, missing binary and lost eligibility leave original lease intact", async t => {
	const { source, lease, bind, receipts, dir, db } = await fixture(t);
	const env = bind();
	const before = lease();
	const clock = () => start + 1;
	for (const change of [{ sessionId: "other" }, { mode: "json" }, { mode: "rpc" }, { cwd: dir }]) {
		assert.equal(workerHandoff({ ...source, ...change }, { env, clock }), undefined);
	}
	for (const change of [{ PI_SUBAGENT_CHILD: "1" }, { PI_TASKBOARD_WORKER: "0" }, { PI_TASKBOARD_RUN_ID: "other" },
		{ PI_TASKBOARD_ATTEMPT: "2" }, { PI_TASKBOARD_WORKER_REF: "other" }, { PI_TASKBOARD_TASK_ID: "other" }]) {
		assert.equal(workerHandoff(source, { env: { ...env, ...change }, clock }), undefined);
	}
	assert.equal(workerHandoff(source, { env, clock: () => Date.parse(before.expires_at) }), undefined);
	const transfer = workerHandoff(source, { env, clock });
	assert.equal((await transfer({ ...input, signal: AbortSignal.abort() })).ok, false);
	const missing = workerHandoff(source, { env: { ...env, PI_TASKBOARD_PI_BIN: join(dir, "missing") }, clock });
	assert.equal((await missing(input)).reason, "pi-missing");
	assert.deepEqual(lease(), before);
	db.prepare("UPDATE leases SET pid = pid + 1").run();
	assert.equal((await transfer(input)).reason, "worker-stale");
	assert.deepEqual(receipts(), []);
});
