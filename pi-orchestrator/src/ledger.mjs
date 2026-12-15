// ledger.mjs —— 账本读写、状态机、attempt CAS、audit（纯 Node；原子写走 pi-plugin-kit）。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { readJson, rotateLogUnique, writeJsonAtomic } from "pi-plugin-kit";

import * as P from "./paths.mjs";
import { ORCH_PROTOCOL_VERSION, TERMINAL_STATES, isIsoUtc, isoNow, newGoalId as protocolNewGoalId } from "./protocol.mjs";

export const STATES = ["proposed", "queued", "leased", "delivered", "submitted", "done", "blocked", "failed", "timed_out", "cancelled"];
export const TERMINAL = TERMINAL_STATES;

export const TRANSITIONS = {
	proposed: ["queued", "cancelled"],
	queued: ["leased", "cancelled"],
	leased: ["delivered", "queued", "failed", "cancelled"],
	delivered: ["submitted", "timed_out", "queued", "failed", "blocked", "cancelled"],
	submitted: ["done", "blocked", "failed"],
	done: [],
	blocked: [],
	failed: [],
	timed_out: [],
	cancelled: [],
};

export function canTransition(from, to) {
	return Array.isArray(TRANSITIONS[from]) && TRANSITIONS[from].includes(to);
}

export function newGoalId(now = Date.now()) {
	return protocolNewGoalId(now);
}

