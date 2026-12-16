// ops.mjs —— 共享业务操作：plan / tick / submitResult / digest / status（CLI 与扩展共用）。
import fs from "node:fs";

import * as P from "./paths.mjs";
import {
	LIMITS,
	TERMINAL_STATES,
	clampSummary,
	formatDigest,
	isoNow,
	parseOrchTags,
	validatePlan,
	validateResult,
} from "./protocol.mjs";
import {
	appendAudit,
	listAllTasks,
	listDigests,
	listGoals,
	listTasks,
	readDigest,
	readGoal,
	readOrchestrators,
	readResult,
	readTask,
	sha256,
	transitionTask,
	updateGoal,
	withLock,
	writeDigest,
	writeResultCas,
	writeTask,
} from "./ledger.mjs";
import { ownSource, pickDispatchable, slot } from "./budget.mjs";
import {
	buildSubagentArgs,
	classifySpawnReason,
	deliverDigest,
	notifyResult,
	sendViaMailbox,
	mailboxSendArgv,
	spawnPeerFromProvider,
} from "./dispatch.mjs";
import { recoverGoal } from "./recover.mjs";
import { reapGoal } from "./reaper.mjs";

function fail(code, reason, message) {
	return { ok: false, code, reason, message };
}

export function planGoal({ goalId, tasks, replace = false, env = process.env, now = Date.now(), actorSessionId } = {}) {
	const goal = readGoal(goalId, { env });
	if (!goal) return fail(3, "goal-not-found", `goal not found: ${goalId}`);
	if (["complete", "failed", "cancelled"].includes(goal.state)) return fail(3, "goal-locked", `goal is ${goal.state}`);
	let existing = listTasks(goalId, { env });
	if (replace === true) {
		if (existing.some((t) => t.state !== "proposed")) return fail(3, "goal-locked", "replace is only allowed before any task leaves proposed");
		for (const t of existing) {
			try {
				fs.rmSync(P.taskFile(t.taskId, env), { force: true });
				fs.rmSync(P.briefFile(t.taskId, env), { force: true });
			} catch {
				/* ignore */
			}
		}
		existing = [];
	}
	const validated = validatePlan({
		goal: { ...goal, _now: now },
		tasks,
		existingTasks: existing,
		briefPathFor: (id) => P.briefFile(id, env),
	});
	if (!validated.ok) {
		appendAudit({ event: "plan.rejected", goalId, reason: validated.reason }, { env, now });
		return fail(3, validated.reason, validated.message);
	}
	try {
		fs.mkdirSync(P.briefsDir(env), { recursive: true });
	} catch {
		/* writeJsonAtomic will report */
	}
	for (const t of validated.value) {
		try {
			fs.writeFileSync(t.spec.briefPath, t.brief ?? "", "utf8");
		} catch (error) {
			return fail(4, "write-failed", `cannot write brief ${t.spec.briefPath}: ${String(error?.message ?? error)}`);
		}
	}
	for (const t of validated.value) {
		const { brief, ...persisted } = t;
		delete persisted._now;
		if (!writeTask(persisted, { env })) return fail(4, "write-failed", `cannot write task ${t.taskId}`);
	}
	appendAudit({ event: "plan.created", goalId, count: validated.value.length, ready: validated.ready.length }, { env, now });
	if (goal.state === "open") updateGoal(goalId, { state: "running" }, { env, now, actorSessionId });
	return {
		ok: true,
		goalId,
		created: validated.value.map((t) => t.taskId),
		ready: validated.ready,
		waiting: validated.waiting,
		warnings: validated.warnings,
		maxDepthUsed: validated.maxDepthUsed,
	};
}

function setQueueReason(task, reason, { env, now }) {
	if (!reason || task.queueReason === reason) return;
	const lockPath = P.lockFile(`task-${task.taskId}`, env);
	withLock(
		lockPath,
		() => {
			const cur = readTask(task.taskId, { env });
			if (!cur || cur.state !== "queued") return;
			if (cur.queueReason === reason) return;
			writeTask({ ...cur, queueReason: reason }, { env });
		},
		{ now },
	);
}

