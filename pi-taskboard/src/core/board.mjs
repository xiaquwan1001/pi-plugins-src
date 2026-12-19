// core/board.mjs —— 板配置、资源容量、概览与租约续租。
import path from "node:path";

import { openDb, withRead, withTx } from "../db.mjs";
import { inputError } from "../errors.mjs";
import { realCwd } from "../paths.mjs";
import {
	STATES,
	TERMINAL,
	LEVELS,
	DEFAULT_LEVEL,
	LIMITS,
	iso,
	boardForCwd,
	parseCheckpointsJson,
	waitingOn,
	nextMarkerFor,
} from "./state.mjs";
import { refreshPointers } from "./tx.mjs";

export function setBoardConfig(board, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const result = withTx(db, () => {
			if (input.maxParallel !== undefined) {
				const n = Number(input.maxParallel);
				if (!Number.isInteger(n) || n < 0) return inputError("invalid-max-parallel", "maxParallel must be >= 0 (0 = unlimited)");
				db.prepare(
					"INSERT INTO board_config(board, max_parallel) VALUES (?, ?) ON CONFLICT(board) DO UPDATE SET max_parallel = excluded.max_parallel",
				).run(board, n);
			}
			if (input.enabled !== undefined) {
				db.prepare(
					"INSERT INTO board_config(board, enabled) VALUES (?, ?) ON CONFLICT(board) DO UPDATE SET enabled = excluded.enabled",
				).run(board, input.enabled ? 1 : 0);
			}
			if (input.pointerFile !== undefined || input.pointer_file !== undefined) {
				const raw = input.pointerFile ?? input.pointer_file;
				const file = raw === null || raw === "" || String(raw).trim().toLowerCase() === "none" ? null : path.resolve(String(raw));
				db.prepare(
					"INSERT INTO board_config(board, pointer_file) VALUES (?, ?) ON CONFLICT(board) DO UPDATE SET pointer_file = excluded.pointer_file",
				).run(board, file);
			}
			const row = db.prepare("SELECT * FROM board_config WHERE board = ?").get(board);
			return { ok: true, board, config: row ? { ...row } : { board, max_parallel: 0, enabled: 1, pointer_file: null } };
		});
		if (result && result.ok !== false) refreshPointers(db, env, now);
		return result;
	} finally {
		if (own) db.close();
	}
}

export function setResourceCapacity(resource, capacity, opts = {}) {
	const env = opts.env ?? process.env;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withTx(db, () => {
			const key = String(resource ?? "").trim();
			const n = Number(capacity);
			if (!key || !/^[a-zA-Z0-9_.:/-]+$/.test(key) || key.length > LIMITS.lockKeyMax) return inputError("invalid-resource", "invalid resource key");
			if (!Number.isInteger(n) || n < 1 || n > 1_000_000_000) return inputError("invalid-capacity", "capacity must be 1..1000000000");
			db.prepare("INSERT INTO resource_caps(resource, capacity) VALUES (?, ?) ON CONFLICT(resource) DO UPDATE SET capacity = excluded.capacity").run(key, n);
			return { ok: true, resource: key, capacity: n };
		});
	} finally {
		if (own) db.close();
	}
}

export function listResources(opts = {}) {
	const env = opts.env ?? process.env;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withRead(db, () => {
			const caps = db.prepare("SELECT resource, capacity FROM resource_caps ORDER BY resource").all();
			const locks = db.prepare("SELECT resource, task_id, amount FROM resource_locks ORDER BY resource, task_id").all();
			const names = new Set([...caps.map((c) => c.resource), ...locks.map((l) => l.resource)]);
			const out = [];
			for (const name of [...names].sort()) {
				const capRow = caps.find((c) => c.resource === name);
				const holders = locks.filter((l) => l.resource === name);
				const used = holders.reduce((s, l) => s + Number(l.amount), 0);
				out.push({ resource: name, capacity: capRow ? Number(capRow.capacity) : 1, used, free: (capRow ? Number(capRow.capacity) : 1) - used, holders });
			}
			return { ok: true, resources: out };
		});
	} finally {
		if (own) db.close();
	}
}

