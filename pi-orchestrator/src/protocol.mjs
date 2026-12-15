// protocol.mjs —— 协议常量、标签、校验与 digest 格式化（叶子模块，零内部依赖）。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ORCH_PROTOCOL_VERSION = 1;

export const TAGS = {
	goal: "【pi:orch:goal】",
	task: "【pi:orch:task】",
	result: "【pi:orch:result】",
	digest: "【pi:orch:digest】",
};

export const LIMITS = {
	objectiveChars: 2000,
	titleChars: 80,
	summaryChars: 600,
	summaryLines: 6,
	digestLines: 12,
	digestLineChars: 140,
	digestBytes: 2560,
	briefSubagentBytes: 12 * 1024,
	briefPeerBytes: 32 * 1024,
	evidenceMax: 8,
	artifactMax: 8,
	acceptanceMax: 8,
	writeScopeMax: 16,
	taskIdPattern: /^t\d{2}(-r\d+)?$/,
	taskIdFull: /^g-\d{8}-[a-z0-9]{8}-t\d{2}(-r\d+)?$/,
	goalIdPattern: /^g-\d{8}-[a-z0-9]{8}$/,
};

export const TERMINAL_STATES = new Set(["done", "blocked", "failed", "timed_out", "cancelled"]);

/** 毫秒时间戳 → ISO-8601 UTC（毫秒精度，`…Z`）。 */
export function isoNow(now = Date.now()) {
	return new Date(now).toISOString();
}

export function isIsoUtc(value) {
	return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value);
}

export function newGoalId(now = Date.now()) {
	const d = new Date(now);
	const yyyy = d.getUTCFullYear();
	const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(d.getUTCDate()).padStart(2, "0");
	const rand = crypto.randomBytes(6).toString("hex").slice(0, 8);
	return `g-${yyyy}${mm}${dd}-${rand}`;
}

function expandTilde(p) {
	if (typeof p !== "string") return p;
	if (p === "~") return os.homedir();
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
	return p;
}

export function formatTaskTag({ taskId, attempt, goalId }) {
	return `${TAGS.task} id=${taskId} attempt=${attempt}${goalId ? ` goal=${goalId}` : ""}`;
}