function extractRunId(outcome, index) {
	const details = outcome?.result?.details ?? outcome?.details ?? outcome?.result?.structuredContent ?? outcome?.structuredContent;
	if (!details) return null;
	if (Array.isArray(details.runs) && details.runs[index]) {
		const r = details.runs[index];
		return r.runId ?? r.id ?? r.asyncId ?? null;
	}
	if (Array.isArray(details.runIds) && details.runIds[index]) return details.runIds[index];
	if (index === 0 && (details.runId || details.id)) return details.runId ?? details.id;
	return null;
}

function isOutcomeError(outcome) {
	if (!outcome) return true;
	if (outcome.isError === true) return true;
	if (outcome.result && outcome.result.isError === true) return true;
	return false;
}

function outcomeErrorText(outcome) {
	const parts = [];
	const c = outcome?.content ?? outcome?.result?.content;
	if (Array.isArray(c)) for (const b of c) if (b?.type === "text") parts.push(b.text);
	if (typeof c === "string") parts.push(c);
	if (outcome?.error) parts.push(String(outcome.error));
	return parts.join("\n");
}

function resultSummaryForTask(task, result, env) {
	return {
		path: P.resultFile(task.taskId, env),
		status: result.checks?.gate === "fail" ? "failed" : result.status,
		summary: result.summary,
		sha256: sha256(JSON.stringify(result)),
		verification: result.verification,
		checks: result.checks,
		evidence: result.evidence,
		artifacts: result.artifacts,
	};
}

function orchestratorSessionFor(goal, env) {
	const byCwd = readOrchestrators({ env });
	const entry = byCwd[goal?.main?.cwd];
	if (entry?.sessionId) return entry.sessionId;
	for (const e of Object.values(byCwd)) {
		if (Array.isArray(e?.goalIds) && e.goalIds.includes(goal?.goalId) && e.sessionId) return e.sessionId;
	}
	return null;
}

function unverifiedSetFor(tasks, env) {
	const set = new Set();
	for (const t of tasks) {
		if (t.result?.verification === "auto-captured") set.add(t.taskId);
		else if (t.state === "delivered" || t.state === "submitted") {
			const r = readResult(t.taskId, { env });
			if (r?.verification === "auto-captured") set.add(t.taskId);
		}
	}
	return set;
}

function buildAndStoreDigest(goal, tasks, { env, now, send = true, runCli, force = false } = {}) {
	const terminal = tasks.filter((t) => TERMINAL_STATES.has(t.state));
	if (terminal.length === 0) return { ok: false, reason: "nothing-to-digest", message: "no terminal tasks yet" };
	const seq = (listDigests(goal.goalId, { env }).reduce((m, d) => Math.max(m, Number(d.seq) || 0), 0) || goal.lastDigestSeq || 0) + 1;
	const unverified = unverifiedSetFor(tasks, env);
	const digestText = formatDigest({
		goal,
		tasks,
		seq,
		unverifiedTaskIds: unverified,
		maxLines: goal.budget?.maxDigestLines,
		ledgerPath: P.goalFile(goal.goalId, env),
		now,
	});
	if (!digestText.text) return { ok: false, reason: "nothing-to-digest", message: "empty digest" };
	const digest = {
		protocolVersion: 1,
		goalId: goal.goalId,
		seq,
		text: digestText.text,
		lines: digestText.lines,
		bytes: digestText.bytes,
		state: goal.state ?? "running",
		taskStates: Object.fromEntries(tasks.map((t) => [t.taskId, t.state])),
		unverified: [...unverified],
		createdAt: isoNow(now),
		deliveredAt: null,
		deliveryError: null,
	};
	if (!writeDigest(digest, { env })) return fail(4, "write-failed", "cannot write digest");
	updateGoal(goal.goalId, { lastDigestSeq: seq }, { env, now });
	let delivered = false;
	let deliveryError = null;
	if (send && goal.main?.sessionId) {
		const r = deliverDigest({ goal, seq, text: digestText.text, env, runCli });
		if (r.ok) {
			delivered = true;
			digest.deliveredAt = isoNow(now);
		} else {
			deliveryError = `${r.reason ?? "delivery-failed"}: ${r.message ?? ""}`.slice(0, 200);
			digest.deliveryError = deliveryError;
		}
		writeDigest(digest, { env });
		appendAudit(
			{ event: delivered ? "digest" : "digest.delivery_failed", goalId: goal.goalId, seq, lines: digestText.lines, ok: delivered, reason: deliveryError ?? undefined },
			{ env, now },
		);
	} else {
		appendAudit({ event: "digest", goalId: goal.goalId, seq, lines: digestText.lines, ok: true }, { env, now });
	}
	return {
		ok: true,
		goalId: goal.goalId,
		seq,
		path: P.digestFile(goal.goalId, seq, env),
		lines: digestText.lines,
		bytes: digestText.bytes,
		text: digestText.text,
		delivered,
		deliveryError,
	};
}

