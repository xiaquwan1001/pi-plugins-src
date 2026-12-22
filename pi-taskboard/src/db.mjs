// db.mjs —— SQLite 连接、schema 与事务（全部写操作走 BEGIN IMMEDIATE 串行化）。
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ensureStateRoot, dbFile } from "./paths.mjs";

export const SCHEMA_VERSION = 6;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
	id TEXT PRIMARY KEY,
	board TEXT NOT NULL,
	cwd TEXT NOT NULL,
	title TEXT NOT NULL,
	spec TEXT NOT NULL DEFAULT '',
	spec_path TEXT,
	acceptance TEXT NOT NULL DEFAULT '',
	role TEXT NOT NULL DEFAULT 'worker',
	state TEXT NOT NULL,
	priority INTEGER NOT NULL DEFAULT 0,
	level TEXT NOT NULL DEFAULT 'p2',
	due_at TEXT,
	expires_at TEXT,
	progress INTEGER NOT NULL DEFAULT 0,
	progress_note TEXT,
	checkpoints_json TEXT NOT NULL DEFAULT '[]',
	archived_at TEXT,
	seq INTEGER NOT NULL,
	max_attempts INTEGER NOT NULL DEFAULT 3,
	attempt INTEGER NOT NULL DEFAULT 0,
	last_token TEXT,
	version INTEGER NOT NULL DEFAULT 0,
	idem_key TEXT UNIQUE,
	created_by TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	finished_at TEXT,
	result_summary TEXT,
	result_json TEXT,
	last_error TEXT,
	needs TEXT,
	queue_reason TEXT,
	locks_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_tasks_board_state ON tasks(board, state);
CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);

CREATE TABLE IF NOT EXISTS task_deps (
	task_id TEXT NOT NULL,
	depends_on TEXT NOT NULL,
	PRIMARY KEY (task_id, depends_on)
);