export function brief(opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withRead(db, () => {
			let board = opts.board;
			if (!board && opts.cwd) board = boardForCwd(opts.cwd);
			const all = db.prepare("SELECT * FROM tasks").all();
			const rows = board ? all.filter((r) => r.board === board) : all;
			const active = rows.filter((r) => !r.archived_at);
			const counts = {};
			for (const r of active) counts[r.state] = (counts[r.state] ?? 0) + 1;
			const stateById = new Map(rows.map((r) => [r.id, r.state]));
			const nowIso = iso(now);
			const notTerminal = (r) => !TERMINAL.has(r.state);
			const readyRows = active
				.filter((r) => r.state === "todo" && waitingOn(db, r.id).length === 0 && !(r.expires_at && r.expires_at <= nowIso))
				.sort((a, b) => Number(b.priority) - Number(a.priority) || (LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level)) || Number(a.seq) - Number(b.seq));
			const overdue = active.filter((r) => notTerminal(r) && r.due_at && r.due_at <= nowIso);
			const stale = active.filter((r) => notTerminal(r) && r.expires_at && r.expires_at <= nowIso);
			const blockedRows = active.filter((r) => r.state === "blocked");
			const archived = rows.length - active.length;
			const parts = STATES.filter((s) => counts[s]).map((s) => `${s}=${counts[s]}`);
			const total = active.length;
			const line =
				`taskboard total=${total}${parts.length ? ` ${parts.join(" ")}` : ""} ready=${readyRows.length}` +
				`${readyRows[0] ? ` next=${readyRows[0].id}` : ""}` +
				` overdue=${overdue.length} stale=${stale.length} blocked=${blockedRows.length} archived=${archived}`;
			const focus = opts.cwd ? (() => {
		try {
			return realCwd(opts.cwd);
		} catch {
			return opts.cwd;
		}
	})() : null;
	return {
				ok: true,
				line,
				counts,
				nextMarker: focus ? nextMarkerFor(focus, env) : null,
				ready: readyRows.length,
				next: readyRows[0]
					? {
							id: readyRows[0].id,
							title: readyRows[0].title,
							level: readyRows[0].level,
							priority: readyRows[0].priority,
							acceptance: readyRows[0].acceptance ?? "",
						}
					: null,
				overdue: overdue.map((r) => ({ id: r.id, due_at: r.due_at, level: r.level, title: r.title })),
				stale: stale.map((r) => ({ id: r.id, expires_at: r.expires_at, level: r.level, title: r.title })),
				blocked: blockedRows.map((r) => ({ id: r.id, needs: r.needs, title: r.title })),
				active: active
					.filter(notTerminal)
					.sort((a, b) => Number(b.priority) - Number(a.priority) || LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || Number(a.seq) - Number(b.seq))
					.map((r) => ({
						id: r.id,
						state: r.state,
						title: r.title,
						level: r.level ?? DEFAULT_LEVEL,
						priority: r.priority,
						acceptance: r.acceptance ?? "",
						progress: r.progress ?? 0,
						progress_note: r.progress_note ?? null,
						attempt: r.attempt ?? 0,
						last_error: r.last_error ?? null,
						needs: r.needs ?? null,
						checkpoints: parseCheckpointsJson(r.checkpoints_json),
					})),
				unaccepted: active.filter((r) => notTerminal(r) && !String(r.acceptance ?? "").trim()).length,
				archived,
			};
		});
	} finally {
		if (own) db.close();
	}
}

/** 扩展自动续租：刷新本 session 持有的 doing 租约（每次调用 taskboard 工具前调用，不留心跳空窗）。 */
export function touchSessionLeases(sessionId, opts = {}) {
	if (!sessionId) return { ok: true, renewed: 0 };
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withTx(db, () => {
			const leases = db.prepare("SELECT * FROM leases WHERE session_id = ?").all(sessionId);
			let renewed = 0;
			for (const lease of leases) {
				const expires = iso(now + Number(lease.ttl_sec) * 1000);
				db.prepare("UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE task_id = ?").run(iso(now), expires, lease.task_id);
				renewed += 1;
			}
			return { ok: true, renewed };
		});
	} finally {
		if (own) db.close();
	}
}
