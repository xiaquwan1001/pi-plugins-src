import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.mjs";

import { cli, tempBoard } from "./helpers.mjs";
import {
	blockTask,
	claimTask,
	completeTask,
	createTask,
	listTasks,
	progressTask,
	rotateTasks,
	setBoardConfig,
	showTask,
	updateTask,
	brief,
} from "../src/core.mjs";
import { POINTER_BEGIN, POINTER_END, pointerCommand, renderPointerBlock } from "../src/pointer.mjs";

function ctx(t) {
	const g = tempBoard();
	t.after(() => g.cleanup());
	return g;
}

test("level: p0..p3 validation, ordering (priority then level), filter", (t) => {
	const { env, cwd } = ctx(t);
	const now = 1000;
	const low = createTask({ title: "low", cwd, level: "p3" }, { env, now });
	assert.equal(low.ok, true);
	assert.equal(low.task.level, "p3");
	const high = createTask({ title: "high", cwd, level: "P1" }, { env, now });
	assert.equal(high.task.level, "p1");
	const p0 = createTask({ title: "crit", cwd, level: "p0" }, { env, now });
	const prio = createTask({ title: "prio", cwd, priority: 5, level: "p3" }, { env, now });
	const bad = createTask({ title: "bad", cwd, level: "urgent" }, { env, now });
	assert.equal(bad.ok, false);
	assert.equal(bad.reason, "invalid-level");

	const listed = listTasks({ cwd }, { env, now });
	assert.deepEqual(
		listed.tasks.map((x) => x.id),
		[prio.task.id, p0.task.id, high.task.id, low.task.id],
	);
	const onlyP0 = listTasks({ cwd, level: "p0" }, { env, now });
	assert.deepEqual(onlyP0.tasks.map((x) => x.id), [p0.task.id]);
	const invalidFilter = listTasks({ cwd, level: "nope" }, { env, now });
	assert.equal(invalidFilter.ok, false);
	assert.equal(invalidFilter.reason, "invalid-level");
});

test("timeliness: due/expires parse, overdue/stale flags, stale claim skip and update renew", (t) => {
	const { env, cwd } = ctx(t);
	// 夹具日期用明确未来（2030），避免临近真实当天的 dueAt 把「创建时未过期」断言变成时间炸弹。
	const t0 = Date.parse("2030-01-01T00:00:00.000Z");
	const created = createTask(
		{ title: "due soon", cwd, level: "p1", dueAt: "2030-01-02", expiresAt: "2030-01-03T00:00:00Z" },
		{ env, now: t0 },
	);
	assert.equal(created.ok, true);
	assert.equal(created.task.due_at, "2030-01-02T00:00:00.000Z");
	assert.equal(created.task.expires_at, "2030-01-03T00:00:00.000Z");
	assert.equal(created.task.overdue, false);
	assert.equal(created.task.stale, false);

	const badDue = createTask({ title: "bad", cwd, dueAt: "tomorrow" }, { env, now: t0 });
	assert.equal(badDue.ok, false);
	assert.equal(badDue.reason, "invalid-due-at");
	const badExp = createTask({ title: "bad", cwd, expiresAt: "not-a-date" }, { env, now: t0 });
	assert.equal(badExp.ok, false);
	assert.equal(badExp.reason, "invalid-expires-at");

	const tAfterDue = Date.parse("2030-01-02T12:00:00Z");
	const listed = listTasks({ cwd }, { env, now: tAfterDue });
	const cur = listed.tasks.find((x) => x.id === created.task.id);
	assert.equal(cur.overdue, true);
	assert.equal(cur.stale, false);
	assert.equal(cur.ready, true);
	assert.equal(listTasks({ cwd, due: true }, { env, now: tAfterDue }).tasks.length, 1);
	assert.equal(listTasks({ cwd, due: true }, { env, now: t0 }).tasks.length, 0);

	const tStale = Date.parse("2030-01-03T00:00:01Z");
	const staleList = listTasks({ cwd, stale: true }, { env, now: tStale });
	assert.deepEqual(staleList.tasks.map((x) => x.id), [created.task.id]);
	const auto = claimTask({ cwd }, { env, now: tStale });
	assert.equal(auto.ok, false);
	assert.equal(auto.reason, "no-ready");
	const byId = claimTask({ id: created.task.id }, { env, now: tStale });
	assert.equal(byId.ok, false);
	assert.equal(byId.reason, "task-stale");

	const renewed = updateTask(created.task.id, { expiresAt: "2030-01-04T00:00:00Z" }, { env, now: tStale, actor: "tester" });
	assert.equal(renewed.ok, true);
	assert.equal(renewed.task.expires_at, "2030-01-04T00:00:00.000Z");
	const claimed = claimTask({ cwd }, { env, now: tStale });
	assert.equal(claimed.ok, true);
	assert.equal(claimed.task.id, created.task.id);
});

