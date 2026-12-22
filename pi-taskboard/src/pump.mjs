// pump.mjs —— 无状态机械派发器：`taskboard pump --once`。
// 只做「ready 任务 → reservation → pi-peer-agent 拉起目标 cwd 的 worker」；失败三分支回滚，板状态是唯一真源。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { agentDir, countSpawnsThisHour as countSpawnsInWindow } from "pi-plugin-kit";
import {
	allowWorkspace,
	parseAllowDocument as parseAllowDocumentCore,
	resolveAllowFile as resolveAllowFileCore,
} from "pi-source-gate";

import { openDb, withRead, withTx } from "./db.mjs";
import { iso, boardEnabled, boardMaxParallel, flushNotifications, retryOutbox, rotateTasks, reapForPump } from "./core.mjs";
import { syncPointers } from "./pointer.mjs";
import { listMailboxPeers, reusableSessionFor, sendReuseDispatch } from "./mailbox.mjs";
import { briefsDir } from "./paths.mjs";
import { envError } from "./errors.mjs";
import { wakeOffline } from "./wake-offline.mjs";

const RESERVATION_TTL_SEC = 5 * 60;
const SPAWN_TIMEOUT_MS = 60_000;
// 瞬时容量/传输失败后的冷却窗：pump timer 每 15s 一拍，没有冷却会每拍重复 reserve + spawn_failed 写 event。
const SPAWN_COOLDOWN_MS = 60_000;
// peer-agent 把同 cwd 满额标成 retryable:false（policy 闸），但对 pump 仍是暂时背压，同样进冷却。
const CAPACITY_REASONS = new Set(["too_many_peer", "too_many_live"]);

/**
 * allow.json 路径：统一走 `pi-source-gate` `resolveAllowFile`；
 * 薄适配显式打开 `taskboardEnv`（保留 `PI_TASKBOARD_ALLOW_FILE` 作为本包测试/本机覆盖，
 * 放在 `PI_SPAWN_ALLOW_FILE` 之后，优先级口径不变）。
 */
function resolveAllowFile(env) {
	return resolveAllowFileCore(env, { taskboardEnv: true });
}

function closedAllow() {
	return { defaultEnabled: false, workspaces: {} };
}

/**
 * 薄适配：pi-source-gate `parseAllowDocument` 失败时带 `problem` 码；本包既有导出形状是精确
 * `{defaultEnabled, workspaces}`（pump 用例 deepEqual 锁定），这里剥掉 `problem`，fail-closed 语义不变。
 */
export function parseAllowDocument(doc) {
	const { defaultEnabled, workspaces } = parseAllowDocumentCore(doc);
	return { defaultEnabled, workspaces };
}

function readAllowFile(env) {
	try {
		return parseAllowDocument(JSON.parse(fs.readFileSync(resolveAllowFile(env), "utf8")));
	} catch {
		return closedAllow();
	}
}

/** 薄适配：本包 `workspaceAllowed(allow, cwd)` 内部做 realpath（失败保留原串）后再走共享 `allowWorkspace`。 */
function workspaceAllowed(allow, cwd) {
	let cwdReal = String(cwd ?? "");
	try {
		cwdReal = fs.realpathSync(cwdReal);
	} catch {
		/* cwd 不可解析时保持原样比较（与 peer-agent 的 cwdExists 失败路径一致：不允许） */
	}
	return allowWorkspace({ defaultEnabled: allow?.defaultEnabled === true, workspaces: allow?.workspaces ?? {} }, cwdReal);
}