export function formatGoalTag({ goalId, ledgerPath, objective }) {
	const obj = String(objective ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
	return `${TAGS.goal} goal=${goalId} ledger=${ledgerPath} objective=${obj}`;
}

export function formatResultNotice({ taskId, attempt, status, summary }) {
	const one = String(summary ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 200);
	return `${TAGS.result} ${taskId} a${attempt} ${status} ${one}`;
}

export function parseOrchTags(text) {
	const s = typeof text === "string" ? text : "";
	let m = s.match(/【pi:orch:task】\s+id=(\S+)\s+attempt=(\d+)(?:\s+goal=(\S+))?/);
	if (m) return { kind: "task", taskId: m[1], attempt: Number(m[2]), goalId: m[3] };
	m = s.match(/【pi:orch:goal】\s+goal=(\S+)/);
	if (m) return { kind: "goal", goalId: m[1] };
	m = s.match(/【pi:orch:result】\s+(\S+)\s+a(\d+)\s+(\S+)/);
	if (m) return { kind: "result", taskId: m[1], attempt: Number(m[2]), status: m[3] };
	m = s.match(/【pi:orch:digest】\s+goal=(\S+)\s+seq=(\d+)/);
	if (m) return { kind: "digest", goalId: m[1], seq: Number(m[2]) };
	return undefined;
}

/** 摘要硬截断：≤ maxChars 字符、≤ maxLines 行（不整条拒）。 */
export function clampSummary(text, { maxChars = LIMITS.summaryChars, maxLines = LIMITS.summaryLines } = {}) {
	let s = String(text ?? "").trim();
	if (!s) s = "(empty summary)";
	const lines = s.split(/\r?\n/).filter((line) => line.trim() !== "");
	if (lines.length > maxLines) s = lines.slice(0, maxLines).join("\n");
	if (s.length > maxChars) s = `${s.slice(0, maxChars - 1)}…`;
	return s;
}

const GOAL_BUDGET_DEFAULTS = { maxMinutes: 60, maxTasks: 16, maxParallel: 4, maxDigestLines: 12 };

function intInRange(value, fallback, min, max) {
	if (value === undefined || value === null) return fallback;
	if (!Number.isInteger(value) || value < min || value > max) return null;
	return value;
}

export function validateGoal(input, { now = Date.now() } = {}) {
	const src = input && typeof input === "object" ? input : {};
	const goalId = src.goalId ?? newGoalId(now);
	if (!LIMITS.goalIdPattern.test(String(goalId))) {
		return { ok: false, reason: "invalid-goal-id", message: "goalId must match g-YYYYMMDD-<8 base36>" };
	}
	const objective = typeof src.objective === "string" ? src.objective.trim() : "";
	if (!objective || objective.length > LIMITS.objectiveChars) {
		return { ok: false, reason: "invalid-objective", message: `objective must be 1..${LIMITS.objectiveChars} chars` };
	}
	const mainSrc = src.main && typeof src.main === "object" ? src.main : {};
	const cwdRaw = typeof mainSrc.cwd === "string" && mainSrc.cwd.trim() ? mainSrc.cwd.trim() : src.cwd;
	const cwd = cwdRaw ? path.resolve(expandTilde(String(cwdRaw))) : "";
	if (!cwd || !path.isAbsolute(cwd)) {
		return { ok: false, reason: "invalid-cwd", message: "cwd (absolute path) is required" };
	}
	try {
		if (!fs.statSync(cwd).isDirectory()) return { ok: false, reason: "invalid-cwd", message: `cwd is not a directory: ${cwd}` };
	} catch {
		return { ok: false, reason: "invalid-cwd", message: `cwd does not exist: ${cwd}` };
	}
	const main = {
		sessionId: typeof mainSrc.sessionId === "string" && mainSrc.sessionId ? mainSrc.sessionId : null,
		pid: Number.isInteger(mainSrc.pid) ? mainSrc.pid : null,
		cwd,
	};
	const constraints = Array.isArray(src.constraints) ? src.constraints : [];
	if (constraints.length > 12 || constraints.some((c) => typeof c !== "string" || c.length > 200)) {
		return { ok: false, reason: "invalid-constraints", message: "constraints: ≤12 strings, each ≤200 chars" };
	}
	const acceptance = Array.isArray(src.acceptance) ? src.acceptance : [];
	if (acceptance.length > LIMITS.acceptanceMax || acceptance.some((c) => typeof c !== "string" || c.length > 200)) {
		return { ok: false, reason: "invalid-acceptance", message: `acceptance: ≤${LIMITS.acceptanceMax} strings, each ≤200 chars` };
	}
	const b = src.budget && typeof src.budget === "object" ? src.budget : {};
	const budget = {
		maxMinutes: intInRange(b.maxMinutes, GOAL_BUDGET_DEFAULTS.maxMinutes, 1, 480),
		maxTasks: intInRange(b.maxTasks, GOAL_BUDGET_DEFAULTS.maxTasks, 1, 32),
		maxParallel: intInRange(b.maxParallel, GOAL_BUDGET_DEFAULTS.maxParallel, 1, 8),
		maxDigestLines: intInRange(b.maxDigestLines, GOAL_BUDGET_DEFAULTS.maxDigestLines, 4, 12),
	};
	if (Object.values(budget).some((v) => v === null)) {
		return { ok: false, reason: "invalid-budget", message: "budget out of range (maxMinutes 1..480, maxTasks 1..32, maxParallel 1..8, maxDigestLines 4..12)" };
	}
	const ts = isoNow(now);
	return {
		ok: true,
		value: {
			protocolVersion: ORCH_PROTOCOL_VERSION,
			goalId,
			main,
			objective,
			constraints: constraints.map((c) => c.trim()),
			acceptance: acceptance.map((c) => c.trim()),
			budget,
			createdAt: isIsoUtc(src.createdAt) ? src.createdAt : ts,
			updatedAt: ts,
			state: ["open", "running", "complete", "failed", "cancelled"].includes(src.state) ? src.state : "open",
			lastDigestSeq: Number.isInteger(src.lastDigestSeq) ? src.lastDigestSeq : 0,
			revision: Number.isInteger(src.revision) ? src.revision : 1,
			source: src.source === "cli" ? "cli" : "delegate_goal",
		},
	};
}

function scopePrefix(scope) {
	const s = String(scope ?? "").trim();
	if (!s) return "";
	return s.replace(/\/\*\*$/, "").replace(/\*+$/, "").replace(/\/$/, "");
}

export function scopesOverlap(a, b) {
	const listA = Array.isArray(a) ? a : [];
	const listB = Array.isArray(b) ? b : [];
	for (const x of listA) {
		for (const y of listB) {
			const px = scopePrefix(x);
			const py = scopePrefix(y);
			if (!px || !py) continue;
			if (px === py || px.startsWith(`${py}/`) || py.startsWith(`${px}/`)) return true;
		}
	}
	return false;
}

function realpathOrSelf(p) {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

export function validatePlan({ goal, tasks, existingTasks = [], briefPathFor } = {}) {
	if (!goal || typeof goal !== "object") return { ok: false, reason: "goal-missing", message: "goal is required" };
	if (!Array.isArray(tasks) || tasks.length < 1) return { ok: false, reason: "empty-plan", message: "tasks must be a non-empty array" };
	const existingIds = new Set(existingTasks.map((t) => t.taskId));
	const existingLocal = new Map();
	for (const t of existingTasks) existingLocal.set(t.taskId.slice(goal.goalId.length + 1), t.taskId);
	const maxTasks = goal.budget?.maxTasks ?? 16;
	if (existingTasks.length + tasks.length > maxTasks) {
		return { ok: false, reason: "max-tasks", message: `total tasks ${existingTasks.length + tasks.length} exceed budget.maxTasks=${maxTasks}` };
	}
	const batchIds = new Set();
	const preBatchIds = new Set();
	for (const raw of tasks) {
		const id = String(raw?.id ?? "");
		if (LIMITS.taskIdPattern.test(id)) preBatchIds.add(`${goal.goalId}-${id}`);
	}
	const localSeen = new Set();
	const normalized = [];
	const warnings = [];
	const idToTask = new Map();
	const resolveDep = (dep, localId) => {
		if (typeof dep !== "string" || !dep) return undefined;
		if (dep === localId) return undefined;
		if (LIMITS.taskIdPattern.test(dep)) {
			const full = `${goal.goalId}-${dep}`;
			if (preBatchIds.has(full) || existingIds.has(full)) return full;
			return undefined;
		}
		if (dep.startsWith(`${goal.goalId}-`)) {
			if (preBatchIds.has(dep) || existingIds.has(dep)) return dep;
			return undefined;
		}
		return undefined;
	};
	for (const raw of tasks) {
		if (!raw || typeof raw !== "object") return { ok: false, reason: "invalid-task", message: "task must be an object" };
		const localId = String(raw.id ?? "");
		if (!LIMITS.taskIdPattern.test(localId)) {
			return { ok: false, reason: "invalid-task-id", message: `task id must match tNN or tNN-rN (got ${JSON.stringify(raw.id)})` };
		}
		if (localSeen.has(localId)) return { ok: false, reason: "duplicate-task-id", message: `duplicate task id ${localId}` };
		localSeen.add(localId);
		const taskId = `${goal.goalId}-${localId}`;
		if (batchIds.has(taskId) || existingIds.has(taskId)) {
			return { ok: false, reason: "duplicate-task-id", message: `task already exists: ${taskId}` };
		}
		batchIds.add(taskId);
		const title = typeof raw.title === "string" ? raw.title.trim() : "";
		if (!title || title.length > LIMITS.titleChars) {
			return { ok: false, reason: "invalid-title", message: `title must be 1..${LIMITS.titleChars} chars (task ${localId})` };
		}
		const kind = raw.kind;
		if (kind !== "subagent" && kind !== "peer") return { ok: false, reason: "invalid-kind", message: `task ${localId}: kind must be subagent|peer` };
		const role = raw.role;
		if (!["researcher", "worker", "reviewer"].includes(role)) {
			return { ok: false, reason: "invalid-role", message: `task ${localId}: role must be researcher|worker|reviewer` };
		}
		let cwd = raw.cwd;
		if (kind === "peer") {
			if (typeof cwd !== "string" || !cwd.trim()) return { ok: false, reason: "peer-cwd-required", message: `task ${localId}: peer tasks require cwd` };
			cwd = String(cwd).trim();
			if (!path.isAbsolute(expandTilde(cwd))) return { ok: false, reason: "invalid-cwd", message: `task ${localId}: cwd must be absolute or ~/...` };
			cwd = path.resolve(expandTilde(cwd));
			if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
				return { ok: false, reason: "invalid-cwd", message: `task ${localId}: cwd does not exist: ${cwd}` };
			}
		} else {
			cwd = path.resolve(expandTilde(typeof cwd === "string" && cwd.trim() ? cwd : goal.main.cwd));
		}
		const justification = typeof raw.justification === "string" ? raw.justification.trim() : "";
		if (kind === "peer" && realpathOrSelf(cwd) === realpathOrSelf(goal.main.cwd) && !justification) {
			return { ok: false, reason: "peer-same-cwd", message: `task ${localId}: peer cwd equals main cwd; use subagent or give justification` };
		}
		if (justification.length > 200) return { ok: false, reason: "invalid-justification", message: `task ${localId}: justification ≤200 chars` };
		const brief = typeof raw.brief === "string" ? raw.brief : "";
		if (!brief.trim()) return { ok: false, reason: "empty-brief", message: `task ${localId}: brief is required` };
		const briefBytes = Buffer.byteLength(brief, "utf8");
		const briefCap = kind === "peer" ? LIMITS.briefPeerBytes : LIMITS.briefSubagentBytes;
		if (briefBytes > briefCap) {
			return { ok: false, reason: "brief-too-large", message: `task ${localId}: brief ${briefBytes} bytes > ${briefCap}` };
		}
		const acceptance = Array.isArray(raw.acceptance) ? raw.acceptance : [];
		if (acceptance.length > LIMITS.acceptanceMax || acceptance.some((a) => typeof a !== "string" || a.length > 200)) {
			return { ok: false, reason: "invalid-acceptance", message: `task ${localId}: acceptance ≤${LIMITS.acceptanceMax} strings ≤200 chars` };
		}
		const writeScope = Array.isArray(raw.writeScope) ? raw.writeScope : [];
		if (writeScope.length > LIMITS.writeScopeMax || writeScope.some((w) => typeof w !== "string" || !w.trim())) {
			return { ok: false, reason: "invalid-write-scope", message: `task ${localId}: writeScope ≤${LIMITS.writeScopeMax} non-empty strings` };
		}
		const priority = raw.priority === undefined ? 5 : raw.priority;
		if (!Number.isInteger(priority) || priority < 0 || priority > 9) {
			return { ok: false, reason: "invalid-priority", message: `task ${localId}: priority must be integer 0..9` };
		}
		const defaultDeadline = kind === "peer" ? 3_600_000 : 1_200_000;
		const deadlineMs = raw.deadlineMs === undefined ? defaultDeadline : raw.deadlineMs;
		if (!Number.isInteger(deadlineMs) || deadlineMs < 60_000 || deadlineMs > 43_200_000) {
			return { ok: false, reason: "invalid-deadline", message: `task ${localId}: deadlineMs must be 60000..43200000` };
		}
		const defaultAttempts = kind === "peer" ? 1 : 2;
		const maxAttempts = raw.maxAttempts === undefined ? defaultAttempts : raw.maxAttempts;
		if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) {
			return { ok: false, reason: "invalid-max-attempts", message: `task ${localId}: maxAttempts must be 1..3` };
		}
		const deps = Array.isArray(raw.deps) ? raw.deps.map(String) : [];
		const normalizedDeps = [];
		for (const dep of deps) {
			const resolved = resolveDep(dep, localId);
			if (!resolved) {
				return { ok: false, reason: "unknown-dep", message: `task ${localId}: unknown dep ${JSON.stringify(dep)}` };
			}
			if (!normalizedDeps.includes(resolved)) normalizedDeps.push(resolved);
		}
		const task = {
			protocolVersion: ORCH_PROTOCOL_VERSION,
			taskId,
			goalId: goal.goalId,
			title,
			kind,
			role,
			deps: normalizedDeps,
			priority,
			spec: {
				briefPath: typeof briefPathFor === "function" ? briefPathFor(taskId) : "",
				briefSha256: crypto.createHash("sha256").update(brief, "utf8").digest("hex"),
				acceptance: acceptance.map((a) => a.trim()),
				writeScope: writeScope.map((w) => w.trim()),
				...(justification ? { justification } : {}),
			},
			target: { cwd, transport: kind === "peer" ? "hub" : "subagent" },
			dispatch: null,
			budget: { deadlineMs, maxAttempts, maxSummaryChars: LIMITS.summaryChars },
			lease: null,
			queueReason: null,
			state: "proposed",
			result: null,
			lastError: null,
			timestamps: { proposedAt: isoNow(goal._now ?? Date.now()), queuedAt: null, deliveredAt: null, submittedAt: null, finishedAt: null },
			brief,
		};
		if (typeof raw.resumedFrom === "string" && raw.resumedFrom) task.resumedFrom = raw.resumedFrom;
		normalized.push(task);
		idToTask.set(taskId, task);
	}
	// cycle + depth
	const visiting = new Set();
	const depthMemo = new Map();
	const depthOf = (taskId, stack = []) => {
		if (depthMemo.has(taskId)) return depthMemo.get(taskId);
		if (visiting.has(taskId)) return null;
		const t = idToTask.get(taskId) ?? existingTasks.find((x) => x.taskId === taskId);
		if (!t) return 0;
		const deps = Array.isArray(t.deps) ? t.deps : [];
		if (deps.length === 0) {
			depthMemo.set(taskId, 0);
			return 0;
		}
		visiting.add(taskId);
		let max = 0;
		for (const dep of deps) {
			const d = depthOf(dep, [...stack, taskId]);
			if (d === null) return null;
			max = Math.max(max, d);
		}
		visiting.delete(taskId);
		const value = 1 + max;
		depthMemo.set(taskId, value);
		return value;
	};
	let maxDepthUsed = 0;
	for (const t of normalized) {
		const d = depthOf(t.taskId);
		if (d === null) return { ok: false, reason: "dependency-cycle", message: `dependency cycle detected near ${t.taskId}` };
		if (d > 2) return { ok: false, reason: "depth-exceeded", message: `task ${t.taskId} depth ${d} > 2` };
		maxDepthUsed = Math.max(maxDepthUsed, d);
	}
	// ready / waiting
	const doneExisting = new Set(existingTasks.filter((t) => t.state === "done").map((t) => t.taskId));
	const ready = [];
	const waiting = [];
	for (const t of normalized) {
		const deps = t.deps;
		if (deps.every((d) => doneExisting.has(d))) ready.push(t.taskId);
		else waiting.push(t.taskId);
	}
	// writeScope overlap warnings (same cwd + both workers)
	for (let i = 0; i < normalized.length; i++) {
		for (let j = i + 1; j < normalized.length; j++) {
			const a = normalized[i];
			const b = normalized[j];
			if (a.role === "worker" && b.role === "worker" && realpathOrSelf(a.target.cwd) === realpathOrSelf(b.target.cwd) && scopesOverlap(a.spec.writeScope, b.spec.writeScope)) {
				warnings.push(`${a.taskId}/${b.taskId} share writeScope (serialized; not isolation)`);
			}
		}
	}
	return { ok: true, value: normalized, ready, waiting, warnings, maxDepthUsed };
}

