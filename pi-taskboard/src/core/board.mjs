// core/board.mjs —— 板配置、资源容量、概览与租约续租。
import path from "node:path";

import { procStart } from "pi-plugin-kit";

import { openDb, withQueryDb, withRead, withTx } from "../db.mjs";
import { inputError } from "../errors.mjs";
import { realCwd } from "../paths.mjs";
import {
	STATES,
	TERMINAL,
	LEVELS,
	DEFAULT_LEVEL,
	LIMITS,
	iso,
	hostName,
	boardForCwd,
	parseCheckpointsJson,
	waitingOn,
	nextMarkerFor,
	membersSummary,
	decorateMember,
	hasMembers,
	boardEnabled,
	resolveClock,
	parseSpawnCooldown,
} from "./state.mjs";
import { isPiNativePointerTarget } from "../pointer.mjs";
import { isBoardQuery } from "./actions.mjs";
import { refreshPointers } from "./tx.mjs";

function boardConfig(db, board) {
	const row = db?.prepare("SELECT * FROM board_config WHERE board = ?").get(board);
	return {
		ok: true,
		board,
		config: row ? { ...row } : { board, max_parallel: 0, enabled: 1, pointer_file: null, auto_dispatch: 0 },
	};
}

export function setBoardConfig(board, input = {}, opts = {}) {
	if (isBoardQuery("config", input)) return withQueryDb(opts, db => boardConfig(db, board));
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
			if (input.autoDispatch !== undefined || input.auto_dispatch !== undefined) {
				const raw = input.autoDispatch ?? input.auto_dispatch;
				let enabled;
				if (typeof raw === "boolean") enabled = raw;
				else {
					const text = String(raw ?? "").trim().toLowerCase();
					if (["on", "true", "1", "yes"].includes(text)) enabled = true;
					else if (["off", "false", "0", "no"].includes(text)) enabled = false;
					else return inputError("invalid-auto-dispatch", "autoDispatch must be on|off (or true|false)");
				}
				db.prepare(
					"INSERT INTO board_config(board, auto_dispatch) VALUES (?, ?) ON CONFLICT(board) DO UPDATE SET auto_dispatch = excluded.auto_dispatch",
				).run(board, enabled ? 1 : 0);
			}
			if (input.pointerFile !== undefined || input.pointer_file !== undefined) {
				const raw = input.pointerFile ?? input.pointer_file;
				const file = raw === null || raw === "" || String(raw).trim().toLowerCase() === "none" ? null : path.resolve(String(raw));
				if (file !== null && isPiNativePointerTarget(file, { env })) {
					return inputError("invalid-pointer-file", `pointer file must not live in a project .pi/ directory (pi native config); got ${file}`);
				}
				db.prepare(
					"INSERT INTO board_config(board, pointer_file) VALUES (?, ?) ON CONFLICT(board) DO UPDATE SET pointer_file = excluded.pointer_file",
				).run(board, file);
			}
			return boardConfig(db, board);
		});
		if (result && result.ok !== false) {
			const pointerChanged = input.pointerFile !== undefined || input.pointer_file !== undefined;
			refreshPointers(db, env, now, { board, create: pointerChanged });
		}
		return result;
	} finally {
		if (own) db.close();
	}
}

/** 读取 board 的 auto_dispatch 开关（缺省关；旧库列缺省 0）。 */
export function boardAutoDispatch(board, opts = {}) {
	const result = withQueryDb(opts, db => boardConfig(db, board));
	return result.ok && Number(result.config.auto_dispatch) === 1;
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
	return withQueryDb(opts, db => {
		if (!db) return { ok: true, resources: [] };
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
	});
}