test("progress/note persists progress_note; update metadata fields and clearing", (t) => {
	const { env, cwd } = ctx(t);
	const now = 5000;
	const created = createTask({ title: "work", cwd, dueAt: "2026-12-18" }, { env, now });
	const claimed = claimTask({ id: created.task.id }, { env, now });
	const p = progressTask(created.task.id, claimed.token, { percent: 40, note: "跑了一半" }, { env, now: now + 1 });
	assert.equal(p.ok, true);
	assert.equal(p.task.progress, 40);
	assert.equal(p.task.progress_note, "跑了一半");
	const noteOnly = progressTask(created.task.id, claimed.token, { note: "卡在编译" }, { env, now: now + 2 });
	assert.equal(noteOnly.task.progress_note, "卡在编译");
	assert.equal(noteOnly.task.progress, 40);
	const shown = showTask(created.task.id, { env, now: now + 2 });
	assert.equal(shown.task.progress_note, "卡在编译");

	const upd = updateTask(created.task.id, { level: "p0", priority: 9, title: "renamed", dueAt: "none" }, { env, now: now + 3, actor: "x" });
	assert.equal(upd.ok, true);
	assert.equal(upd.task.level, "p0");
	assert.equal(upd.task.priority, 9);
	assert.equal(upd.task.title, "renamed");
	assert.equal(upd.task.due_at, null);
	const events = showTask(created.task.id, { env, now: now + 3 }).events.map((e) => e.event);
	assert.ok(events.includes("update"));
	const none = updateTask(created.task.id, {}, { env, now });
	assert.equal(none.ok, false);
	assert.equal(none.reason, "invalid-input");
});

test("rotate: archives old terminal tasks beyond keep window; list hides, show/list --archived still read; idempotent", (t) => {
	const { env, cwd } = ctx(t);
	const day = 86400 * 1000;
	const base = Date.parse("2026-12-01T00:00:00Z");
	const ids = [];
	for (let i = 0; i < 4; i += 1) {
		const at = base + i * day;
		const created = createTask({ title: `done-${i}`, cwd }, { env, now: at });
		const claimed = claimTask({ id: created.task.id }, { env, now: at + 1000 });
		const done = completeTask(created.task.id, claimed.token, { summary: `ok ${i}` }, { env, now: at + 2000 });
		assert.equal(done.ok, true);
		ids.push(created.task.id);
	}
	const now = base + 20 * day;
	// keep=2 only: newest 2 kept, oldest 2 archived
	const r1 = rotateTasks({ cwd, keep: 2 }, { env, now });
	assert.equal(r1.ok, true);
	assert.equal(r1.count, 2);
	assert.deepEqual(r1.rotated.sort(), [ids[0], ids[1]].sort());
	const listed = listTasks({ cwd, all: true }, { env, now });
	assert.deepEqual(listed.tasks.map((x) => x.id).sort(), [ids[2], ids[3]].sort());
	const archivedList = listTasks({ cwd, all: true, archived: true }, { env, now });
	assert.equal(archivedList.tasks.length, 4);
	const shown = showTask(ids[0], { env, now });
	assert.equal(shown.ok, true);
	assert.equal(shown.task.archived, true);
	const r2 = rotateTasks({ cwd, keep: 2 }, { env, now });
	assert.equal(r2.count, 0);
	// archived task cannot be updated/reopened
	const retry = updateTask(ids[0], { level: "p0" }, { env, now });
	assert.equal(retry.ok, false);
	assert.equal(retry.reason, "task-archived");
	const reopen = cli(env, ["retry", ids[0], "--json"]);
	assert.equal(reopen.json.ok, false);
	assert.equal(reopen.json.reason, "task-archived");
	assert.equal(reopen.code, 3);

	// older-than only: with keep default 0, a fresh done stays untouched
	const c2 = createTask({ title: "fresh", cwd }, { env, now });
	const cl2 = claimTask({ id: c2.task.id }, { env, now });
	completeTask(c2.task.id, cl2.token, { summary: "ok" }, { env, now: now + 1000 });
	const r3 = rotateTasks({ cwd, olderThan: 1 }, { env, now: now + 2000 });
	assert.equal(r3.count, 2); // the two kept from before are older than 1 day; fresh stays
	const stillThere = listTasks({ cwd, all: true, archived: true }, { env, now: now + 2000 });
	assert.ok(stillThere.tasks.some((x) => x.id === c2.task.id && !x.archived));
});

