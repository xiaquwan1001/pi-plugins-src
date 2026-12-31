// `pi-taskboard/contract` 认领有效性回归：真实临时 SQLite + 注入时钟，验证只读看板认领与源侧
// claim/reap 同口径（TTL/成员槽到期、终态/归档/释放/删除/回收），PID 回退只在一侧缺失且 procStart
// 可确认时成立，诊断可显式列出非有效项；读取不写库、不触发 reap/续租。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
	TASKBOARD_CONTRACT_API_VERSION,
	listTaskboardClaims,
	readTaskboardClaim,
	readTaskboardClaims,
	taskboardDbFile,
} from "../src/contract.mjs";
import * as contractModule from "../src/contract.mjs";
import { SCHEMA_VERSION } from "../src/db.mjs";
import {
	claimTask,
	completeTask,
	createTask,
	reapExpired,
	releaseTask,
} from "../src/core.mjs";
import { tempBoard } from "./helpers.mjs";

const HOST = "contract-test-host";

function board(t) {
	const g = tempBoard("tb-contract-live-");
	const home = path.join(g.dir, "home");
	fs.mkdirSync(home, { recursive: true });
	g.env.HOME = home;
	t.after(() => g.cleanup());
	return g;
}

function inspect(target, opts) {
	assert.equal(typeof contractModule.inspectTaskboardClaims, "function", "缺少 inspectTaskboardClaims 导出");
	return contractModule.inspectTaskboardClaims(target, opts);
}

function openRead(file, fn) {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		db.exec("PRAGMA busy_timeout=5000");
		return fn(db);
	} finally {
		db.close();
	}
}

function openWrite(file, fn) {
	const db = new DatabaseSync(file);
	try {
		db.exec("PRAGMA busy_timeout=5000");
		return fn(db);
	} finally {
		db.close();
	}
}

