import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { main } from "../src/cli.mjs";
import { readTaskboardClaim } from "../src/contract.mjs";
import * as board from "../src/core.mjs";
import { workspaceInbox, formatInbox } from "../src/core/inbox.mjs";
import { renderPointerBlock } from "../src/pointer.mjs";
import { cliAsync, deadPid, tempBoard, waitForFile, writeFakeMailbox, writeFakePi } from "./helpers.mjs";

const step = { intent: "deepen", summary: "已复现并定位到队列", evidence: ["logs/trace:42"], next: "核对并发写入后补回归测试", percent: 45 };
const checks = [{ id: "locate", title: "定位", status: "done" }, { id: "race", title: "回归", status: "unverified" }];
function fixture(t) {
	const g = tempBoard();
	t.after(g.cleanup);
	const mail = writeFakeMailbox(g);
	const opts = { env: g.env, now: 100_000 };
	const run = async (args, env = g.env) => {
		const result = await main([...args, "--json"], { ...opts, env, cwdDefault: g.cwd });
		assert.equal(result.stderr, "");
		return JSON.parse(result.stdout);
	};
	return { ...g, opts, run, mail };
}

test("one round by default: pause, inspect/ack in the original workspace, then authorize exactly the reviewed event", async t => {
	const { cwd, opts, run, mail } = fixture(t);
	const { task: { id } } = await run(["create", "fix", "--notify-session", "origin", "--lock", "repo", "--acceptance", "tests pass"]);
	const downstream = board.createTask({ cwd, title: "ship", deps: [id] }, opts).task.id;
	const claim = await run(["claim", id, "--session-id", "first"]);
	assert.equal(readTaskboardClaim({ sessionId: "first" }, opts).taskId, id);
	const result = await run(["advance", id, "--token", claim.token, "--intent", step.intent, "--summary", step.summary,
		"--next", step.next, "--evidence", step.evidence[0], "--percent", "45", "--checkpoints", JSON.stringify(checks)]);
	assert.equal(result.ok, true);
	const { task, followup: { eventId } } = result;
	assert.equal(task.state, "follow-up");
	assert.equal(task.ready, false);
	assert.equal(task.progress, 45);
	assert.equal(task.finished_at, null);
	assert.equal(task.result_json, null);
	assert.equal(task.lease, undefined);
	assert.equal(task.report.session, "first");
	assert.equal(task.followup.intent, step.intent);
	assert.equal(task.followup.eventId, eventId);
	assert.deepEqual(task.checkpoints, checks);
	assert.equal(readTaskboardClaim({ sessionId: "first" }, opts), null);
	assert.equal(JSON.stringify(await run(["show", id])).includes(claim.token), false);
	assert.deepEqual(board.listResources(opts).resources, []);
	assert.equal(board.showTask(downstream, opts).task.ready, false);
	assert.equal(board.claimTask({ id, force: true }, opts).reason, "invalid-state");
	assert.equal(board.releaseTask(id, null, { ...opts, force: true }).reason, "invalid-state");
	assert.equal(board.reopenTask(id, "retry", { ...opts, force: true }).reason, "invalid-state");
	assert.equal(board.completeTask(id, null, { force: true, summary: "skip" }, opts).reason, "invalid-state");
	assert.equal(board.advanceTask(id, claim.token, step, opts).reason, "invalid-token");
	assert.equal(mail.sends().length, 1);
	assert.match(mail.sends()[0].at(-1), /follow-up \(deepen\).*taskboard show/);
	const inbox = await workspaceInbox({ cwd }, opts);
	const row = inbox.items.find(i => i.id === id);
	assert.equal(row.delivery, "sent");
	assert.match(formatInbox(inbox), new RegExp(`intent=deepen.*continue ${id} --event ${eventId}`));
	assert.equal((await run(["ack", row.receipt])).ok, true);
	assert.equal((await run(["show", id])).task.state, "follow-up");
	assert.equal((await run(["list", "--state", "follow-up", "--intent", "deepen"])).tasks[0].id, id);
	assert.equal((await run(["list", "--intent", "test"])).tasks.length, 0);
	assert.equal((await run(["list", "--intent", "typo"])).reason, "invalid-intent");
	assert.equal((await run(["brief"])).counts["follow-up"], 1);
	const db = board.openDb(opts);
	try { assert.match(renderPointerBlock(db, { board: task.board }), /follow-up.*deepen: 核对/); } finally { db.close(); }
	const grant = ["continue", id, "--event", String(eventId), "--rounds", "2"];
	assert.equal((await run(grant, { ...opts.env, PI_TASKBOARD_WORKER: "1" })).reason, "worker-context");
	assert.equal((await run([...grant, "--dry-run"])).ok, false);
	assert.equal((await run(["continue", id, "--event", "0"])).reason, "stale-followup");
	assert.equal((await run([...grant, "--expected-version", "0"])).reason, "version-conflict");
	const accepted = await run(grant);
	assert.equal(accepted.task.round, 2);
	assert.equal(accepted.task.roundLimit, 3);
	assert.equal(accepted.task.state, "todo");
	assert.equal(accepted.task.report, undefined);
	assert.equal(accepted.autoDispatch, undefined);
	assert.equal((await run(grant)).reason, "invalid-state");
	assert.equal((await run(["ack", row.receipt])).reason, "stale-receipt");
	const c2 = board.claimTask({ id }, opts);
	assert.notEqual(c2.token, claim.token);
	assert.match(board.formatClaimText(c2), /round 2\/3.*已复现.*trace:42.*下一步 \(deepen\).*回归/s);
	assert.equal(board.completeTask(id, claim.token, { summary: "too late" }, opts).reason, "invalid-token");
	assert.equal(board.completeTask(id, c2.token, { gate: "pass", summary: "ok" }, opts).reason, "verification-required");
	const done = board.completeTask(id, c2.token, { gate: "pass", summary: "ok", evidence: "npm test" }, opts);
	assert.equal(done.task.state, "done");
	assert.equal(done.task.followup, undefined);
	assert.equal(board.showTask(id, opts).roundHistory[0].intent, "deepen");
	assert.equal(board.showTask(downstream, opts).task.ready, true);
	assert.equal(mail.sends().length, 2);
});