test("pointer: generated block preserves outside text, --check detects drift, dry-run no write, auto-refresh on mutations", (t) => {
	const { env, cwd, dir } = ctx(t);
	const file = path.join(dir, "POINTER.md");
	fs.writeFileSync(file, "# 手写头\n\n外部内容逐字保留。\n\n<!-- BEGIN generated:taskboard-pointer -->\n旧内容\n<!-- END generated:taskboard-pointer -->\n\n尾注保留\n");

	const now = 10_000;
	const created = createTask({ title: "指针任务", cwd, level: "p1", dueAt: "2026-12-18" }, { env, now });
	const claimed = claimTask({ id: created.task.id }, { env, now: now + 1 });
	progressTask(created.task.id, claimed.token, { percent: 30, note: "进度描述ABC" }, { env, now: now + 2 });

	const dry = pointerCommand({ env, now: now + 3, file, mode: "dry-run" });
	assert.equal(dry.ok, true);
	assert.equal(dry.changed, true);
	assert.match(dry.diff, /指针任务/);
	assert.match(fs.readFileSync(file, "utf8"), /旧内容/);

	const wr = pointerCommand({ env, now: now + 3, file, mode: "write" });
	assert.equal(wr.ok, true);
	assert.equal(wr.changed, true);
	const text = fs.readFileSync(file, "utf8");
	assert.ok(text.startsWith("# 手写头\n\n外部内容逐字保留。\n\n"));
	assert.ok(text.includes(POINTER_BEGIN) && text.includes(POINTER_END));
	assert.ok(text.includes("进度描述ABC"));
	assert.ok(text.includes("p1"));
	assert.ok(text.includes("2026-12-18T00:00:00.000Z"));
	assert.ok(text.endsWith("\n尾注保留\n"));
	assert.equal(text.includes("旧内容"), false);

	// same DB state => byte-idempotent
	const checkOk = pointerCommand({ env, now: now + 99, file, mode: "check" });
	assert.equal(checkOk.ok, true);
	const wr2 = pointerCommand({ env, now: now + 99, file, mode: "write" });
	assert.equal(wr2.changed, false);

	// drift detection
	fs.writeFileSync(file, text.replace("进度描述ABC", "被手改"));
	const checkBad = pointerCommand({ env, now: now + 100, file, mode: "check" });
	assert.equal(checkBad.ok, false);
	assert.equal(checkBad.exitCode, 1);
	assert.equal(checkBad.reason, "pointer-drift");
	// missing file is also drift (not a silent pass)
	const missing = pointerCommand({ env, now: now + 100, file: path.join(dir, "MISSING.md"), mode: "check" });
	assert.equal(missing.ok, false);
	assert.equal(missing.code, undefined);
	assert.equal(missing.exitCode, 1);

	// auto-refresh: configure board pointer_file; next mutation updates the block
	const board = created.task.board;
	const cfg = setBoardConfig(board, { pointerFile: file }, { env, now: now + 101 });
	assert.equal(cfg.ok, true);
	assert.equal(cfg.config.pointer_file, file);
	completeTask(created.task.id, claimed.token, { summary: "完成落账" }, { env, now: now + 102 });
	const afterDone = fs.readFileSync(file, "utf8");
	assert.ok(afterDone.includes("完成落账"));
	assert.ok(afterDone.includes("最近完成"));
	assert.equal(afterDone.includes("被手改"), false);
	const checkAfter = pointerCommand({ env, now: now + 103, file, mode: "check" });
	assert.equal(checkAfter.ok, true);

	// malformed markers are surfaced (exit 1), not silently appended
	const badFile = path.join(dir, "BAD.md");
	fs.writeFileSync(badFile, `# X\n\n${POINTER_BEGIN}\norphan\n`);
	const malformed = pointerCommand({ env, now: now + 104, file: badFile, mode: "write" });
	assert.equal(malformed.ok, false);
	assert.equal(malformed.reason, "pointer-malformed");
	assert.equal(malformed.exitCode, 1);

	// CLI surface: index --check exit 0 / 1, rotate, update
	const cliCheck = cli(env, ["index", "--file", file, "--cwd", cwd, "--check", "--json"]);
	assert.equal(cliCheck.code, 0);
	const cliShow = cli(env, ["show", created.task.id, "--json"]);
	assert.equal(cliShow.json.task.archived, false);
	const cliRotate = cli(env, ["rotate", "--cwd", cwd, "--keep", "0", "--json"], { cwd });
	assert.equal(cliRotate.code, 0);
	assert.equal(cliRotate.json.count, 1);
	const cliUpd = cli(env, ["update", created.task.id, "--level", "p3", "--json"]);
	assert.equal(cliUpd.json.ok, false);
	assert.equal(cliUpd.json.reason, "task-archived");
	assert.equal(cliUpd.code, 3);
});

