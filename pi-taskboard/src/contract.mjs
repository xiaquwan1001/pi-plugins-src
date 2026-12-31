/**
 * pi-taskboard 的只读契约出口（`pi-taskboard/contract`）：
 * 「这个会话此刻正在认领/持有哪条任务」——给 pi-mailbox 等外部只读消费方用，不写库、不建库、不改租约、
 * 不触发 reap/续租。
 *
 * 真源是任务板 SQLite（`<stateRoot>/board.db`，stateRoot 与 `paths.mjs` 同口径：`PI_TASKBOARD_STATE`
 * > `<agentDir>/state/taskboard`），来源两张表：
 *   - `leases`（单方任务的 doing/reserved 租约，`session_id`/`pid`/`proc_start` 指向认领会话）；
 *   - `task_members`（多方任务里 `state='doing'` 的成员槽，同样带 `session_id`/`pid`/`proc_start`）。
 *
 * 有效性口径与任务板源侧（claim/reap）一致，统一按 `opts.now`（缺省 `Date.now()`）判定：
 *   - 任务必须存在、未归档、非终态；租约要求任务处于 doing/reserved，成员槽要求槽自身 `doing`；
 *   - 租约/成员槽自身 `expires_at` 必须存在且 `> now`（`expires_at <= now` 视为已到期，与 reap 一致）；
 *   - 读取不回收、不续租、不改库。
 *
 * 匹配口径：
 *   - 给了 `sessionId` 时只按 `session_id` 精确匹配，查不到不回落 PID（不跨会话认领）；
 *   - 仅在调用方未给 `sessionId` 时允许按 `pid` 兜底，且必须 `proc_start` 两侧都存在并相符；
 *     缺失或 procStart 不符时明确标为 `unconfirmed` / `pid-reuse`，默认认领不返回，不猜。
 *   - 默认只返回当前有效项；诊断用途传 `opts.includeInactive = true` 可显式请求非有效项，
 *     每项带 `valid`/`status`/`reason`/`observedAt`/`expiresAt`/`matchedBy`。
 *
 * 按源 DB `PRAGMA user_version` 识别 schema：已知版本（<= 当前 schema）正常只读；未知更高版本返回
 * `available:false, status:"unavailable", reason:"unsupported-schema"`（inspect 快照），不建表不写库；
 * 缺库/坏数据对 list/read 仍 fail-open 为 `[]`/`null`。
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { agentDir, expandHome } from "pi-plugin-kit";

import { SCHEMA_VERSION } from "./db.mjs";

/** 契约导出/语义版本：v2 新增有效性/观测时间/匹配依据字段、includeInactive 与 inspectTaskboardClaims。 */
export const TASKBOARD_CONTRACT_API_VERSION = 2;

/** 与 paths.mjs#stateRoot 同口径：`PI_TASKBOARD_STATE` 覆盖，否则 `<agentDir>/state/taskboard`。 */
export function taskboardStateRoot(env = process.env) {
	const override = typeof env?.PI_TASKBOARD_STATE === "string" ? env.PI_TASKBOARD_STATE.trim() : "";
	return path.resolve(override ? expandHome(override, env) : path.join(agentDir(env), "state", "taskboard"));
}

export function taskboardDbFile(env = process.env) {
	return path.join(taskboardStateRoot(env), "board.db");
}

const TERMINAL = new Set(["done", "failed", "cancelled"]);
const ACTIVE_LEASE_TASK_STATES = new Set(["doing", "reserved"]);

const LEASE_COLUMNS = `l.task_id AS task_id, l.attempt AS attempt, l.session_id AS session_id, l.pid AS pid,
	l.proc_start AS proc_start, l.owner AS owner, l.claimed_at AS claimed_at,
	l.expires_at AS source_expires_at, l.ttl_sec AS source_ttl_sec,
	l.transport AS transport, l.run_id AS run_id,
	t.id AS task_exists, t.title AS title, t.state AS task_state, t.board AS board, t.cwd AS cwd,
	t.progress AS progress, t.updated_at AS updated_at, t.expires_at AS task_expires_at, t.archived_at AS archived_at`;
