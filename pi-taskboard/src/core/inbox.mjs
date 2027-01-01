// A workspace's outgoing tasks and peer replies. No mailbox reads, replay, or lease renewal.
import fs from "node:fs";
import { canonPath, sha256Hex } from "pi-plugin-kit";
import { openWriteDb, withQueryDb, withRead, withTx } from "../db.mjs";
import { inputError, stateError } from "../errors.mjs";
import { roundStatus } from "./rounds.mjs";
import { currentReportRef } from "./report.mjs";
import { TERMINAL, iso, safeJson } from "./state.mjs";
import { workspaceSessions } from "./workspace.mjs";

function compact(value, length = 160) {
	return String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f\s]+/g, " ").trim().slice(0, length);
}

function receipt(kind, ...parts) {
	return `${kind}-${sha256Hex(JSON.stringify(parts)).slice(0, 24)}`;
}

async function peerHistory(env) {
	try {
		// Optional, versioned package surface. Never read the peer's private state or start its CLI.
		const { listSpawned } = await import("pi-peer-agent/history");
		return await listSpawned({ env });
	} catch {
		return null;
	}
}

function taskRows(db, { cwd, sessions }) {
	if (!db) return [];
	const rows = [];
	const events = db.prepare(`SELECT id,event,attempt,detail FROM events WHERE task_id = ? AND event IN
		('create','dispatch.reserved','dispatch.spawned','claim','blocked','lease.reaped.blocked','lease.review_required','lease.reviewed','done','failed','cancelled',
		 'notify.sent','notify.deferred','notify.failed','notify.skipped','notify.unbound','retry','unblock','release','advance','continue') ORDER BY id`);
	// Legacy rows are recovered only by exact session identity or exact task cwd. A board name,
	// path prefix, neighbouring project or a matching task title is not a workspace relationship.
	for (const task of db.prepare(`SELECT t.id,t.title,t.cwd,t.state,t.created_by,t.updated_at,t.attempt,t.archived_at,
		t.progress,t.progress_note,t.result_summary,t.needs,t.last_error,t.queue_reason,n.session AS recipient,
		l.dispatch_state FROM tasks t LEFT JOIN task_notify n ON n.task_id=t.id LEFT JOIN leases l ON l.task_id=t.id`).iterate()) {
		let related = sessions.has(task.recipient);
		let tracked = false;
		let outcome = null;
		let delivery = null;
		let deliverySession = null;
		let notifyDelivery = null;
		let notifyUnboundReason = null;
		const frozen = task.state === "review-required";
		let transport = null;
		for (const e of events.all(task.id)) {
			const detail = safeJson(e.detail) ?? {};
			if (e.event === "create") {
				tracked = Boolean(detail.originCwd);
				related ||= tracked ? detail.originCwd === cwd : task.cwd === cwd || sessions.has(task.created_by);
				if (detail.notify?.delivery === "delivery-unbound") {
					notifyDelivery = "delivery-unbound";
					notifyUnboundReason = detail.notify.reason ?? "no-session";
				}
			} else if (e.event === "dispatch.reserved" || e.event === "dispatch.spawned") {
				if (e.event === "dispatch.reserved") {
					tracked ||= Boolean(detail.originCwd);
					related ||= Object.hasOwn(detail, "originCwd") ? detail.originCwd === cwd : sessions.has(detail.sessionId);
				}
				transport = detail.transport;
			} else if (e.event === "claim") {
				transport = "claim";
			} else if (e.event === "continue" || e.event === "retry" || e.event === "unblock" || e.event === "release") {
				outcome = delivery = deliverySession = transport = null;
			} else if (e.event.startsWith("notify.")) {
				if (e.event === "notify.unbound") {
					notifyDelivery = "delivery-unbound";
					notifyUnboundReason = detail.cause ?? detail.reason ?? notifyUnboundReason ?? "no-session";
				}
				// A slow send can finish after review + retry reuses an attempt.
				if (outcome && e.attempt === task.attempt && detail.event === task.state &&
					(!frozen || detail.reviewEventId === outcome) &&
					(!["follow-up", "todo"].includes(task.state) || detail.followupEventId === outcome) && e.event !== "notify.unbound") {
					delivery = e.event === "notify.deferred" ? "queued" : e.event.slice(7);
					deliverySession = typeof detail.target === "string" && detail.target.startsWith("session:") ? detail.target.slice(8) : null;
				}
			} else {
				outcome = e.id;
				delivery = deliverySession = null;
			}
		}
		if (!related && !sessions.has(deliverySession)) continue;
		const review = TERMINAL.has(task.state) || task.state === "blocked" || task.state === "follow-up" || frozen;
		const rounds = roundStatus(db, task);
		// Do not manufacture hundreds of unread results on upgrade. Old untracked closures
		// are searchable history, except for current notifications and blocked work.
		const history = !tracked && TERMINAL.has(task.state) && delivery !== "failed" && delivery !== "queued"
			&& (Boolean(task.archived_at) || !(delivery || task.recipient));
		const report = currentReportRef(db, task.id);
		const summary = frozen || task.state === "blocked" ? task.needs : task.state === "failed" ? task.last_error
			: task.state === "done" ? task.result_summary : task.queue_reason ?? task.progress_note;
		rows.push({
			kind: "task", id: task.id, cwd: task.cwd, title: compact(task.title), state: task.state,
			...rounds, attempt: task.attempt, progress: task.progress, summary: compact(summary), updatedAt: task.updated_at,
			transport, session: report?.session ?? null, dispatchState: task.dispatch_state, delivery,
			archived: Boolean(task.archived_at), history,
			...(notifyDelivery ? { notifyDelivery, ...(notifyUnboundReason ? { notifyUnboundReason } : {}) } : {}),
			...(frozen ? { reviewEventId: outcome } : {}),
			receipt: review && !history && outcome ? receipt("task", task.id, outcome) : null,
		});
	}
	return rows;
}

