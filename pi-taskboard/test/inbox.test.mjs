import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { sessionBucketName } from "pi-session-jsonl";
import { blockTask, claimTask, completeTask, createTask, dispatchTasks, listTasks, openDb, progressTask, readTaskReport, reapExpired, reopenTask, showTask } from "../src/core.mjs";
import { workspaceInbox } from "../src/core/inbox.mjs";
import { cli, tempBoard, writeFakeMailbox } from "./helpers.mjs";

function setup(t) {
	const g = tempBoard();
	t.after(() => g.cleanup());
	delete g.env.PI_SESSION_FILE;
	const target = path.join(g.cwd, "component");
	const other = path.join(g.dir, "elsewhere");
	for (const folder of [target, other]) fs.mkdirSync(folder);
	return { ...g, target, other, inbox: (args = {}) => workspaceInbox({ cwd: g.cwd, ...args }, { env: g.env }) };
}

function session(env, cwd, id, message) {
	const root = path.join(env.PI_CODING_AGENT_DIR, "sessions", sessionBucketName(cwd));
	fs.mkdirSync(root, { recursive: true });
	const file = path.join(root, `2026-12-01T00-00-00-000Z_${id}.jsonl`);
	const entries = [{ type: "session", version: 3, id, cwd }];
	if (message) entries.push({ type: "message", id: "a", parentId: null, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: message }] } });
	fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join("\n") + "\n");
	return file;
}

test("scope-dir: stays in the original workspace, including peer dispatch; refuses symlink escapes", async t => {
	const { cwd, target, other, env, inbox } = setup(t);
	const parent = session(env, cwd, "sender");
	const shell = { ...env, PI_SESSION_ID: "sender", PI_SESSION_FILE: parent };
	const r = cli(shell, ["create", "review", "--scope-dir", "component", "--spec", "check it", "--json"], { cwd: target });
	assert.equal(r.code, 0, r.stderr);
	assert.equal(r.json.task.cwd, cwd);
	assert.ok(r.json.task.spec.includes(target));
	assert.ok(r.json.task.spec.endsWith("check it"));
	fs.symlinkSync(other, path.join(cwd, "link"));
	for (const bad of ["link", "../elsewhere", "missing", ""]) {
		assert.equal(createTask({ cwd, title: "escape", scopeDir: bad }, { env }).reason, "invalid-scope-dir");
	}
	const now = Date.now();
	const d = await dispatchTasks({ cwd, sessionId: "sender", pid: 2147483647, transport: "peer", originCwd: cwd }, {
		now,
		env, peerRun(_bin, args, opts) {
			assert.equal(args[args.indexOf("--cwd") + 1], cwd);
			assert.equal(opts.cwd, cwd);
			assert.ok(args.includes("--parent-session=sender"));
			assert.ok(!args.includes("--notify-on-done"), "the board owns the callback, not the idle watcher");
			assert.ok(fs.readFileSync(args[args.indexOf("--kickoff-file") + 1], "utf8").includes(target));
			return { status: 0, stdout: JSON.stringify({ ok: true, sessionId: "new-worker" }) };
		},
	});
	assert.equal(d.dispatched.length, 1);
	assert.equal(showTask(r.json.task.id, { env }).task.lease.pid, null);
	assert.deepEqual(reapExpired({ env, now: now + 10_000 }).reaped, []);
	const item = (await inbox()).items[0];
	assert.equal(item.session, "new-worker");
	assert.equal(item.receipt, null);
	assert.equal((await inbox({ cwd: target })).total, 0);
	assert.equal((await inbox({ cwd: other })).total, 0);
	const mailbox = writeFakeMailbox({ env, dir: other });
	const done = completeTask(r.json.task.id, null, { force: true, summary: "verified", notifySession: "sender" }, { env });
	assert.equal(done.ok, true);
	assert.deepEqual(mailbox.sends().map(args => args.at(-1)), ["【pi:taskboard】 goal“review” done · pi --session new-worker"]);
});

test("new parent session sees a manual peer claim and queued result without changing task, lease, or mailbox", async t => {
	const { env, cwd, other, target, inbox } = setup(t);
	const fake = writeFakeMailbox({ env, dir: other }, { offline: true });
	const old = session(env, cwd, "old");
	const create = cli({ ...env, PI_SESSION_ID: "old", PI_SESSION_FILE: old },
		["create", "cross-dir", "--cwd", target, "--notify-session", "old", "--json"], { cwd: target });
	const id = create.json.task.id;
	assert.equal(listTasks({ cwd }, { env }).tasks.length, 0, "inbox does not broaden list/dispatch scope");
	const { token } = claimTask({ id, sessionId: "worker" }, { env });
	assert.ok(token);
	assert.equal(progressTask(id, token, { percent: 40, note: "checking" }, { env }).ok, true);
	const alive = showTask(id, { env }).task;
	const active = (await inbox()).items[0];
	assert.equal(active.progress, 40);
	assert.equal(active.summary, "checking");
	assert.equal(active.session, "worker");
	assert.deepEqual(showTask(id, { env }).task, alive);
	assert.equal(completeTask(id, token, { summary: "verified" }, { env }).ok, true);
	const before = showTask(id, { env });
	assert.equal(before.task.lease, undefined);
	assert.equal(before.task.report.session, "worker");
	const successor = { ...env, PI_SESSION_ID: "successor", PI_SESSION_FILE: session(env, cwd, "successor") };
	fs.unlinkSync(old);
	const list = cli(successor, ["inbox", "--json"], { cwd: target });
	assert.equal(list.code, 0, list.stderr);
	assert.ok(!list.stdout.includes(token));
	assert.equal(list.json.total, 1);
	const row = list.json.items[0];
	assert.equal(row.delivery, "queued");
	assert.equal(row.summary, "verified");
	assert.equal(row.session, "worker");
	assert.equal(row.acked, false);
	assert.equal((await inbox({ cwd: other, ack: row.receipt })).reason, "stale-receipt");
	assert.equal(cli(successor, ["ack", row.receipt], { cwd }).code, 0);
	assert.equal((await inbox({ ack: row.receipt })).idempotent_replay, true);
	assert.equal((await inbox()).total, 0);
	assert.equal((await inbox({ all: true })).items[0].acked, true);
	assert.deepEqual(showTask(id, { env }), before);
	assert.equal(fake.pendingFiles("old").length, 1);
	session(env, target, "worker", "formal conclusion");
	assert.equal(readTaskReport(id, {}, { env }).text, "formal conclusion");
	assert.equal(readTaskReport(id, {}, { env, ownSessionId: "worker" }).reason, "self_session");
});

