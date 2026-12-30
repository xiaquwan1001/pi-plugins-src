import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { tempBoard } from "./helpers.mjs";
import {
	openDb,
	createTask,
	claimTask,
	releaseTask,
	completeTask,
	showTask,
} from "../src/core.mjs";
import { drainCallbackOutbox } from "../src/core/callback.mjs";
import { closeDb } from "../src/db.mjs";

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
	if (!(ms > 0)) return;
	Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function callbackEnv(env, overrides = {}) {
	delete env.PI_TASKBOARD_CALLBACK_URL;
	env.PI_TASKBOARD_CALLBACK_WAKE = "0";
	env.PI_TASKBOARD_CALLBACKS = JSON.stringify([
		{
			id: "hook-1",
			url: "http://127.0.0.1:9/hook",
			events: ["*"],
			timeoutMs: 2000,
			maxAttempts: 3,
			retryBackoffMs: 0,
			...overrides,
		},
	]);
}

function makeFakeSpawn(handler) {
	const calls = [];
	const fn = (cmd, args, options) => {
		const req = JSON.parse(options.input);
		const call = {
			cmd,
			args,
			url: req.url,
			headers: req.headers,
			body: req.body,
			timeoutMs: req.timeoutMs,
		};
		calls.push(call);
		const out = handler(call, calls.length);
		return { status: 0, stdout: JSON.stringify(out), stderr: "" };
	};
	fn.calls = calls;
	return fn;
}

function outboxRows(db) {
	return db.prepare("SELECT * FROM callback_outbox ORDER BY id ASC").all();
}

test("durable callback: claim snapshot stays immutable when another connection force-releases before delivery", (t) => {
	const g = tempBoard("cb-durable-race-");
	t.after(() => g.cleanup());
	callbackEnv(g.env, { maxAttempts: 3, retryBackoffMs: 0 });
	const dbA = openDb({ env: g.env });
	const dbB = openDb({ env: g.env });
	t.after(() => {
		closeDb(dbA);
		closeDb(dbB);
	});

	const created = createTask({ title: "immutable snapshot", cwd: g.cwd }, { env: g.env, now: 1000, db: dbA });
	assert.equal(created.ok, true);
	const id = created.task.id;
	const claimed = claimTask({ id }, { env: g.env, now: 2000, db: dbA });
	assert.equal(claimed.ok, true, JSON.stringify(claimed));
	const claimVersion = claimed.task.version;
	assert.equal(claimed.task.state, "doing");

	// 投递前另一连接 force-release：A 的回调正文不能跟着变成 B 的 todo。
	const released = releaseTask(id, null, { env: g.env, now: 3000, db: dbB, force: true, actor: "force-b" });
	assert.equal(released.ok, true, JSON.stringify(released));
	assert.equal(released.task.state, "todo");
	assert.ok(released.task.version > claimVersion);

	const rowsBefore = outboxRows(dbA);
	const claimRow = rowsBefore.find((r) => r.raw_event === "claim");
	const releaseRow = rowsBefore.find((r) => r.raw_event === "release");
	assert.ok(claimRow, "claim callback must be stored in transaction outbox");
	assert.ok(releaseRow, "release callback must be stored in transaction outbox");
	const claimBody = JSON.parse(claimRow.body);
	const releaseBody = JSON.parse(releaseRow.body);
	assert.equal(claimBody.id, claimRow.delivery_id);
	assert.equal(claimBody.task.state, "doing");
	assert.equal(claimBody.task.version, claimVersion);
	assert.equal(releaseBody.task.state, "todo");
	assert.equal(releaseBody.task.version, released.task.version);
	assert.notEqual(claimRow.delivery_id, releaseRow.delivery_id, "claim/release delivery ids must differ");
	assert.ok(!/[?&]v\d+/.test(claimRow.delivery_id) && !claimRow.delivery_id.includes(":v"), "delivery id must not encode mutable task version");

	// 第一次 500，第二次 200：每个 delivery 重试保持同一 ID/正文，且 A 仍是 doing 快照。
	const attempts = new Map();
	const fake = makeFakeSpawn((call) => {
		const delivery = call.headers["x-taskboard-delivery"];
		const n = (attempts.get(delivery) ?? 0) + 1;
		attempts.set(delivery, n);
		return n === 1 ? { ok: false, status: 500 } : { ok: true, status: 200 };
	});
	const drained = drainCallbackOutbox(dbA, { env: g.env, now: () => 4000, spawnFn: fake, wait: true });
	assert.ok(drained.processed >= 3, "create/claim/release all delivered");

	for (const row of [claimRow, releaseRow]) {
		const sent = fake.calls.filter((c) => c.headers["x-taskboard-delivery"] === row.delivery_id);
		assert.equal(sent.length, 2, `${row.raw_event} retried once`);
		assert.equal(sent[0].body, sent[1].body, "retry resends the immutable body");
		assert.equal(sent[0].body, row.body);
		assert.equal(sent[0].headers["x-taskboard-delivery"], sent[1].headers["x-taskboard-delivery"]);
	}
	const claimSent = fake.calls.filter((c) => c.headers["x-taskboard-delivery"] === claimRow.delivery_id);
	assert.equal(JSON.parse(claimSent[0].body).task.state, "doing");
	assert.equal(JSON.parse(claimSent[0].body).task.version, claimVersion);
	assert.ok(outboxRows(dbA).every((r) => r.state === "sent"));
});