export function validateResult(input, { task, now = Date.now(), allowAutoCaptured = false } = {}) {
	const src = input && typeof input === "object" ? input : {};
	const allowed = new Set([
		"protocolVersion",
		"taskId",
		"attempt",
		"status",
		"summary",
		"evidence",
		"artifacts",
		"checks",
		"verification",
		"sideEffects",
		"needsResumeSchema",
		"needsReview",
		"submittedBy",
		"submittedAt",
	]);
	for (const key of Object.keys(src)) {
		if (!allowed.has(key)) return { ok: false, reason: "unknown-field", message: `result: unknown field ${key}` };
	}
	if (src.protocolVersion !== undefined && src.protocolVersion !== ORCH_PROTOCOL_VERSION) {
		return { ok: false, reason: "unsupported-protocol", message: `protocolVersion must be ${ORCH_PROTOCOL_VERSION}` };
	}
	const taskId = typeof src.taskId === "string" ? src.taskId : "";
	if (!taskId) return { ok: false, reason: "invalid-task-id", message: "taskId is required" };
	if (task && task.taskId !== taskId) return { ok: false, reason: "task-mismatch", message: `result taskId ${taskId} != task ${task.taskId}` };
	const attempt = src.attempt;
	if (!Number.isInteger(attempt) || attempt < 1 || attempt > 3) {
		return { ok: false, reason: "invalid-attempt", message: "attempt must be integer 1..3" };
	}
	const status = src.status;
	if (!["done", "blocked", "failed"].includes(status)) {
		return { ok: false, reason: "invalid-status", message: "status must be done|blocked|failed" };
	}
	const warnings = [];
	let summary = clampSummary(src.summary ?? "", {});
	if (String(src.summary ?? "").trim().length > LIMITS.summaryChars || String(src.summary ?? "").split(/\r?\n/).filter((x) => x.trim()).length > LIMITS.summaryLines) {
		warnings.push("summary_truncated");
	}
	let evidence = Array.isArray(src.evidence) ? src.evidence : [];
	if (evidence.length > LIMITS.evidenceMax || evidence.some((e) => typeof e !== "string" || e.length > 200)) {
		return { ok: false, reason: "invalid-evidence", message: `evidence ≤${LIMITS.evidenceMax} strings ≤200 chars` };
	}
	evidence = evidence.map((e) => e.trim());
	let artifacts = Array.isArray(src.artifacts) ? src.artifacts : [];
	if (artifacts.length > LIMITS.artifactMax || artifacts.some((a) => typeof a !== "string" || !a || a.length > 400)) {
		return { ok: false, reason: "invalid-artifacts", message: `artifacts ≤${LIMITS.artifactMax} strings ≤400 chars` };
	}
	artifacts = artifacts.map((a) => a.trim());
	const checksSrc = src.checks && typeof src.checks === "object" ? src.checks : { gate: "skip" };
	const gate = checksSrc.gate ?? "skip";
	if (!["pass", "fail", "skip"].includes(gate)) return { ok: false, reason: "invalid-checks", message: "checks.gate must be pass|fail|skip" };
	const cmd = checksSrc.cmd === undefined ? undefined : String(checksSrc.cmd);
	if (cmd !== undefined && cmd.length > 200) return { ok: false, reason: "invalid-checks", message: "checks.cmd ≤200 chars" };
	let verification = src.verification ?? "worker-submitted";
	if (!["worker-submitted", "auto-captured"].includes(verification)) {
		return { ok: false, reason: "invalid-verification", message: "verification must be worker-submitted|auto-captured" };
	}
	if (verification === "auto-captured" && !allowAutoCaptured) {
		return { ok: false, reason: "invalid-verification", message: "auto-captured is written only by the extension agent_end hook" };
	}
	const sideEffects = src.sideEffects ?? "none";
	if (!["none", "idempotent", "applied"].includes(sideEffects)) {
		return { ok: false, reason: "invalid-side-effects", message: "sideEffects must be none|idempotent|applied" };
	}
	let needsResumeSchema = src.needsResumeSchema ?? null;
	if (needsResumeSchema !== null) {
		if (typeof needsResumeSchema !== "object" || Array.isArray(needsResumeSchema)) {
			return { ok: false, reason: "invalid-needs-resume", message: "needsResumeSchema must be an object or null" };
		}
		if (JSON.stringify(needsResumeSchema).length > 2048) {
			return { ok: false, reason: "invalid-needs-resume", message: "needsResumeSchema ≤2048 chars JSON" };
		}
	}
	if (status === "blocked" && !/^needs\s*:/i.test(summary)) {
		summary = clampSummary(`needs: ${summary}`, {});
		warnings.push("needs_missing");
	}
	const submittedBy = typeof src.submittedBy === "string" && src.submittedBy ? src.submittedBy : verification === "auto-captured" ? `pi-orch-auto@${process.pid}` : `pi-orch@${process.pid}`;
	const submittedAt = isIsoUtc(src.submittedAt) ? src.submittedAt : isoNow(now);
	const envelope = {
		protocolVersion: ORCH_PROTOCOL_VERSION,
		taskId,
		attempt,
		status,
		summary,
		evidence,
		artifacts,
		checks: { gate, ...(cmd !== undefined ? { cmd } : {}) },
		verification,
		sideEffects,
		needsResumeSchema,
		submittedBy,
		submittedAt,
	};
	if (src.needsReview === true) envelope.needsReview = true;
	return { ok: true, value: envelope, warnings };
}