test("auto-dispatch relays a bound worker's progress once; budget exhaustion parks the card and fences old refs", async t => {
	const g = fixture(t);
	const { opts, run, mail } = g;
	const fake = writeFakePi(g);
	const { task } = await run(["create", "investigate", "--rounds", "2", "--lock", "shared", "--notify-session", "source",
		"--spec", "original scope", "--acceptance", "run regression"]);
	board.setBoardConfig(task.board, { maxParallel: 1, autoDispatch: true }, opts);
	const [first] = (await run(["dispatch", "--transport", "headless"])).dispatched;
	await waitForFile(fake.out);
	const binding = d => ({ ...g.env, PI_TASKBOARD_WORKER: "1", PI_TASKBOARD_TASK_ID: task.id,
		PI_SESSION_ID: d.runId, PI_TASKBOARD_RUN_ID: d.runId, PI_TASKBOARD_ATTEMPT: String(d.attempt) });
	const ref = d => /--worker (\S+)/.exec(readFileSync(d.brief_path, "utf8"))[1];
	const args = ["advance", "--worker", ref(first), "--intent", "test", "--next", "test concurrency", "--summary", "patch ready",
		"--evidence", "file:100", "--evidence", "case A passed", "--percent", "60", "--checkpoints", JSON.stringify(checks)];
	assert.equal((await run([...args, "--rounds", "5"], binding(first))).ok, false);
	assert.equal((await run([...args, "--force"], binding(first))).ok, false);
	const a = await run(args, binding(first));
	assert.equal(a.followup.round, 1);
	assert.equal(a.task.state, "doing");
	assert.equal(a.task.round, 2);
	assert.equal(a.task.roundAttempt, 1);
	assert.equal(a.task.attempt, 2);
	assert.equal(mail.sends().length, 0);
	assert.equal(a.autoDispatch.dispatched.length, 1);
	const [second] = a.autoDispatch.dispatched;
	assert.equal(second.taskId, task.id);
	assert.notEqual(ref(second), ref(first));
	assert.equal(a.task.report.session, second.runId);
	const body = readFileSync(second.brief_path, "utf8");
	assert.match(body, /original scope.*run regression.*round 2\/2.*60%.*patch ready.*file:100.*case A passed.*test concurrency.*unverified/s);
	assert.equal(body.includes(ref(first)), false);
	assert.equal(body.split("--worker ").length, 2);
	assert.equal((await run(args, binding(first))).ok, false);
	const b = await run(["advance", "--worker", ref(second), "--intent", "deepen", "--summary", "race reproduced", "--evidence", "log:30", "--next", "find writer"], binding(second));
	assert.equal(b.task.state, "follow-up");
	assert.equal(b.task.report.session, second.runId);
	assert.equal(b.autoDispatch.dispatched.length, 0);
	assert.equal(mail.sends().length, 1);
	assert.deepEqual(board.listResources(opts).resources, []);
	const c = await run(["continue", task.id, "--event", String(b.followup.eventId)]);
	assert.equal(c.autoDispatch.dispatched.length, 1);
	assert.equal(c.task.round, 3);
	assert.equal(c.task.roundLimit, 3);
	const [third] = c.autoDispatch.dispatched;
	const body3 = readFileSync(third.brief_path, "utf8");
	assert.match(body3, /race reproduced.*find writer.*unverified/s);
	assert.doesNotMatch(body3, /patch ready/);
	const d = await run(["advance", "--worker", ref(third), "--intent", "continue", "--summary", "identified", "--evidence", "log:50", "--next", "fix"], binding(third));
	assert.equal(d.task.state, "follow-up");
	assert.deepEqual(board.showTask(task.id, opts).roundHistory.map(r => r.intent), ["test", "deepen", "continue"]);
	assert.equal((await run(["continue", task.id, "--event", String(b.followup.eventId)])).reason, "stale-followup");
	assert.equal(mail.sends().length, 2);
});