test("review is fenced by event, not attempt; a retry and a new claim cannot return the old report", async t => {
	const { env, cwd, inbox } = setup(t);
	const id = createTask({ title: "again", cwd }, { env }).task.id;
	const first = claimTask({ id, sessionId: "first" }, { env });
	assert.ok(blockTask(id, first.token, { needs: "more" }, { env }).ok);
	const blocked = (await inbox()).items[0];
	assert.equal(blocked.summary, "more");
	assert.equal((await inbox({ ack: blocked.receipt })).ok, true);
	assert.ok(reopenTask(id, "retry", { env }).ok);
	assert.equal(showTask(id, { env }).task.report, undefined);
	assert.equal(readTaskReport(id, {}, { env }).reason, "no-report-session");
	const second = claimTask({ id, sessionId: "second" }, { env });
	assert.equal(first.attempt, second.attempt);
	assert.ok(blockTask(id, second.token, { needs: "review" }, { env }).ok);
	const next = (await inbox()).items[0];
	assert.notEqual(next.receipt, blocked.receipt);
	assert.equal(next.session, "second");
	assert.equal((await inbox({ ack: blocked.receipt })).reason, "stale-receipt");
	assert.equal((await inbox()).pending, 1);
	assert.equal((await inbox({ board: "other" })).reason, "invalid-scope");
});

test("direct peer history works without a task DB, checks header cwd despite bucket collisions and distinguishes delivery from review", async t => {
	const { env, cwd, target, inbox } = setup(t);
	const home = path.join(cwd, "a-b");
	const unrelated = path.join(cwd, "a", "b");
	fs.mkdirSync(home);
	fs.mkdirSync(unrelated, { recursive: true });
	assert.equal(sessionBucketName(home), sessionBucketName(unrelated));
	session(env, home, "former");
	session(env, unrelated, "unrelated");
	const base = path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn");
	function write(dir, record) {
		fs.mkdirSync(path.join(base, dir), { recursive: true });
		fs.writeFileSync(path.join(base, dir, record.sessionId + ".json"), JSON.stringify(record));
	}
	for (const [id, parent, status] of [["p1", "former", "sent"], ["p2", "former", "failed"], ["p3", "unrelated", "sent"]]) {
		write("spawns", { sessionId: id, parentSession: parent, cwd: target, at: 1000, notify: { enabled: true, targetSession: parent } });
		write("notify", { sessionId: id, targetSession: parent, status, updatedAt: 2000, delivery: { message: "private", queued: id === "p1" }, completion: { endReason: "exit" } });
	}
	write("spawns", { sessionId: "p4", parentCwd: home, cwd: target, at: 3000 });
	const list = await inbox({ cwd: home, all: true });
	assert.equal(list.peerHistory, true);
	assert.deepEqual(list.items.map(r => r.session).sort(), ["p1", "p2", "p4"]);
	assert.equal(list.items.find(r => r.session === "p1").delivery, "queued");
	assert.equal(list.items.find(r => r.session === "p2").delivery, "failed");
	assert.equal(list.pending, 2);
	assert.equal(list.items.find(r => r.session === "p4").receipt, null);
	assert.equal((await inbox({ cwd: home, recent: 1, offset: 1 })).items[0].id, "p2");
	fs.rmdirSync(home); // history must still resolve from deleted worktrees
	assert.equal(JSON.stringify(list).includes("private"), false);
	assert.equal(fs.existsSync(env.PI_TASKBOARD_STATE), false);
	const ack = list.items.find(r => r.session === "p1").receipt;
	assert.equal((await inbox({ cwd: home, ack })).ok, true);
	assert.equal((await inbox({ cwd: home })).pending, 1);
	assert.equal((await inbox({ cwd: unrelated })).pending, 1);
	assert.equal((await inbox()).total, 0);
});

test("v9 history: exact creator header recovers a task in a different directory without schema writes", async t => {
	const { env, cwd, target, other, inbox } = setup(t);
	const id = createTask({ title: "legacy", cwd: target, owner: "old" }, { env }).task.id;
	const db = openDb({ env });
	db.exec("DROP TABLE workspace_receipts; UPDATE events SET detail='{}' WHERE event='create'");
	db.close();
	session(env, cwd, "old");
	assert.equal((await inbox()).items[0].id, id);
	assert.equal((await inbox({ cwd: other })).total, 0);
	assert.equal((await inbox({ recent: 0 })).reason, "invalid-recent");
});