test("durable callback: blocking endpoint never blocks the write; worker later retries or audits failure", (t) => {
	const g = tempBoard("cb-durable-block-");
	t.after(() => g.cleanup());
	callbackEnv(g.env, { timeoutMs: 5000, maxAttempts: 2, retryBackoffMs: 0 });
	const db = openDb({ env: g.env });
	t.after(() => closeDb(db));

	const started = Date.now();
	const created = createTask({ title: "blocking endpoint", cwd: g.cwd }, { env: g.env, now: 1000, db });
	const writeElapsed = Date.now() - started;
	assert.equal(created.ok, true);
	assert.ok(writeElapsed < 500, `write path must return before slow delivery (${writeElapsed}ms)`);
	assert.equal(outboxRows(db).length, 1, "delivery is durably queued");
	assert.equal(outboxRows(db)[0].state, "pending");

	let sendIndex = 0;
	const fake = makeFakeSpawn(() => {
		// 模拟端点阻塞到目标超时：worker 在写调用返回之后才经历这段等待。
		sleepSync(40);
		sendIndex += 1;
		return sendIndex === 1 ? { ok: false, error: "timeout" } : { ok: true, status: 200 };
	});
	const drained = drainCallbackOutbox(db, { env: g.env, now: () => 2000, spawnFn: fake, wait: true });
	assert.equal(drained.processed, 2, "worker made two bounded attempts");
	assert.equal(fake.calls.length, 2, "timeout retried once by worker");
	const rows = outboxRows(db);
	assert.equal(rows[0].state, "sent");
	const events = showTask(created.task.id, { env: g.env, now: 2000 }).events.filter((e) => e.event.startsWith("callback."));
	assert.equal(events.filter((e) => e.event === "callback.retry").length, 1);
	assert.equal(events.filter((e) => e.event === "callback.sent").length, 1);
	assert.equal(events.filter((e) => e.event === "callback.failed").length, 0);

	// 失败终态：达到 maxAttempts 后只记 callback.failed，不改任务结果。
	const g2 = tempBoard("cb-durable-fail-");
	t.after(() => g2.cleanup());
	callbackEnv(g2.env, { timeoutMs: 5000, maxAttempts: 1, retryBackoffMs: 0 });
	const db2 = openDb({ env: g2.env });
	t.after(() => closeDb(db2));
	const created2 = createTask({ title: "always timeout", cwd: g2.cwd }, { env: g2.env, now: 1000, db: db2 });
	const fake2 = makeFakeSpawn(() => {
		sleepSync(30);
		return { ok: false, error: "timeout" };
	});
	drainCallbackOutbox(db2, { env: g2.env, now: () => 2000, spawnFn: fake2, wait: true });
	assert.equal(fake2.calls.length, 1);
	assert.equal(outboxRows(db2)[0].state, "failed");
	assert.equal(outboxRows(db2)[0].attempt_count, 1);
	assert.equal(showTask(created2.task.id, { env: g2.env, now: 2000 }).task.state, "todo");
	const failEvents = showTask(created2.task.id, { env: g2.env, now: 2000 }).events.filter((e) => e.event === "callback.failed");
	assert.equal(failEvents.length, 1);
	assert.equal(failEvents[0].detail.reason, "timeout");
	assert.equal(failEvents[0].detail.attempts, 1);
});