export function digestBuild({ goalId, env = process.env, now = Date.now(), send = false, runCli } = {}) {
	const goal = readGoal(goalId, { env });
	if (!goal) return fail(3, "goal-not-found", `goal not found: ${goalId}`);
	const tasks = listTasks(goalId, { env });
	const r = buildAndStoreDigest(goal, tasks, { env, now, send, runCli, force: true });
	if (!r.ok) return fail(r.code ?? 3, r.reason, r.message);
	return r;
}

export function digestMark({ goalId, seq, delivered, failed, env = process.env, now = Date.now() } = {}) {
	const digest = readDigest(goalId, seq, { env });
	if (!digest) return fail(3, "digest-not-found", `digest not found: ${goalId} seq=${seq}`);
	if (delivered) {
		digest.deliveredAt = isoNow(now);
		digest.deliveryError = null;
	}
	if (failed) {
		digest.deliveredAt = null;
		digest.deliveryError = typeof failed === "string" ? failed.slice(0, 200) : "marked failed";
	}
	if (!writeDigest(digest, { env })) return fail(4, "write-failed", "cannot write digest");
	appendAudit({ event: "digest.mark", goalId, seq, deliveredAt: digest.deliveredAt, deliveryError: digest.deliveryError }, { env, now });
	return { ok: true, goalId, seq, deliveredAt: digest.deliveredAt, deliveryError: digest.deliveryError };
}