export function brief(opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	return withQueryDb(opts, db => {
		return withRead(db, () => {
			let board = opts.board;
			if (!board && opts.cwd) board = boardForCwd(opts.cwd);
			// 防御跨项目泄露：缺 board/cwd 时绝不汇总全库各板。
			if (!board) return inputError("invalid-scope", "brief requires --cwd or --board (refusing to summarize all boards)");
			const focus = opts.cwd
				? (() => {
						try {
							return realCwd(opts.cwd);
						} catch {
							return opts.cwd;
						}
					})()
				: null;
			const all = db?.prepare("SELECT * FROM tasks").all() ?? [];
			// Project overdue rights separately without mutating a read-only board.
			const expired = new Set(db?.prepare(`SELECT task_id FROM leases WHERE expires_at <= ?
				UNION SELECT task_id FROM task_members WHERE state='doing' AND expires_at <= ?`).all(iso(now), iso(now)).map(r => r.task_id) ?? []);
			for (const row of all) {
				if (expired.has(row.id) && ["doing", "reserved"].includes(row.state)) row.state = "expired";
			}
			const slotTaskIdsAtFocus = new Set();
			if (db && focus && !opts.board) {
				for (const s of db.prepare("SELECT DISTINCT task_id FROM task_members WHERE cwd = ?").all(focus)) {
					slotTaskIdsAtFocus.add(s.task_id);
				}
			}
			const rows = board
				? all.filter((r) => r.board === board || slotTaskIdsAtFocus.has(r.id))
				: all;
			const active = rows.filter((r) => !r.archived_at);
			const counts = {};
			for (const r of active) counts[r.state] = (counts[r.state] ?? 0) + 1;
			const stateById = new Map(rows.map((r) => [r.id, r.state]));
			const nowIso = iso(now);
			const notTerminal = (r) => !TERMINAL.has(r.state);
			const readyRows = active
				.filter(
					(r) =>
						r.state === "todo" &&
						!hasMembers(db, r.id) &&
						waitingOn(db, r.id).length === 0 &&
						!parseSpawnCooldown(r.queue_reason, now) &&
						!(r.expires_at && r.expires_at <= nowIso),
				)
				.sort((a, b) => Number(b.priority) - Number(a.priority) || (LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level)) || Number(a.seq) - Number(b.seq));
			// 成员槽：本仓（或本 board）可领取的 todo 槽计入 ready（按槽计；任务 doing 时兄弟槽也可领）。
			const localFocus = opts.board ? null : focus;
			const slotCandidates = db
				?.prepare(
					`SELECT m.task_id AS task_id, m.member_id AS member_id, m.cwd AS cwd, t.board AS board, t.priority AS priority, t.level AS level, t.seq AS seq, t.expires_at AS expires_at
					 FROM task_members m JOIN tasks t ON t.id = m.task_id
					 WHERE m.state = 'todo' AND t.state IN ('todo','doing') AND t.archived_at IS NULL`,
				)
				.all()
				.filter((s) => {
					if (board && s.board !== board && !slotTaskIdsAtFocus.has(s.task_id)) return false;
					if (localFocus && s.cwd !== localFocus) return false;
					if (!boardEnabled(db, s.board)) return false;
					if (s.expires_at && s.expires_at <= nowIso) return false;
					if (waitingOn(db, s.task_id).length > 0) return false;
					return true;
				})
				.sort(
					(a, b) =>
						Number(b.priority) - Number(a.priority) ||
						LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) ||
						Number(a.seq) - Number(b.seq) ||
						String(a.member_id).localeCompare(String(b.member_id)),
				) ?? [];
			const readyCount = readyRows.length + slotCandidates.length;
			const nextSlot = slotCandidates[0]
				? db.prepare("SELECT * FROM tasks WHERE id = ?").get(slotCandidates[0].task_id)
				: null;
			const overdue = active.filter((r) => notTerminal(r) && r.due_at && r.due_at <= nowIso);
			const stale = active.filter((r) => notTerminal(r) && r.expires_at && r.expires_at <= nowIso);
			const blockedRows = active.filter((r) => r.state === "blocked");
			const queued = [];
			for (const r of active) {
				if (TERMINAL.has(r.state) || r.state === "new" || r.state === "blocked" || hasMembers(db, r.id)) continue;
				let reason = null;
				if (r.state === "reserved") reason = "reserved";
				else if (r.queue_reason) reason = String(r.queue_reason);
				else if (waitingOn(db, r.id).length > 0) reason = "deps-unmet";
				else if (r.expires_at && r.expires_at <= nowIso) reason = "stale";
				if (!reason) continue;
				queued.push({ id: r.id, state: r.state, reason, queue_reason: r.queue_reason ?? null, title: r.title });
			}
			queued.sort((a, b) => String(a.id).localeCompare(String(b.id)));
			const archived = rows.length - active.length;
			const parts = [...STATES, "expired"].filter((s) => counts[s]).map((s) => `${s}=${counts[s]}`);
			const total = active.length;
			const nextTask = readyRows[0] ?? nextSlot;
			const line =
				`taskboard total=${total}${parts.length ? ` ${parts.join(" ")}` : ""} ready=${readyCount}` +
				`${nextTask ? ` next=${nextTask.id}` : ""}` +
				` overdue=${overdue.length} stale=${stale.length} blocked=${blockedRows.length} queued=${queued.length} archived=${archived}`;
			return {
				ok: true,
				line,
				counts,
				nextMarker: focus ? nextMarkerFor(focus, env) : null,
				ready: readyCount,
				next: nextTask
					? {
							id: nextTask.id,
							title: nextTask.title,
							level: nextTask.level,
							priority: nextTask.priority,
							acceptance: nextTask.acceptance ?? "",
							...(slotCandidates[0] && !readyRows[0] ? { memberId: slotCandidates[0].member_id } : {}),
						}
					: null,
				overdue: overdue.map((r) => ({ id: r.id, due_at: r.due_at, level: r.level, title: r.title })),
				stale: stale.map((r) => ({ id: r.id, expires_at: r.expires_at, level: r.level, title: r.title })),
				queued,
				blocked: blockedRows.map((r) => ({ id: r.id, needs: r.needs, title: r.title })),
				active: active
					.filter(notTerminal)
					.sort((a, b) => Number(b.priority) - Number(a.priority) || LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || Number(a.seq) - Number(b.seq))
					.map((r) => {
						const entry = {
							id: r.id,
							state: r.state,
							title: r.title,
							level: r.level ?? DEFAULT_LEVEL,
							priority: r.priority,
							acceptance: r.acceptance ?? "",
							progress: r.progress ?? 0,
							progress_note: r.progress_note ?? null,
							attempt: r.attempt ?? 0,
							queue_reason: r.queue_reason ?? null,
							last_error: r.last_error ?? null,
							needs: r.needs ?? null,
							checkpoints: parseCheckpointsJson(r.checkpoints_json),
						};
						const summary = membersSummary(db, r.id);
						if (summary.total > 0) {
							entry.is_multi = true;
							entry.members_total = summary.total;
							entry.members_done = summary.done;
							entry.members_open = summary.open;
							entry.members = summary.rows.map(decorateMember);
						}
						return entry;
					}),
				unaccepted: active.filter((r) => notTerminal(r) && !String(r.acceptance ?? "").trim()).length,
				archived,
			};
		});
	});
}