test("durable callback: pending outbox survives process exit/restart with stable ID and bounded audit writes", (t) => {
	const g = tempBoard("cb-durable-restart-");
	t.after(() => g.cleanup());
	callbackEnv(g.env, { maxAttempts: 3, retryBackoffMs: 0 });

	const db1 = openDb({ env: g.env });
	const created = createTask({ title: "restart pending", cwd: g.cwd }, { env: g.env, now: 1000, db: db1 });
	assert.equal(created.ok, true);
	const before = outboxRows(db1);
	assert.equal(before.length, 1);
	assert.equal(before[0].state, "pending");
	const deliveryId = before[0].delivery_id;
	const body = before[0].body;
	closeDb(db1); // 投递前进程退出

	const reopened = openDb({ env: g.env });
	t.after(() => closeDb(reopened));
	const after = outboxRows(reopened);
	assert.equal(after.length, 1, "pending delivery survives restart");
	assert.equal(after[0].delivery_id, deliveryId);
	assert.equal(after[0].body, body);
	assert.equal(after[0].state, "pending");

	const fake = makeFakeSpawn(() => ({ ok: false, status: 503 }));
	const drained = drainCallbackOutbox(reopened, { env: g.env, now: () => 5000, spawnFn: fake, wait: true });
	assert.equal(drained.processed, 3, "worker made maxAttempts bounded attempts");
	assert.equal(fake.calls.length, 3, "total attempts bounded by maxAttempts");
	for (const call of fake.calls) {
		assert.equal(call.headers["x-taskboard-delivery"], deliveryId, "all retries reuse stable delivery id");
		assert.equal(call.body, body, "all retries reuse immutable body");
	}
	const finalRows = outboxRows(reopened);
	assert.equal(finalRows[0].state, "failed");
	assert.equal(finalRows[0].attempt_count, 3);
	const audit = showTask(created.task.id, { env: g.env, now: 5000 }).events.filter((e) => e.event.startsWith("callback."));
	assert.equal(audit.length, 3, "audit writes bounded: two retry + one failed");
	assert.equal(audit.filter((e) => e.event === "callback.retry").length, 2);
	assert.equal(audit.filter((e) => e.event === "callback.failed").length, 1);
	const auditIds = new Set(audit.map((e) => e.detail.id));
	assert.deepEqual([...auditIds], [deliveryId]);

	// 再次唤醒 worker 不会重发已终结记录，也不追加审计。
	const drainedAgain = drainCallbackOutbox(reopened, { env: g.env, now: () => 6000, spawnFn: fake, wait: true });
	assert.equal(drainedAgain.processed, 0);
	assert.equal(fake.calls.length, 3);
	assert.equal(showTask(created.task.id, { env: g.env, now: 6000 }).events.filter((e) => e.event.startsWith("callback.")).length, 3);
});

test("durable callback: v9 old DB auto-migrates; no callback config writes zero outbox rows", (t) => {
	const g = tempBoard("cb-durable-migrate-");
	t.after(() => g.cleanup());
	// 构造无回调 tables 的旧 v9 库：先建出其它表与旧任务，再移除新表并把版本退回 9。
	const seed = openDb({ env: g.env });
	const oldTask = createTask({ title: "old v9 task", cwd: g.cwd }, { env: g.env, now: 1000, db: seed });
	assert.equal(oldTask.ok, true);
	seed.exec("DROP TABLE callback_outbox");
	seed.exec("PRAGMA user_version = 9");
	closeDb(seed);

	const migrated = openDb({ env: g.env });
	const table = migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='callback_outbox'").get();
	assert.ok(table, "callback_outbox created by incremental migration");
	const version = migrated.prepare("PRAGMA user_version").get().user_version;
	assert.equal(version, 10);
	assert.equal(showTask(oldTask.task.id, { env: g.env, now: 2000 }).task.title, "old v9 task");
	assert.equal(outboxRows(migrated).length, 0);

	// 无回调配置：写操作零 outbox 行、零 callback.* 审计。
	const another = createTask({ title: "no callbacks", cwd: g.cwd }, { env: g.env, now: 3000 });
	assert.equal(another.ok, true);
	const claimed = claimTask({ id: another.task.id }, { env: g.env, now: 4000 });
	assert.equal(claimed.ok, true, JSON.stringify(claimed));
	const done = completeTask(another.task.id, claimed.token, { summary: "ok", evidence: ["test"] }, { env: g.env, now: 5000 });
	assert.equal(done.ok, true, JSON.stringify(done));
	assert.equal(outboxRows(migrated).length, 0);
	assert.equal(
		showTask(another.task.id, { env: g.env, now: 5000 }).events.filter((e) => e.event.startsWith("callback.")).length,
		0,
	);
	closeDb(migrated);
	const reopened = openDb({ env: g.env });
	assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, 10);
	assert.equal(outboxRows(reopened).length, 0);
	closeDb(reopened);
});
