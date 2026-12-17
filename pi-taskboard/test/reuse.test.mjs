import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { argValue, tempBoard, writeAllow, writeFakeMailbox } from "./helpers.mjs";
import { claimTask, createTask, setBoardConfig, showTask } from "../src/core.mjs";
import { sendReuseDispatch } from "../src/mailbox.mjs";
import { pumpOnce } from "../src/pump.mjs";
import { openDb } from "../src/db.mjs";

function okSpawn(output = { ok: true, sessionId: "spawned-sess", pid: 4242 }) {
	return () => ({ status: 0, stdout: JSON.stringify(output), stderr: "" });
}

function eventsOf(env, id) {
	return showTask(id, { env }).events;
}

test("pump reuse: idle same-cwd peer is preferred via mailbox-send --session-id with dispatch id; no spawn, pid null", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const real = fs.realpathSync(g.cwd);
	const mb = writeFakeMailbox(g, {
		list: [{ pid: 9001, cwd: real, sessionId: "sess-idle", busy: false, labels: ["lane:L1"], sessionFile: null }],
	});
	writeAllow(g.env, g.cwd, true);
	const task = createTask({ title: "reuse me", cwd: g.cwd, spec: "do the work" }, { env: g.env, now: 1000 }).task;
	let spawnCalls = 0;
	const r = pumpOnce({
		env: g.env,
		now: 2000,
		spawnFn: () => {
			spawnCalls += 1;
			return okSpawn()();
		},
	});
	assert.equal(r.ok, true);
	assert.equal(spawnCalls, 0, "idle peer reuse must not call pi-peer-agent");
	assert.equal(r.dispatched[0].action, "reserved");
	assert.equal(r.dispatched[0].reused, true);
	assert.equal(r.dispatched[0].sessionId, "sess-idle");

	const shown = showTask(task.id, { env: g.env }).task;
	assert.equal(shown.state, "reserved");
	assert.equal(shown.reservation.worker_session_id, "sess-idle");
	assert.equal(shown.reservation.worker_pid, null, "reuse path only fills worker_session_id (reap by TTL)");

	// 复用路径的 worker 仍按 reservation token claim；lease.session_id 回填，pid 保持 null 只按 TTL 回收
	const db = openDb({ env: g.env });
	const res = db.prepare("SELECT token FROM reservations WHERE task_id = ?").get(task.id);
	db.close();
	const token8 = res.token.slice(0, 8);

	const sends = mb.sends();
	assert.equal(sends.length, 1);
	const args = sends[0];
	assert.equal(argValue(args, "--session-id"), "sess-idle");
	assert.equal(argValue(args, "--id"), `taskboard:dispatch:${task.id}:1:${token8}`);
	assert.ok(args.includes("--pin"), "reuse dispatch must pass --pin");
	assert.ok(args.includes("--follow-up"), "reuse dispatch must pass --follow-up");
	const brief = argValue(args, "--follow-up");
	assert.match(brief, /【pi:taskboard:task】/);
	assert.match(brief, /claim .* --reserve /);
	assert.equal(mb.lists().length, 1, "roster listed once per pump tick");

	const events = eventsOf(g.env, task.id);
	const reused = events.filter((e) => e.event === "pump.reused");
	assert.equal(reused.length, 1);
	assert.equal(reused[0].detail.sessionId, "sess-idle");
	assert.equal(reused[0].detail.id, `taskboard:dispatch:${task.id}:1:${token8}`);

	const claimed = claimTask({ id: task.id, reserve: res.token, pid: null }, { env: g.env, now: 2200 });
	assert.equal(claimed.ok, true);
	assert.equal(claimed.task.lease.session_id, "sess-idle");
	assert.equal(claimed.task.lease.pid, null);
});

