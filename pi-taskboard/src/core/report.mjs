// core/report.mjs —— taskboard ↔ pi-last-report 的松耦合联动面。
// 只保存 worker sessionId 的引用，不复制会话正文；正文仍由 pi-last-report 按需从 JSONL 读取。
import { withQueryDb } from "../db.mjs";
import { readLastReport } from "pi-last-report/service";

const REPORT_TRANSPORTS = new Set(["headless", "peer"]);

/**
 * 返回一个可交给 pi-last-report 的 worker 会话引用。
 * subagent 的 runId 是 runner 内部 id，不冒充 sessionId；headless/peer 的 runId
 * 同时就是 pi 会话 id，因此才建立 last_report 链接。
 */
export function reportRefForDispatch({ transport, runId, workerSessionId, attempt } = {}) {
	const kind = String(transport ?? "").trim().toLowerCase();
	if (!REPORT_TRANSPORTS.has(kind)) return null;
	const session = String(workerSessionId ?? runId ?? "").trim();
	if (!session) return null;
	return {
		session,
		transport: kind,
		...(attempt !== undefined && attempt !== null ? { attempt: Number(attempt) } : {}),
		pointer: `tools.last_report({session:${JSON.stringify(session)}})`,
	};
}

function parseDetail(raw) {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw);
		return value && typeof value === "object" && !Array.isArray(value) ? value : null;
	} catch {
		return null;
	}
}

// New reservations and retries fence previous reports even if attempt numbers are reused.
// Only a claim's sessionId is a worker; the sessionId on dispatch events is the dispatcher.
export function currentReportRef(db, taskId) {
	const row = db.prepare(
		`SELECT event, attempt, detail FROM events WHERE task_id = ? AND event IN
		 ('claim','dispatch.spawned','dispatch.handoff','dispatch.resumed','dispatch.reserved','release','retry','unblock','continue') ORDER BY id DESC LIMIT 1`,
	).get(taskId);
	if (row?.event === "dispatch.spawned" || row?.event === "dispatch.handoff" || row?.event === "dispatch.resumed") return reportRefOfRow(row).ref;
	if (row?.event !== "claim") return null;
	const session = parseDetail(row.detail)?.sessionId;
	// An arbitrary --session-id is not a file selector for last_report.
	if (typeof session !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(session) || /\.jsonl(?:\.gz)?$/i.test(session)) return null;
	return { session, transport: "claim", attempt: row.attempt, pointer: `tools.last_report({session:${JSON.stringify(session)}})` };
}

function dispatchRows(db, taskId) {
	return db
		.prepare("SELECT attempt, detail FROM events WHERE task_id = ? AND event IN ('dispatch.spawned','dispatch.handoff','dispatch.resumed') ORDER BY id DESC")
		.all(taskId);
}

function reportRefOfRow(row) {
	const detail = parseDetail(row.detail);
	const attempt = detail?.attempt ?? row.attempt;
	return {
		attempt,
		ref: reportRefForDispatch({
			transport: detail?.transport,
			runId: detail?.runId,
			workerSessionId: detail?.reportSessionId ?? detail?.workerSessionId,
			attempt,
		}),
	};
}

/**
 * 从持久 events 读「最新一条成功派发」的 worker session，供 lease 删除后仍可查汇报。
 * 只看最新一次 dispatch.spawned / dispatch.handoff：若它的 transport 不支持汇报（如 subagent 的 runId 不是 pi
 * sessionId），返回 null，不向更早事件回退（旧 attempt 的会话不能冒充当前 attempt 的汇报）。
 */
export function taskReportRef(db, taskId) {
	const [latest] = dispatchRows(db, taskId);
	if (!latest) return null;
	return reportRefOfRow(latest).ref;
}

/**
 * 只读地返回任务的「最后正式汇报」查询入口。调用方拿到 report.session 后，
 * 直接调用 `last_report({session})`；不在 taskboard 内复制正文或引入另一个写口。
 *
 * attempt 语义：
 * - 传入 attempt：只看行内 attempt（detail.attempt ?? row.attempt）等于该值的事件，取其中
 *   最新一条「可汇报」的派发或换手（同一 attempt 内若最新事件不可汇报，可继续找更早的
 *   同 attempt 事件）；没有匹配则返回 null。
 * - 未传 attempt：只看最新一次派发或换手且必须可汇报，否则返回 null（与
 *   taskReportRef 同口径，不向更早事件回退）。
 */
export function reportForTask(db, taskId, { attempt } = {}) {
	const rows = dispatchRows(db, taskId);
	if (attempt === undefined || attempt === null) {
		const [latest] = rows;
		return latest ? reportRefOfRow(latest).ref : null;
	}
	const wanted = Number(attempt);
	for (const row of rows) {
		const { attempt: rowAttempt, ref } = reportRefOfRow(row);
		if (rowAttempt === undefined || rowAttempt === null) continue;
		if (Number(rowAttempt) !== wanted) continue;
		if (ref) return ref;
	}
	return null;
}

export function readTaskReport(id, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	return withQueryDb(opts, db => {
		const task = db?.prepare("SELECT id, cwd FROM tasks WHERE id = ?").get(id);
		if (!task) return { ok: false, reason: "task-not-found", message: `task not found: ${id}`, exitCode: 3 };
		const ref = currentReportRef(db, id);
		if (!ref) {
			return {
				ok: false,
				reason: "no-report-session",
				message: `task ${id} has no last_report session (subagent run ids are not pi session ids)`,
				taskId: id,
				exitCode: 3,
			};
		}
		const result = readLastReport({
			session: ref.session,
			cwd: task.cwd,
			env,
			ownSessionId: opts.ownSessionId ?? input.ownSessionId,
			ownSessionFile: opts.ownSessionFile ?? input.ownSessionFile,
			pick: input.pick,
			maxBytes: input.maxBytes,
			truncate: input.truncate,
			strict: input.strict === true,
			allowDegraded: input.allowDegraded === true,
		});
		if (result.ok && result.sessionId !== ref.session) {
			return { ok: false, reason: "session-mismatch", message: "report requires an exact worker session id", taskId: id, exitCode: 3 };
		}
		return result.ok
			? { ...result, ok: true, taskId: id, report: ref }
			: { ...result, ok: false, taskId: id, report: ref, message: result.message ?? `last_report ${ref.session}: ${result.reason}` };
	});
}

export { REPORT_TRANSPORTS };