test("bad input or an expired lease cannot publish a round, drop locks, or wake downstream", async t => {
	const { cwd, opts, run } = fixture(t);
	for (const n of [0, 21, 1.5, "x"]) assert.equal(board.createTask({ title: "t", cwd, rounds: n }, opts).reason, "invalid-rounds");
	const input = { title: "guarded", cwd, rounds: 3, locks: ["repo"], key: "iteration" };
	const { id } = board.createTask(input, opts).task;
	assert.equal(board.createTask({ ...input, rounds: 2 }, opts).reason, "idem-conflict");
	const { token, task } = board.claimTask({ id, ttl: "1s" }, opts);
	for (const bad of [{ summary: "" }, { evidence: [] }, { next: " " }, { next: "x".repeat(8192) }, { intent: "bad" },
		{ percent: 100 }, { next: token }, { checkpoints: [{}] }, { expectedVersion: task.version - 1 }, { force: true }, { rounds: 10 }]) {
		assert.equal(board.advanceTask(id, token, { ...step, ...bad }, opts).ok, false);
	}
	assert.equal((await run(["done", id, "--token", token, "--summary", "premature", "--next", "test"])).ok, false);
	assert.equal(board.showTask(id, opts).task.version, task.version);
	assert.equal(board.advanceTask(id, token, step, { ...opts, now: opts.now + 1000 }).reason, "review-required");
	assert.equal(board.listResources(opts).resources[0].used, 1);
	assert.equal(board.showTask(id, opts).events.some(e => e.event === "advance"), false);
});