test("pointer auto-refresh: never recreates a deleted pointer file; explicit index/config may create", (t) => {
	const { env, cwd, dir } = ctx(t);
	const file = path.join(dir, "POINTS.md");
	const created = createTask({ title: "inactive 项目任务", cwd }, { env, now: 1000 });
	const board = created.task.board;

	// explicit config creates only this board's pointer file
	setBoardConfig(board, { pointerFile: file }, { env, now: 1001 });
	assert.equal(fs.existsSync(file), true);

	// user deletes pointer file from an inactive project: later mutations must not bring it back
	fs.rmSync(file);
	updateTask(created.task.id, { level: "p1" }, { env, now: 1002 });
	assert.equal(fs.existsSync(file), false, "auto-refresh must not recreate a missing pointer file");

	// explicit index --write is still allowed to create it
	const wr = pointerCommand({ env, now: 1003, file, mode: "write" });
	assert.equal(wr.changed, true);
	assert.equal(fs.existsSync(file), true);

	// env fallback also must not create missing global pointer files during mutations
	const envFile = path.join(dir, "ENV.md");
	const env2 = { ...env, PI_TASKBOARD_POINTER_FILE: envFile };
	updateTask(created.task.id, { priority: 3 }, { env: env2, now: 1004 });
	assert.equal(fs.existsSync(envFile), false);
});