test("pump reuse negative controls: busy missing/true, self, other cwd, subagent archive, missing sessionId fall back to spawn", (t) => {
	const realVariant = (label, entryFn) => (st) => {
		const g = tempBoard();
		st.after(() => g.cleanup());
		const real = fs.realpathSync(g.cwd);
		const mb = writeFakeMailbox(g, { list: [entryFn(g, real)] });
		writeAllow(g.env, g.cwd, true);
		const task = createTask({ title: label, cwd: g.cwd }, { env: g.env, now: 1000 }).task;
		let spawnCalls = 0;
		const r = pumpOnce({
			env: g.env,
			now: 2000,
			spawnFn: () => {
				spawnCalls += 1;
				return okSpawn()();
			},
		});
		assert.equal(spawnCalls, 1, `${label}: must fall back to pi-peer-agent spawn`);
		assert.equal(r.dispatched[0].action, "reserved");
		assert.equal(r.dispatched[0].reused, undefined, `${label}: must not mark reused`);
		assert.equal(mb.sends().length, 0, `${label}: must not mailbox-send reuse`);
		const shown = showTask(task.id, { env: g.env }).task;
		assert.equal(shown.reservation.worker_session_id, "spawned-sess");
		assert.equal(eventsOf(g.env, task.id).filter((e) => e.event === "pump.reused").length, 0);
	};
	const variants = [
		["busy-missing", (g, real) => ({ pid: 9001, cwd: real, sessionId: "peer-1" })],
		["busy-true", (g, real) => ({ pid: 9001, cwd: real, sessionId: "peer-1", busy: true })],
		["self", (g, real) => ({ pid: 9001, cwd: real, sessionId: "peer-1", busy: false, self: true })],
		["other-cwd", (g) => ({ pid: 9001, cwd: g.dir, sessionId: "peer-1", busy: false })],
		[
			"subagent-archive",
			(g, real) => ({
				pid: 9001,
				cwd: real,
				sessionId: "peer-1",
				busy: false,
				sessionFile: `${g.dir}/subagent-artifacts/run-1/run-0/session.jsonl`,
			}),
		],
		["missing-session-id", (g, real) => ({ pid: 9001, cwd: real, busy: false })],
	];
	for (const [label, entryFn] of variants) {
		t.test(`pump reuse skips ${label}`, (st) => realVariant(label, entryFn)(st));
	}
});