function addPeers(rows, peers, { cwd, sessions }) {
	const linked = new Set(rows.map(r => r.session).filter(Boolean));
	for (const peer of peers ?? []) {
		const notice = peer.notify;
		const origin = peer.parentCwd ? peer.parentCwd === cwd : sessions.has(peer.parentSession);
		if (!origin && !sessions.has(notice?.targetSession)) continue;
		// A dedicated task worker is already represented. An independent completion watch
		// is a different event: the peer going idle is not evidence the task succeeded.
		if (!notice && linked.has(peer.sessionId)) continue;
		const completed = notice && ["sent", "queued", "failed", "expired", "unknown"].includes(notice.status);
		const updated = Number(notice?.updatedAt);
		rows.push({
			kind: "peer", id: peer.sessionId, session: peer.sessionId, cwd: peer.cwd, title: compact(peer.goal),
			state: notice?.endReason ?? (peer.live ? "live" : "not-seen"), delivery: notice?.status ?? null,
			updatedAt: updated && Number.isFinite(new Date(updated).getTime()) ? iso(updated) : peer.at,
			history: !notice && !peer.live,
			receipt: completed ? receipt("peer", peer.sessionId, notice?.targetSession, notice?.updatedAt ?? peer.at, notice?.status) : null,
		});
	}
}

function snapshot(db, scope, peers) {
	const rows = taskRows(db, scope);
	addPeers(rows, peers, scope);
	const receipts = db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_receipts'").get()
		? db.prepare("SELECT ref FROM workspace_receipts WHERE workspace=?").all(scope.cwd) : [];
	const seen = new Set(receipts.map(r => r.ref));
	for (const row of rows) row.acked = seen.has(row.receipt);
	return rows;
}