export async function tickGoal({
	goalId,
	env = process.env,
	now = Date.now(),
	actorSessionId,
	dispatch = false,
	executeTool,
	signal,
	limit,
	runCli,
	provider,
} = {}) {
	const goals = goalId
		? [readGoal(goalId, { env })].filter(Boolean)
		: listGoals({ env }).filter((g) => g.state === "open" || g.state === "running");
	if (goalId && goals.length === 0) return { ...fail(3, "goal-not-found", `goal not found: ${goalId}`), goalIds: [] };
	const reaped = [];
	const recovered = [];
	const dispatched = [];
	const queued = [];
	const digests = [];
	const warnings = [];
	const goalIds = goals.map((g) => g.goalId);
	for (const goal of goals) {
		const gid = goal.goalId;
		// 1. reap
		const rr = reapGoal(gid, { env, now, actorSessionId });
		if (rr.ok) reaped.push(...rr.reaped.map((x) => ({ ...x, goalId: gid })));
		// 2. recover
		const rec = recoverGoal(gid, { env, now, actorSessionId });
		if (rec.ok) recovered.push(...rec.fixed.map((x) => ({ ...x, goalId: gid })));
		// 3. proposed -> queued when deps done
		let tasks = listTasks(gid, { env });
		const byId = new Map(tasks.map((t) => [t.taskId, t]));
		for (const t of tasks) {
			if (t.state !== "proposed") continue;
			const deps = Array.isArray(t.deps) ? t.deps : [];
			const depsDone = deps.every((d) => byId.get(d)?.state === "done");
			if (depsDone) {
				const r = transitionTask(t.taskId, "queued", {
					reason: deps.length ? "deps-satisfied" : "ready",
					actorSessionId,
					patch: { queueReason: "deps" },
					env,
					now,
				});
				if (r.ok) tasks = tasks.map((x) => (x.taskId === t.taskId ? r.task : x));
			} else if (deps.some((d) => {
				const dt = byId.get(d);
				return dt && TERMINAL_STATES.has(dt.state) && dt.state !== "done";
			})) {
				setQueueReason({ ...t, state: "proposed" }, "deps", { env, now });
			}
		}
		tasks = listTasks(gid, { env });
		// 4. slots + pick
		const allTasks = listAllTasks({ env });
		const currentGoal = readGoal(gid, { env }) ?? goal;
		const slotReport = slot({ tasks: allTasks, goal: currentGoal, env, now });
		const picked = pickDispatchable(allTasks, currentGoal, slotReport, limit ?? currentGoal.budget?.maxParallel ?? 4, { now });
		for (const q of picked.queued) {
			queued.push({ ...q, goalId: gid });
			const t = tasks.find((x) => x.taskId === q.taskId);
			if (t) setQueueReason(t, q.queueReason, { env, now });
		}
		// 5. dispatch
		if (!dispatch) {
			if (picked.allowed.length > 0) warnings.push("dispatch-requires-tool");
		} else {
			const subCandidates = [];
			const peerCandidates = [];
			for (const t of picked.allowed) {
				const attempt = (t.dispatch?.attempt ?? 0) + 1;
				const leaseTtl = Math.min(5 * 60_000, t.budget?.deadlineMs ?? 1_200_000);
				const lease = { holder: `orch:${actorSessionId ?? "unknown"}`, acquiredAt: isoNow(now), expiresAt: isoNow(now + leaseTtl) };
				const r = transitionTask(t.taskId, "leased", {
					reason: "slot-ok",
					actorSessionId,
					patch: {
						dispatch: {
							...(t.dispatch ?? {}),
							attempt,
							idempotencyKey: `${t.taskId}:a${attempt}`,
							deliverAs: "followUp",
							sentAt: null,
						},
						lease,
					},
					env,
					now,
				});
				if (!r.ok) {
					warnings.push(`lease-failed:${t.taskId}:${r.reason}`);
					continue;
				}
				if (t.kind === "subagent") subCandidates.push(r.task);
				else peerCandidates.push(r.task);
			}
			// subagent: ONE batch call
			if (subCandidates.length > 0) {
				if (typeof executeTool !== "function") {
					for (const t of subCandidates) {
						transitionTask(t.taskId, "queued", { reason: "dispatch-unavailable", actorSessionId, patch: { queueReason: "retry_backoff" }, env, now });
						queued.push({ goalId: gid, taskId: t.taskId, queueReason: "retry_backoff" });
					}
					warnings.push("dispatch-requires-tool");
				} else {
					const args = buildSubagentArgs({ tasks: subCandidates, goal: currentGoal });
					let outcome;
					try {
						outcome = await executeTool("subagent", args, signal ? { signal } : undefined);
					} catch (error) {
						outcome = { isError: true, content: [{ type: "text", text: String(error?.message ?? error) }] };
					}
					const batchErr = isOutcomeError(outcome);
					const errText = batchErr ? outcomeErrorText(outcome) : "";
					subCandidates.forEach((t, index) => {
						const attempt = t.dispatch.attempt;
						if (!batchErr) {
							const runId = extractRunId(outcome, index);
							if (!runId) warnings.push(`runId-unresolved:${t.taskId}`);
							const r = transitionTask(t.taskId, "delivered", {
								reason: "dispatched-subagent",
								actorSessionId,
								patch: { dispatch: { sentAt: isoNow(now), runId: runId ?? null }, lease: null },
								env,
								now,
							});
							if (r.ok) dispatched.push({ goalId: gid, taskId: t.taskId, kind: "subagent", attempt, runId: runId ?? null });
							appendAudit({ event: "dispatch", goalId: gid, taskId: t.taskId, kind: "subagent", attempt, transport: "subagent", idempotencyKey: `${t.taskId}:a${attempt}`, ok: r.ok }, { env, now });
						} else {
							const nonRetry = /maxTasks|depth|validation|invalid|unknown agent|not found/i.test(errText) || /invalid/i.test(errText);
							if (nonRetry) {
								transitionTask(t.taskId, "failed", {
									reason: "dispatch-failed",
									actorSessionId,
									patch: { lastError: { class: "delivery", reason: "subagent-rejected", retryable: false, at: isoNow(now) } },
									env,
									now,
								});
								appendAudit({ event: "dispatch", goalId: gid, taskId: t.taskId, kind: "subagent", attempt, transport: "subagent", ok: false, reason: errText.slice(0, 120) }, { env, now });
							} else {
								transitionTask(t.taskId, "queued", {
									reason: "dispatch-failed-retryable",
									actorSessionId,
									patch: { queueReason: "retry_backoff", lastError: { class: "delivery", reason: "subagent-error", retryable: true, at: isoNow(now) } },
									env,
									now,
								});
								queued.push({ goalId: gid, taskId: t.taskId, queueReason: "retry_backoff" });
								appendAudit({ event: "dispatch", goalId: gid, taskId: t.taskId, kind: "subagent", attempt, transport: "subagent", ok: false, reason: errText.slice(0, 120) }, { env, now });
							}
						}
					});
				}
			}
			// peer: one by one
			const peerSource = ownSource({ sessionId: actorSessionId, env });
			for (const t of peerCandidates) {
				const attempt = t.dispatch.attempt;
				const kickoff = buildTaskPromptFor(t, currentGoal);
				const res = await spawnPeerFromProvider(
					{
						cwd: t.target.cwd,
						kickoff,
						goal: `${gid} ${t.title}`.slice(0, 200),
						source: peerSource,
						parentSessionId: actorSessionId,
						from: env.PI_HUB === "1" ? actorSessionId : undefined,
						parentPid: process.pid,
					},
					{ env, runCli, provider },
				);
				if (res.ok) {
					transitionTask(t.taskId, "delivered", {
						reason: "dispatched-peer",
						actorSessionId,
						patch: { dispatch: { sentAt: isoNow(now), sessionId: res.sessionId ?? null, pid: res.pid ?? null }, lease: null },
						env,
						now,
					});
					dispatched.push({ goalId: gid, taskId: t.taskId, kind: "peer", attempt, sessionId: res.sessionId, pid: res.pid });
					appendAudit({ event: "dispatch", goalId: gid, taskId: t.taskId, kind: "peer", attempt, transport: res.source, idempotencyKey: `${t.taskId}:a${attempt}`, ok: true }, { env, now });
				} else {
					const cls = classifySpawnReason(res.reason, res.retryable);
					if (cls.queueReason) {
						transitionTask(t.taskId, "queued", {
							reason: "dispatch-retryable",
							actorSessionId,
							patch: { queueReason: cls.queueReason, lastError: { class: cls.class, reason: String(res.reason ?? "spawn").slice(0, 80), retryable: true, at: isoNow(now) } },
							env,
							now,
						});
						queued.push({ goalId: gid, taskId: t.taskId, queueReason: cls.queueReason });
					} else {
						transitionTask(t.taskId, "failed", {
							reason: "spawn-rejected",
							actorSessionId,
							patch: { lastError: { class: cls.class, reason: String(res.reason ?? "spawn").slice(0, 80), retryable: Boolean(cls.retryable), at: isoNow(now) } },
							env,
							now,
						});
					}
					appendAudit({ event: "dispatch", goalId: gid, taskId: t.taskId, kind: "peer", attempt, transport: res.source ?? "unknown", idempotencyKey: `${t.taskId}:a${attempt}`, ok: false, reason: res.reason }, { env, now });
				}
			}
		}
		// 6. digest when due
		tasks = listTasks(gid, { env });
		const terminal = tasks.filter((t) => TERMINAL_STATES.has(t.state));
		const lastDigests = listDigests(gid, { env });
		const last = lastDigests[lastDigests.length - 1];
		const lastSnapshot = last?.taskStates ?? {};
		const newTerminal = terminal.some((t) => lastSnapshot[t.taskId] !== t.state);
		const allTerminal = tasks.length > 0 && terminal.length === tasks.length;
		const hasFailure = terminal.some((t) => ["blocked", "failed", "timed_out"].includes(t.state));
		const dueByTime = !last || now - Date.parse(last.createdAt) >= 5 * 60_000;
		const due = terminal.length > 0 && newTerminal && (!last || allTerminal || hasFailure || dueByTime);
		if (due) {
			const d = buildAndStoreDigest(readGoal(gid, { env }) ?? currentGoal, tasks, { env, now, send: dispatch, runCli });
			if (d.ok) digests.push({ goalId: gid, seq: d.seq, lines: d.lines, bytes: d.bytes, delivered: d.delivered });
		}
		// 7. goal terminal state
		const latest = readGoal(gid, { env });
		if (latest && allTerminal && !["complete", "failed", "cancelled"].includes(latest.state)) {
			const nextState = terminal.some((t) => ["failed", "timed_out"].includes(t.state)) ? "failed" : "complete";
			updateGoal(gid, { state: nextState }, { env, now, actorSessionId });
		}
	}
	return {
		ok: true,
		goalIds,
		reaped,
		recovered,
		dispatched,
		queued,
		digests,
		warnings,
	};
}