/** 扩展自动续租：仅普通写操作前刷新本 session 持有的租约。 */
export function touchSessionLeases(sessionId, opts = {}) {
	if (!sessionId) return { ok: true, renewed: 0 };
	const env = opts.env ?? process.env;
	const clock = resolveClock(opts);
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withTx(db, () => {
			const now = clock();
			const host = opts.host ?? hostName();
			const identity = opts.identity ?? {};
			const pid = Number.isInteger(identity.pid) ? identity.pid : process.pid;
			const proc = identity.procStart ?? (pid === process.pid ? procStart(process.pid) : undefined);
			const leases = db.prepare(`SELECT l.* FROM leases l JOIN tasks t ON t.id=l.task_id
				WHERE l.session_id=? AND t.state='doing' AND t.archived_at IS NULL AND l.attempt=t.attempt AND l.token=t.last_token
				AND (l.dispatch_state IS NULL OR (l.dispatch_state IN ('spawned','resumed') AND l.run_id=l.session_id))`).all(sessionId);
			let renewed = 0;
			for (const lease of leases) {
				// A dispatched headless/resumed worker may only refresh its lease from
				// the exact bound process. A resumed Pi process with the same session id
				// must first pass explicit /board resume.
				if (lease.dispatch_state != null) {
					const headless = lease.transport === "headless" && ["spawned", "resumed"].includes(lease.dispatch_state);
					const peer = lease.transport === "peer" && lease.dispatch_state === "spawned";
					if (!peer && !(headless && lease.host === host && lease.pid === pid && (!lease.proc_start || lease.proc_start === proc))) continue;
				}
				if (!(Date.parse(lease.expires_at) > now)) continue;
				const expires = iso(now + Number(lease.ttl_sec) * 1000);
				db.prepare("UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE task_id = ?").run(iso(now), expires, lease.task_id);
				renewed += 1;
			}
			const members = db.prepare("SELECT m.* FROM task_members m JOIN tasks t ON t.id=m.task_id WHERE m.session_id=? AND m.state='doing' AND m.token IS NOT NULL AND t.state='doing' AND t.archived_at IS NULL").all(sessionId);
			for (const member of members) {
				if (!(Date.parse(member.expires_at) > now)) continue;
				const expires = iso(now + Number(member.ttl_sec || 1800) * 1000);
				db.prepare("UPDATE task_members SET heartbeat_at = ?, expires_at = ? WHERE task_id = ? AND member_id = ?").run(
					iso(now),
					expires,
					member.task_id,
					member.member_id,
				);
				renewed += 1;
			}
			return { ok: true, renewed };
		});
	} finally {
		if (own) db.close();
	}
}