/** 读 spawn ledger 目录（目录保留在本包：state/session-spawn 的只读方）；坏 JSON / 读失败跳过。 */
function readSpawnRecords(env) {
	const dir = path.join(agentDir(env), "state", "session-spawn", "spawns");
	let names = [];
	try {
		names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
	} catch {
		return [];
	}
	const records = [];
	for (const name of names) {
		try {
			records.push(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
		} catch {
			continue;
		}
	}
	return records;
}

function spawnSessionIdsOf(records) {
	const out = new Set();
	for (const record of records) {
		if (!record || typeof record !== "object" || Array.isArray(record)) continue;
		const sid = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
		if (sid) out.add(sid);
	}
	return out;
}

/** 与 pi-peer-agent 同口径：计数判据委托 kit `countSpawnsThisHour`（`reused !== true` 且 `at ∈ [now-1h, now]`）。 */
export const countSpawnsThisHour = (env, now) => countSpawnsInWindow(readSpawnRecords(env), now);

/**
 * spawn ledger 记录的会话集合：`<agentDir>/state/session-spawn/spawns/*.json` 的 sessionId。
 * 这些会话都是被带特定 goal 专门拉起的（planner / peer / 交接 / worker），不是可复用的空闲 worker 池。
 * 反例：R610/R611 常驻并行度 planner 由 spawn_peer_session（source=tool）拉起、只读未碰任务板，
 * 旧逻辑只按 taskboard 历史排除 ⇒ 新任务的 reservation 被 pump.reused 错派给 planner。
 * 坏 JSON / 坏条目跳过（只影响本集合，其它排除源不变）。
 */
export function spawnLedgerSessionIds(env) {
	return spawnSessionIdsOf(readSpawnRecords(env));
}

// 0 = 不限制（默认）；正数才启用上限。
function globalMax(env) {
	const raw = env?.PI_TASKBOARD_MAX_PARALLEL;
	if (raw === undefined || raw === null || String(raw).trim() === "") return 0;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : 0;
}

function spawnQuota(env) {
	const raw = env?.PI_SPAWN_MAX_PER_HOUR;
	if (raw === undefined || raw === null || String(raw).trim() === "") return 0;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : 0;
}

function pumpBatchMax(env) {
	const raw = env?.PI_TASKBOARD_PUMP_BATCH;
	if (raw === undefined || raw === null || String(raw).trim() === "") return 0;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : 0;
}

function activeCounts(db, board) {
	// 活跃工作单元 = 旧单方任务租约/预占 + 成员槽（doing/reserved）；单方任务口径不变。
	const boardLegacy = db
		.prepare(
			"SELECT COUNT(*) AS n FROM tasks t WHERE t.board = ? AND t.state IN ('doing','reserved') AND NOT EXISTS (SELECT 1 FROM task_members m WHERE m.task_id = t.id)",
		)
		.get(board);
	const boardSlots = db
		.prepare("SELECT COUNT(*) AS n FROM task_members m JOIN tasks t ON t.id = m.task_id WHERE t.board = ? AND m.state IN ('doing','reserved')")
		.get(board);
	const globalLegacy = db
		.prepare(
			"SELECT COUNT(*) AS n FROM tasks t WHERE t.state IN ('doing','reserved') AND NOT EXISTS (SELECT 1 FROM task_members m WHERE m.task_id = t.id)",
		)
		.get();
	const globalSlots = db.prepare("SELECT COUNT(*) AS n FROM task_members m WHERE m.state IN ('doing','reserved')").get();
	return { board: Number(boardLegacy.n) + Number(boardSlots.n), global: Number(globalLegacy.n) + Number(globalSlots.n) };
}

function readyTasks(db) {
	// pump 暂只派发单方任务；多方任务（有 task_members 行）由各仓手动 `claim --cwd/--member` 领取。
	const rows = db
		.prepare(
			"SELECT * FROM tasks WHERE state = 'todo' AND NOT EXISTS (SELECT 1 FROM task_members m WHERE m.task_id = tasks.id) ORDER BY priority DESC, seq ASC",
		)
		.all();
	const out = [];
	for (const row of rows) {
		if (!boardEnabled(db, row.board)) continue;
		const unmet = db
			.prepare(
				"SELECT d.depends_on AS id, t.state AS state FROM task_deps d LEFT JOIN tasks t ON t.id = d.depends_on WHERE d.task_id = ? AND (t.state IS NULL OR t.state != 'done')",
			)
			.all(row.id);
		if (unmet.length > 0) continue;
		out.push({ ...row });
	}
	return out;
}

/**
 * 复用目标排除集合：taskboard 已经「碰过」的会话不再当 worker 目标。
 * 证据三源：任务创建者（专门调度的 agent）、reservation/lease 记录的 worker、events 里的 actor 与
 * detail.sessionId（含未 claim 的 pump.spawned/pump.reused）。`pump` / `cli` 这类非会话 actor 不算。
 */
function exclusionSessionIds(db) {
	const out = new Set();
	const add = (value) => {
		if (typeof value !== "string") return;
		const sid = value.trim();
		if (!sid || sid === "pump" || sid === "cli") return;
		out.add(sid);
	};
	for (const row of db.prepare("SELECT created_by FROM tasks WHERE created_by IS NOT NULL").all()) add(row.created_by);
	for (const row of db.prepare("SELECT worker_session_id FROM reservations WHERE worker_session_id IS NOT NULL").all()) add(row.worker_session_id);
	for (const row of db.prepare("SELECT session_id FROM leases WHERE session_id IS NOT NULL").all()) add(row.session_id);
	for (const row of db.prepare("SELECT DISTINCT actor FROM events WHERE actor IS NOT NULL").all()) add(row.actor);
	for (const row of db.prepare("SELECT detail FROM events WHERE detail LIKE '%\"sessionId\"%'").all()) {
		try {
			const d = JSON.parse(row.detail);
			if (d && typeof d === "object") add(d.sessionId);
		} catch {
			/* 坏 detail 不影响排除集合的其它来源 */
		}
	}
	return out;
}

// 完整 brief 落盘到 briefs/<task>-a<attempt>.md；kickoff 只发短指针，不再内联 spec/acceptance 全文。
function buildBrief(task, reservation, now) {
	const heartbeatAt = iso(now + 30 * 60 * 1000);
	return [
		`【pi:taskboard:task】 id=${task.id} attempt=${reservation.attempt} reservation=${reservation.token}`,
		"",
		`你是任务板派出的 worker。目标项目：${task.cwd}`,
		`任务标题：${task.title}`,
		"",
		task.spec ? task.spec : "（无补充说明，标题即任务。）",
		"",
		`验收判据（acceptance）：${task.acceptance ? task.acceptance : "（未设置——done --gate pass 会被拒；先 taskboard update " + task.id + " --acceptance \"命令/期望\"）"}`,
		"",
		"执行约定（必须遵守）：",
		`1. 先领取：运行 taskboard claim ${task.id} --reserve ${reservation.token} --json`,
		`   - 若返回 exit 3（reservation 已过期/被替换/任务不可领取），立即停手，不做任何文件修改，直接退出。`,
		`2. 领取成功后，环境/输出中有 TASK_ID / TASK_ATTEMPT / TASK_TOKEN（JSON 里的 token）。`,
		`   - 租约默认 30 分钟；长任务请每 10 分钟左右运行 taskboard heartbeat ${task.id} --token <token>（心跳截止约 ${heartbeatAt}）。`,
		`   - 进度：taskboard progress ${task.id} --token <token> --percent <0-100> --note "..."`,
		`3. 完成：taskboard done ${task.id} --token <token> --gate pass --summary "..." --evidence "实际命令与输出/文件指针"（缺 acceptance/evidence/summary 会被拒；未核实只能 --gate unverified）`,
		`   失败：taskboard fail ${task.id} --token <token> --error "..."；缺少外部条件：taskboard block ${task.id} --token <token> --needs "..."`,
	].join("\n");
}

// 派发 kickoff（spawn 的 --kickoff-file 与复用会话的 --follow-up）：只保留头部、brief 文件指针与领取/停手指令。
function buildKickoff(task, reservation, briefFile, now) {
	const heartbeatAt = iso(now + 30 * 60 * 1000);
	return [
		`【pi:taskboard:task】 id=${task.id} attempt=${reservation.attempt} reservation=${reservation.token}`,
		`先读 ${briefFile}（完整任务 brief：说明/验收判据/执行约定；也可 taskboard show ${task.id}），再领取：`,
		`taskboard claim ${task.id} --reserve ${reservation.token} --json`,
		`- 返回 exit 3（reservation 已过期/被替换/任务不可领取）⇒ 立即停手，不做任何文件修改，直接退出。`,
		`- 领取后环境/输出有 TASK_ID / TASK_ATTEMPT / TASK_TOKEN；按 brief 执行，heartbeat（截止约 ${heartbeatAt}）/progress/done/fail/block 均带 --token。`,
	].join("\n");
}

/**
 * 冷却截止时间编码在 queue_reason：`spawn:<reason>@<untilEpochMs>`。
 * 用现有列，不增 schema；截止前 pump 跳过该任务且零写盘/零 event。
 */
function spawnCooldownUntil(task) {
	const m = /^spawn:[^@]+@(\d+)$/.exec(String(task.queue_reason ?? ""));
	if (!m) return 0;
	const until = Number(m[1]);
	return Number.isFinite(until) ? until : 0;
}

function spawnCooldownActive(task, now) {
	return now < spawnCooldownUntil(task);
}

function failureNeedsCooldown(reason, retryable) {
	return retryable === true || CAPACITY_REASONS.has(reason);
}

function reserveOne(db, env, task, now) {
	const token = crypto.randomBytes(16).toString("hex");
	const attempt = task.attempt + 1;
	const reservation = {
		task_id: task.id,
		token,
		attempt,
		reserved_at: iso(now),
		expires_at: iso(now + RESERVATION_TTL_SEC * 1000),
	};
	db.prepare("INSERT INTO reservations(task_id, token, attempt, reserved_at, expires_at) VALUES (?,?,?,?,?)").run(
		reservation.task_id,
		reservation.token,
		reservation.attempt,
		reservation.reserved_at,
		reservation.expires_at,
	);
	db.prepare("UPDATE tasks SET state = 'reserved', queue_reason = NULL, updated_at = ?, version = version + 1 WHERE id = ? AND state = 'todo'").run(
		iso(now),
		task.id,
	);
	db.prepare("INSERT INTO events(ts, board, task_id, attempt, event, actor, detail) VALUES (?,?,?,?,?,?,?)").run(
		iso(now),
		task.board,
		task.id,
		attempt,
		"pump.reserved",
		"pump",
		JSON.stringify({ expiresAt: reservation.expires_at }),
	);
	return reservation;
}

function recordEvent(db, { now, board, taskId, attempt, event, actor = "pump", detail }) {
	db.prepare("INSERT INTO events(ts, board, task_id, attempt, event, actor, detail) VALUES (?,?,?,?,?,?,?)").run(
		iso(now),
		board ?? null,
		taskId ?? null,
		attempt ?? null,
		event,
		actor,
		detail === undefined ? null : JSON.stringify(detail),
	);
}

/** dryRun：零写盘，只在事务外列出会派发的任务；自己维护「已计划占用」配额以对齐真实 picks。 */
function planDryRun({ db, env, now, spawnedThisHour }) {
	return withRead(db, () => {
		const planned = [];
		const quota = { count: spawnedThisHour, limit: spawnQuota(env) };
		const allow = readAllowFile(env);
		const plannedBoards = new Map();
		let plannedTotal = 0;
		for (const task of readyTasks(db)) {
			const counts = activeCounts(db, task.board);
			const boardCap = boardMaxParallel(db, task.board);
			const used = plannedBoards.get(task.board) ?? 0;
			const gmax = globalMax(env);
			let reason = null;
			if (!workspaceAllowed(allow, task.cwd)) reason = "cwd_not_allowed";
			else if (spawnCooldownActive(task, now)) reason = "budget:spawn_cooldown";
			else if (boardCap > 0 && counts.board + used >= boardCap) reason = "budget:board_parallel";
			else if (gmax > 0 && counts.global + plannedTotal >= gmax) reason = "budget:global_parallel";
			else if (quota.limit > 0 && quota.count >= quota.limit) reason = "budget:peer_hour";
			if (!reason) {
				quota.count += 1;
				plannedTotal += 1;
				plannedBoards.set(task.board, used + 1);
			}
			planned.push({ taskId: task.id, title: task.title, cwd: task.cwd, action: reason ? "skip" : "would-spawn", queueReason: reason });
		}
		return { ok: true, dryRun: true, planned };
	});
}

/** 事务内先 reap 再按配额/并发/白名单选候选并原子写 reservation。 */
function pickReservations({ db, env, now, spawnedThisHour, host, reapNotifications }) {
	return withTx(db, () => {
		reapForPump(db, { now, host, notifications: reapNotifications });
		const quota = { count: spawnedThisHour, limit: spawnQuota(env) };
		const allow = readAllowFile(env);
		const chosen = [];
		for (const task of readyTasks(db)) {
			const counts = activeCounts(db, task.board);
			const boardCap = boardMaxParallel(db, task.board);
			if (!workspaceAllowed(allow, task.cwd)) continue;
			if (spawnCooldownActive(task, now)) continue;
			// reserveOne 立刻把任务置 reserved，下一轮的 counts 已含本次已选任务；
			// 不能再叠加 chosen.length/usedBoards（旧实现双计，导致 cap=N 实际只派 N-1 个）。
			if (boardCap > 0 && counts.board >= boardCap) continue;
			const gmax = globalMax(env);
			if (gmax > 0 && counts.global >= gmax) continue;
			if (quota.limit > 0 && quota.count >= quota.limit) break;
			const reservation = reserveOne(db, env, task, now);
			chosen.push({ task: { ...task }, reservation });
			quota.count += 1;
			const bmax = pumpBatchMax(env);
			if (bmax > 0 && chosen.length >= bmax) break;
		}
		return chosen;
	});
}

/** 派发一条已占位的候选：写 brief/kickoff → 优先复用空闲平级会话 → 否则 spawn；失败按三分支回滚。 */
function dispatchOne({ db, env, now, task, reservation, usedReuseSessions, getPeers, opts, mailboxTimeoutMs, spawnBin }) {
	const brief = buildBrief(task, reservation, now);
	const dir = briefsDir(env);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const briefFile = path.join(dir, `${task.id}-a${reservation.attempt}.md`);
	fs.writeFileSync(briefFile, brief, { encoding: "utf8", mode: 0o600 });
	const kickoff = buildKickoff(task, reservation, briefFile, now);
	const kickoffFile = path.join(dir, `${task.id}-a${reservation.attempt}.kickoff.md`);
	fs.writeFileSync(kickoffFile, kickoff, { encoding: "utf8", mode: 0o600 });
	db.prepare("UPDATE reservations SET brief = ? WHERE task_id = ?").run(brief, task.id);
	// 优先复用同 cwd 的空闲真·平级会话（`busy` 严格为 false 才算空闲；缺失/未知不当空闲）。
	const reusable = opts.reuse === false ? null : reusableSessionFor(getPeers(), task.cwd, usedReuseSessions, env);
	if (reusable) {
		const reuse = sendReuseDispatch({
			env,
			sessionId: reusable.sessionId,
			taskId: task.id,
			attempt: reservation.attempt,
			reservationToken: reservation.token,
			brief: kickoff,
			runFn: opts.mailboxRunFn,
			timeoutMs: mailboxTimeoutMs,
		});
		if (reuse.ok) {
			withTx(db, () => {
				db.prepare("UPDATE reservations SET worker_session_id = ?, worker_pid = NULL WHERE task_id = ?").run(reusable.sessionId, task.id);
				recordEvent(db, {
					now,
					board: task.board,
					taskId: task.id,
					attempt: reservation.attempt,
					event: "pump.reused",
					detail: { sessionId: reusable.sessionId, id: reuse.id, pid: reusable.pid },
				});
				return { ok: true };
			});
			usedReuseSessions.add(reusable.sessionId);
			return { taskId: task.id, action: "reserved", sessionId: reusable.sessionId, reused: true };
		}
		if (reuse.timedOut) {
			// 与 spawn 超时同口径：投递结果未知，保留 reservation 到 TTL，不立即重投。
			recordEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: reservation.attempt,
				event: "pump.reuse_unknown",
				detail: { timeout: true, sessionId: reusable.sessionId, id: reuse.id },
			});
			return { taskId: task.id, action: "spawn-unknown", reservation: reservation.token, reused: true };
		}
		recordEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt: reservation.attempt,
			event: "pump.reuse_failed",
			detail: {
				sessionId: reusable.sessionId,
				id: reuse.id,
				reason: reuse.reason,
				...(reuse.exitCode !== undefined ? { exitCode: reuse.exitCode } : {}),
				message: reuse.message,
			},
		});
		usedReuseSessions.add(reusable.sessionId);
		// 复用投递失败（会话已退/已换实例等）⇒ 本拍不再重复打该会话，回落到 pi-peer-agent 新建会话路径。
	}
	const goal = `taskboard ${task.id}: ${task.title}`.slice(0, 200);
	const r = (opts.spawnFn ?? ((a) => spawnSync(spawnBin, a, { encoding: "utf8", env, timeout: opts.timeoutMs ?? SPAWN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] })))([
		"--cwd",
		task.cwd,
		"--kickoff-file",
		kickoffFile,
		"--goal",
		goal,
		"--source",
		"auto",
		"--json",
	]);
	const stderr = String(r.stderr ?? "");
	if (r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM") {
		// 未知态：保留 reservation 到 TTL，不立即重投（CLI 可能已拉会话）。
		recordEvent(db, { now, board: task.board, taskId: task.id, attempt: reservation.attempt, event: "pump.spawn_unknown", detail: { timeout: true } });
		return { taskId: task.id, action: "spawn-unknown", reservation: reservation.token };
	}
	let parsed = null;
	try {
		parsed = JSON.parse(String(r.stdout ?? "").trim().split("\n").pop() || "{}");
	} catch {
		parsed = null;
	}
	if (r.status === 0 && parsed && parsed.ok === true) {
		withTx(db, () => {
			db.prepare("UPDATE reservations SET worker_session_id = ?, worker_pid = ? WHERE task_id = ?").run(
				parsed.sessionId ?? null,
				Number.isInteger(parsed.pid) ? parsed.pid : null,
				task.id,
			);
			recordEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: reservation.attempt,
				event: "pump.spawned",
				detail: { sessionId: parsed.sessionId ?? null, pid: parsed.pid ?? null, reused: parsed.reused === true },
			});
			return { ok: true };
		});
		return { taskId: task.id, action: "reserved", sessionId: parsed.sessionId ?? null, pid: parsed.pid ?? null };
	}
	const reason = parsed?.reason ?? (r.error?.code === "ENOENT" ? "spawn-bin-missing" : "spawn-failed");
	const retryable = parsed?.retryable === true;
	const cooldownUntil = failureNeedsCooldown(reason, retryable) ? now + SPAWN_COOLDOWN_MS : null;
	const queueReason = cooldownUntil === null ? `spawn:${reason}` : `spawn:${reason}@${cooldownUntil}`;
	withTx(db, () => {
		db.prepare("DELETE FROM reservations WHERE task_id = ?").run(task.id);
		db.prepare("UPDATE tasks SET state = 'todo', queue_reason = ?, updated_at = ?, version = version + 1 WHERE id = ? AND state = 'reserved'").run(
			queueReason,
			iso(now),
			task.id,
		);
		recordEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt: reservation.attempt,
			event: "pump.spawn_failed",
			detail: {
				reason,
				retryable,
				...(cooldownUntil === null ? {} : { cooldownUntil: iso(cooldownUntil) }),
				message: String(parsed?.message ?? stderr).slice(0, 200),
			},
		});
		return { ok: true };
	});
	return {
		taskId: task.id,
		action: "requeued",
		reason,
		retryable,
		...(cooldownUntil === null ? {} : { cooldownUntil: iso(cooldownUntil) }),
	};
}