export function sha256(text) {
	return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withLock(lockPath, fn, { now = Date.now(), staleMs = 5000, retries = 40 } = {}) {
	try {
		fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	} catch {
		/* ignore */
	}
	for (let attempt = 0; attempt <= retries; attempt += 1) {
		try {
			fs.mkdirSync(lockPath);
			try {
				return { ok: true, value: fn() };
			} finally {
				try {
					fs.rmSync(lockPath, { recursive: true, force: true });
				} catch {
					/* ignore */
				}
			}
		} catch (error) {
			if (error?.code !== "EEXIST") return { ok: false, reason: "lock-failed", message: String(error?.message ?? error) };
			try {
				const st = fs.statSync(lockPath);
				if (now - st.mtimeMs > staleMs) {
					fs.rmSync(lockPath, { recursive: true, force: true });
					continue;
				}
			} catch {
				continue;
			}
			sleepSync(10);
		}
	}
	return { ok: false, reason: "lock-busy", message: `could not acquire ${lockPath}` };
}

export function ensureStateDirs(env = process.env) {
	try {
		fs.mkdirSync(P.orchRoot(env), { recursive: true });
		return true;
	} catch {
		return false;
	}
}

export function appendAudit(event, { env = process.env, now = Date.now() } = {}) {
	try {
		const file = P.auditFile(env);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		rotateLogUnique(file, 2 * 1024 * 1024, 7 * 24 * 3600 * 1000, now);
		const line = { ts: isoNow(now), ...event };
		fs.appendFileSync(file, `${JSON.stringify(line)}\n`, "utf8");
		return true;
	} catch {
		return false;
	}
}

export function readGoal(goalId, { env = process.env } = {}) {
	const goal = readJson(P.goalFile(goalId, env));
	if (!goal || typeof goal !== "object") return undefined;
	if (goal.protocolVersion !== ORCH_PROTOCOL_VERSION) return undefined;
	if (goal.goalId !== goalId) return undefined;
	return goal;
}

export function writeGoal(goal, { env = process.env } = {}) {
	if (!goal || goal.protocolVersion !== ORCH_PROTOCOL_VERSION || !goal.goalId) return false;
	return writeJsonAtomic(P.goalFile(goal.goalId, env), goal);
}

export function listGoals({ env = process.env } = {}) {
	let names = [];
	try {
		names = fs.readdirSync(P.goalsDir(env)).filter((n) => n.endsWith(".json"));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names.sort()) {
		const goal = readJson(path.join(P.goalsDir(env), name));
		if (goal && goal.protocolVersion === ORCH_PROTOCOL_VERSION) out.push(goal);
	}
	return out;
}

export function updateGoal(goalId, patch, { env = process.env, now = Date.now(), actorSessionId } = {}) {
	const lockPath = P.lockFile(`goal-${goalId}`, env);
	const res = withLock(
		lockPath,
		() => {
			const goal = readGoal(goalId, { env });
			if (!goal) return { ok: false, reason: "goal-not-found", message: `goal not found: ${goalId}` };
			const before = goal.state;
			const next = { ...goal, ...patch, updatedAt: isoNow(now) };
			if (!writeGoal(next, { env })) return { ok: false, reason: "write-failed", message: "cannot write goal" };
			if (before !== next.state) {
				appendAudit({ event: "goal.state", goalId, from: before, to: next.state, actorSessionId }, { env, now });
			}
			return { ok: true, goal: next };
		},
		{ now },
	);
	if (!res.ok) return res;
	return res.value;
}

const TASK_KEYS = new Set([
	"protocolVersion",
	"taskId",
	"goalId",
	"title",
	"kind",
	"role",
	"deps",
	"priority",
	"spec",
	"target",
	"dispatch",
	"budget",
	"lease",
	"queueReason",
	"state",
	"result",
	"lastError",
	"resumedFrom",
	"timestamps",
]);

function taskShapeError(task) {
	if (!task || typeof task !== "object") return "task must be an object";
	for (const key of Object.keys(task)) {
		if (!TASK_KEYS.has(key)) return `unknown-field:${key}`;
	}
	if (task.protocolVersion !== ORCH_PROTOCOL_VERSION) return "unsupported-protocol";
	if (typeof task.taskId !== "string" || !task.taskId) return "invalid-task-id";
	if (typeof task.goalId !== "string" || !task.goalId) return "invalid-goal-id";
	if (!STATES.includes(task.state)) return `invalid-state:${task.state}`;
	const ts = task.timestamps;
	if (!ts || typeof ts !== "object") return "missing-timestamps";
	if (!isIsoUtc(ts.proposedAt)) return "invalid-proposedAt";
	for (const k of ["queuedAt", "deliveredAt", "submittedAt", "finishedAt"]) {
		if (ts[k] !== null && ts[k] !== undefined && !isIsoUtc(ts[k])) return `invalid-${k}`;
	}
	if (task.state === "delivered" && (!task.dispatch?.sentAt || !ts.deliveredAt)) return "delivered-incomplete";
	if (task.state === "submitted" && !task.result) return "submitted-without-result";
	if (TERMINAL.has(task.state) && !ts.finishedAt) return "terminal-without-finishedAt";
	return undefined;
}

export function readTask(taskId, { env = process.env } = {}) {
	const task = readJson(P.taskFile(taskId, env));
	if (!task || typeof task !== "object") return undefined;
	if (task.protocolVersion !== ORCH_PROTOCOL_VERSION) return undefined;
	if (task.taskId !== taskId) return undefined;
	return task;
}

export function writeTask(task, { env = process.env } = {}) {
	const err = taskShapeError(task);
	if (err) return false;
	return writeJsonAtomic(P.taskFile(task.taskId, env), task);
}

export function listTasks(goalId, { env = process.env } = {}) {
	let names = [];
	try {
		names = fs.readdirSync(P.tasksDir(env)).filter((n) => n.endsWith(".json"));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names.sort()) {
		const task = readJson(path.join(P.tasksDir(env), name));
		if (!task || task.protocolVersion !== ORCH_PROTOCOL_VERSION) continue;
		if (goalId && task.goalId !== goalId) continue;
		out.push(task);
	}
	return out;
}

export function listAllTasks({ env = process.env } = {}) {
	return listTasks(undefined, { env });
}

const MERGE_KEYS = new Set(["spec", "dispatch", "budget", "lease", "result", "lastError", "timestamps"]);

export function transitionTask(taskId, to, { reason, actorSessionId, patch = {}, env = process.env, now = Date.now() } = {}) {
	const lockPath = P.lockFile(`task-${taskId}`, env);
	const res = withLock(
		lockPath,
		() => {
			const current = readTask(taskId, { env });
			if (!current) return { ok: false, reason: "task-not-found", message: `task not found: ${taskId}` };
			if (!STATES.includes(to)) return { ok: false, reason: "invalid-state", message: `invalid target state: ${to}` };
			if (!canTransition(current.state, to)) {
				appendAudit(
					{ event: "transition.rejected", goalId: current.goalId, taskId, from: current.state, to, reason: "illegal-transition", actorSessionId },
					{ env, now },
				);
				return { ok: false, reason: "illegal-transition", message: `cannot transition ${current.state} -> ${to}` };
			}
			const next = { ...current };
			for (const [key, value] of Object.entries(patch ?? {})) {
				if (MERGE_KEYS.has(key) && value && typeof value === "object" && !Array.isArray(value) && next[key] && typeof next[key] === "object" && !Array.isArray(next[key])) {
					next[key] = { ...next[key], ...value };
				} else {
					next[key] = value;
				}
			}
			next.state = to;
			next.timestamps = { ...(current.timestamps ?? {}) };
			const ts = isoNow(now);
			if (to === "queued") {
				next.timestamps.queuedAt = next.timestamps.queuedAt ?? ts;
				next.lease = null;
				next.queueReason = patch.queueReason ?? current.queueReason ?? "deps";
			}
			if (to === "leased") {
				if (!next.lease) {
					const ttl = Math.min(5 * 60_000, next.budget?.deadlineMs ?? 1_200_000);
					next.lease = { holder: `orch:${actorSessionId ?? "unknown"}`, acquiredAt: ts, expiresAt: isoNow(now + ttl) };
				}
				next.queueReason = null;
			}
			if (to === "delivered") {
				next.timestamps.deliveredAt = ts;
				next.lease = null;
				next.queueReason = null;
			}
			if (to === "submitted") {
				next.timestamps.submittedAt = ts;
			}
			if (TERMINAL.has(to)) {
				next.timestamps.finishedAt = ts;
				next.queueReason = null;
				next.lease = null;
			}
			const err = taskShapeError(next);
			if (err) return { ok: false, reason: "invalid-task", message: err };
			if (!writeJsonAtomic(P.taskFile(taskId, env), next)) {
				return { ok: false, reason: "write-failed", message: "cannot write task" };
			}
			appendAudit(
				{
					event: "transition",
					goalId: next.goalId,
					taskId,
					from: current.state,
					to,
					attempt: next.dispatch?.attempt,
					reason: reason ?? "ok",
					actorSessionId,
				},
				{ env, now },
			);
			return { ok: true, task: next };
		},
		{ now },
	);
	if (!res.ok) return res;
	return res.value;
}

export function readResult(taskId, { env = process.env } = {}) {
	return readJson(P.resultFile(taskId, env));
}

export function writeResultCas(taskId, envelope, { env = process.env, now = Date.now() } = {}) {
	const lockPath = P.lockFile(`result-${taskId}`, env);
	const res = withLock(
		lockPath,
		() => {
			const file = P.resultFile(taskId, env);
			const existing = readJson(file);
			if (existing && existing.protocolVersion === ORCH_PROTOCOL_VERSION) {
				if (existing.attempt > envelope.attempt) {
					appendAudit({ event: "result.rejected", taskId, attempt: envelope.attempt, reason: "stale-attempt" }, { env, now });
					return { ok: false, reason: "stale-attempt", message: `ledger already has attempt ${existing.attempt}`, path: file };
				}
				if (existing.attempt === envelope.attempt) {
					appendAudit({ event: "result.duplicate", taskId, attempt: envelope.attempt }, { env, now });
					return { ok: false, reason: "duplicate", message: `attempt ${envelope.attempt} already recorded`, path: file };
				}
				if (!writeJsonAtomic(file, envelope)) return { ok: false, reason: "write-failed", message: "cannot write result" };
				appendAudit(
					{
						event: "result.submitted",
						taskId,
						attempt: envelope.attempt,
						status: envelope.status,
						verification: envelope.verification,
						previous: { attempt: existing.attempt, status: existing.status, sha256: sha256(JSON.stringify(existing)) },
					},
					{ env, now },
				);
				return { ok: true, path: file };
			}
			if (!writeJsonAtomic(file, envelope)) return { ok: false, reason: "write-failed", message: "cannot write result" };
			appendAudit(
				{ event: "result.submitted", taskId, attempt: envelope.attempt, status: envelope.status, verification: envelope.verification },
				{ env, now },
			);
			return { ok: true, path: file };
		},
		{ now },
	);
	if (!res.ok) return res;
	return res.value;
}

export function readDigest(goalId, seq, { env = process.env } = {}) {
	return readJson(P.digestFile(goalId, seq, env));
}

export function listDigests(goalId, { env = process.env } = {}) {
	let names = [];
	try {
		names = fs.readdirSync(P.digestsDir(goalId, env)).filter((n) => /^\d{4}\.json$/.test(n));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names.sort()) {
		const d = readJson(path.join(P.digestsDir(goalId, env), name));
		if (d) out.push(d);
	}
	return out.sort((a, b) => Number(a.seq) - Number(b.seq));
}

export function writeDigest(digest, { env = process.env } = {}) {
	if (!digest || !digest.goalId || !Number.isInteger(digest.seq)) return false;
	return writeJsonAtomic(P.digestFile(digest.goalId, digest.seq, env), digest);
}

export function readOrchestrators({ env = process.env } = {}) {
	const data = readJson(P.orchestratorsFile(env));
	if (!data || typeof data !== "object" || !data.byCwd || typeof data.byCwd !== "object") return {};
	return data.byCwd;
}

export function upsertOrchestrator(cwd, entry, { env = process.env } = {}) {
	const lockPath = P.lockFile("orchestrators", env);
	const res = withLock(
		lockPath,
		() => {
			const byCwd = readOrchestrators({ env });
			byCwd[cwd] = { ...(byCwd[cwd] ?? {}), ...entry };
			const ok = writeJsonAtomic(P.orchestratorsFile(env), { protocolVersion: ORCH_PROTOCOL_VERSION, byCwd });
			return { ok, byCwd };
		},
		{},
	);
	return res.ok && res.value.ok;
}

export function removeOrchestrator(cwd, { env = process.env } = {}) {
	const lockPath = P.lockFile("orchestrators", env);
	const res = withLock(
		lockPath,
		() => {
			const byCwd = readOrchestrators({ env });
			delete byCwd[cwd];
			return writeJsonAtomic(P.orchestratorsFile(env), { protocolVersion: ORCH_PROTOCOL_VERSION, byCwd });
		},
		{},
	);
	return res.ok === true && res.value === true;
}