function sha256(file) {
	return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function snapshotDb(file) {
	return [[path.basename(file), sha256(file)]];
}

function countEvents(file, event = null) {
	return openRead(file, (db) =>
		event === null
			? Number(db.prepare("SELECT COUNT(*) AS n FROM events").get().n)
			: Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE event = ?").get(event).n),
	);
}

function tablesOf(file) {
	return openRead(file, (db) =>
		db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
			.all()
			.map((r) => r.name),
	);
}

function leaseRow(file, taskId) {
	return openRead(file, (db) => db.prepare("SELECT * FROM leases WHERE task_id = ?").get(taskId));
}

function memberRow(file, taskId, memberId) {
	return openRead(file, (db) =>
		db.prepare("SELECT * FROM task_members WHERE task_id = ? AND member_id = ?").get(taskId, memberId),
	);
}

test("真实临时 SQLite：TTL 1s 到期后默认契约为空，expires_at == now 边界与 reap 同口径，读取不改库不回收", (t) => {
	const g = board(t);
	const file = taskboardDbFile(g.env);
	const created = createTask({ title: "TTL 契约任务", cwd: g.cwd, acceptance: "ok" }, { env: g.env, now: 2000 });
	assert.equal(created.ok, true);
	const taskId = created.task.id;
	const claimed = claimTask(
		{ id: taskId, ttl: "1s", sessionId: "sid-ttl", owner: "sid-ttl", pid: 41001, procStart: "ps-ttl" },
		{ env: g.env, now: 3000, host: HOST },
	);
	assert.equal(claimed.ok, true);
	const lease = leaseRow(file, taskId);
	assert.equal(lease.expires_at, new Date(4000).toISOString());

	const before = snapshotDb(file);
	const eventsBefore = countEvents(file);

	const live = readTaskboardClaim({ sessionId: "sid-ttl" }, { env: g.env, now: 3999 });
	assert.equal(live.taskId, taskId);
	assert.equal(live.valid, true);
	assert.equal(live.status, "active");
	assert.equal(live.reason, null);
	assert.equal(live.observedAt, new Date(3999).toISOString());
	assert.equal(live.expiresAt, lease.expires_at);
	assert.equal(live.matchedBy, "sessionId");

	// 边界：reap 判定 expires_at <= now 即到期，契约同口径。
	assert.equal(readTaskboardClaim({ sessionId: "sid-ttl" }, { env: g.env, now: 4000 }), null);
	assert.deepEqual(listTaskboardClaims({ sessionId: "sid-ttl" }, { env: g.env, now: 4000 }), []);
	assert.equal(readTaskboardClaim({ sessionId: "sid-ttl" }, { env: g.env, now: 5000 }), null);

	// 诊断可显式请求非有效项并标明原因，但不混入默认认领。
	const diagnostic = listTaskboardClaims(
		{ sessionId: "sid-ttl" },
		{ env: g.env, now: 5000, includeInactive: true },
	);
	assert.equal(diagnostic.length, 1);
	assert.equal(diagnostic[0].taskId, taskId);
	assert.equal(diagnostic[0].valid, false);
	assert.equal(diagnostic[0].status, "expired");
	assert.ok(diagnostic[0].reason);
	assert.equal(diagnostic[0].expiresAt, lease.expires_at);
	assert.equal(diagnostic[0].observedAt, new Date(5000).toISOString());
	assert.deepEqual(listTaskboardClaims({ sessionId: "sid-ttl" }, { env: g.env, now: 5000 }), []);

	// 只读契约不得写库、不得触发回收事件。
	assert.deepEqual(snapshotDb(file), before);
	assert.equal(countEvents(file), eventsBefore);
	assert.equal(countEvents(file, "lease.reaped"), 0);

	// 源侧明确 reap 在完全相同的边界回收，确认契约口径与任务板一致。
	const reaped = reapExpired({ env: g.env, now: 4000, host: HOST });
	assert.equal(reaped.reaped.length, 1);
	assert.equal(reaped.reaped[0].task_id, taskId);
	assert.equal(reaped.reaped[0].reason, "expired");
	assert.equal(readTaskboardClaim({ sessionId: "sid-ttl" }, { env: g.env, now: 4000 }), null);
});

test("sessionId 命中失败不得转用 PID 命中另一会话；PID 回退需 procStart 相符，缺依据明确不可确认", (t) => {
	const g = board(t);
	const now = 100000;
	const mk = (title, sessionId, pid, procStart) => {
		const created = createTask({ title, cwd: g.cwd, acceptance: "ok" }, { env: g.env, now });
		assert.equal(created.ok, true);
		const claimed = claimTask(
			{ id: created.task.id, ttl: "30m", sessionId, owner: sessionId, pid, ...(procStart === undefined ? {} : { procStart }) },
			{ env: g.env, now: now + 1, host: HOST },
		);
		assert.equal(claimed.ok, true);
		return created.task.id;
	};
	const oldId = mk("旧会话租约", "sid-old", 42420, "start-old");
	const otherId = mk("另一会话租约", "sid-other", 53530, "start-other");
	const noStartId = mk("缺 procStart 租约", "sid-no-start", 62620, undefined);

	// 同 PID、同 procStart、新 sessionId：不返回旧会话租约，也不因给了 sessionId 而回退 PID。
	assert.equal(readTaskboardClaim({ sessionId: "sid-new", pid: 42420, procStart: "start-old" }, { env: g.env, now: now + 10 }), null);
	assert.equal(readTaskboardClaim({ sessionId: "sid-new", pid: 53530, procStart: "start-other" }, { env: g.env, now: now + 10 }), null);
	assert.deepEqual(listTaskboardClaims({ sessionId: "sid-new" }, { env: g.env, now: now + 10 }), []);

	// 未提供 sessionId 时允许按 PID + 相符 procStart 命中（包括数据库里带旧 sessionId 的行）。
	const byPid = readTaskboardClaim({ pid: 42420, procStart: "start-old" }, { env: g.env, now: now + 10 });
	assert.equal(byPid.taskId, oldId);
	assert.equal(byPid.sessionId, "sid-old");
	assert.equal(byPid.matchedBy, "pid");
	assert.equal(byPid.valid, true);
	assert.equal(byPid.status, "active");
	assert.equal(byPid.expiresAt, leaseRow(taskboardDbFile(g.env), oldId).expires_at);

	// PID 复用负例：同 pid 但 procStart 不符不命中，诊断标明 pid-reuse。
	assert.equal(readTaskboardClaim({ pid: 42420, procStart: "start-reused" }, { env: g.env, now: now + 10 }), null);
	const reused = listTaskboardClaims({ pid: 42420, procStart: "start-reused" }, { env: g.env, now: now + 10, includeInactive: true });
	assert.equal(reused.length, 1);
	assert.equal(reused[0].taskId, oldId);
	assert.equal(reused[0].valid, false);
	assert.equal(reused[0].status, "pid-reuse");
	assert.equal(reused[0].reason, "proc-start-mismatch");

	// 缺判活依据：调用方无 procStart / 源无 procStart 都不得猜测命中。
	assert.equal(readTaskboardClaim({ pid: 42420 }, { env: g.env, now: now + 10 }), null);
	const missingCaller = listTaskboardClaims({ pid: 42420 }, { env: g.env, now: now + 10, includeInactive: true });
	assert.equal(missingCaller[0].valid, false);
	assert.equal(missingCaller[0].status, "unconfirmed");
	assert.equal(missingCaller[0].reason, "proc-start-missing-caller");
	assert.equal(readTaskboardClaim({ pid: 62620, procStart: "any-start" }, { env: g.env, now: now + 10 }), null);
	const missingSource = listTaskboardClaims({ pid: 62620, procStart: "any-start" }, { env: g.env, now: now + 10, includeInactive: true });
	assert.equal(missingSource[0].valid, false);
	assert.equal(missingSource[0].status, "unconfirmed");
	assert.equal(missingSource[0].reason, "proc-start-missing-source");
	assert.equal(readTaskboardClaim({ pid: 62620 }, { env: g.env, now: now + 10 }), null);

	// sessionId 路径不要求 procStart，精确命中优先于错误 PID。
	assert.equal(readTaskboardClaim({ sessionId: "sid-no-start" }, { env: g.env, now: now + 10 }).taskId, noStartId);
	assert.equal(readTaskboardClaim({ sessionId: "sid-old", pid: 1, procStart: "wrong" }, { env: g.env, now: now + 10 }).taskId, oldId);
	assert.equal(readTaskboardClaim({ sessionId: "sid-old" }, { env: g.env, now: now + 10 }).matchedBy, "sessionId");
	assert.equal(readTaskboardClaim({ sessionId: "sid-other" }, { env: g.env, now: now + 10 }).taskId, otherId);
});

test("终态、归档、已释放/残留租约、删除任务与已回收/非 doing 成员槽均不返回；doing 有效任务和成员槽正常返回", (t) => {
	const g = board(t);
	const file = taskboardDbFile(g.env);
	const now = 200000;
	const mkClaim = (title, sessionId, pid, procStart) => {
		const created = createTask({ title, cwd: g.cwd, acceptance: "ok" }, { env: g.env, now });
		assert.equal(created.ok, true);
		const claimed = claimTask(
			{ id: created.task.id, ttl: "30m", sessionId, owner: sessionId, pid, procStart },
			{ env: g.env, now: now + 1, host: HOST },
		);
		assert.equal(claimed.ok, true);
		return { taskId: created.task.id, token: claimed.token };
	};

	const active = mkClaim("有效 doing", "sid-active", 70010, "ps-active");
	const terminal = mkClaim("终态任务", "sid-done", 70020, "ps-done");
	const completed = completeTask(
		terminal.taskId,
		terminal.token,
		{ gate: "pass", summary: "done", evidence: "ok" },
		{ env: g.env, now: now + 2, host: HOST },
	);
	assert.equal(completed.ok, true);

	const archived = mkClaim("归档任务", "sid-archived", 70030, "ps-archived");
	openWrite(file, (db) => db.prepare("UPDATE tasks SET archived_at = ? WHERE id = ?").run(new Date(now + 3).toISOString(), archived.taskId));

	const released = mkClaim("已释放任务", "sid-released", 70040, "ps-released");
	const rel = releaseTask(released.taskId, released.token, { env: g.env, now: now + 4, host: HOST });
	assert.equal(rel.ok, true);

	// 残留租约但任务已回 todo（例如被外部恢复）：按任务状态视为已释放。
	const lingering = mkClaim("残留租约任务", "sid-lingering", 70050, "ps-lingering");
	openWrite(file, (db) => db.prepare("UPDATE tasks SET state = 'todo' WHERE id = ?").run(lingering.taskId));

	// 成员槽：有效 doing 槽、已回收槽、残留 session 但已非 doing 的槽。
	const multi = createTask(
		{ title: "成员任务", cwd: g.cwd, acceptance: "ok", members: [{ id: "w1" }, { id: "w2" }] },
		{ env: g.env, now },
	);
	assert.equal(multi.ok, true);
	const memberActive = claimTask(
		{ id: multi.task.id, member: "w1", ttl: "30m", sessionId: "sid-member", owner: "sid-member", pid: 80010, procStart: "ps-member" },
		{ env: g.env, now: now + 1, host: HOST },
	);
	assert.equal(memberActive.ok, true);

	const multiReap = createTask(
		{ title: "成员回收任务", cwd: g.cwd, acceptance: "ok", members: [{ id: "r1" }] },
		{ env: g.env, now },
	);
	const memberReap = claimTask(
		{ id: multiReap.task.id, member: "r1", ttl: "1s", sessionId: "sid-member-reap", owner: "sid-member-reap", pid: 80020, procStart: "ps-member-reap" },
		{ env: g.env, now: now + 1, host: HOST },
	);
	assert.equal(memberReap.ok, true);
	const memberLease = memberRow(file, multiReap.task.id, "r1");
	assert.equal(Date.parse(memberLease.expires_at), now + 1 + 1000);
	const reaped = reapExpired({ env: g.env, now: now + 1 + 1000, host: HOST });
	assert.ok(reaped.reaped.some((r) => r.member_id === "r1"));

	const multiLingering = createTask(
		{ title: "成员残留槽任务", cwd: g.cwd, acceptance: "ok", members: [{ id: "l1" }] },
		{ env: g.env, now },
	);
	const memberLingering = claimTask(
		{ id: multiLingering.task.id, member: "l1", ttl: "30m", sessionId: "sid-member-todo", owner: "sid-member-todo", pid: 80030, procStart: "ps-member-todo" },
		{ env: g.env, now: now + 1, host: HOST },
	);
	assert.equal(memberLingering.ok, true);
	openWrite(file, (db) =>
		db.prepare("UPDATE task_members SET state = 'todo' WHERE task_id = ? AND member_id = ?").run(multiLingering.task.id, "l1"),
	);

	// 删除任务但留下孤立租约：默认不返回，诊断标明 task-deleted（在最后一次 reap 之后模拟，避免源侧顺手清理孤儿租约）。
	const deleted = mkClaim("删除任务", "sid-deleted", 70060, "ps-deleted");
	openWrite(file, (db) => db.prepare("DELETE FROM tasks WHERE id = ?").run(deleted.taskId));

	// 有效 doing 任务与成员槽正常返回。
	const activeClaim = readTaskboardClaim({ sessionId: "sid-active" }, { env: g.env, now: now + 10 });
	assert.equal(activeClaim.taskId, active.taskId);
	assert.equal(activeClaim.valid, true);
	assert.equal(activeClaim.status, "active");
	assert.equal(activeClaim.matchedBy, "sessionId");

	const memberClaim = readTaskboardClaim({ sessionId: "sid-member" }, { env: g.env, now: now + 10 });
	assert.equal(memberClaim.taskId, multi.task.id);
	assert.equal(memberClaim.memberId, "w1");
	assert.equal(memberClaim.valid, true);
	assert.equal(memberClaim.status, "active");
	assert.equal(memberClaim.expiresAt, memberRow(file, multi.task.id, "w1").expires_at);
	const memberByPid = readTaskboardClaim({ pid: 80010, procStart: "ps-member" }, { env: g.env, now: now + 10 });
	assert.equal(memberByPid.taskId, multi.task.id);
	assert.equal(memberByPid.memberId, "w1");
	assert.equal(memberByPid.matchedBy, "pid");

	// 非有效项默认一律不返回。
	for (const sid of ["sid-done", "sid-archived", "sid-released", "sid-lingering", "sid-deleted", "sid-member-reap", "sid-member-todo"]) {
		assert.equal(readTaskboardClaim({ sessionId: sid }, { env: g.env, now: now + 10 }), null, `默认认领不应包含 ${sid}`);
		assert.deepEqual(listTaskboardClaims({ sessionId: sid }, { env: g.env, now: now + 10 }), []);
	}
	assert.equal(readTaskboardClaim({ pid: 80020, procStart: "ps-member-reap" }, { env: g.env, now: now + 10 }), null);
	assert.equal(readTaskboardClaim({ pid: 80030, procStart: "ps-member-todo" }, { env: g.env, now: now + 10 }), null);

	// 诊断视图标明原因。
	const diagLingering = listTaskboardClaims({ sessionId: "sid-lingering" }, { env: g.env, now: now + 10, includeInactive: true });
	assert.equal(diagLingering.length, 1);
	assert.equal(diagLingering[0].valid, false);
	assert.equal(diagLingering[0].status, "released");

	const diagDeleted = listTaskboardClaims({ sessionId: "sid-deleted" }, { env: g.env, now: now + 10, includeInactive: true });
	assert.equal(diagDeleted.length, 1);
	assert.equal(diagDeleted[0].valid, false);
	assert.equal(diagDeleted[0].status, "deleted");
	assert.equal(diagDeleted[0].reason, "task-deleted");

	const diagMemberTodo = listTaskboardClaims({ sessionId: "sid-member-todo" }, { env: g.env, now: now + 10, includeInactive: true });
	assert.equal(diagMemberTodo.length, 1);
	assert.equal(diagMemberTodo[0].valid, false);
	assert.equal(diagMemberTodo[0].status, "released");
	assert.ok(diagMemberTodo[0].reason);

	// 明确只返回有效项时集合中只有 active + member。
	assert.deepEqual(
		listTaskboardClaims({ sessionId: "sid-active" }, { env: g.env, now: now + 10 }).map((c) => c.taskId),
		[active.taskId],
	);
});

test("batch selects exactly the single-read results, even across chunks and PID reuse", t => {
	const { cwd, env } = board(t);
	const opts = { env, now: 1000, host: HOST };
	const { id } = createTask({ cwd, title: "worker" }, opts).task;
	const team = createTask({ cwd, title: "team", members: [{ id: "slot" }] }, opts).task;
	const expired = createTask({ cwd, title: "old" }, opts).task;
	assert.ok(claimTask({ id, sessionId: "A", pid: 91000, procStart: "p1" }, opts).ok);
	assert.ok(claimTask({ id: team.id, member: "slot", sessionId: "B", pid: 91000, procStart: "p2" }, opts).ok);
	assert.ok(claimTask({ id: expired.id, sessionId: "C", ttl: "1s" }, opts).ok);
	const targets = [
		{ sessionId: "A" }, { sessionId: "B" }, { sessionId: "C" }, { sessionId: "A" }, {},
		{ pid: 91000, procStart: "p1" }, { pid: 91000, procStart: "p2" }, { pid: 91000, procStart: "old" },
		{ pid: 91000 }, { sessionId: "other", pid: 91000, procStart: "p1" },
	];
	let ticks = 0;
	const padding = Array.from({ length: 501 }, (_, i) => ({ sessionId: "absent-" + i }));
	const rows = readTaskboardClaims([...padding, ...targets], { env, now: () => 2000 + ticks++ });
	assert.equal(ticks, 1);
	assert.ok(rows.slice(0, padding.length).every(r => r === null));
	const hits = rows.slice(padding.length);
	assert.deepEqual(hits.map(r => r?.taskId ?? null), [id, team.id, null, id, null, id, team.id, null, null, null]);
	assert.equal(hits[6].memberId, "slot");
	assert.deepEqual(hits, targets.map(target => readTaskboardClaim(target, { env, now: 2000 })));
	const diagnostic = { env, now: 2000, includeInactive: true };
	assert.deepEqual(readTaskboardClaims(targets, diagnostic), targets.map(target => readTaskboardClaim(target, diagnostic)));
});

test("schema 识别：现行/旧 v9 库只读正常，未知更高版本返回不可用状态且不建表不写库", (t) => {
	const g = board(t);
	const file = taskboardDbFile(g.env);
	const created = createTask({ title: "schema 任务", cwd: g.cwd, acceptance: "ok" }, { env: g.env, now: 1000 });
	assert.equal(created.ok, true);
	const claimed = claimTask(
		{ id: created.task.id, ttl: "30m", sessionId: "sid-schema", owner: "sid-schema", pid: 91000, procStart: "ps-schema" },
		{ env: g.env, now: 1001, host: HOST },
	);
	assert.equal(claimed.ok, true);

	const currentSnapshot = inspect({ sessionId: "sid-schema" }, { env: g.env, now: 1002 });
	assert.equal(currentSnapshot.available, true);
	assert.equal(currentSnapshot.status, "ok");
	assert.equal(currentSnapshot.schemaVersion, SCHEMA_VERSION);
	assert.equal(currentSnapshot.claims.length, 1);
	assert.equal(currentSnapshot.claims[0].valid, true);
	assert.equal(currentSnapshot.observedAt, new Date(1002).toISOString());

	// 旧 v9 库（尚无 v10 的 callback_outbox）：只读正常读取，不迁移不写库。
	openWrite(file, (db) => {
		db.exec("DROP TABLE IF EXISTS callback_outbox");
		db.exec("PRAGMA user_version = 9");
	});
	const v9Before = snapshotDb(file);
	const v9 = inspect({ sessionId: "sid-schema" }, { env: g.env, now: 1002 });
	assert.equal(v9.available, true);
	assert.equal(v9.status, "ok");
	assert.equal(v9.schemaVersion, 9);
	assert.equal(v9.claims.length, 1);
	assert.equal(v9.claims[0].taskId, created.task.id);
	const targets = [{ sessionId: "sid-schema" }, { sessionId: "other" }];
	assert.deepEqual(readTaskboardClaims(targets, { env: g.env, now: 1002 }), [v9.claims[0], null]);
	assert.deepEqual(snapshotDb(file), v9Before);
	assert.equal(openRead(file, (db) => Number(db.prepare("PRAGMA user_version").get().user_version)), 9);

	// 未知更高 schema：明确不可用状态，不建表不写库，list/read 不抛错。
	const futureVersion = SCHEMA_VERSION + 1;
	openWrite(file, (db) => db.exec(`PRAGMA user_version = ${futureVersion}`));
	const before = snapshotDb(file);
	const tablesBefore = tablesOf(file);
	const eventsBefore = countEvents(file);
	const future = inspect({ sessionId: "sid-schema" }, { env: g.env, now: 1002, includeInactive: true });
	assert.equal(future.available, false);
	assert.equal(future.status, "unavailable");
	assert.equal(future.reason, "unsupported-schema");
	assert.equal(future.schemaVersion, futureVersion);
	assert.equal(future.supportedSchemaVersion, SCHEMA_VERSION);
	assert.equal(future.observedAt, new Date(1002).toISOString());
	assert.deepEqual(future.claims, []);
	assert.deepEqual(readTaskboardClaims(targets, { env: g.env, now: 1002 }), [null, null]);
	assert.deepEqual(listTaskboardClaims({ sessionId: "sid-schema" }, { env: g.env, now: 1002 }), []);
	assert.equal(readTaskboardClaim({ sessionId: "sid-schema" }, { env: g.env, now: 1002 }), null);
	assert.deepEqual(snapshotDb(file), before);
	assert.deepEqual(tablesOf(file), tablesBefore);
	assert.equal(countEvents(file), eventsBefore);
	assert.equal(openRead(file, (db) => Number(db.prepare("PRAGMA user_version").get().user_version)), futureVersion);

	// 缺库只读 fail-open，不创建状态根或 db 文件。
	const missingEnv = { ...g.env, PI_TASKBOARD_STATE: path.join(g.dir, "state-missing") };
	assert.equal(readTaskboardClaim({ sessionId: "sid-schema" }, { env: missingEnv, now: 1002 }), null);
	assert.deepEqual(listTaskboardClaims({ sessionId: "sid-schema" }, { env: missingEnv, now: 1002 }), []);
	assert.deepEqual(readTaskboardClaims(targets, { env: missingEnv, now: 1002 }), [null, null]);
	const missing = inspect({ sessionId: "sid-schema" }, { env: missingEnv, now: 1002 });
	assert.equal(missing.available, false);
	assert.equal(missing.status, "unavailable");
	assert.equal(missing.reason, "missing-db");
	assert.equal(fs.existsSync(taskboardDbFile(missingEnv)), false);

	assert.equal(TASKBOARD_CONTRACT_API_VERSION, 2);
});