test("pointer: 不再创建项目 .pi/taskboard-pointer.md；历史 .pi 指针配置迁移到插件状态根", (t) => {
	const { env, cwd } = ctx(t);
	const now = 20_000;
	const created = createTask({ title: "legacy pointer", cwd }, { env, now });
	const board = created.task.board;
	const legacyDir = path.join(cwd, ".pi");
	const legacyFile = path.join(legacyDir, "taskboard-pointer.md");
	const stateFile = path.join(env.PI_TASKBOARD_STATE, "pointers", `${board}.md`);

	// 历史配置指向项目 .pi，且旧文件不存在：迁移配置但不新建状态指针文件，更不创建项目 .pi
	let db = openDb({ env });
	db.prepare(
		"INSERT INTO board_config(board, pointer_file) VALUES (?, ?) ON CONFLICT(board) DO UPDATE SET pointer_file = excluded.pointer_file",
	).run(board, legacyFile);
	db.close();
	updateTask(created.task.id, { level: "p1" }, { env, now: now + 1 });
	assert.equal(fs.existsSync(legacyFile), false, "不得创建项目 .pi/taskboard-pointer.md");
	assert.equal(fs.existsSync(legacyDir), false, "不得创建项目 .pi 目录");
	db = openDb({ env });
	const migratedRow = db.prepare("SELECT pointer_file FROM board_config WHERE board = ?").get(board);
	db.close();
	assert.equal(migratedRow.pointer_file, stateFile, "board_config 迁移到 <stateRoot>/pointers/<board>.md");
	assert.equal(fs.existsSync(stateFile), false, "旧文件不存在时自动刷新不新建状态指针");

	// 旧文件存在：内容迁到状态根（保留块外文本），旧文件原样保留由外部清理
	fs.mkdirSync(legacyDir, { recursive: true });
	const legacyContent = "# 手写头\n\n旧块外文本\n";
	fs.writeFileSync(legacyFile, legacyContent);
	db = openDb({ env });
	db.prepare("UPDATE board_config SET pointer_file = ? WHERE board = ?").run(legacyFile, board);
	db.close();
	updateTask(created.task.id, { level: "p2" }, { env, now: now + 2 });
	assert.equal(fs.readFileSync(legacyFile, "utf8"), legacyContent, "插件不改写/不删除项目 .pi 旧文件");
	const migrated = fs.readFileSync(stateFile, "utf8");
	assert.ok(migrated.startsWith(legacyContent));
	assert.ok(migrated.includes(POINTER_BEGIN) && migrated.includes("legacy pointer"));

	// config 显式把 pointerFile 设到项目 .pi：拒绝且不落盘
	const badTarget = path.join(cwd, ".pi", "other-pointer.md");
	const bad = setBoardConfig(board, { pointerFile: badTarget }, { env, now: now + 3 });
	assert.equal(bad.ok, false);
	assert.equal(bad.reason, "invalid-pointer-file");
	assert.equal(fs.existsSync(badTarget), false);

	// 显式 index --file 指向项目 .pi：写到状态根，不写项目 .pi
	const idx = pointerCommand({ env, now: now + 4, board, file: legacyFile, mode: "write" });
	assert.equal(idx.ok, true);
	assert.equal(idx.file, stateFile);
	assert.equal(fs.readFileSync(legacyFile, "utf8"), legacyContent);

	// env 兜底指向项目 .pi：重定向到 <stateRoot>/POINTER.md，不写项目 .pi
	const envTarget = path.join(cwd, ".pi", "env-pointer.md");
	const envIdx = pointerCommand({ env: { ...env, PI_TASKBOARD_POINTER_FILE: envTarget }, now: now + 5, mode: "write" });
	assert.equal(envIdx.ok, true);
	assert.equal(envIdx.file, path.join(env.PI_TASKBOARD_STATE, "POINTER.md"));
	assert.equal(fs.existsSync(envTarget), false);
});

test("brief: reports overdue/stale/blocked/archived counts; CLI text includes counters", (t) => {
	const { env, cwd } = ctx(t);
	const now = Date.parse("2026-12-17T12:00:00Z");
	const a = createTask({ title: "overdue", cwd, dueAt: "2026-12-16" }, { env, now });
	const b = createTask({ title: "stale", cwd, expiresAt: "2026-12-16" }, { env, now });
	const c = createTask({ title: "blocked", cwd }, { env, now });
	const cc = claimTask({ id: c.task.id }, { env, now });
	assert.equal(blockTask(c.task.id, cc.token, { needs: "等人批" }, { env, now }).ok, true);
	const d = createTask({ title: "done-one", cwd }, { env, now });
	const dc = claimTask({ id: d.task.id }, { env, now });
	completeTask(d.task.id, dc.token, { summary: "ok" }, { env, now });
	rotateTasks({ cwd, keep: 0, olderThan: 0 }, { env, now });

	const res = brief({ env, cwd, now });
	assert.equal(res.ok, true);
	assert.equal(res.overdue.length, 1);
	assert.equal(res.stale.length, 1);
	assert.equal(res.blocked.length, 1);
	assert.equal(res.stale[0].id, b.task.id);
	assert.equal(res.archived, 1);
	const text = cli(env, ["brief", "--cwd", cwd]).stdout;
	assert.match(text, /overdue=1/);
	assert.match(text, /stale=1/);
	assert.match(text, /blocked=1/);
	assert.match(text, /archived=1/);
});