test("intent survives queue diagnostics and note churn; retry budget is per round, not per task", async t => {
	const { cwd, opts, run, mail } = fixture(t);
	const { id } = board.createTask({ title: "queue", cwd, rounds: 2, maxAttempts: 2, notifySession: "origin" }, opts).task;
	const first = board.claimTask({ id }, opts);
	const a = board.advanceTask(id, first.token, step, opts);
	assert.equal(a.task.ready, true);
	assert.match(mail.sends()[0].at(-1), /todo \(deepen\).*taskboard show/);
	const queued = (await workspaceInbox({ cwd }, opts)).items[0];
	assert.equal(queued.delivery, "sent");
	assert.equal(queued.receipt, null);
	assert.equal((await run(["brief"])).next.followup.intent, "deepen");
	assert.equal((await run(["dispatch", "--dry-run", "--transport", "peer"])).wouldDispatch[0].followup.next, step.next);
	const dead = deadPid();
	for (const [i, state] of ["todo", "blocked"].entries()) {
		const claimed = board.claimTask({ id, pid: dead, ttl: "1s" }, opts);
		assert.equal(claimed.task.roundAttempt, i + 1);
		assert.equal(claimed.task.attempt, i + 2);
		for (let n = 0; n < 21; n++) board.progressTask(id, claimed.token, { note: `step ${n}` }, opts);
		opts.now += 1500;
		assert.equal(board.reapExpired(opts).reaped[0].state, state);
		const shown = board.showTask(id, opts);
		assert.equal(shown.events.some(e => e.event === "advance"), false);
		assert.equal(shown.task.followup.next, step.next);
		assert.deepEqual(shown.roundHistory[0].evidence, step.evidence);
	}
	assert.equal(board.showTask(id, opts).task.needs, "max-attempts:2");
	assert.equal(board.reopenTask(id, "unblock", opts).task.roundAttempt, 0);
	assert.equal(board.claimTask({ id }, opts).task.roundAttempt, 1);
});

test("retryable spawn errors spend attempts within one round and retain its intent through cooldown and retry", async t => {
	const { cwd, opts } = fixture(t);
	const input = { cwd, title: "spawn", rounds: 2, maxAttempts: 2, key: "unique" };
	const { id } = board.createTask(input, opts).task;
	board.advanceTask(id, board.claimTask({ id }, opts).token, step, opts);
	assert.equal(board.createTask(input, opts).idempotent_replay, true);
	const executeTool = async () => ({ isError: true, content: [{ type: "text", text: "too many concurrent runs" }] });
	const dispatch = () => board.dispatchTasks({ cwd, transport: "subagent" }, { ...opts, executeTool });
	assert.equal((await dispatch()).failed[0].state, "todo");
	assert.equal((await dispatch()).queued[0].reason, "spawn-cooldown");
	assert.equal(board.showTask(id, opts).task.followup.next, step.next);
	opts.now += 120_000;
	assert.equal((await dispatch()).failed[0].state, "failed");
	const retry = board.reopenTask(id, "retry", opts);
	assert.equal(retry.task.round, 2);
	assert.equal(retry.task.roundAttempt, 0);
	assert.equal(retry.task.followup.next, step.next);
});

test("two competing CLI advances have only one winner", async t => {
	const { cwd, env } = fixture(t);
	const { id } = board.createTask({ title: "race", cwd, rounds: 2 }, { env }).task;
	const { token } = board.claimTask({ id }, { env });
	const args = ["advance", id, "--token", token, "--intent", "continue", "--summary", "first", "--next", "second", "--evidence", "run", "--json"];
	const results = await Promise.all([cliAsync(env, args), cliAsync(env, args)]);
	assert.deepEqual(results.map(r => r.code).sort(), [0, 3]);
	assert.equal(board.showTask(id, { env }).events.filter(e => e.event === "advance").length, 1);
});