/**
 * pump --once：单实例由调用方（systemd timer + flock）保证；本函数自身幂等。
 * dryRun：零写盘，只列出会派发的任务。
 */
export function pumpOnce(opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const dryRun = opts.dryRun === true;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	const spawnBin = env.PI_TASKBOARD_PEER_BIN?.trim() || "pi-peer-agent";
	let deferDbClose = false;
	try {
		// spawn ledger 每拍只读一次：配额计数与复用排除集共用同一份快照（pump timer 15s 一拍）。
		const spawnLedger = readSpawnRecords(env);
		const spawnedThisHour = countSpawnsInWindow(spawnLedger, now);
		if (dryRun) return planDryRun({ db, env, now, spawnedThisHour });

		// C1：先重试到期的 notify_outbox（成功删行并记 notify.sent，失败按退避更新至 deadline）。
		const outboxResult = retryOutbox(db, { env, now }, { mailboxRunFn: opts.mailboxRunFn, mailboxTimeoutMs: opts.mailboxTimeoutMs });
		// 1. 先 reap + 选候选 + 写 reservation（事务内原子占位）。
		const reapNotifications = [];
		const picks = pickReservations({ db, env, now, spawnedThisHour, host: opts.host ?? os.hostname(), reapNotifications });
		if (reapNotifications.length > 0) {
			flushNotifications(db, { env, now }, reapNotifications);
		}
		// 轮回：把超出保留窗口的终态任务移出活跃面（只置 archived_at；默认 keep=10/older=3d，无候选则零写盘）。
		let rotated = 0;
		try {
			const rot = rotateTasks({ env, now, actor: "pump" }, { env, now, db });
			if (rot?.ok) rotated = rot.count;
		} catch {
			/* 轮转为旁路，不阻塞派发 */
		}
		let peersCache = null;
		const usedReuseSessions = new Set(exclusionSessionIds(db));
		for (const sid of spawnSessionIdsOf(spawnLedger)) usedReuseSessions.add(sid);
		const mailboxTimeoutMs = opts.mailboxTimeoutMs;
		const getPeers = () => {
			if (peersCache === null) {
				const listed = listMailboxPeers(env, { runFn: opts.mailboxRunFn, timeoutMs: mailboxTimeoutMs });
				peersCache = listed.ok ? listed.peers : [];
			}
			return peersCache;
		};
		const results = [];
		for (const { task, reservation } of picks) {
			results.push(
				dispatchOne({ db, env, now, task, reservation, usedReuseSessions, getPeers, opts, mailboxTimeoutMs, spawnBin }),
			);
		}
		try {
			syncPointers(db, { env, now });
		} catch {
			/* best-effort pointer refresh */
		}
		// Q3 opt-in 离线唤醒（默认关）：只有 `PI_TASKBOARD_WAKE_OFFLINE=1` 才跑；HTTP 是异步的，
		// pumpOnce 保持同步返回，唤醒 Promise 挂在 `wake` 上（可写可配置：CLI `await` 后替换为汇总对象）。
		let wakePromise = null;
		if (String(env.PI_TASKBOARD_WAKE_OFFLINE ?? "").trim() === "1") {
			const allow = readAllowFile(env);
			const wakeOpts = {
				allowed: (cwd) => workspaceAllowed(allow, cwd),
				spawnsThisHour: spawnedThisHour,
				spawnLimit: spawnQuota(env),
				fetchImpl: opts.wakeFetchImpl,
				timeoutMs: opts.wakeTimeoutMs,
			};
			wakePromise = wakeOffline(db, { env, now }, wakeOpts)
				.catch(() => ({ enabled: true, error: "wake-failed", candidates: 0, attempted: 0, resumed: 0, deferred: 0, failed: 0, rejected: 0, skipped: 0 }))
				.finally(() => {
					if (own) db.close();
				});
			deferDbClose = own;
		}
		const result = {
			ok: true,
			dryRun: false,
			dispatched: results,
			...(rotated > 0 ? { rotated } : {}),
			...(outboxResult.processed > 0 ? { outbox: outboxResult } : {}),
		};
		if (wakePromise) Object.defineProperty(result, "wake", { value: wakePromise, enumerable: false, writable: true, configurable: true });
		return result;
	} catch (error) {
		return envError("pump-failed", String(error?.message ?? error));
	} finally {
		if (own && !deferDbClose) db.close();
	}
}
