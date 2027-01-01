// Iterations are NOT leases. One round may see several spawns, retries or handoffs.
// Project the latest checkpoint from the indexed journal, never from show’s 20-event tail.
export const INTENTS = ["continue", "test", "deepen"];

export function parseRounds(value = 1) {
	const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
	return Number.isInteger(n) && n >= 1 && n <= 20 ? n : null;
}

// Keep wrong-verb arguments (notably done --next) from silently closing the card.
export function invalidRoundArgs(action, input) {
	if (["advance", "continue"].includes(action) && (input.dryRun || input["dry-run"])) return "round changes cannot be previewed";
	if ((input.rounds !== undefined && !["create", "continue"].includes(action)) ||
		(input.intent !== undefined && !["advance", "list"].includes(action)) ||
		(input.next !== undefined && action !== "advance")) {
		return "rounds: create/continue; intent: advance/list; next: advance";
	}
}

function detailOf(row) {
	try { return JSON.parse(row?.detail ?? "null"); } catch { return null; }
}

export function initialRounds(db, id) {
	const row = db.prepare("SELECT detail FROM events WHERE task_id=? AND event='create' ORDER BY id LIMIT 1").get(id);
	return parseRounds(detailOf(row)?.rounds) ?? 1;
}

export function roundStatus(db, task) {
	if (["done", "failed", "cancelled"].includes(task.state)) return {};
	const row = db.prepare(`SELECT id,event,attempt,detail FROM events WHERE task_id=?
		AND event IN ('create','advance') ORDER BY id DESC LIMIT 1`).get(task.id);
	const data = detailOf(row);
	if (row?.event !== "advance") {
		const roundLimit = parseRounds(data?.rounds) ?? 1;
		return roundLimit > 1 ? { round: 1, roundLimit } : {};
	}
	if (!INTENTS.includes(data?.intent) || !Array.isArray(data.evidence) || !Number.isSafeInteger(data.round) || !Number.isSafeInteger(data.roundLimit)) return {};
	const extension = db.prepare("SELECT detail FROM events WHERE task_id=? AND id>? AND event='continue' ORDER BY id DESC LIMIT 1").get(task.id, row.id);
	const grant = detailOf(extension);
	const extra = grant?.eventId === row.id ? parseRounds(grant.rounds) ?? 0 : 0;
	const roundLimit = data.roundLimit + extra;
	const round = Math.min(data.round + 1, roundLimit);
	const followup = { ...data, eventId: row.id, attempt: row.attempt };
	if (round === data.round) {
		// An explicit retry after cancellation of a parked task reopens only
		// the last round. It does not silently extend the old grant.
		return { round, roundLimit, followup, roundAttempt: task.state === "follow-up" ? data.roundAttempt : task.attempt };
	}
	// Keep attempt monotone across successful rounds, without spending the new
	// round's failure budget. retry / max-attempts unblock already reset attempt.
	const reset = db.prepare("SELECT 1 FROM events WHERE task_id=? AND id>? AND (event='retry' OR (event='unblock' AND attempt=0)) LIMIT 1").get(task.id, row.id);
	return { round, roundLimit, followup, roundAttempt: task.attempt - (reset ? 0 : row.attempt) };
}

// Preserve the evidence trail across verbose workers and after the final done.
export function roundHistory(db, id) {
	return db.prepare(`SELECT id,ts,attempt,detail FROM events WHERE task_id=? AND event='advance'
		ORDER BY id DESC LIMIT 20`).all(id).reverse().map(row => ({
		...detailOf(row), eventId: row.id, at: row.ts, attempt: row.attempt,
	}));
}

export function roundExhausted(db, task) {
	return (roundStatus(db, task).roundAttempt ?? task.attempt) >= task.max_attempts;
}

export function formatRound(task) {
	if (!task.round) return "";
	const f = task.followup;
	const lines = [`round ${task.round}/${task.roundLimit} · 进度 ${task.progress}%`];
	if (f) {
		lines.push(`第 ${f.round} 轮已做：${f.summary}`, `证据：${f.evidence.join("；")}`, `下一步 (${f.intent})：${f.next}`);
		if (task.state === "follow-up") lines.push(`待确认：taskboard continue ${task.id} --event ${f.eventId} [--rounds N]`);
	}
	return lines.join("\n");
}