test("schema migration v1 -> v11 adds checkpoints_json and defaults level=p2 (idempotent)", (t) => {
	const { env, dir } = ctx(t);
	const stateDir = env.PI_TASKBOARD_STATE;
	fs.mkdirSync(stateDir, { recursive: true });
	const dbFile = path.join(stateDir, "board.db");
	const db = new DatabaseSync(dbFile);
	db.exec(`
		CREATE TABLE tasks (
			id TEXT PRIMARY KEY, board TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL, spec TEXT NOT NULL DEFAULT '',
			spec_path TEXT, role TEXT NOT NULL DEFAULT 'worker', state TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
			seq INTEGER NOT NULL, progress INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
			attempt INTEGER NOT NULL DEFAULT 0, last_token TEXT, version INTEGER NOT NULL DEFAULT 0, idem_key TEXT UNIQUE,
			created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT, result_summary TEXT,
			result_json TEXT, last_error TEXT, needs TEXT, queue_reason TEXT, locks_json TEXT NOT NULL DEFAULT '[]'
		);
		CREATE TABLE board_config (board TEXT PRIMARY KEY, max_parallel INTEGER NOT NULL DEFAULT 2, enabled INTEGER NOT NULL DEFAULT 1);
	`);
	db.prepare(
		"INSERT INTO tasks(id, board, cwd, title, state, seq, created_at, updated_at) VALUES ('t-old','b','/tmp','old task','todo',1,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')",
	).run();
	db.exec("PRAGMA user_version = 1");
	db.close();

	const rejected = listTasks({ board: "b" }, { env, now: 1 });
	assert.equal(rejected.reason, "unsupported-schema");
	assert.equal(rejected.schemaVersion, 1);
	const legacy = new DatabaseSync(dbFile, { readOnly: true });
	assert.equal(legacy.prepare("PRAGMA user_version").get().user_version, 1);
	legacy.close();
	openDb({ env }).close();
	const listed = listTasks({ board: "b" }, { env, now: 1 });
	assert.equal(listed.ok, true);
	assert.equal(listed.tasks.length, 1);
	assert.equal(listed.tasks[0].level, "p2");
	const check = new DatabaseSync(dbFile);
	const cols = new Set(check.prepare("PRAGMA table_info(tasks)").all().map((c) => c.name));
	assert.ok(
		cols.has("level") &&
			cols.has("due_at") &&
			cols.has("expires_at") &&
			cols.has("progress_note") &&
			cols.has("checkpoints_json") &&
			cols.has("archived_at") &&
			cols.has("constraints_json") &&
			cols.has("acceptance"),
	);
	assert.equal(check.prepare("PRAGMA user_version").get().user_version, 11);
	assert.equal(check.prepare("SELECT checkpoints_json FROM tasks WHERE id = 't-old'").get().checkpoints_json, "[]");
	check.close();
	// 再次打开旧库：迁移必须幂等（不重复 ADD COLUMN、不破坏旧数据）
	openDb({ env }).close();
	const reopened = listTasks({ board: "b" }, { env, now: 2 });
	assert.equal(reopened.ok, true);
	assert.equal(reopened.tasks[0].checkpoints.length, 0);
	assert.equal(reopened.tasks[0].level, "p2");
	const check2 = new DatabaseSync(dbFile);
	assert.equal(check2.prepare("PRAGMA user_version").get().user_version, 11);
	check2.close();
});

test("renderPointerBlock deterministic and contains timeliness/ready/recent windows", (t) => {
	const { env, cwd } = ctx(t);
	const now = Date.parse("2026-12-17T12:00:00Z");
	createTask({ title: "r1", cwd, level: "p0" }, { env, now });
	const db = openDb({ env });
	const block1 = renderPointerBlock(db, { now, recent: 5 });
	const block2 = renderPointerBlock(db, { now: now + 5000, recent: 5 });
	db.close();
	assert.equal(block1, block2);
	assert.match(block1, /待领取/);
	assert.match(block1, /最近完成/);
	assert.match(block1, /p0/);
});


