// db.mjs —— SQLite 连接、schema 与事务（全部写操作走 BEGIN IMMEDIATE 串行化）。
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { envError, fail } from "./errors.mjs";
import { ensureStateRoot, dbFile } from "./paths.mjs";

export const SCHEMA_VERSION = 11;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
	id TEXT PRIMARY KEY,
	board TEXT NOT NULL,
	cwd TEXT NOT NULL,
	title TEXT NOT NULL,
	spec TEXT NOT NULL DEFAULT '',
	spec_path TEXT,
	model TEXT,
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
	locks_json TEXT NOT NULL DEFAULT '[]',
	constraints_json TEXT NOT NULL DEFAULT '[]'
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
	ttl_sec INTEGER NOT NULL,
	transport TEXT,
	run_id TEXT,
	agent TEXT,
	brief_path TEXT,
	dispatch_state TEXT,
	spawn_error TEXT,
	log_path TEXT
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

CREATE TABLE IF NOT EXISTS resource_probes (
	board TEXT NOT NULL,
	name TEXT NOT NULL,
	cmd TEXT NOT NULL,
	timeout_ms INTEGER NOT NULL DEFAULT 3000,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (board, name)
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

CREATE INDEX IF NOT EXISTS idx_events_task_id ON events(task_id, id);

-- Local review receipts, separate from delivery, task state and lease ownership.
CREATE TABLE IF NOT EXISTS workspace_receipts (
	workspace TEXT NOT NULL,
	ref TEXT NOT NULL,
	ack_at TEXT NOT NULL,
	PRIMARY KEY (workspace, ref)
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
	pointer_file TEXT,
	auto_dispatch INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS task_notify (
	task_id TEXT PRIMARY KEY,
	session TEXT,
	label TEXT
);

-- v11 compatibility only. Keep legacy receipts; never enqueue, replay or delete them.
CREATE TABLE IF NOT EXISTS callback_outbox (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	delivery_id TEXT NOT NULL,
	event_id INTEGER NOT NULL,
	board TEXT,
	task_id TEXT,
	attempt INTEGER,
	raw_event TEXT NOT NULL,
	callback_event TEXT NOT NULL,
	target_index INTEGER NOT NULL DEFAULT 0,
	target_id TEXT,
	target_label TEXT NOT NULL,
	target_url TEXT NOT NULL,
	timeout_ms INTEGER NOT NULL,
	max_attempts INTEGER NOT NULL,
	retry_backoff_ms INTEGER NOT NULL,
	body TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'pending',
	attempt_count INTEGER NOT NULL DEFAULT 0,
	next_attempt_at INTEGER NOT NULL DEFAULT 0,
	lease_until INTEGER,
	last_error TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	UNIQUE(delivery_id, target_index)
);
CREATE INDEX IF NOT EXISTS idx_callback_outbox_due ON callback_outbox(state, next_attempt_at);

`;

// Older query rows lack model (unconstrained). Old writers must refuse v11, never ignore a pin.
const QUERY_VERSIONS = Object.freeze([9, 10, SCHEMA_VERSION]);

export function openQueryDb({ env = process.env, db: borrowed } = {}) {
	const file = dbFile(env);
	if (!borrowed && !fs.statSync(file, { throwIfNoEntry: false })) return { db: null };
	const db = borrowed ?? new DatabaseSync(file, { readOnly: true });
	try {
		if (!borrowed) db.exec("PRAGMA busy_timeout=5000");
		const version = db.prepare("PRAGMA user_version").get().user_version;
		if (QUERY_VERSIONS.includes(version)) return { db };
		if (!borrowed) db.close();
		return {
			error: fail("unsupported-schema",
				`Taskboard schema v${version} is not readable (supported: v${QUERY_VERSIONS.join(", v")}). Upgrade the reader or coordinate an offline database upgrade.`,
				4, { schemaVersion: version, supportedSchemaVersion: SCHEMA_VERSION, supportedSchemaVersions: QUERY_VERSIONS }),
		};
	} catch (error) {
		if (!borrowed) closeDb(db);
		throw error;
	}
}

/** Synchronous reads only. Keep the connection (not a transaction) open across probes. */
export function withQueryDb(opts, read) {
	const { db, error } = openQueryDb(opts);
	if (error) return error;
	try {
		return read(db);
	} finally {
		if (!opts.db) db?.close();
	}
}

// An old delivery may still be leased or scheduled for a later retry. Only
// the previous writer can resolve it. Never log its URL, body or credentials.
function pendingWebhook(db) {
	return db.prepare("SELECT 1 FROM callback_outbox WHERE state IN ('pending','sending') LIMIT 1").get()
		? envError("webhook-pending", "Resolve outstanding Webhook deliveries with the previous writer before upgrading.")
		: null;
}

/** All write paths, including implicit renewals and borrowed connections. */
export function openWriteDb({ env = process.env, db: borrowed, dbPath } = {}) {
	if (env.PI_TASKBOARD_CALLBACKS?.trim() || env.PI_TASKBOARD_CALLBACK_URL?.trim()) {
		return { error: envError("webhook-retired", "Drain Webhooks with the previous writer, then unset PI_TASKBOARD_CALLBACKS and PI_TASKBOARD_CALLBACK_URL.") };
	}
	if (!borrowed && !dbPath) {
		ensureStateRoot(env);
		fs.mkdirSync(path.dirname(dbFile(env)), { recursive: true, mode: 0o700 });
	}
	const db = borrowed ?? new DatabaseSync(dbPath ?? dbFile(env));
	try {
		if (!borrowed) db.exec("PRAGMA busy_timeout=5000");
		const version = db.prepare("PRAGMA user_version").get().user_version;
		if (version > SCHEMA_VERSION) throw new Error(`unsupported schema version ${version} (want <= ${SCHEMA_VERSION})`);
		// Check before enabling WAL or migrating. v9 has no callback_outbox.
		if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='callback_outbox'").get()) {
			const error = pendingWebhook(db);
			if (error) {
				if (!borrowed) db.close();
				return { error };
			}
		}
		if (!borrowed) {
			db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON");
			db.exec(SCHEMA);
			migrateSchema(db);
			db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_archived ON tasks(board, archived_at)");
			if (version !== SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		}
		return { db };
	} catch (error) {
		if (!borrowed) closeDb(db);
		throw error;
	}
}

export function openDb(opts) {
	const { db, error } = openWriteDb(opts);
	if (error) throw Object.assign(new Error(error.message), error);
	return db;
}

function tableColumns(db, table) {
	return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
}

function addColumnIfMissing(db, table, column, definition) {
	const cols = tableColumns(db, table);
	if (!cols.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** v1 -> v11 增量迁移：只加列/加表（tasks 时序/约束/验收列、board_config.pointer_file/auto_dispatch、leases dispatch/log 列、events.member_id、callback_outbox），旧行保持可读；重复执行幂等。 */
function migrateSchema(db) {
	addColumnIfMissing(db, "tasks", "model", "TEXT");
	addColumnIfMissing(db, "tasks", "acceptance", "TEXT NOT NULL DEFAULT ''");
	addColumnIfMissing(db, "tasks", "level", "TEXT NOT NULL DEFAULT 'p2'");
	addColumnIfMissing(db, "tasks", "due_at", "TEXT");
	addColumnIfMissing(db, "tasks", "expires_at", "TEXT");
	addColumnIfMissing(db, "tasks", "progress_note", "TEXT");
	addColumnIfMissing(db, "tasks", "checkpoints_json", "TEXT NOT NULL DEFAULT '[]'");
	addColumnIfMissing(db, "tasks", "archived_at", "TEXT");
	addColumnIfMissing(db, "tasks", "constraints_json", "TEXT NOT NULL DEFAULT '[]'");
	addColumnIfMissing(db, "board_config", "pointer_file", "TEXT");
	addColumnIfMissing(db, "board_config", "auto_dispatch", "INTEGER NOT NULL DEFAULT 0");
	addColumnIfMissing(db, "events", "member_id", "TEXT");
	addColumnIfMissing(db, "leases", "transport", "TEXT");
	addColumnIfMissing(db, "leases", "run_id", "TEXT");
	addColumnIfMissing(db, "leases", "agent", "TEXT");
	addColumnIfMissing(db, "leases", "brief_path", "TEXT");
	addColumnIfMissing(db, "leases", "dispatch_state", "TEXT");
	addColumnIfMissing(db, "leases", "spawn_error", "TEXT");
	addColumnIfMissing(db, "leases", "log_path", "TEXT");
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
		// Recheck under the write lock after any wait or external probe.
		const result = pendingWebhook(db) ?? fn();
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
	if (!db) return fn(); // No file: query an empty board, without creating a schema.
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
