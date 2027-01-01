import assert from "node:assert/strict";
import test from "node:test";
import * as board from "../src/core.mjs";
import { readTaskboardClaim } from "../src/contract.mjs";
import { renderPointerBlock } from "../src/pointer.mjs";
import { tempBoard, writeFakeMailbox, writeFakePi } from "./helpers.mjs";

function fixture(t) {
	const g = tempBoard();
	t.after(g.cleanup);
	writeFakePi(g);
	writeFakeMailbox(g);
	const { env, cwd } = g;
	const db = board.openDb({ env });
	t.after(() => db.close());
	const opts = { env, now: 2000 };
	const create = (title, extra) => board.createTask({ cwd, title, ...extra }, opts).task;
	function slot(id, name, state, expiry = 3000) {
		db.prepare(`INSERT INTO task_members(task_id, member_id, cwd, state, session_id, token, expires_at, created_at, updated_at)
			SELECT id, ?, cwd, ?, ?, ?, ?, created_at, updated_at FROM tasks WHERE id=?`)
			.run(name, state, name, state === "doing" ? "secret-" + name : null, board.iso(expiry), id);
	}
	return { cwd, db, opts, create, slot };
}

test("legacy todo never becomes ready or replays as a single task; terminal history is not rewritten", async t => {
	const { cwd, db, opts, create, slot } = fixture(t);
	const input = { title: "legacy", cwd, key: "same" };
	const { id, board: name } = board.createTask(input, opts).task;
	slot(id, "one", "todo");
	assert.equal(board.createTask({ ...input, members: [] }, opts).reason, "members-retired");
	assert.equal(board.createTask(input, opts).reason, "idem-conflict");
	assert.equal(board.showTask(id, opts).task.ready, false);
	for (const filter of [{ ready: true }, { dispatchable: true }]) {
		assert.deepEqual(board.listTasks({ cwd, ...filter }, opts).tasks, []);
	}
	assert.equal(board.brief({ cwd, ...opts }).next, null);
	assert.match(renderPointerBlock(db, { board: name, now: opts.now }), /ready=0\b/);
	assert.equal(board.claimTask({ cwd, force: true }, opts).reason, "no-ready");
	assert.equal(board.claimTask({ id, force: true }, opts).reason, "members-retired");
	for (const dryRun of [true, false]) {
		const result = await board.dispatchTasks({ cwd, dryRun, transport: "headless" }, opts);
		assert.deepEqual(dryRun ? result.wouldDispatch : result.dispatched, []);
	}
	const single = create("single");
	assert.equal(board.claimTask({ cwd }, opts).task.id, single.id);
	assert.equal(board.completeTask(single.id, null, { force: true, member: "one" }, opts).reason, "members-retired");
	assert.equal(board.showTask(single.id, opts).task.state, "doing");
	assert.equal(board.showTask(id, opts).task.version, 0);
	db.prepare("UPDATE tasks SET state='done' WHERE id=?").run(id);
	db.prepare("UPDATE task_members SET state='done' WHERE task_id=?").run(id);
	assert.equal(board.rotateTasks({ cwd, keep: 0 }, opts).count, 0);
	assert.equal(board.reopenTask(id, "retry", { ...opts, force: true }).reason, "members-retired");
	assert.equal(board.showTask(id, opts).task.members_done, 1);
});