test("progress --checkpoints: CLI writes/replaces JSON checkpoints and audits; percent/note behavior preserved", (t) => {
	const { env, cwd } = ctx(t);
	const now = Date.now();
	const created = createTask({ title: "checkpointed", cwd, acceptance: "tests rc=0" }, { env, now });
	const claimed = claimTask({ id: created.task.id }, { env, now });
	assert.equal(claimed.ok, true);
	const id = created.task.id;

	const first = cli(env, [
		"progress",
		id,
		"--token",
		claimed.token,
		"--percent",
		"30",
		"--note",
		"stage 1",
		"--checkpoints",
		JSON.stringify([
			{ id: "c1", title: "read spec", status: "done", evidence: "spec.md", verifiedBy: "worker", at: "2026-12-19T01:00:00Z" },
			{ id: "c2", title: "port code", status: "doing", commit: "abc1234" },
		]),
		"--json",
	]);
	assert.equal(first.code, 0, first.stderr);
	assert.equal(first.json.ok, true);
	assert.equal(first.json.task.progress, 30);
	assert.equal(first.json.task.progress_note, "stage 1");
	assert.deepEqual(first.json.task.checkpoints, [
		{ id: "c1", title: "read spec", status: "done", evidence: "spec.md", verifiedBy: "worker", at: "2026-12-19T01:00:00Z" },
		{ id: "c2", title: "port code", status: "doing", commit: "abc1234" },
	]);

	// 替换式写入：只给 --checkpoints（无 percent/note）也覆盖 checkpoints，且保留原 progress/progress_note。
	const replaced = cli(env, [
		"progress",
		id,
		"--token",
		claimed.token,
		"--checkpoints",
		JSON.stringify([{ id: "c2", title: "port code", status: "unverified" }]),
		"--json",
	]);
	assert.equal(replaced.code, 0, replaced.stderr);
	assert.equal(replaced.json.task.progress, 30);
	assert.equal(replaced.json.task.progress_note, "stage 1");
	assert.deepEqual(replaced.json.task.checkpoints, [{ id: "c2", title: "port code", status: "unverified" }]);

	// 不传 --checkpoints 的旧 progress/note 行为：checkpoints 保持不变。
	const oldStyle = cli(env, ["progress", id, "--token", claimed.token, "--percent", "55", "--note", "stage 2", "--json"]);
	assert.equal(oldStyle.code, 0, oldStyle.stderr);
	assert.equal(oldStyle.json.task.progress, 55);
	assert.equal(oldStyle.json.task.progress_note, "stage 2");
	assert.deepEqual(oldStyle.json.task.checkpoints, [{ id: "c2", title: "port code", status: "unverified" }]);

	const shown = showTask(id, { env, now: Date.now() });
	const auditEvents = shown.events.filter((e) => e.event === "checkpoints" || e.event === "progress" || e.event === "note");
	assert.deepEqual(
		auditEvents.map((e) => e.event),
		["progress", "checkpoints", "progress"],
	);
	assert.equal(auditEvents[0].detail.checkpoints.length, 2);
	assert.equal(auditEvents[1].detail.checkpoints.length, 1);
});

test("progress --checkpoints rejects malformed input with invalid-checkpoints and leaves row unchanged", (t) => {
	const { env, cwd } = ctx(t);
	const now = Date.now();
	const created = createTask({ title: "bad cp", cwd }, { env, now });
	const claimed = claimTask({ id: created.task.id }, { env, now });
	const id = created.task.id;
	const examples = [
		"not-json",
		"{}",
		JSON.stringify(["x"]),
		JSON.stringify([{ id: "c1", status: "done" }]),
		JSON.stringify([{ id: "c1", title: "t", status: "bogus" }]),
		JSON.stringify([{ id: "c1", title: "t", status: "done", evidence: 42 }]),
		JSON.stringify([{ id: "", title: "t", status: "pending" }]),
	];
	for (const raw of examples) {
		const bad = cli(env, ["progress", id, "--token", claimed.token, "--checkpoints", raw, "--json"]);
		assert.equal(bad.code, 2, `expected input error for ${raw}: ${bad.stdout}`);
		assert.equal(bad.json.ok, false);
		assert.equal(bad.json.reason, "invalid-checkpoints");
	}
	const shown = showTask(id, { env, now: Date.now() });
	assert.deepEqual(shown.task.checkpoints, []);
	assert.equal(shown.task.progress, 0);
});