const MEMBER_COLUMNS = `m.task_id AS task_id, m.member_id AS member_id, m.attempt AS attempt, m.session_id AS session_id,
	m.pid AS pid, m.proc_start AS proc_start, m.owner AS owner, m.progress AS progress, m.claimed_at AS claimed_at,
	m.expires_at AS source_expires_at, m.ttl_sec AS source_ttl_sec, m.state AS member_state,
	t.id AS task_exists, t.title AS title, t.state AS task_state, t.board AS board, t.cwd AS cwd,
	t.updated_at AS updated_at, t.expires_at AS task_expires_at, t.archived_at AS archived_at`;

function resolveObservedAt(opts = {}) {
	const raw = opts?.now;
	if (typeof raw === "function") {
		const value = Number(raw());
		return Number.isFinite(value) ? value : Date.now();
	}
	if (raw !== undefined && raw !== null) {
		const value = Number(raw);
		if (Number.isFinite(value)) return value;
	}
	return Date.now();
}

function normalizeTarget(target = {}) {
	const sessionId = typeof target?.sessionId === "string" ? target.sessionId.trim() : "";
	const rawPid = typeof target?.pid === "string" && /^\d+$/.test(target.pid.trim()) ? Number(target.pid.trim()) : target?.pid;
	const pid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
	const procStart = typeof target?.procStart === "string" && target.procStart.trim() ? target.procStart.trim() : "";
	return { sessionId, pid, procStart };
}

function evaluatePidProcStart(rowProcStartRaw, callerProcStart) {
	const rowProcStart =
		typeof rowProcStartRaw === "string"
			? rowProcStartRaw.trim()
			: rowProcStartRaw === null || rowProcStartRaw === undefined
				? ""
				: String(rowProcStartRaw).trim();
	if (!rowProcStart && !callerProcStart) return { ok: false, status: "unconfirmed", reason: "proc-start-missing" };
	if (!callerProcStart) return { ok: false, status: "unconfirmed", reason: "proc-start-missing-caller" };
	if (!rowProcStart) return { ok: false, status: "unconfirmed", reason: "proc-start-missing-source" };
	if (rowProcStart !== callerProcStart) return { ok: false, status: "pid-reuse", reason: "proc-start-mismatch" };
	return { ok: true, status: "active", reason: null };
}

function classify(row, kind, pidMatch, nowMs) {
	if (pidMatch && !pidMatch.ok) return { valid: false, status: pidMatch.status, reason: pidMatch.reason };
	if (row.task_exists === null || row.task_exists === undefined) {
		return { valid: false, status: "deleted", reason: "task-deleted" };
	}
	const archived = row.archived_at !== null && row.archived_at !== undefined && String(row.archived_at) !== "";
	if (archived) return { valid: false, status: "archived", reason: "task-archived" };
	const taskState = String(row.task_state ?? "");
	if (TERMINAL.has(taskState)) return { valid: false, status: "terminal", reason: `task-${taskState}` };
	if (kind === "member") {
		const memberState = String(row.member_state ?? "");
		if (TERMINAL.has(memberState)) return { valid: false, status: "terminal", reason: `member-${memberState}` };
		if (memberState !== "doing") return { valid: false, status: "released", reason: `member-${memberState || "unknown"}` };
		if (taskState !== "doing") return { valid: false, status: "released", reason: `task-${taskState || "unknown"}` };
	} else if (!ACTIVE_LEASE_TASK_STATES.has(taskState)) {
		return { valid: false, status: "released", reason: `task-${taskState || "unknown"}` };
	}
	const expiresRaw = row.source_expires_at;
	const expiresMs = expiresRaw === null || expiresRaw === undefined || expiresRaw === "" ? Number.NaN : Date.parse(String(expiresRaw));
	if (!Number.isFinite(expiresMs)) return { valid: false, status: "unconfirmed", reason: "missing-expiry" };
	// 与源侧 reap 口径一致：expires_at <= now 即到期。
	if (expiresMs <= nowMs) return { valid: false, status: "expired", reason: "expires-at" };
	return { valid: true, status: "active", reason: null };
}

