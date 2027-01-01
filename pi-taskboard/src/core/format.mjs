// core/format.mjs —— 任务板文本格式化（CLI/工具输出共用）。
import { formatRound } from "./rounds.mjs";
import { TERMINAL } from "./state.mjs";

export function formatTaskTag({ task, token }) {
	return `【pi:taskboard:task】 id=${task.id} attempt=${task.attempt} token=${token}`;
}

function attemptText(t) {
	return t.roundAttempt === undefined ? `${t.attempt}/${t.max_attempts}` : `${t.attempt} (round attempt: ${t.roundAttempt}/${t.max_attempts})`;
}

export function formatClaimText(result) {
	const t = result.task;
	const lines = [
		formatTaskTag({ task: t, token: result.token }),
		`id: ${t.id}  state: ${t.state}  attempt: ${attemptText(t)}  ttl: ${result.ttlSec}s`,
		`board: ${t.board}  cwd: ${t.cwd}  role: ${t.role}`,
		`title: ${t.title}`,
	];
	if (t.round) lines.push(formatRound(t));
	if (t.round && t.checkpoints?.length) lines.push("checkpoints: " + JSON.stringify(t.checkpoints));
	if (t.acceptance) lines.push(`acceptance: ${t.acceptance}`);
	if (t.spec) lines.push("spec:", t.spec);
	if (Array.isArray(t.locks) && t.locks.length) lines.push(`locks: ${t.locks.map((l) => `${l.resource}:${l.amount}`).join(", ")}`);
	if (Array.isArray(t.constraints) && t.constraints.length) lines.push(`constraints: ${t.constraints.join(", ")}`);
	lines.push(`next: taskboard progress/advance/done/heartbeat ${t.id} --token ${result.token}`);
	return lines.join("\n");
}

export function formatListText(result) {
	if (!result.ok) return `${result.reason}: ${result.message}`;
	if (!result.tasks.length) return "(no tasks)";
	const lines = ["ID                 STATE      LVL PRI ATT  PROG  BOARD                TITLE"];
	for (const t of result.tasks) {
		const flags = [
			t.round ? `round:${t.round}/${t.roundLimit} a${t.attempt}` : null,
			t.followup && !TERMINAL.has(t.state) ? `intent:${t.followup.intent}` : null,
			t.model ? `model:${t.model}` : null,
			t.overdue ? "OVERDUE" : null,
			t.stale ? "STALE" : null,
			t.archived ? "ARCHIVED" : null,
			t.state === "done" && t.gate === "unverified" ? "UNVERIFIED" : null,
			t.leaseExpired ? "EXPIRED: review pending" : null,
			t.queue_reason ? `queued:${t.queue_reason}` : null,
			!TERMINAL.has(t.state) && !String(t.acceptance ?? "").trim() ? "NO_ACCEPTANCE" : null,
			t.is_multi ? `read-only members ${t.members_done}/${t.members_total}` : null,
		]
			.filter(Boolean)
			.join(",");
		lines.push(
			`${t.id.padEnd(18)} ${t.state.padEnd(10)} ${String(t.level ?? "p2").padEnd(3)} ${String(t.priority).padStart(3)} ${String(t.roundAttempt ?? t.attempt).padStart(2)}/${String(t.max_attempts).padEnd(2)} ${String(t.progress).padStart(3)}%  ${t.board.slice(0, 20).padEnd(20)} ${t.title}${flags ? ` [${flags}]` : ""}`,
		);
	}
	return lines.join("\n");
}