function buildTaskPromptFor(task, goal) {
	// 延迟 import 避免顶层循环（dispatch 不依赖 ops，其实可直接 import；保持简单）
	let brief = "";
	if (task.spec?.briefPath) {
		try {
			brief = fs.readFileSync(task.spec.briefPath, "utf8");
		} catch {
			brief = "";
		}
	}
	const attempt = task.dispatch?.attempt ?? 1;
	const tag = `【pi:orch:task】 id=${task.taskId} attempt=${attempt} goal=${goal.goalId}`;
	return [
		tag,
		`brief: ${task.spec?.briefPath ?? "(inline)"}`,
		"",
		brief,
		"",
		`结果提交（必做，收尾前执行；summary ≤600 字符 / ≤6 行）: pi-orch result submit --task ${task.taskId} --attempt ${attempt} --file <json|-> --json`,
	].join("\n");
}

export function submitResult({
	taskId,
	attempt,
	payload,
	env = process.env,
	now = Date.now(),
	allowAutoCaptured = false,
	notify = true,
	runCli,
	actorSessionId,
} = {}) {
	const task = readTask(taskId, { env });
	if (!task) return fail(3, "task-not-found", `task not found: ${taskId}`);
	const expected = task.dispatch?.attempt;
	if (expected !== attempt) {
		appendAudit({ event: "result.rejected", taskId, attempt, reason: "stale-attempt", actorSessionId }, { env, now });
		return fail(3, "stale-attempt", `ledger already has attempt ${expected}`);
	}
	const input = { ...(payload && typeof payload === "object" ? payload : {}), protocolVersion: 1, taskId, attempt };
	if (payload?.status === undefined) input.status = "done";
	const validated = validateResult(input, { task, now, allowAutoCaptured });
	if (!validated.ok) {
		appendAudit({ event: "result.rejected", taskId, attempt, reason: validated.reason, actorSessionId }, { env, now });
		return fail(2, validated.reason, validated.message);
	}
	const written = writeResultCas(taskId, validated.value, { env, now });
	if (!written.ok) {
		const code = written.reason === "write-failed" ? 4 : 3;
		return { ...fail(code, written.reason, written.message), warnings: validated.warnings ?? [] };
	}
	let notified = false;
	if (notify) {
		const goal = readGoal(task.goalId, { env });
		const orchSid = orchestratorSessionFor(goal, env);
		try {
			notified = notifyResult({ task, result: validated.value, orchSessionId: orchSid, env, runCli });
		} catch {
			notified = false;
		}
	}
	return {
		ok: true,
		taskId,
		attempt,
		path: written.path,
		warnings: validated.warnings ?? [],
		notified,
		result: validated.value,
	};
}