function buildClaim(row, kind, { nowMs, matchedBy, pidMatch }) {
	const verdict = classify(row, kind, pidMatch, nowMs);
	const sessionId = typeof row.session_id === "string" && row.session_id ? row.session_id : null;
	const pid = row.pid === null || row.pid === undefined ? null : Number(row.pid);
	const progress = Number(row.progress) || 0;
	const claim = {
		source: "taskboard",
		taskId: String(row.task_id),
		memberId: kind === "member" ? String(row.member_id) : null,
		title: String(row.title ?? "").trim(),
		state: String(row.task_state ?? ""),
		claimState: kind === "member" ? String(row.member_state ?? "") : String(row.task_state ?? ""),
		attempt: Number(row.attempt) || 0,
		sessionId,
		pid: Number.isFinite(pid) ? pid : null,
		progress,
		board: row.board ?? null,
		cwd: row.cwd ?? null,
		updatedAt: row.updated_at ?? null,
		observedAt: new Date(nowMs).toISOString(),
		expiresAt: row.source_expires_at ?? null,
		taskExpiresAt: row.task_expires_at ?? null,
		ttlSec: row.source_ttl_sec === null || row.source_ttl_sec === undefined ? null : Number(row.source_ttl_sec),
		valid: verdict.valid,
		status: verdict.status,
		reason: verdict.reason,
		matchedBy,
		...(row.transport ? { transport: row.transport } : {}),
	};
	return claim;
}