function clampLine(line, maxChars = LIMITS.digestLineChars) {
	const chars = Array.from(String(line ?? ""));
	if (chars.length <= maxChars) return chars.join("");
	return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function oneLine(text, max = 80) {
	const s = String(text ?? "").replace(/\s+/g, " ").trim();
	if (s.length <= max) return s;
	return `${s.slice(0, max - 1)}…`;
}

function taskLocalId(task) {
	const id = String(task.taskId ?? "");
	const idx = id.lastIndexOf("-t");
	return idx >= 0 ? id.slice(idx + 1) : id;
}

export function formatDigest({ goal, tasks = [], seq = 1, unverifiedTaskIds = new Set(), maxLines, ledgerPath, now = Date.now() }) {
	const limitLines = Math.min(Number.isInteger(maxLines) ? maxLines : (goal?.budget?.maxDigestLines ?? LIMITS.digestLines), LIMITS.digestLines);
	const unverified = unverifiedTaskIds instanceof Set ? unverifiedTaskIds : new Set(unverifiedTaskIds ?? []);
	const terminal = tasks.filter((t) => TERMINAL_STATES.has(t.state));
	if (terminal.length === 0) return { text: "", lines: 0, bytes: 0, truncated: false };
	const total = tasks.length;
	const doneCount = tasks.filter((t) => t.state === "done").length;
	const stateLabel = goal.state === "complete" && tasks.some((t) => t.state === "blocked") ? "complete(blocked)" : (goal.state ?? "running");
	const running = tasks.filter((t) => ["leased", "delivered", "submitted"].includes(t.state));
	const header = `${TAGS.digest} goal=${goal.goalId} seq=${seq} state=${stateLabel}(${doneCount}/${total})`;
	const terminalLines = terminal.map((t) => {
		const local = taskLocalId(t);
		const result = t.result ?? {};
		const summary = oneLine(result.summary ?? (t.lastError ? `${t.lastError.class}: ${t.lastError.reason}` : t.state), 84);
		const ev = Array.isArray(result.evidence) && result.evidence.length ? ` | evidence: ${oneLine(result.evidence[0], 32)}` : "";
		const art = Array.isArray(result.artifacts) && result.artifacts.length ? ` [artifacts: ${oneLine(result.artifacts[0], 40)}]` : "";
		const isUnverified = t.state === "done" && (unverified.has(t.taskId) || result.verification === "auto-captured");
		const label = isUnverified ? "done? (unverified)" : t.state;
		return `- ${local} ${label}: ${summary}${ev}${art}`;
	});
	const runningLines = running.map((t) => {
		const local = taskLocalId(t);
		const deliveredAt = t.timestamps?.deliveredAt ? Date.parse(t.timestamps.deliveredAt) : now;
		const elapsed = Math.max(0, Math.round((now - deliveredAt) / 60000));
		return `- ${local} ${t.state}: ${elapsed}m (attempt ${t.dispatch?.attempt ?? 1})`;
	});
	const nextLine = `next: ${oneLine(goal.next ?? "无", 120)}`;
	const ledgerLine = `ledger: ${ledgerPath ?? ""}`;
	let contentBudget = Math.max(0, limitLines - 3);
	let content = [...terminalLines];
	let dropped = 0;
	if (content.length > contentBudget) {
		dropped += content.length - contentBudget;
		content = content.slice(0, contentBudget);
	}
	const fitRunning = [];
	for (const line of runningLines) {
		if (content.length + fitRunning.length + 1 > contentBudget) break;
		fitRunning.push(line);
	}
	content = [...content.slice(0, Math.max(0, contentBudget - fitRunning.length)), ...fitRunning];
	if (dropped > 0) {
		if (content.length >= contentBudget && contentBudget > 0) {
			content = content.slice(0, contentBudget - 1);
		}
		content.push(`(+${dropped} more)`);
	}
	let lines = [header, ...content, nextLine, ledgerLine].slice(0, limitLines);
	lines = lines.map((l) => clampLine(l));
	let text = lines.join("\n");
	let truncated = dropped > 0 || lines.length < 1 + terminalLines.length;
	// enforce total bytes <= 2560 by dropping optional lines from the tail (never the header; keep ledger if possible)
	const maxBytes = LIMITS.digestBytes;
	while (Buffer.byteLength(text, "utf8") > maxBytes && lines.length > 2) {
		const ledgerIdx = lines.findIndex((l) => l.startsWith("ledger: "));
		const removeIdx = ledgerIdx > 1 ? ledgerIdx - 1 : lines.length - 2;
		lines.splice(removeIdx, 1);
		truncated = true;
		text = lines.join("\n");
	}
	if (Buffer.byteLength(text, "utf8") > maxBytes) {
		const chars = Array.from(text);
		while (chars.length > 0 && Buffer.byteLength(chars.join(""), "utf8") > maxBytes) chars.pop();
		text = chars.join("");
		truncated = true;
	}
	return { text, lines: text.split("\n").length, bytes: Buffer.byteLength(text, "utf8"), truncated };
}