export function statusReport({ goalId, taskId, lines = 20, env = process.env, now = Date.now() } = {}) {
	if (taskId) {
		const task = readTask(taskId, { env });
		if (!task) return fail(3, "task-not-found", `task not found: ${taskId}`);
		const result = readResult(taskId, { env });
		const textLines = [
			`task ${task.taskId} ${task.state} kind=${task.kind} role=${task.role} attempt=${task.dispatch?.attempt ?? 0}`,
			`goal: ${task.goalId} | cwd: ${task.target?.cwd}`,
			`title: ${task.title}`,
			task.queueReason ? `queueReason: ${task.queueReason}` : null,
			task.lastError ? `lastError: ${task.lastError.class}/${task.lastError.reason} retryable=${task.lastError.retryable}` : null,
			result ? `result: ${result.status}${result.verification === "auto-captured" ? " (unverified)" : ""} — ${String(result.summary ?? "").replace(/\s+/g, " ").slice(0, 240)}` : "result: (none)",
			task.spec?.briefPath ? `brief: ${task.spec.briefPath}` : null,
			`ledger: ${P.taskFile(taskId, env)}`,
		].filter(Boolean);
		return { ok: true, taskId, task, result: result ?? null, text: textLines.slice(0, Math.max(4, lines)).join("\n"), details: { ok: true, task, result: result ?? null } };
	}
	const allGoals = listGoals({ env });
	const goals = goalId ? allGoals.filter((g) => g.goalId === goalId) : allGoals.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 10);
	if (goalId && goals.length === 0) return fail(3, "goal-not-found", `goal not found: ${goalId}`);
	const summaries = [];
	const outLines = [];
	for (const goal of goals) {
		const tasks = listTasks(goal.goalId, { env });
		const counts = Object.fromEntries(["proposed", "queued", "leased", "delivered", "submitted", "done", "blocked", "failed", "timed_out", "cancelled"].map((s) => [s, 0]));
		for (const t of tasks) counts[t.state] = (counts[t.state] ?? 0) + 1;
		const unverifiedSet = unverifiedSetFor(tasks, env);
		const unverified = unverifiedSet.size;
		const digests = listDigests(goal.goalId, { env });
		const maxDigestSeq = digests.reduce((m, d) => Math.max(m, Number(d.seq) || 0), goal.lastDigestSeq ?? 0);
		const summary = { goalId: goal.goalId, state: goal.state, counts, unverified, maxDigestSeq, objective: goal.objective.slice(0, 140), ledger: P.goalFile(goal.goalId, env) };
		summaries.push(summary);
		outLines.push(`goal ${goal.goalId} ${goal.state} done=${counts.done}/${tasks.length} queued=${counts.queued} delivered=${counts.delivered} failed=${counts.failed} blocked=${counts.blocked} timed_out=${counts.timed_out} unverified=${unverified}`);
		outLines.push(`  objective: ${summary.objective}`);
		for (const t of tasks.slice(0, 8)) {
			const short = t.taskId.slice(goal.goalId.length + 1);
			const unv = t.result?.verification === "auto-captured" ? " (unverified)" : "";
			outLines.push(`  - ${short} ${t.state}${unv} ${t.kind}/${t.role}${t.queueReason ? ` queue=${t.queueReason}` : ""}`);
		}
		if (tasks.length > 8) outLines.push(`  (+${tasks.length - 8} more tasks)`);
		outLines.push(`  ledger: ${summary.ledger}`);
	}
	if (outLines.length === 0) outLines.push("no goals in ledger");
	return {
		ok: true,
		goals: summaries,
		text: outLines.slice(0, Math.max(4, lines)).join("\n"),
		details: { ok: true, goals: summaries },
	};
}

export function parseResultInput(text) {
	try {
		const obj = JSON.parse(text);
		if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, message: "result JSON must be an object" };
		return { ok: true, value: obj };
	} catch (error) {
		return { ok: false, message: `invalid JSON: ${String(error?.message ?? error)}` };
	}
}

export { appendAudit, mailboxSendArgv, sendViaMailbox, clampSummary, parseOrchTags, LIMITS };