function dedupe(claims) {
	const seen = new Set();
	const out = [];
	for (const claim of claims) {
		const key = `${claim.taskId}:${claim.memberId ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(claim);
	}
	return out;
}

function sortClaims(claims) {
	const stateRank = (state) => (state === "doing" ? 0 : state === "reserved" ? 1 : 2);
	return claims.sort((a, b) => {
		if (a.valid !== b.valid) return a.valid ? -1 : 1;
		const r = stateRank(a.state) - stateRank(b.state);
		if (r !== 0) return r;
		const u = String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""));
		if (u !== 0) return u;
		return `${a.taskId}:${a.memberId ?? ""}`.localeCompare(`${b.taskId}:${b.memberId ?? ""}`);
	});
}

function unavailable(base, reason, extra = {}) {
	return {
		...base,
		available: false,
		status: "unavailable",
		reason,
		schemaVersion: extra.schemaVersion ?? null,
		supportedSchemaVersion: SCHEMA_VERSION,
	};
}

// Read both sources under the same SQLite snapshot. Group by the *lookup* key,
// not just session_id: PID-only entries can disagree about the process start.
function claimGroups(db, targets, nowMs, includeInactive) {
	const groups = targets.map(() => []);
	const sessions = new Map();
	const pids = new Map();
	targets.forEach((target, index) => {
		const { sessionId, pid, procStart } = normalizeTarget(target);
		if (!sessionId && !pid) return;
		const map = sessionId ? sessions : pids;
		const key = sessionId || pid;
		if (!map.has(key)) map.set(key, []);
		map.get(key).push({ index, procStart });
	});
	for (const [column, map] of [["session_id", sessions], ["pid", pids]]) {
		const keys = [...map.keys()];
		// Bound host parameters even for large registries. Both SQL identifiers are constants.
		for (let offset = 0; offset < keys.length; offset += 500) {
			const chunk = keys.slice(offset, offset + 500);
			const filter = column + " IN (" + chunk.map(() => "?").join(",") + ")";
			const collect = (kind, rows) => {
				for (const row of rows) {
					for (const { index, procStart } of map.get(row[column]) ?? []) {
						const pidMatch = column === "pid" ? evaluatePidProcStart(row.proc_start, procStart) : null;
						groups[index].push(buildClaim(row, kind, { nowMs, matchedBy: pidMatch ? "pid" : "sessionId", pidMatch }));
					}
				}
			};
			collect("lease", db.prepare(`SELECT ${LEASE_COLUMNS} FROM leases l LEFT JOIN tasks t ON t.id = l.task_id WHERE l.${filter}`).iterate(...chunk));
			collect("member", db.prepare(`SELECT ${MEMBER_COLUMNS} FROM task_members m LEFT JOIN tasks t ON t.id = m.task_id WHERE m.${filter}`).iterate(...chunk));
		}
	}
	return groups.map(claims => {
		const sorted = sortClaims(dedupe(claims));
		return includeInactive ? sorted : sorted.filter(c => c.valid);
	});
}

function inspectTargets(targets, opts) {
	const nowMs = resolveObservedAt(opts);
	const base = {
		apiVersion: TASKBOARD_CONTRACT_API_VERSION,
		observedAt: new Date(nowMs).toISOString(),
		includeInactive: opts.includeInactive === true,
	};
	const env = opts.env ?? process.env;
	const file = typeof opts.file === "string" && opts.file.trim() ? opts.file : taskboardDbFile(env);
	base.file = file;
	if (!fs.existsSync(file)) return unavailable(base, "missing-db");
	let db;
	try {
		db = new DatabaseSync(file, { readOnly: true });
	} catch {
		return unavailable(base, "open-failed");
	}
	try {
		db.exec("BEGIN");
		let dbVersion = 0;
		try {
			const row = db.prepare("PRAGMA user_version").get();
			dbVersion = Number(row?.user_version ?? 0);
		} catch {
			return unavailable(base, "read-error");
		}
		if (!Number.isFinite(dbVersion) || dbVersion < 0) {
			return unavailable(base, "unsupported-schema", { schemaVersion: null });
		}
		if (dbVersion > SCHEMA_VERSION) {
			return unavailable(base, "unsupported-schema", { schemaVersion: dbVersion });
		}
		const groups = claimGroups(db, targets, nowMs, base.includeInactive);
		db.exec("COMMIT");
		return {
			...base,
			available: true,
			status: "ok",
			reason: null,
			schemaVersion: dbVersion,
			supportedSchemaVersion: SCHEMA_VERSION,
			groups,
		};
	} catch {
		return unavailable(base, "read-error");
	} finally {
		try {
			db.close();
		} catch {
			/* ignore */
		}
	}
}

/**
 * 只读检查任务板数据库并返回契约快照（包含可用性/schema/观测时间/匹配结果）。
 * 缺库、打不开、坏数据一律 `available:false, status:"unavailable"`（不抛错）；未知更高 schema
 * 返回 `reason:"unsupported-schema"`，不建表、不写库。
 *
 * @param {{sessionId?:string, pid?:number, procStart?:string|null}} [target]
 * @param {{env?:Record<string,string|undefined>, file?:string, now?:number|(() => number),
 *   includeInactive?:boolean}} [opts]
 */
export function inspectTaskboardClaims(target = {}, opts = {}) {
	const { groups, ...snapshot } = inspectTargets([target], opts);
	return { ...snapshot, claims: groups?.[0] ?? [] };
}

/** Like readTaskboardClaim for each input, in input order, with one observation time and read-only open. */
export function readTaskboardClaims(targets, opts = {}) {
	if (!Array.isArray(targets) || !targets.length) return [];
	const { groups } = inspectTargets(targets, opts);
	return targets.map((_, index) => groups?.[index]?.[0] ?? null);
}

/**
 * 列出会话当前有效的任务认领（只读）。没有 sessionId 且没有正整数 pid ⇒ `[]`。
 * 先按 sessionId 精确查 leases/members；给了 sessionId 但没命中时不回落 PID。
 * 仅在未提供 sessionId 时按 pid + procStart 兜底（缺/不符不猜）。默认只返回有效项；
 * `opts.includeInactive = true` 时附诊断非有效项（valid:false + status/reason）。
 *
 * @param {{sessionId?:string, pid?:number, procStart?:string|null}} [target]
 * @param {{env?:Record<string,string|undefined>, file?:string, now?:number|(() => number),
 *   includeInactive?:boolean}} [opts]
 */
export function listTaskboardClaims(target = {}, opts = {}) {
	return inspectTaskboardClaims(target, opts).claims;
}

/** 单条版本：第一条当前有效任务归属；查不到/不可用返回 `null`。 */
export function readTaskboardClaim(target = {}, opts = {}) {
	return listTaskboardClaims(target, opts)[0] ?? null;
}