test("pump reuse failure records pump.reuse_failed and falls back to spawn", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const real = fs.realpathSync(g.cwd);
	const mb = writeFakeMailbox(g, {
		list: [{ pid: 9001, cwd: real, sessionId: "sess-gone", busy: false }],
		sendExit: 3,
		sendStderr: "no matching session",
	});
	writeAllow(g.env, g.cwd, true);
	const task = createTask({ title: "reuse fails", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	let spawnCalls = 0;
	const r = pumpOnce({
		env: g.env,
		now: 2000,
		spawnFn: () => {
			spawnCalls += 1;
			return okSpawn()();
		},
	});
	assert.equal(r.ok, true);
	assert.equal(spawnCalls, 1);
	assert.equal(r.dispatched[0].action, "reserved");
	assert.equal(r.dispatched[0].reused, undefined);
	assert.equal(mb.sends().length, 1);
	const shown = showTask(task.id, { env: g.env }).task;
	assert.equal(shown.reservation.worker_session_id, "spawned-sess");
	const failed = eventsOf(g.env, task.id).filter((e) => e.event === "pump.reuse_failed");
	assert.equal(failed.length, 1);
	assert.equal(failed[0].detail.reason, "mailbox-failed");
	assert.equal(failed[0].detail.exitCode, 3);
	assert.match(failed[0].detail.message, /no matching session/);
});

test("pump reuse timeout is treated as unknown: reservation kept, no spawn, no second dispatch", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const real = fs.realpathSync(g.cwd);
	const mb = writeFakeMailbox(g, {
		list: [{ pid: 9001, cwd: real, sessionId: "sess-slow", busy: false }],
		sleepMs: 5000,
	});
	writeAllow(g.env, g.cwd, true);
	const task = createTask({ title: "reuse timeout", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	let spawnCalls = 0;
	const r = pumpOnce({
		env: g.env,
		now: 2000,
		mailboxTimeoutMs: 150,
		spawnFn: () => {
			spawnCalls += 1;
			return okSpawn()();
		},
	});
	assert.equal(r.ok, true);
	assert.equal(spawnCalls, 0, "timeout must not fall back to spawn (delivery may have happened)");
	assert.equal(r.dispatched[0].action, "spawn-unknown");
	assert.equal(r.dispatched[0].reused, true);
	assert.equal(showTask(task.id, { env: g.env }).task.state, "reserved");
	const unknown = eventsOf(g.env, task.id).filter((e) => e.event === "pump.reuse_unknown");
	assert.equal(unknown.length, 1);
	assert.equal(unknown[0].detail.timeout, true);
	assert.equal(unknown[0].detail.sessionId, "sess-slow");
	assert.equal(mb.sends().length, 1);
});

test("pump reuse only reuses one task per idle peer per tick", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const real = fs.realpathSync(g.cwd);
	const mb = writeFakeMailbox(g, {
		list: [{ pid: 9001, cwd: real, sessionId: "sess-idle", busy: false }],
	});
	writeAllow(g.env, g.cwd, true);
	const t1 = createTask({ title: "first", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const t2 = createTask({ title: "second", cwd: g.cwd }, { env: g.env, now: 1001 }).task;
	setBoardConfig(t1.board, { maxParallel: 4 }, { env: g.env, now: 1001 });
	const spawnCalls = [];
	const r = pumpOnce({
		env: g.env,
		now: 2000,
		spawnFn: () => {
			spawnCalls.push(1);
			return okSpawn()();
		},
	});
	assert.equal(r.ok, true);
	assert.equal(r.dispatched.length, 2);
	assert.equal(r.dispatched[0].taskId, t1.id);
	assert.equal(r.dispatched[0].reused, true);
	assert.equal(r.dispatched[1].taskId, t2.id);
	assert.equal(r.dispatched[1].reused, undefined);
	assert.equal(spawnCalls.length, 1);
	assert.equal(mb.sends().length, 1);
	assert.equal(showTask(t1.id, { env: g.env }).task.reservation.worker_session_id, "sess-idle");
	assert.equal(showTask(t2.id, { env: g.env }).task.reservation.worker_session_id, "spawned-sess");
});

test("reuse dispatch id: reservation token prefix disambiguates; same reservation is idempotent", () => {
	const calls = [];
	const runFn = (bin, args) => {
		calls.push(args);
		return { status: 0, stdout: "", stderr: "" };
	};
	const base = { env: {}, sessionId: "sess-1", taskId: "t-20261217-abc", attempt: 1, brief: "brief", runFn };
	const sameA = sendReuseDispatch({ ...base, reservationToken: "abcdef0123456789abcdef0123456789" });
	const sameB = sendReuseDispatch({ ...base, reservationToken: "abcdef0123456789abcdef0123456789" });
	const next = sendReuseDispatch({ ...base, reservationToken: "99999999ffffffff99999999ffffffff" });
	assert.equal(sameA.id, "taskboard:dispatch:t-20261217-abc:1:abcdef01");
	assert.equal(sameA.id, sameB.id, "same reservation replay must keep the same id");
	assert.equal(argValue(calls[0], "--id"), sameA.id);
	assert.equal(argValue(calls[1], "--id"), sameB.id);
	assert.equal(next.id, "taskboard:dispatch:t-20261217-abc:1:99999999");
	assert.notEqual(sameA.id, next.id, "new reservation must produce a new id");
	assert.equal(argValue(calls[2], "--id"), next.id);
});

test("pump reuse failure marks the dead session used for the rest of the tick", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const real = fs.realpathSync(g.cwd);
	const mb = writeFakeMailbox(g, {
		list: [{ pid: 9001, cwd: real, sessionId: "sess-gone", busy: false }],
		sendExit: 3,
		sendStderr: "no matching session",
	});
	writeAllow(g.env, g.cwd, true);
	const t1 = createTask({ title: "first fail", cwd: g.cwd }, { env: g.env, now: 1000 }).task;
	const t2 = createTask({ title: "second fail", cwd: g.cwd }, { env: g.env, now: 1001 }).task;
	setBoardConfig(t1.board, { maxParallel: 4 }, { env: g.env, now: 1001 });
	const spawnCalls = [];
	const r = pumpOnce({
		env: g.env,
		now: 2000,
		spawnFn: () => {
			spawnCalls.push(1);
			return okSpawn()();
		},
	});
	assert.equal(r.ok, true);
	assert.equal(r.dispatched.length, 2);
	assert.equal(spawnCalls.length, 2, "both tasks fall back to spawn");
	assert.equal(mb.sends().length, 1, "second task must not retry the dead session in the same tick");
	assert.equal(eventsOf(g.env, t1.id).filter((e) => e.event === "pump.reuse_failed").length, 1);
	assert.equal(eventsOf(g.env, t2.id).filter((e) => e.event === "pump.reuse_failed").length, 0);
	assert.equal(showTask(t1.id, { env: g.env }).task.reservation.worker_session_id, "spawned-sess");
	assert.equal(showTask(t2.id, { env: g.env }).task.reservation.worker_session_id, "spawned-sess");
});