CREATE TABLE IF NOT EXISTS leases (
	task_id TEXT PRIMARY KEY,
	attempt INTEGER NOT NULL,
	token TEXT NOT NULL UNIQUE,
	owner TEXT,
	session_id TEXT,
	pid INTEGER,
	proc_start TEXT,
	host TEXT,
	claimed_at TEXT NOT NULL,
	heartbeat_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	ttl_sec INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reservations (
	task_id TEXT PRIMARY KEY,
	token TEXT NOT NULL UNIQUE,
	attempt INTEGER NOT NULL,
	worker_session_id TEXT,
	worker_pid INTEGER,
	reserved_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	brief TEXT
);

CREATE TABLE IF NOT EXISTS resource_caps (
	resource TEXT PRIMARY KEY,
	capacity INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS resource_locks (
	resource TEXT NOT NULL,
	task_id TEXT NOT NULL,
	token TEXT NOT NULL,
	amount INTEGER NOT NULL DEFAULT 1,
	PRIMARY KEY (resource, task_id)
);

CREATE TABLE IF NOT EXISTS events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts TEXT NOT NULL,
	board TEXT,
	task_id TEXT,
	attempt INTEGER,
	event TEXT NOT NULL,
	actor TEXT,
	detail TEXT
);

CREATE TABLE IF NOT EXISTS task_members (
	task_id TEXT NOT NULL,
	member_id TEXT NOT NULL,
	cwd TEXT NOT NULL,
	role TEXT NOT NULL DEFAULT 'worker',
	acceptance TEXT NOT NULL DEFAULT '',
	state TEXT NOT NULL DEFAULT 'todo',
	attempt INTEGER NOT NULL DEFAULT 0,
	max_attempts INTEGER NOT NULL DEFAULT 3,
	token TEXT UNIQUE,
	last_token TEXT,
	owner TEXT,
	session_id TEXT,
	pid INTEGER,
	proc_start TEXT,
	host TEXT,
	claimed_at TEXT,
	heartbeat_at TEXT,
	expires_at TEXT,
	ttl_sec INTEGER,
	reserve_token TEXT UNIQUE,
	reserve_expires_at TEXT,
	queue_reason TEXT,
	progress INTEGER NOT NULL DEFAULT 0,
	progress_note TEXT,
	checkpoints_json TEXT NOT NULL DEFAULT '[]',
	needs TEXT,
	result_json TEXT,
	finished_at TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	version INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (task_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_task_members_state ON task_members(state, cwd);
CREATE INDEX IF NOT EXISTS idx_task_members_cwd ON task_members(cwd, state);

CREATE TABLE IF NOT EXISTS board_config (
	board TEXT PRIMARY KEY,
	max_parallel INTEGER NOT NULL DEFAULT 0,
	enabled INTEGER NOT NULL DEFAULT 1,
	pointer_file TEXT
);

CREATE TABLE IF NOT EXISTS task_notify (
	task_id TEXT PRIMARY KEY,
	session TEXT,
	label TEXT
);

CREATE TABLE IF NOT EXISTS notify_outbox (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	message_id TEXT NOT NULL UNIQUE,
	task_id TEXT,
	board TEXT,
	attempt INTEGER,
	event TEXT,
	target_kind TEXT NOT NULL,
	target_value TEXT NOT NULL,
	payload TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_retry_at TEXT NOT NULL,
	deadline TEXT NOT NULL,
	created_at TEXT NOT NULL,
	last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_notify_outbox_next ON notify_outbox(next_retry_at);
`;

export function openDb({ env = process.env, dbPath } = {}) {
	if (!dbPath) {
		ensureStateRoot(env);
		fs.mkdirSync(path.dirname(dbFile(env)), { recursive: true, mode: 0o700 });
	}
	const file = dbPath ?? dbFile(env);
	const db = new DatabaseSync(file);
	db.exec("PRAGMA busy_timeout=5000");
	db.exec("PRAGMA journal_mode=WAL");
	db.exec("PRAGMA synchronous=NORMAL");
	db.exec("PRAGMA foreign_keys=ON");
	const version = db.prepare("PRAGMA user_version").get()?.user_version ?? 0;
	if (version > SCHEMA_VERSION) {
		db.close();
		throw new Error(`unsupported schema version ${version} (want <= ${SCHEMA_VERSION})`);
	}
	db.exec(SCHEMA);
	migrateSchema(db);
	db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_archived ON tasks(board, archived_at)");
	if (version !== SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
	return db;
}

function tableColumns(db, table) {
	return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
}

function addColumnIfMissing(db, table, column, definition) {
	const cols = tableColumns(db, table);
	if (!cols.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** v1 -> v6 增量迁移：只加列（level/due_at/expires_at/progress_note/checkpoints_json/archived_at/acceptance + board_config.pointer_file），旧行保持可读；重复执行幂等。 */
function migrateSchema(db) {
	addColumnIfMissing(db, "tasks", "acceptance", "TEXT NOT NULL DEFAULT ''");
	addColumnIfMissing(db, "tasks", "level", "TEXT NOT NULL DEFAULT 'p2'");
	addColumnIfMissing(db, "tasks", "due_at", "TEXT");
	addColumnIfMissing(db, "tasks", "expires_at", "TEXT");
	addColumnIfMissing(db, "tasks", "progress_note", "TEXT");
	addColumnIfMissing(db, "tasks", "checkpoints_json", "TEXT NOT NULL DEFAULT '[]'");
	addColumnIfMissing(db, "tasks", "archived_at", "TEXT");
	addColumnIfMissing(db, "board_config", "pointer_file", "TEXT");
	addColumnIfMissing(db, "events", "member_id", "TEXT");
}

export function closeDb(db) {
	try {
		db?.close();
	} catch {
		/* ignore */
	}
}

/**
 * BEGIN IMMEDIATE 事务。fn 返回 {ok:false} 时也回滚（只保留成功路径的写盘）。
 * 抛出的异常回滚后原样上抛，由调用方转成 envError。
 */
export function withTx(db, fn) {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = fn();
		if (result && result.ok === false) {
			db.exec("ROLLBACK");
			return result;
		}
		db.exec("COMMIT");
		return result;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* ignore */
		}
		throw error;
	}
}

export function withRead(db, fn) {
	db.exec("BEGIN");
	try {
		const result = fn();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* ignore */
		}
		throw error;
	}
}