/** Scope and ACK are per real workspace, never per process, board alias or current session. */
export async function workspaceInbox(input, opts = {}) {
	const env = opts.env ?? process.env;
	const limit = Number(input.recent ?? 20);
	const offset = Number(input.offset ?? 0);
	if (!Number.isSafeInteger(offset) || offset < 0) return inputError("invalid-offset", "offset must be a nonnegative integer");
	if (!Number.isInteger(limit) || limit < 1 || limit > 500) return inputError("invalid-recent", "recent must be 1..500");
	if (typeof input.cwd !== "string" || !input.cwd.trim() || input.board) return inputError("invalid-scope", "inbox requires a workspace cwd, not a board key");
	// A deleted worktree is a valid history filter, never an execution target.
	const cwd = canonPath(input.cwd, env);
	if (!cwd || (fs.existsSync(cwd) && !fs.statSync(cwd).isDirectory())) return inputError("invalid-cwd", "not a workspace directory");
	const ack = input.ack;
	if (ack !== undefined && !/^(task|peer)-[a-f0-9]{24}$/.test(ack)) return inputError("invalid-receipt", "ack requires the receipt from inbox");
	const scope = { cwd, sessions: workspaceSessions(cwd, env) };
	const peers = await peerHistory(env);
	if (ack) {
		const { db, error } = openWriteDb({ env });
		if (error) return error;
		try {
			return withTx(db, () => {
				const row = snapshot(db, scope, peers).find(r => r.receipt === ack);
				if (!row) return stateError("stale-receipt", "not a current receipt in this workspace; refresh inbox");
				db.prepare("INSERT OR IGNORE INTO workspace_receipts(workspace,ref,ack_at) VALUES (?,?,?)").run(cwd, ack, iso(opts.now ?? Date.now()));
				return { ok: true, receipt: ack, idempotent_replay: row.acked };
			});
		} finally { db.close(); }
	}
	return withQueryDb(opts, db => {
		const rows = withRead(db, () => snapshot(db, scope, peers));
		const visible = rows.filter(r => input.all || (!r.acked && !r.history)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
		return {
			ok: true, cwd, peerHistory: peers !== null, total: visible.length,
			pending: rows.filter(r => r.receipt && !r.acked).length, offset, items: visible.slice(offset, offset + limit),
		};
	});
}

export function formatInbox(result) {
	if (result.receipt) return `ack ${result.receipt}${result.idempotent_replay ? " (replay)" : ""}`;
	const lines = [`inbox ${result.cwd} · ${result.pending} 待确认 · ${result.items.length}/${result.total} 条`];
	if (!result.peerHistory) lines.push("独立 peer 历史不可用（需 pi-peer-agent/history）；仅显示任务板。");
	for (const r of result.items) {
		const task = r.kind === "task";
		const worker = task && r.session ? ` worker=${compact(r.session)}` : "";
		const notify = r.delivery ? ` notify=${compact(r.delivery)}` : r.notifyDelivery ? ` notify=${compact(r.notifyDelivery)}` : "";
		const status = r.history ? " [历史]" : r.acked ? " [已确认]" : r.receipt ? ` ack=${r.receipt}` : "";
		const source = r.transport ? ` ${compact(r.transport, 24)}` : "";
		lines.push(`${r.updatedAt} ${r.kind} ${compact(r.id)} ${compact(r.state)}${source}${task ? ` a${r.attempt} ${r.progress}%` : ""}${r.dispatchState === "unknown" ? " spawn-unknown" : ""}${notify}${status}`);
		lines.push(`  ${compact(r.cwd, 512)}${worker} · ${r.title}${r.summary ? ` — ${r.summary}` : ""}`);
		if (r.followup) {
			const resume = r.state === "follow-up" ? ` · 待确认：continue ${r.id} --event ${r.followup.eventId}` : "";
			lines.push(`  round=${r.round}/${r.roundLimit} intent=${r.followup.intent} · ${compact(r.followup.next)}${resume}`);
		}
	}
	if (result.items.some(r => r.state === "review-required")) lines.push("待核销：ack 仅确认已读，不解锁。用 show <任务ID> --json 核对全部写者退出后再 review。");
	if (result.total > result.offset + result.items.length) lines.push(`下一页：追加 --offset ${result.offset + result.items.length}`);
	if (result.total) lines.push("任务：show / report <任务ID>；独立 peer：last_report(session=会话ID)；核对后 ack <回执>。通知状态不代表已处理。");
	return lines.join("\n");
}