test("active, expired and frozen v11 slots retain locks, capacity and history alongside ordinary leases", t => {
	const { cwd, db, opts, create, slot } = fixture(t);
	const { id, board: name } = create("pair", { locks: ["repo"] });
	db.prepare("UPDATE tasks SET state='doing' WHERE id=?").run(id);
	slot(id, "active", "doing");
	slot(id, "old", "doing", opts.now);
	db.prepare("INSERT INTO resource_locks(resource, task_id, token) VALUES ('repo', ?, 'shared')").run(id);
	const frozen = create("frozen", { locks: ["work"] });
	db.prepare("UPDATE tasks SET state='review-required' WHERE id=?").run(frozen.id);
	slot(frozen.id, "hold", "review-required");
	db.prepare("INSERT INTO resource_locks(resource, task_id, token) VALUES ('work', ?, 'held')").run(frozen.id);
	const { lastInsertRowid: eventId } = db.prepare(`INSERT INTO events(ts, task_id, event, attempt, member_id, detail)
		VALUES (?, ?, 'lease.review_required', 0, 'hold', '{"writers":[{"memberId":"hold"}]}')`).run(board.iso(opts.now), frozen.id);
	const before = db.prepare("SELECT * FROM task_members").all();
	assert.equal(readTaskboardClaim({ sessionId: "active" }, opts).memberId, "active");
	assert.equal(readTaskboardClaim({ sessionId: "old" }, opts), null);
	const view = board.showTask(id, opts).task;
	assert.equal(view.members.find(m => m.member_id === "old").leaseExpired, true);
	assert.doesNotMatch(JSON.stringify(view), /secret-/);
	assert.equal(board.brief({ ...opts, cwd }).counts.expired, 1);
	assert.equal(board.showTask(frozen.id, opts).events.at(-1).member_id, "hold");
	assert.equal(board.touchSessionLeases("active", opts).renewed, 0);
	assert.deepEqual(board.reapExpired({ ...opts, force: true }).reaped, []);
	const force = { ...opts, force: true };
	for (const result of [
		board.claimTask({ id, force: true }, opts), board.heartbeatTask(id, "secret-active", opts),
		board.progressTask(id, "secret-active", { percent: 50 }, opts), board.updateTask(id, { title: "changed" }, opts),
		board.releaseTask(id, null, force), board.cancelTask(id, { force: true }, opts),
		board.completeTask(id, null, { force: true }, opts), board.reopenTask(id, "retry", force),
		board.advanceTask(id, "secret-active", {}, opts), board.continueTask(id, { eventId }, opts),
		board.reclaimTask(id, { ...opts, expectedVersion: 0 }),
		board.reviewTask(frozen.id, { actor: "operator", eventId, evidence: "exit" }, opts),
	]) assert.equal(result.reason, "members-retired");
	for (const resource of ["repo", "work"]) {
		board.setResourceCapacity(resource, 5, opts);
		const other = create(resource, { locks: [resource] });
		assert.equal(board.claimTask({ id: other.id, force: true }, opts).reason, "lock-busy");
	}
	assert.equal(board.listResources(opts).resources.every(r => r.used === 1), true);
	const single = create("ordinary");
	board.setBoardConfig(name, { maxParallel: 3 }, opts);
	assert.equal(board.claimTask({ id: single.id, force: true }, opts).reason, "max_parallel");
	board.setBoardConfig(name, { maxParallel: 4 }, opts);
	assert.equal(board.claimTask({ id: single.id, sessionId: "normal" }, opts).ok, true);
	assert.equal(readTaskboardClaim({ sessionId: "normal" }, opts).taskId, single.id);
	assert.deepEqual(db.prepare("SELECT * FROM task_members").all(), before);
});

test("v9 migrates once on write; v11 keeps empty callback audit storage without enqueuing", t => {
	const { db, opts, create } = fixture(t);
	const { id } = create("old");
	db.exec("DROP TABLE callback_outbox; DROP TABLE workspace_receipts; ALTER TABLE tasks DROP COLUMN model; PRAGMA user_version=9");
	assert.equal(board.showTask(id, opts).task.title, "old");
	assert.equal(db.prepare("PRAGMA user_version").get().user_version, 9);
	const { token } = board.claimTask({ id }, opts);
	assert.ok(board.completeTask(id, token, { summary: "done" }, opts).ok);
	assert.equal(db.prepare("PRAGMA user_version").get().user_version, 11);
	assert.deepEqual(db.prepare("SELECT * FROM callback_outbox").all(), []);
	assert.deepEqual(db.prepare("SELECT id FROM events WHERE event LIKE 'callback.%'").all(), []);
});