export function formatShowText(result) {
	if (!result.ok) return `${result.reason}: ${result.message}`;
	const t = result.task;
	const lines = [
		`id: ${t.id}  state: ${t.state}  board: ${t.board}  cwd: ${t.cwd}`,
		`title: ${t.title}`,
		`role: ${t.role}  level: ${t.level ?? "p2"}  priority: ${t.priority}  attempt: ${attemptText(t)}  progress: ${t.progress}%`,
		`deps: ${t.deps.length ? t.deps.join(",") : "-"}  waiting_on: ${t.waiting_on.length ? t.waiting_on.map((w) => `${w.id}(${w.state})`).join(",") : "-"}`,
		`locks: ${t.locks.length ? t.locks.map((l) => `${l.resource}:${l.amount}`).join(",") : "-"}`,
		`constraints: ${Array.isArray(t.constraints) && t.constraints.length ? t.constraints.join(",") : "-"}`,
	];
	if (t.round) lines.push(formatRound(t));
	if (t.model) lines.push(`model: ${t.model}`);
	if (t.due_at) lines.push(`due_at: ${t.due_at}${t.overdue ? " (OVERDUE)" : ""}`);
	if (t.expires_at) lines.push(`expires_at: ${t.expires_at}${t.stale ? " (STALE)" : ""}`);
	if (t.archived_at) lines.push(`archived_at: ${t.archived_at} (rotated)`);
	if (t.progress_note) lines.push(`progress_note: ${t.progress_note.replace(/\n/g, " ⏎ ")}`);
	if (Array.isArray(t.checkpoints) && t.checkpoints.length) lines.push(`checkpoints: ${t.checkpoints.map((c) => `${c.id}=${c.status}`).join(", ")}`);
	if (t.is_multi) {
		lines.push(`members (read-only; use previous writer): ${t.members_done}/${t.members_total} done  open=${t.members_open}`);
		for (const m of t.members ?? []) {
			lines.push(
				`  - ${m.member_id} state=${m.state}${m.leaseExpired ? " (expired)" : ""} attempt=${m.attempt}/${m.max_attempts} progress=${m.progress}% cwd=${m.cwd}${m.gate ? ` gate=${m.gate}` : ""}${m.needs ? ` needs=${m.needs}` : ""}`,
			);
		}
	}
	if (t.leaseExpired) lines.push("lease expired: review pending; run taskboard reap");
	if (t.review) lines.push(`review-required: event=${t.review.eventId} reason=${t.review.reason}; inspect writers with show --json`);
	if (t.lease) lines.push(`lease: ${t.lease.owner ?? "?"} session=${t.lease.session_id ?? "-"} pid=${t.lease.pid ?? "-"} expires=${t.lease.expires_at}`);
	if (t.dispatch) {
		lines.push(
			`dispatch: state=${t.dispatch.dispatch_state ?? "-"} transport=${t.dispatch.transport ?? "-"} run_id=${t.dispatch.run_id ?? "-"} agent=${t.dispatch.agent ?? "-"}${t.dispatch.brief_path ? ` brief_path=${t.dispatch.brief_path}` : ""}${t.dispatch.log_path ? ` log_path=${t.dispatch.log_path}` : ""}`,
		);
		if (t.dispatch.spawn_error) lines.push(`spawn_error: ${t.dispatch.spawn_error}`);
	}
	if (t.notify_session || t.notify_label) lines.push(`notify: session=${t.notify_session ?? "-"} label=${t.notify_label ?? "-"}`);
	else if (t.notify_delivery === "delivery-unbound") lines.push(`notify: delivery-unbound (${t.notify_unbound_reason ?? "no-session"})`);
	if (t.report) lines.push(`report: session=${t.report.session} transport=${t.report.transport} attempt=${t.report.attempt ?? "-"} ${t.report.pointer}`);
	if (t.queue_reason) lines.push(`queue_reason: ${t.queue_reason}`);
	if (t.needs) lines.push(`needs: ${t.needs}`);
	if (t.last_error) lines.push(`last_error: ${t.last_error}`);
	if (t.acceptance) lines.push(`acceptance: ${t.acceptance.replace(/\n/g, " ⏎ ")}`);
	if (t.result_summary) lines.push(`result: ${t.result_summary.replace(/\n/g, " ⏎ ")}`);
	if (t.gate) lines.push(`gate: ${t.gate}`);
	if (Array.isArray(t.evidence) && t.evidence.length) lines.push(`evidence: ${t.evidence.join(" ; ")}`);
	if (Array.isArray(t.artifacts) && t.artifacts.length) lines.push(`artifacts: ${t.artifacts.join(" ; ")}`);
	if (t.spec) lines.push("spec:", t.spec);
	if (result.roundHistory?.length) {
		lines.push("round history:");
		for (const r of result.roundHistory) lines.push(`  #${r.round} a${r.attempt} ${r.percent}% → ${r.intent}: ${r.summary?.replace(/\s+/g, " ")}`);
	}
	if (result.events?.length) {
		lines.push("events:");
		for (const e of result.events.slice(-8)) lines.push(`  ${e.ts} ${e.event}${e.attempt ? ` a${e.attempt}` : ""}${e.actor ? ` by ${e.actor}` : ""}`);
	}
	return lines.join("\n");
}

export function formatResultText(result) {
	if (!result.ok) return `${result.reason}: ${result.message}`;
	if (result.followup) return `advanced ${result.task.id} round=${result.followup.round} intent=${result.followup.intent} state=${result.task.state} event=${result.followup.eventId}`;
	return `${result.task.state} ${result.task.id} attempt=${result.task.attempt}${result.idempotent_replay ? " (replay)" : ""}`;
}


export function formatDispatchText(result) {
	if (!result.ok) return `${result.reason}: ${result.message}`;
	const lines = [
		`dispatch board=${result.board} transport=${result.transport ?? "-"}${result.dryRun ? " (dry-run)" : ""} dispatched=${result.dispatched?.length ?? 0} queued=${result.queued?.length ?? 0} failed=${result.failed?.length ?? 0} skipped=${result.skipped?.length ?? 0}`,
	];
	for (const d of result.dispatched ?? []) {
		lines.push(`  dispatched ${d.taskId} attempt=${d.attempt} transport=${d.transport ?? "-"} run=${d.runId ?? "-"}${d.model ? ` model=${d.model}` : ""} agent=${d.agent ?? "-"}${d.report ? ` report=${d.report.pointer}` : ""}`);
	}
	for (const q of result.queued ?? []) {
		lines.push(`  queued ${q.taskId} reason=${q.reason}${q.queue_reason ? ` queue_reason=${q.queue_reason}` : ""}`);
	}
	for (const f of result.failed ?? []) {
		lines.push(`  failed ${f.taskId} reason=${f.reason}${f.retryable === false ? "" : " retryable"}${f.message ? `: ${f.message}` : ""}`);
	}
	for (const s of result.skipped ?? []) {
		lines.push(`  skipped ${s.taskId} reason=${s.reason}${s.model ? ` model=${s.model}` : ""}${s.queue_reason ? ` queue_reason=${s.queue_reason}` : ""}`);
	}
	for (const w of result.wouldDispatch ?? []) {
		lines.push(`  would-dispatch ${w.taskId} attempt=${w.attempt} role=${w.role ?? "worker"}${w.followup ? ` intent=${w.followup.intent}` : ""}${w.model ? ` model=${w.model}` : ""}`);
	}
	return lines.join("\n");
}