test("brief: active[] exposes progress/progress_note/attempt/last_error/needs/checkpoints; corrupt JSON falls back []", (t) => {
	const { env, cwd } = ctx(t);
	const now = Date.now();
	const created = createTask({ title: "handoff facts", cwd, acceptance: "ok" }, { env, now });
	const claimed = claimTask({ id: created.task.id }, { env, now });
	const progress = progressTask(
		created.task.id,
		claimed.token,
		{
			percent: 60,
			note: "halfway",
			checkpoints: [
				{ id: "k0", title: "K0", status: "done", evidence: "report.md" },
				{ id: "k1", title: "K1", status: "doing" },
			],
		},
		{ env, now: now + 1 },
	);
	assert.equal(progress.ok, true);

	const blockedCreated = createTask({ title: "blocked work", cwd }, { env, now });
	const blockedClaimed = claimTask({ id: blockedCreated.task.id }, { env, now });
	blockTask(blockedCreated.task.id, blockedClaimed.token, { needs: "等人批" }, { env, now });

	const res = brief({ env, cwd, now: now + 2 });
	assert.equal(res.ok, true);
	assert.match(res.line, /taskboard total=2/);
	const active = res.active.find((x) => x.id === created.task.id);
	assert.equal(active.progress, 60);
	assert.equal(active.progress_note, "halfway");
	assert.equal(active.attempt, 1);
	assert.equal(active.last_error, null);
	assert.equal(active.needs, null);
	assert.deepEqual(active.checkpoints, [
		{ id: "k0", title: "K0", status: "done", evidence: "report.md" },
		{ id: "k1", title: "K1", status: "doing" },
	]);
	const blocked = res.active.find((x) => x.id === blockedCreated.task.id);
	assert.equal(blocked.needs, "等人批");
	assert.equal(blocked.progress_note, null);
	assert.deepEqual(blocked.checkpoints, []);

	// 旧库/坏数据回退 []，不抛出
	const db = openDb({ env });
	db.prepare("UPDATE tasks SET checkpoints_json = ? WHERE id = ?").run("{not-json", blockedCreated.task.id);
	db.close();
	const badRowBrief = brief({ env, cwd, now: now + 3 });
	assert.equal(badRowBrief.active.find((x) => x.id === blockedCreated.task.id).checkpoints.length, 0);

	// CLI --cwd --json 同样带出新字段，line/计数兼容
	const cliBrief = cli(env, ["brief", "--cwd", cwd, "--json"]);
	assert.equal(cliBrief.code, 0, cliBrief.stderr);
	assert.match(cliBrief.json.line, /taskboard total=2/);
	const cliActive = cliBrief.json.active.find((x) => x.id === created.task.id);
	assert.equal(cliActive.progress, 60);
	assert.equal(cliActive.progress_note, "halfway");
	assert.equal(cliActive.attempt, 1);
	assert.equal(cliActive.last_error, null);
	assert.equal(cliActive.needs, null);
	assert.equal(cliActive.checkpoints.length, 2);
});

test("claim explicit <id> with --board claims that id and rejects board/cwd conflicts", (t) => {
	const { env, cwd, dir } = ctx(t);
	const now = 10_000;
	const a = createTask({ title: "first", cwd }, { env, now });
	const b = createTask({ title: "second", cwd }, { env, now: now + 1 });
	assert.equal(a.ok, true);
	assert.equal(b.ok, true);
	const board = a.task.board;

	// 同板多个 ready 任务：claim <id> --board B 必须领取指定任务，而不是自动选首个 ready。
	const viaCli = cli(env, ["claim", b.task.id, "--board", board, "--json"]);
	assert.equal(viaCli.code, 0);
	assert.equal(viaCli.json.task.id, b.task.id);
	// a 仍 ready/todo，未被交叉领取。
	const listed = listTasks({ board }, { env, now: now + 2 });
	assert.equal(listed.tasks.find((x) => x.id === a.task.id).state, "todo");
	assert.equal(listed.tasks.find((x) => x.id === b.task.id).state, "doing");

	// 显式 id 不属于 --board：fail-closed，任务保持 todo。
	const mismatch = claimTask({ id: a.task.id, board: "other-board" }, { env, now: now + 3 });
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.reason, "board-mismatch");
	// 显式 --cwd 推导出的板与 --board 冲突：fail-closed。
	const otherCwd = path.join(dir, "other-project");
	fs.mkdirSync(otherCwd, { recursive: true });
	const conflict = claimTask({ id: a.task.id, board, cwd: otherCwd }, { env, now: now + 4 });
	assert.equal(conflict.ok, false);
	assert.equal(conflict.reason, "scope-mismatch");
	const conflictCli = cli(env, ["claim", a.task.id, "--board", board, "--cwd", otherCwd, "--json"]);
	assert.equal(conflictCli.code, 2);
	assert.equal(conflictCli.json.reason, "scope-mismatch");
	assert.equal(showTask(a.task.id, { env, now: now + 5 }).task.state, "todo");
});
