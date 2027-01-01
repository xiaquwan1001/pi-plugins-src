// core/dispatch.mjs —— push dispatch：候选判定、事务 reservation、brief 落盘、transport spawn、成功/失败/未知收口。
// 派发是机械动作：只有 todo 且满足 deps/stale/cooldown/locks/constraints/并发槽的任务才会被占位并拉起 worker。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

import { admitWorker } from "./model-admission.mjs";
import { agentDir, kickoffPointerBody, matchesKickoffModel, notifyTag, parseKickoffModel, procStart, shellQuote } from "pi-plugin-kit";

import { openWriteDb, openQueryDb } from "../db.mjs";
import { isBoardQuery } from "./actions.mjs";
import { inputError, retiredMembers } from "../errors.mjs";
import { logsDir } from "../paths.mjs";
import { newWorkerRef, workerBriefPath } from "./worker-binding.mjs";
import { boardAutoDispatch } from "./board.mjs";
import { checkTaskConstraints, probeConfigFingerprint } from "./constraints.mjs";
import { reapExpired } from "./reap.mjs";
import { freezeWriters } from "./review.mjs";
import { runWrite } from "./tx.mjs";
import { formatRound, roundExhausted, roundStatus } from "./rounds.mjs";
import { reportRefForDispatch } from "./report.mjs";
import {
	DEFAULT_TTL_SEC,
	ORDER_SQL,
	iso,
	hostName,
	boardForCwd,
	parseTtlSec,
	parseLocksJson,
	parseCheckpointsJson,
	appendEvent,
	waitingOn,
	leaseOf,
	hasMembers,
	decorate,
	boardEnabled,
	locksAvailable,
	capacityCheck,
	dispatchSlots,
	dispatchLimit,
	reservationTtlMs,
	spawnCooldownMs,
	parseSpawnCooldown,
	resolveClock,
} from "./state.mjs";

const DEFAULT_SPAWN_TIMEOUT_MS = 30_000;

function intMs(env, value, fallback) {
	const raw = value ?? env?.PI_TASKBOARD_SPAWN_TIMEOUT_MS;
	if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function resolveScope(input, opts) {
	let board = input.board ? String(input.board).trim() : "";
	if (!board && input.cwd) {
		try {
			board = boardForCwd(input.cwd);
		} catch (error) {
			return { error: inputError("invalid-cwd", String(error?.message ?? error)) };
		}
	}
	if (!board && opts.board) board = String(opts.board).trim();
	if (!board && opts.cwd) {
		try {
			board = boardForCwd(opts.cwd);
		} catch (error) {
			return { error: inputError("invalid-cwd", String(error?.message ?? error)) };
		}
	}
	if (!board) return { error: inputError("invalid-scope", "dispatch requires --cwd or --board (refusing to dispatch across all boards)") };
	return { board };
}

function findOnPath(name, env) {
	if (!name) return null;
	if (name.includes("/")) return fs.existsSync(name) ? name : null;
	const dirs = String(env?.PATH ?? "")
		.split(path.delimiter)
		.filter(Boolean);
	for (const dir of dirs) {
		const candidate = path.join(dir, name);
		try {
			if (fs.statSync(candidate).isFile()) return candidate;
		} catch {
			/* keep scanning */
		}
	}
	return null;
}

/** 本地 headless worker 的 pi 二进制：env 覆盖 → PATH → <agentDir>/bin/pi；找不到返回 null。 */
export function resolveHeadlessBin(env = process.env) {
	const explicit = String(env?.PI_TASKBOARD_PI_BIN ?? env?.PI_PI_BIN ?? "").trim();
	if (explicit) {
		if (explicit.includes("/")) return fs.existsSync(explicit) ? explicit : null;
		const onPath = findOnPath(explicit, env);
		if (onPath) return onPath;
		const local = path.join(agentDir(env), "bin", explicit);
		return fs.existsSync(local) ? local : null;
	}
	const onPath = findOnPath("pi", env);
	if (onPath) return onPath;
	const fallback = path.join(agentDir(env), "bin", "pi");
	return fs.existsSync(fallback) ? fallback : null;
}

function resolveTransport(input, opts) {
	const raw = String(input.transport ?? input.provider ?? input.dispatchProvider ?? opts.transport ?? "auto")
		.trim()
		.toLowerCase();
	const normalized = raw === "local" || raw === "pi" || raw === "cli" ? "headless" : raw;
	if (!["subagent", "peer", "headless", "auto"].includes(normalized)) {
		return { error: inputError("invalid-transport", "transport must be headless|peer|subagent|auto") };
	}
	if (normalized === "auto") {
		// 默认不依赖 pi-subagents：优先本地 headless pi 进程，其次显式工具面，最后 hub peer。
		if (resolveHeadlessBin(opts.env ?? process.env)) return { transport: "headless" };
		if (typeof opts.executeTool === "function") return { transport: "subagent" };
		return { transport: "peer" };
	}
	return { transport: normalized };
}

function makeWorkerSessionId(taskId, attempt) {
	const stem = String(taskId ?? "task")
		.replace(/[^A-Za-z0-9._-]/g, "-")
		.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "") || "task";
	const id = `tb-${stem}-a${attempt}-${crypto.randomBytes(4).toString("hex")}`;
	return id.slice(0, 120).replace(/[^A-Za-z0-9]+$/g, "");
}

// Headless 和本地子代理只收指针。peer 自己处理归档和远端回退，不能再套一层指针。
function workerKickoff(briefPath) {
	return `${notifyTag("taskboard", "task")} 先读文件再执行，读不到就停手报告。\n${kickoffPointerBody(briefPath)}`;
}

/** 本地独立 pi 进程（`pi -p` detached）：用普通消息，避免 Pi 展开 @文件。 */
export async function spawnHeadless({ task, briefPath, attempt, workerRef, env, bin, replacement, timeoutMs }) {
	const pin = parseKickoffModel(task.model);
	if (task.model != null && (!pin || (replacement && !matchesKickoffModel(replacement, task.model)))) {
		return { kind: "failure", retryable: false, reasonCode: "invalid-model", message: "invalid or conflicting worker model" };
	}
	const resolved = bin ?? resolveHeadlessBin(env);
	if (!resolved) {
		return { kind: "failure", retryable: false, reasonCode: "pi-missing", message: "pi binary not found (set PI_TASKBOARD_PI_BIN)" };
	}
	const sessionId = makeWorkerSessionId(task.id, attempt);
	const logFile = path.join(logsDir(env), `${task.id}-a${attempt}.log`);
	let fd;
	try {
		fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
		fd = fs.openSync(logFile, "a", 0o600);
		fs.writeSync(fd, `# taskboard headless worker task=${task.id} attempt=${attempt} run=${sessionId} started=${iso(Date.now())}\n`);
	} catch (error) {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				/* ignore */
			}
		}
		return { kind: "failure", retryable: false, reasonCode: "log-write-failed", message: String(error?.message ?? error) };
	}
	const workerEnv = { ...env };
	// 子进程必须是新会话：清掉当前会话标识，避免继承父会话/子代理壳。
	for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_SUBAGENT_CHILD", "PI_SUBAGENT_PARENT_SESSION", "PI_SUBAGENT_DEPTH", "PI_TASKBOARD_TOKEN"]) {
		delete workerEnv[key];
	}
	Object.assign(workerEnv, {
		PI_TASKBOARD_WORKER: "1",
		PI_TASKBOARD_TASK_ID: task.id,
		PI_TASKBOARD_ATTEMPT: String(attempt),
		PI_TASKBOARD_RUN_ID: sessionId,
		PI_TASKBOARD_WORKER_REF: workerRef,
		...(task.board ? { PI_TASKBOARD_BOARD: task.board } : {}),
	});
	// A replacement gets *no prompt* until the old owner has committed the swap.
	// Pi -p consumes stdin before runPrintMode. EOF alone starts no model turn.
	const args = ["-p", "--session-id", sessionId, "--name", `taskboard:${task.id}:a${attempt}`];
	if (replacement) workerEnv.PI_TASKBOARD_HANDOFF_AT = String(replacement.at);
	else delete workerEnv.PI_TASKBOARD_HANDOFF_AT;
	if (pin) {
		args.push("--extension", path.join(import.meta.dirname, "worker-model.js"),
			"--provider", pin.provider, "--model", pin.id, "[taskboard:await-kickoff]");
	} else if (replacement) {
		args.push("--provider", replacement.provider, "--model", replacement.id);
	} else {
		args.push(workerKickoff(briefPath));
	}
	let child;
	try {
		child = spawn(resolved, args, {
			cwd: task.cwd,
			env: workerEnv,
			detached: true,
			stdio: pin ? ["ignore", fd, fd, "ipc"] : [replacement ? "pipe" : "ignore", fd, fd],
		});
	} catch (error) {
		try {
			fs.closeSync(fd);
		} catch {
			/* ignore */
		}
		return { kind: "failure", retryable: true, reasonCode: "spawn-error", message: String(error?.message ?? error) };
	}
	// A failed exec / early exit can also close the input pipe asynchronously.
	child.stdin?.on("error", () => {});
	const spawned = await new Promise((resolve) => {
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		child.once("spawn", () => finish({ ok: true, pid: child.pid }));
		child.once("error", (error) => finish({ ok: false, error }));
	});
	try {
		fs.closeSync(fd);
	} catch {
		/* ignore */
	}
	if (!spawned.ok) {
		const error = spawned.error;
		const code = error?.code;
		const nonRetryable = ["ENOENT", "EACCES", "EINVAL"].includes(code);
		return {
			kind: "failure",
			retryable: !nonRetryable,
			reasonCode: code === "ENOENT" ? "pi-missing" : code === "EACCES" ? "pi-not-executable" : "spawn-error",
			message: `headless spawn failed: ${error?.message ?? error}`,
		};
	}
	try {
		child.unref();
	} catch {
		/* ignore */
	}
	const admission = pin ? await admitWorker(child, sessionId, task.model, intMs(env, timeoutMs, DEFAULT_SPAWN_TIMEOUT_MS)) : null;
	if (admission?.kind === "failure") return admission;
	let proc;
	try {
		proc = procStart(spawned.pid);
	} catch {
		proc = undefined;
	}
	return {
		kind: "success",
		runId: sessionId,
		agent: null,
		workerPid: spawned.pid,
		workerProcStart: proc ?? null,
		workerSessionId: sessionId,
		logPath: logFile,
		...(admission ? {
			cancel: admission.cancel,
			deliver: () => admission.deliver(workerKickoff(briefPath)),
		} : replacement ? {
			cancel: () => child.stdin.end(),
			deliver: () => new Promise(resolve => {
				if (!child.stdin.writable) return resolve(false);
				child.stdin.once("error", () => resolve(false));
				child.stdin.end(workerKickoff(briefPath), error => resolve(!error));
			}),
		} : {}),
	};
}

function identityOf(input, opts) {
	const env = opts.env ?? process.env;
	const rawPid = input.pid !== undefined ? input.pid : opts.pid;
	let pid = null;
	if (rawPid === null) pid = null;
	else if (rawPid !== undefined) pid = Number.isInteger(Number(rawPid)) ? Number(rawPid) : null;
	else pid = Number.isInteger(Number(opts.pid)) ? Number(opts.pid) : null;
	const sessionId = input.sessionId ?? opts.sessionId ?? env.PI_SESSION_ID ?? null;
	const owner = input.owner ?? opts.owner ?? sessionId ?? (pid === null ? "cli" : `pid:${pid}`);
	const proc = input.procStart ?? opts.procStart ?? (pid !== null && pid === process.pid ? procStart(process.pid) : undefined);
	return { pid, sessionId, owner, procStart: proc, originCwd: input.originCwd };
}

/** 写操作成功后触发自动补槽的动作集合（工具与 CLI 共用一份，避免分叉）。 */
export const AUTO_DISPATCH_ACTIONS = Object.freeze([
	"create",
	"promote",
	"unblock",
	"retry",
	"release",
	"advance",
	"continue",
	"done",
	"fail",
	"block",
	"cancel",
	"update",
	"run",
]);

/**
 * 写操作后按 board 的 auto_dispatch 开关机械补槽：工具扩展与 CLI（尤其 headless worker 的
 * `taskboard advance/done/fail/block` 收口）必须走同一入口，否则「串行依赖链自动接力」只在一侧生效。
 * 开关关闭 / 非成功写 / 幂等重放 / 动作不在白名单 ⇒ 返回 null（零副作用、零额外 DB 查询）。
 */
export async function autoDispatchAfterWrite(input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const clock = resolveClock(opts);
	const { action, result, identity = {}, executeTool, limit, transport, dryRun } = input;
	if (!result?.ok || result.idempotent_replay) return null;
	if (!AUTO_DISPATCH_ACTIONS.includes(action)) return null;
	// A draft cannot trigger a pass over *other* ready tasks, even a dry-run (probes).
	if (action === "create" && result.task?.state !== "todo") return null;
	const board = result.task?.board ?? result.board;
	if (!board || !boardAutoDispatch(board, { env, ...(opts.db ? { db: opts.db } : {}) })) return null;
	try {
		return await dispatchTasks(
			{
				board,
				...(limit !== undefined && limit !== null && limit !== "" ? { limit } : {}),
				transport: transport ?? "auto",
				...(dryRun === true ? { dryRun: true } : {}),
				...(identity?.pid !== undefined ? { pid: identity.pid } : {}),
				...(identity?.sessionId !== undefined ? { sessionId: identity.sessionId } : {}),
				...(identity?.owner !== undefined ? { owner: identity.owner } : {}),
			},
			{ env, clock, ...(typeof executeTool === "function" ? { executeTool } : {}) },
		);
	} catch (error) {
		return { ok: false, reason: "internal-error", message: String(error?.message ?? error) };
	}
}

/** All transports share this model-visible brief. Only pass a public dispatch generation. */
export function buildWorkerBrief(task, { attempt, workerRef, transport, continuation }) {
	const cliPath = path.resolve(import.meta.dirname, "../../bin/taskboard.mjs");
	const lines = [
		`# ${task.title}`,
		`${task.role ?? "worker"} · id=${task.id} · attempt=${attempt} · cwd: ${task.cwd}`,
		"已绑定，不重领、不等锁或依赖、不再派单或启动子代理。绑定失效或非 doing，立即停手并停止业务操作。若为原会话因 pid-gone 冻结，可先 show 查看 review.eventId，并在同一会话执行 /board resume <任务ID> --event <冻结事件号> 申请一次续接；成功后用新绑定 heartbeat 核验再继续，先核对断流前副作用，勿重放。否则报告派发方，勿改文件、强制接管或重新领取。",
	];
	if (transport === "headless") {
		lines.push("到线本身不是阻塞。若提醒允许交接且任务未完、授权与预算允许，单独调用 session_handoff 接续本任务；不要复制回报命令。受理即停。");
	}
	if (task.spec) lines.push("", String(task.spec));
	if (task.acceptance) lines.push("", `验收判据：${task.acceptance}`);
	if (task.round) {
		lines.push("", "## 分轮推进（不扩大原授权）", formatRound(task));
		if (task.progress_note && task.progress_note !== task.followup?.summary) lines.push("最近进度：" + task.progress_note);
		const checkpoints = task.checkpoints ?? parseCheckpointsJson(task.checkpoints_json);
		if (checkpoints.length) {
			const json = JSON.stringify(checkpoints);
			lines.push("检查点：" + (json.length > 4096 ? json.slice(0, 4096) + "…（已截断，完整内容见本任务 show --json）" : json));
		}
		lines.push("先核对已有产物和未测项，勿重复已验证的工作。仅按原范围和验收判据推进，不使用历史回报命令。");
	}
	if (continuation) {
		lines.push("", `## 上一会话交接（进度 ${task.progress}%）`, continuation,
			"", "仍受原任务范围与预算限制。先用下方新绑定 heartbeat 核验归属，成功后再继续；只用本次的回报命令。");
	}
	lines.push(
		"",
		`先用 heartbeat 核验绑定，再开工。只用本次派发的 CLI：node ${shellQuote(cliPath)} <动作> --worker ${workerRef} [参数]`,
		'进度：progress --percent N --note "..."（续租）或 heartbeat',
		'本轮有成果但整单未完：advance --intent deepen --summary "已做" --evidence "可核实证据" --next "下一步和待测" [--percent 0..99]。intent 选 deepen（需深入）、test（待测）或 continue（待办）。',
		'仅在本轮工作和子作业已停止、可安全释放锁时 advance；尚有授权轮次则重新排队，否则等派发方确认。成功即停，不自行加轮。保留未决待办和待测，不复制凭据或回报命令。仅会话到线按交接规则处理。',
		'验收通过：done --gate pass --summary "..." --evidence "..." [--artifact ...]',
		'失败：fail --error "..."；缺条件：block --needs "..."',
		"入口不可用或回报失败即停，保留证据，不改用 PATH 中其他版本。",
	);
	return lines.join("\n");
}

const TIMEOUT_RE = /timeout|timed\s*out|timeouterror|deadline\s*exceeded|etimedout|aborted|abort\b/i;
const NON_RETRYABLE_RE =
	/validation|invalid|unknown\s+agent|no\s+such\s+agent|not\s+found|bad\s+args|too\s+large|maxtasks|depth|rejected|allowlist|not_allowlisted|cwd_not_allowed|cwd_missing|too_many_peer|brief_too_short|brief_too_large|session_locked|no-transport|missing/i;
const RETRYABLE_RE =
	/too\s+many|too_many|max\s+live|concurrent|concurrency|capacity|busy|unavailable|temporarily|temporary|try\s+again|rate[-\s]?limit|429|503|retry|overload/i;
const GENERIC_CONCURRENCY_RE = /concurrent|concurrency|too[\s_-]?many|max[\s_-]?live|busy|capacity/i;
const GENERIC_UNAVAILABLE_RE = /rate[\s_-]?limit|429|503|unavailable|overload|server[\s_-]?error|temporar/i;

/**
 * 从 outcome / thrown error / peer-agent JSON 提取通用错误信封（顶层或嵌套 `error` 均可）：
 * `{code, message, retryable, retryAfterMs}`。
 */
function errorEnvelopeOf(source) {
	if (!source || typeof source !== "object") return {};
	const candidates = [];
	const add = (value) => {
		if (value && typeof value === "object" && !Array.isArray(value)) candidates.push(value);
	};
	add(source);
	for (const key of ["error", "result", "details", "structuredContent"]) {
		const value = source[key];
		if (value && typeof value === "object" && !Array.isArray(value)) {
			add(value);
			add(value.error);
			add(value.details);
			add(value.structuredContent);
		}
	}
	const envelope = {};
	for (const candidate of candidates) {
		if (envelope.code === undefined && typeof candidate.code === "string" && candidate.code.trim()) {
			envelope.code = candidate.code.trim();
		}
		if (envelope.reason === undefined && typeof candidate.reason === "string" && candidate.reason.trim()) {
			envelope.reason = candidate.reason.trim();
		}
		if (envelope.message === undefined && typeof candidate.message === "string" && candidate.message.trim()) {
			envelope.message = candidate.message;
		}
		if (envelope.retryable === undefined && typeof candidate.retryable === "boolean") {
			envelope.retryable = candidate.retryable;
		}
		if (envelope.retryAfterMs === undefined) {
			const raw = candidate.retryAfterMs;
			if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) envelope.retryAfterMs = raw;
		}
	}
	return envelope;
}

function reasonCodeFor(code, text, fallback) {
	const haystack = `${String(code ?? "")}\n${String(text ?? "")}`;
	if (GENERIC_CONCURRENCY_RE.test(haystack)) return "concurrency";
	if (GENERIC_UNAVAILABLE_RE.test(haystack)) return "runner-unavailable";
	if (/unknown[\s_-]?agent|no\s+such\s+agent/i.test(haystack)) return "unknown-agent";
	if (/validation|invalid|bad[\s_-]?args/i.test(haystack)) return "invalid-input";
	if (/too[\s_-]?large|maxtasks/i.test(haystack)) return "task-too-large";
	return fallback;
}

function classifySpawnError(text, { retryableHint, reasonHint, codeHint, retryAfterMs } = {}) {
	const message = String(text ?? "").trim() || "spawn failed";
	const hint = String(reasonHint ?? "");
	const code = String(codeHint ?? "");
	const retryAfter = typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {};
	if (TIMEOUT_RE.test(message) || TIMEOUT_RE.test(hint) || TIMEOUT_RE.test(code)) {
		return { kind: "unknown", reasonCode: "timeout", message, retryable: true, ...retryAfter };
	}
	const combined = `${message}\n${hint}`;
	// 通用错误信封优先：显式 retryable 直接决定重试，不让文本启发式覆盖。
	if (retryableHint === false) {
		return { kind: "failure", retryable: false, reasonCode: reasonCodeFor(code, combined, "spawn-rejected"), message, ...retryAfter };
	}
	if (retryableHint === true) {
		return { kind: "failure", retryable: true, reasonCode: reasonCodeFor(code, combined, "spawn-retryable"), message, ...retryAfter };
	}
	// 无通用信封字段：沿用既有文本分类。
	if (NON_RETRYABLE_RE.test(message) || NON_RETRYABLE_RE.test(hint)) {
		return { kind: "failure", retryable: false, reasonCode: reasonCodeFor(code, combined, "spawn-rejected"), message, ...retryAfter };
	}
	if (RETRYABLE_RE.test(message) || RETRYABLE_RE.test(hint) || RETRYABLE_RE.test(code)) {
		return { kind: "failure", retryable: true, reasonCode: reasonCodeFor(code, combined, "spawn-retryable"), message, ...retryAfter };
	}
	// 明确返回了错误但不命中已知分类：按可重试错误处理（旧 orchestrator 同口径）。
	return { kind: "failure", retryable: true, reasonCode: reasonCodeFor(code, combined, "spawn-error"), message, ...retryAfter };
}

function outcomeText(outcome) {
	if (outcome === undefined || outcome === null) return "";
	if (typeof outcome === "string") return outcome;
	const parts = [];
	const push = (v) => {
		if (typeof v === "string" && v.trim()) parts.push(v);
	};
	const collect = (obj) => {
		if (!obj || typeof obj !== "object") return;
		if (Array.isArray(obj.content)) {
			for (const item of obj.content) {
				if (item && typeof item === "object") push(item.text ?? item.content);
				else push(item);
			}
		}
		push(obj.text);
		push(obj.message);
		push(obj.error);
	};
	collect(outcome);
	collect(outcome.result);
	if (parts.length === 0 && outcome && typeof outcome === "object" && (outcome.reason || outcome.code)) {
		push(outcome.reason ?? outcome.code);
	}
	return parts.join("\n").trim();
}

function extractRunId(outcome) {
	if (outcome && typeof outcome === "string") {
		const m = /\bRun\s+([A-Za-z0-9._:-]+)/i.exec(outcome);
		return m ? m[1] : null;
	}
	const sources = [outcome, outcome?.result, outcome?.details, outcome?.result?.details, outcome?.structuredContent, outcome?.result?.structuredContent];
	for (const src of sources) {
		if (!src || typeof src !== "object") continue;
		if (Array.isArray(src.runIds) && src.runIds.length > 0 && typeof src.runIds[0] === "string") return src.runIds[0];
		if (Array.isArray(src.runs) && src.runs.length > 0 && src.runs[0] && typeof src.runs[0] === "object") {
			const r = src.runs[0];
			const id = r.runId ?? r.id ?? r.asyncId;
			if (typeof id === "string" && id) return id;
		}
		if (typeof src.runId === "string" && src.runId) return src.runId;
		if (typeof src.asyncId === "string" && src.asyncId) return src.asyncId;
	}
	const text = outcomeText(outcome);
	if (text) {
		const m = /\bRun\s+([A-Za-z0-9._:-]+)/i.exec(text);
		if (m) return m[1];
	}
	return null;
}

function outcomeIsError(outcome) {
	return (
		outcome?.isError === true ||
		outcome?.result?.isError === true ||
		outcome?.ok === false ||
		outcome?.result?.ok === false
	);
}

function outcomeHasPayload(outcome) {
	if (outcome === undefined || outcome === null) return false;
	if (typeof outcome === "string") return outcome.trim().length > 0;
	if (typeof outcome !== "object") return true;
	if (outcome.isError === true || outcome.ok === false) return true;
	if (outcome.runId || outcome.asyncId || (Array.isArray(outcome.runIds) && outcome.runIds.length > 0)) return true;
	const detailSources = [outcome, outcome.result, outcome.details, outcome.result?.details, outcome.structuredContent, outcome.result?.structuredContent];
	for (const src of detailSources) {
		if (!src || typeof src !== "object") continue;
		if (src.runId || src.asyncId || (Array.isArray(src.runIds) && src.runIds.length > 0)) return true;
		if (Array.isArray(src.runs) && src.runs.length > 0) return true;
	}
	if (outcome.details || outcome.result?.details || outcome.structuredContent || outcome.result?.structuredContent) return true;
	if (Array.isArray(outcome.content) && outcome.content.length > 0) return true;
	if (outcome.result && (Array.isArray(outcome.result.content) && outcome.result.content.length > 0)) return true;
	if (typeof outcome.text === "string" && outcome.text.trim()) return true;
	return false;
}

async function spawnSubagent({ task, briefPath, executeTool, signal, timeoutMs }) {
	if (typeof executeTool !== "function") {
		return { kind: "unavailable", message: "transport subagent requires tool execute context (ctx.executeTool)" };
	}
	const role = String(task.role ?? "worker");
	if (!["worker", "researcher", "reviewer"].includes(role)) {
		return { kind: "failure", retryable: false, reasonCode: "unknown-agent", message: `unknown agent role: ${role}` };
	}
	const args = { agent: role, task: workerKickoff(briefPath), label: task.id, cwd: task.cwd, async: true, context: "fresh" };
	let timer = null;
	let outcome;
	let thrown = null;
	try {
		const call = Promise.resolve().then(() => (signal ? executeTool("subagent", args, { signal }) : executeTool("subagent", args)));
		call.catch(() => {});
		if (timeoutMs > 0) {
			const timeout = new Promise((_, reject) => {
				timer = setTimeout(() => {
					const err = new Error(`spawn timed out after ${timeoutMs}ms`);
					err.code = "ETIMEDOUT";
					reject(err);
				}, timeoutMs);
			});
			outcome = await Promise.race([call, timeout]);
		} else {
			outcome = await call;
		}
	} catch (error) {
		thrown = error;
	} finally {
		if (timer) clearTimeout(timer);
	}
	if (thrown) {
		const envelope = errorEnvelopeOf(thrown);
		const classification = classifySpawnError(envelope.message || String(thrown?.message ?? thrown), {
			retryableHint: envelope.retryable,
			reasonHint: envelope.reason,
			codeHint: envelope.code,
			retryAfterMs: envelope.retryAfterMs,
		});
		return classification;
	}
	if (!outcomeHasPayload(outcome) && !outcomeIsError(outcome)) {
		return { kind: "unknown", reasonCode: "no-result", message: "spawn returned no recognizable result" };
	}
	if (outcomeIsError(outcome)) {
		const envelope = errorEnvelopeOf(outcome);
		const text = envelope.message || outcomeText(outcome) || (typeof outcome?.message === "string" ? outcome.message : "") || "spawn failed";
		return classifySpawnError(text, {
			retryableHint: envelope.retryable,
			reasonHint: envelope.reason,
			codeHint: envelope.code,
			retryAfterMs: envelope.retryAfterMs,
		});
	}
	const runId = extractRunId(outcome);
	if (!runId) {
		return { kind: "unknown", reasonCode: "no-result", message: "spawn returned no runId for worker binding" };
	}
	return { kind: "success", runId, agent: role };
}

function peerBin(env) {
	return (
		String(
			env?.PI_TASKBOARD_PEER_AGENT_BIN ||
				env?.PI_TASKBOARD_PEER_BIN ||
				env?.PI_PEER_AGENT_BIN ||
				env?.PI_ORCH_PEER_AGENT_BIN ||
				"pi-peer-agent",
		).trim() || "pi-peer-agent"
	);
}

function runPeerBinary(bin, args, { env, cwd, timeoutMs }) {
	let r = spawnSync(bin, args, { env, cwd, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"], killSignal: "SIGKILL" });
	if (r.error?.code === "ENOENT" && !bin.includes("/")) {
		const fallback = path.resolve(import.meta.dirname, "../../../pi-peer-agent/bin/pi-peer-agent.mjs");
		if (fs.existsSync(fallback)) {
			r = spawnSync(process.execPath, [fallback, ...args], {
				env,
				cwd,
				encoding: "utf8",
				timeout: timeoutMs,
				stdio: ["ignore", "pipe", "pipe"],
				killSignal: "SIGKILL",
			});
		}
	}
	return r;
}

function spawnPeer({ task, briefPath, parentSessionId, env, timeoutMs, peerRun = spawnSync }) {
	const bin = peerBin(env);
	const args = [
		"--cwd",
		task.cwd,
		"--kickoff-file",
		briefPath,
		"--goal",
		String(task.title ?? "").slice(0, 200),
		"--source",
		"cli",
		...(task.model ? ["--model", task.model] : []),
		...(parentSessionId ? [`--parent-session=${parentSessionId}`] : []),
		"--json",
	];
	let r;
	if (peerRun !== spawnSync) {
		r = peerRun(bin, args, { env, cwd: task.cwd, timeoutMs });
	} else {
		r = runPeerBinary(bin, args, { env, cwd: task.cwd, timeoutMs });
	}
	if (r?.error?.code === "ETIMEDOUT" || r?.signal === "SIGKILL") {
		return { kind: "unknown", reasonCode: "timeout", message: "peer-agent spawn timed out" };
	}
	if (r?.error?.code === "ENOENT") {
		return { kind: "failure", retryable: false, reasonCode: "peer-agent-missing", message: `peer-agent not found: ${bin}` };
	}
	if (r?.error) {
		return { kind: "failure", retryable: true, reasonCode: "spawn-error", message: String(r.error.message ?? r.error) };
	}
	const stdout = String(r.stdout ?? "").trim();
	let parsed;
	try {
		parsed = JSON.parse(stdout.split("\n").filter(Boolean).pop() ?? "");
	} catch {
		parsed = null;
	}
	if (r.status === 0 && parsed?.ok === true) {
		if (task.model && (parsed.model !== task.model || parsed.reused === true)) {
			return { kind: "unknown", reasonCode: "model-unconfirmed", message: "peer-agent did not confirm the requested kickoff model; inspect the session" };
		}
		const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId : null;
		if (!sessionId) return { kind: "unknown", reasonCode: "no-session-id", message: "peer-agent returned no sessionId" };
		return { kind: "success", runId: sessionId, workerSessionId: sessionId, agent: null, raw: parsed };
	}
	if (task.model && (parsed?.reason === "model_not_applied" || r.status === 2)) {
		return { kind: "failure", retryable: false, reasonCode: "model-not-applied",
			message: parsed?.message || "peer-agent rejected --model; check the CLI version" };
	}
	const envelope = errorEnvelopeOf(parsed);
	const text =
		envelope.message ||
		(parsed && (parsed.message || parsed.reason)) ||
		(r.stderr || r.stdout || `peer-agent exit ${r.status ?? "error"}`).trim();
	const retryableHint =
		typeof envelope.retryable === "boolean" ? envelope.retryable : peerReasonRetryable(envelope.reason ?? envelope.code);
	return classifySpawnError(String(text), {
		retryableHint,
		reasonHint: envelope.reason,
		codeHint: envelope.code,
		retryAfterMs: envelope.retryAfterMs,
	});
}

function peerReasonRetryable(reason) {
	const r = String(reason ?? "");
	if (!r) return undefined;
	if (["invalid_input", "cwd_missing", "cwd_not_allowed", "no-transport", "too_many_peer", "quota", "depth_exceeded", "session_locked", "internal"].includes(r)) return false;
	return undefined;
}

function spawnUnavailableMessage(transport) {
	return `transport ${transport} is not available in this context`;
}

function rollbackReservationInTx(db, task, reservation, { now, env, reason, transport, cooldownMs, pending }) {
	db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(task.id);
	db.prepare("DELETE FROM leases WHERE task_id = ?").run(task.id);
	const stale = reason === "task-stale";
	const exhausted = !stale && roundExhausted(db, task);
	const terminal = exhausted;
	const backoff = Number.isFinite(cooldownMs) ? Math.max(0, cooldownMs) : spawnCooldownMs(env);
	const queueReason = stale ? "task-stale" : `spawn:${reason}@${now + backoff}`;
	const lastError = stale ? (task.last_error ?? null) : "reservation-expired";
	const message = stale ? `task ${task.id} expired at ${task.expires_at}` : "reservation expired before worker admission";
	if (terminal) {
		db.prepare(
			`UPDATE tasks SET state = 'failed', last_error = ?, needs = NULL, queue_reason = NULL, finished_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
		).run(lastError, iso(now), iso(now), task.id);
	} else {
		db.prepare(
			`UPDATE tasks SET state = 'todo', last_error = ?, queue_reason = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
		).run(lastError, queueReason, iso(now), task.id);
	}
	appendEvent(db, {
		now,
		board: task.board,
		taskId: task.id,
		attempt: reservation.attempt,
		event: "dispatch.reservation_expired",
		actor: reservation.owner,
		detail: {
			transport,
			attempt: reservation.attempt,
			reason,
			message,
			briefPath: reservation.briefPath,
			...(stale ? {} : { queueReason, terminal }),
		},
	});
	if (terminal) {
		appendEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt: reservation.attempt,
			event: "failed",
			actor: reservation.owner,
			detail: { gate: "spawn", summary: lastError, reason },
		});
		if (Array.isArray(pending)) {
			const failedRow = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
			pending.push({ task: failedRow, attempt: reservation.attempt, event: "failed", summary: lastError, input: null });
		}
	}
	const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
	return {
		ok: true,
		requeued: true,
		board: task.board,
		task: decorate(db, fresh, { now }),
		entry: {
			taskId: task.id,
			attempt: reservation.attempt,
			reason,
			message,
			state: terminal ? "failed" : "todo",
			...(queueReason ? { queue_reason: queueReason } : {}),
		},
	};
}

function finalizeReservationExpired(db, env, now, reservation, { transport, reason, cooldownMs }) {
	return runWrite(db, env, now, (pending) => {
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(reservation.taskId);
		const lease = leaseOf(db, reservation.taskId);
		if (!task || task.state !== "reserved" || Number(task.attempt) !== reservation.attempt || lease?.token !== reservation.token) {
			return { ok: false, reason: "dispatch-race", message: `task ${reservation.taskId} changed while spawning` };
		}
		return rollbackReservationInTx(db, task, reservation, { now, env, reason, transport, cooldownMs, pending });
	});
}

// Once spawn may have succeeded, a late response is NOT a pre-spawn rollback.
function holdLateSpawn(db, task, lease, classification, now, host, notifications) {
	const reason = Date.parse(lease.expires_at) <= now ? "reservation-expired" : "task-stale";
	const writer = {
		...lease, dispatch_state: classification.kind === "success" ? "spawned" : "unknown",
		run_id: classification.runId ?? null, session_id: classification.workerSessionId ?? null,
		pid: classification.workerPid ?? null, proc_start: classification.workerProcStart ?? null,
		host, log_path: classification.logPath ?? null,
	};
	const hold = freezeWriters(db, task, [writer], { now, actor: lease.owner, reason, notifications });
	return { ok: true, board: task.board, requeued: true,
		entry: { taskId: task.id, attempt: task.attempt, state: hold.state, reason, eventId: hold.eventId, transport: lease.transport } };
}

function finalizeSuccess(db, env, clock, reservation, classification, { ttlSec, transport, host }) {
	return runWrite(db, env, clock, (pending, now) => {
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(reservation.taskId);
		const lease = leaseOf(db, reservation.taskId);
		if (!task || task.state !== "reserved" || Number(task.attempt) !== reservation.attempt || lease?.token !== reservation.token) {
			return { ok: false, reason: "dispatch-race", message: `task ${reservation.taskId} changed while spawning` };
		}
		if (!(Date.parse(lease.expires_at) > now) || (task.expires_at && Date.parse(task.expires_at) <= now)) {
			return holdLateSpawn(db, task, lease, classification, now, host, pending);
		}
		const expiresAt = iso(now + ttlSec * 1000);
		// Hub peers may outlive their dispatcher; its reservation PID must not fence their lease.
		const workerPid = Number.isInteger(classification.workerPid) ? classification.workerPid : null;
		db.prepare(
			"UPDATE tasks SET state = 'doing', queue_reason = NULL, updated_at = ?, version = version + 1 WHERE id = ? AND state = 'reserved' AND attempt = ?",
		).run(iso(now), task.id, reservation.attempt);
		db.prepare(
			`UPDATE leases SET dispatch_state = 'spawned', run_id = ?, agent = ?, spawn_error = NULL,
			 heartbeat_at = ?, expires_at = ?, ttl_sec = ?, claimed_at = COALESCE(claimed_at, ?),
			 session_id = COALESCE(?, session_id),
			 pid = CASE WHEN transport = 'peer' THEN NULL ELSE COALESCE(?, pid) END,
			 proc_start = CASE WHEN transport = 'peer' THEN NULL ELSE COALESCE(?, proc_start) END,
			 host = COALESCE(?, host), log_path = COALESCE(?, log_path) WHERE task_id = ?`,
		).run(
			classification.runId ?? null,
			classification.agent ?? null,
			iso(now),
			expiresAt,
			ttlSec,
			iso(now),
			classification.workerSessionId ?? null,
			workerPid,
			classification.workerProcStart ?? null,
			workerPid !== null ? (host ?? null) : null,
			classification.logPath ?? null,
			task.id,
		);
		const report = reportRefForDispatch({
			transport,
			runId: classification.runId,
			workerSessionId: classification.workerSessionId,
			attempt: reservation.attempt,
		});
		appendEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt: reservation.attempt,
			event: "dispatch.spawned",
			actor: reservation.owner,
			detail: {
				transport,
				...(task.model ? { model: task.model } : {}),
				runId: classification.runId ?? null,
				agent: classification.agent ?? null,
				attempt: reservation.attempt,
				briefPath: reservation.briefPath,
				sessionId: reservation.sessionId,
				ttlSec,
				...(report ? { reportSessionId: report.session } : {}),
				...(workerPid !== null ? { pid: workerPid, logPath: classification.logPath ?? null } : {}),
			},
		});
		const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
		return {
			ok: true,
			board: task.board,
			task: decorate(db, fresh, { now }),
			entry: {
				taskId: task.id,
				attempt: reservation.attempt,
				runId: classification.runId ?? null,
				agent: classification.agent ?? null,
				transport,
				...(task.model ? { model: task.model } : {}),
				brief_path: reservation.briefPath,
				...(classification.logPath ? { log_path: classification.logPath } : {}),
				...(workerPid !== null ? { pid: workerPid } : {}),
				...(report ? { report } : {}),
			},
		};
	});
}

function finalizeFailure(db, env, clock, reservation, classification, { transport }) {
	const now = clock();
	return runWrite(db, env, now, (pending) => {
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(reservation.taskId);
		const lease = leaseOf(db, reservation.taskId);
		if (!task || task.state !== "reserved" || Number(task.attempt) !== reservation.attempt || lease?.token !== reservation.token) {
			return { ok: false, reason: "dispatch-race", message: `task ${reservation.taskId} changed while spawning` };
		}
		db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(task.id);
		db.prepare("DELETE FROM leases WHERE task_id = ?").run(task.id);
		const exhausted = roundExhausted(db, task);
		const terminal = classification.retryable === false || exhausted;
		const message = String(classification.message ?? "spawn failed").slice(0, 1000);
		const cooldownMs =
			typeof classification.retryAfterMs === "number" &&
			Number.isFinite(classification.retryAfterMs) &&
			classification.retryAfterMs >= 0
				? classification.retryAfterMs
				: spawnCooldownMs(env);
		const providerBackoff =
			classification.retryable !== false && ["concurrency", "runner-unavailable"].includes(classification.reasonCode);
		const boardBackoffUntil = providerBackoff ? now + cooldownMs : null;
		const lastError = `spawn-failed(${classification.reasonCode}): ${message}`;
		if (terminal) {
			db.prepare(
				`UPDATE tasks SET state = 'failed', last_error = ?, needs = NULL, queue_reason = NULL,
				 finished_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
			).run(lastError, iso(now), iso(now), task.id);
		} else {
			const queueReason = `spawn:${classification.reasonCode}@${now + cooldownMs}`;
			db.prepare(
				`UPDATE tasks SET state = 'todo', last_error = ?, queue_reason = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
			).run(lastError, queueReason, iso(now), task.id);
		}
		const detail = {
			transport,
			attempt: reservation.attempt,
			retryable: classification.retryable !== false,
			terminal,
			exhausted,
			reason: classification.reasonCode,
			message,
			briefPath: reservation.briefPath,
			...(boardBackoffUntil ? { boardBackoffUntil } : {}),
			...(terminal ? {} : { cooldownMs }),
		};
		appendEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt: reservation.attempt,
			event: "dispatch.spawn_failed",
			actor: reservation.owner,
			detail,
		});
		if (terminal) {
			appendEvent(db, {
				now,
				board: task.board,
				taskId: task.id,
				attempt: reservation.attempt,
				event: "failed",
				actor: reservation.owner,
				detail: { gate: "spawn", summary: lastError, reason: classification.reasonCode },
			});
			pending.push({ task: db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id), attempt: reservation.attempt, event: "failed", summary: lastError, input: null });
		}
		const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
		return {
			ok: true,
			board: task.board,
			task: decorate(db, fresh, { now }),
			entry: {
				taskId: task.id,
				attempt: reservation.attempt,
				reason: classification.reasonCode,
				message,
				retryable: classification.retryable !== false,
				state: terminal ? "failed" : "todo",
				...(boardBackoffUntil ? { boardBackoffUntil } : {}),
				...(terminal ? {} : { queue_reason: `spawn:${classification.reasonCode}@${now + cooldownMs}` }),
			},
		};
	});
}

function finalizeUnknown(db, env, clock, reservation, classification, { transport, host }) {
	return runWrite(db, env, clock, (pending, now) => {
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(reservation.taskId);
		const lease = leaseOf(db, reservation.taskId);
		if (!task || task.state !== "reserved" || Number(task.attempt) !== reservation.attempt || lease?.token !== reservation.token) {
			return { ok: false, reason: "dispatch-race", message: `task ${reservation.taskId} changed while spawning` };
		}
		if (!(Date.parse(lease.expires_at) > now) || (task.expires_at && Date.parse(task.expires_at) <= now)) {
			return holdLateSpawn(db, task, lease, classification, now, host, pending);
		}
		const message = String(classification.message ?? "spawn result unknown").slice(0, 1000);
		db.prepare("UPDATE leases SET dispatch_state = 'unknown', spawn_error = ? WHERE task_id = ?").run(message, task.id);
		appendEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt: reservation.attempt,
			event: "dispatch.spawn_unknown",
			actor: reservation.owner,
			detail: {
				transport,
				attempt: reservation.attempt,
				reason: classification.reasonCode ?? "unknown",
				message,
				briefPath: reservation.briefPath,
			},
		});
		const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
		return {
			ok: true,
			board: task.board,
			task: decorate(db, fresh, { now }),
			entry: {
				taskId: task.id,
				attempt: reservation.attempt,
				reason: "spawn-unknown",
				message,
				state: "reserved",
				transport,
			},
		};
	});
}

function reserveCandidate(db, {
	taskId,
	env,
	clock,
	host,
	board,
	transport,
	model,
	identity,
	reservationTtl,
	constraintCheck,
	expectedVersion,
	expectedConstraintsJson,
}) {
	const startedAt = clock();
	return runWrite(db, env, startedAt, () => {
		const now = clock();
		const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
		if (!task) return { ok: false, reason: "task-not-found", message: `task not found: ${taskId}` };
		if (expectedVersion !== undefined && (Number(task.version) !== Number(expectedVersion) || task.constraints_json !== expectedConstraintsJson)) {
			return { ok: false, reason: "dispatch-race", message: `task ${taskId} changed while checking constraints` };
		}
		if (task.state !== "todo") return { ok: false, reason: "dispatch-race", message: `task ${taskId} is ${task.state}` };
		if (task.archived_at) return { ok: false, reason: "task-archived", message: `task ${taskId} is archived` };
		if (task.board !== board) return { ok: false, reason: "invalid-scope", message: `task ${taskId} is on another board` };
		if (!boardEnabled(db, task.board)) return { ok: false, reason: "board-disabled", message: `board ${task.board} is disabled` };
		if (hasMembers(db, task.id)) return retiredMembers();
		const waiting = waitingOn(db, task.id);
		if (waiting.length > 0) return { ok: false, reason: "deps-unmet", message: `dependencies not done: ${waiting.map((w) => w.id).join(",")}`, waiting };
		if (task.expires_at && Date.parse(task.expires_at) <= now) {
			return { ok: false, reason: "task-stale", message: `task ${task.id} is stale (expired at ${task.expires_at})` };
		}
		const cooldown = parseSpawnCooldown(task.queue_reason, now);
		if (cooldown) {
			return { ok: false, reason: "spawn-cooldown", message: `spawn cooldown until ${cooldown.until}`, queueReason: task.queue_reason };
		}
		const locks = parseLocksJson(task.locks_json);
		const lockCheck = locksAvailable(db, locks);
		if (!lockCheck.ok) return { ok: false, reason: "lock-busy", message: `resource ${lockCheck.resource} busy (${lockCheck.used}/${lockCheck.cap})` };
		if (!constraintCheck) {
			return { ok: false, reason: "resource-blocked", message: "resource constraints were not evaluated outside the write transaction" };
		}
		if (constraintCheck.configChanged) {
			return { ok: false, reason: "dispatch-race", message: `probe config changed while checking task ${task.id}` };
		}
		const freshFingerprint = probeConfigFingerprint(db, task.board, task);
		if (constraintCheck.configFingerprint !== undefined && freshFingerprint !== constraintCheck.configFingerprint) {
			return { ok: false, reason: "dispatch-race", message: `probe config changed while checking task ${task.id}` };
		}
		if (!constraintCheck.ok) {
			return {
				ok: false,
				reason: "resource-blocked",
				message: `resource constraints not satisfied: ${constraintCheck.blocked.map((b) => `${b.spec} (${b.reason})`).join("; ")}`,
				blocked: constraintCheck.blocked,
			};
		}
		const capErr = capacityCheck(db, env, task.board, null, false);
		if (capErr) return { ok: false, reason: "max-parallel", message: capErr.message };
		const attempt = Number(task.attempt) + 1;
		const token = crypto.randomBytes(16).toString("hex");
		const workerRef = newWorkerRef(attempt);
		const briefPath = workerBriefPath(env, task.id, workerRef);
		const briefContent = buildWorkerBrief({ ...task, ...roundStatus(db, task) }, { attempt, workerRef, transport });
		const changed = db
			.prepare(
				"UPDATE tasks SET state = 'reserved', model = ?, attempt = ?, last_token = ?, queue_reason = NULL, version = version + 1, updated_at = ? WHERE id = ? AND state = 'todo' AND version = ?",
			)
			.run(model, attempt, token, iso(now), task.id, task.version);
		if (changed.changes !== 1) return { ok: false, reason: "dispatch-race", message: `task ${task.id} changed concurrently` };
		const ttlMs = Math.max(1000, reservationTtl);
		const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
		const expiresAt = iso(now + ttlMs);
		db.prepare(
			`INSERT INTO leases(task_id, attempt, token, owner, session_id, pid, proc_start, host, claimed_at, heartbeat_at, expires_at, ttl_sec,
			 transport, run_id, agent, brief_path, dispatch_state, spawn_error)
			 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
			 ON CONFLICT(task_id) DO UPDATE SET attempt = excluded.attempt, token = excluded.token, owner = excluded.owner,
			 session_id = excluded.session_id, pid = excluded.pid, proc_start = excluded.proc_start, host = excluded.host,
			 claimed_at = excluded.claimed_at, heartbeat_at = excluded.heartbeat_at, expires_at = excluded.expires_at,
			 ttl_sec = excluded.ttl_sec, transport = excluded.transport, run_id = excluded.run_id, agent = excluded.agent,
			 brief_path = excluded.brief_path, dispatch_state = excluded.dispatch_state, spawn_error = excluded.spawn_error`,
		).run(
			task.id,
			attempt,
			token,
			identity.owner,
			identity.sessionId,
			identity.pid,
			identity.procStart ?? null,
			host,
			iso(now),
			iso(now),
			expiresAt,
			ttlSec,
			transport,
			null,
			null,
			briefPath,
			"reserved",
			null,
		);
		db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(task.id);
		for (const lock of locks) {
			db.prepare("INSERT INTO resource_locks(resource, task_id, token, amount) VALUES (?,?,?,?)").run(
				lock.resource,
				task.id,
				token,
				lock.amount,
			);
		}
		appendEvent(db, {
			now,
			board: task.board,
			taskId: task.id,
			attempt,
			event: "dispatch.reserved",
			actor: identity.owner,
			detail: {
				transport,
				...(model ? { model } : {}),
				attempt,
				ttlSec,
				locks,
				briefPath,
				sessionId: identity.sessionId,
				originCwd: identity.originCwd ?? null,
				pid: identity.pid,
			},
		});
		const fresh = db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id);
		return {
			ok: true,
			board: task.board,
			task: decorate(db, fresh, { now }),
			reservation: {
				taskId: task.id,
				attempt,
				token,
				briefPath,
				briefContent,
				workerRef,
				model,
				owner: identity.owner,
				sessionId: identity.sessionId,
				pid: identity.pid,
				role: task.role,
				cwd: task.cwd,
				title: task.title,
				spec: task.spec,
				acceptance: task.acceptance,
				expiresAt: task.expires_at ?? null,
				reservedAt: now,
				expiresAtMs: now + ttlMs,
			},
		};
	});
}
export function writeBriefFile(file, content) {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
}

function recordQueueReasons(db, env, now, updates) {
	const entries = [...updates.entries()].filter(([, reason]) => typeof reason === "string" && reason);
	if (entries.length === 0) return;
	runWrite(db, env, now, () => {
		for (const [taskId, reason] of entries) {
			const row = db.prepare("SELECT state, queue_reason FROM tasks WHERE id = ?").get(taskId);
			if (!row || row.state !== "todo" || row.queue_reason === reason || hasMembers(db, taskId)) continue;
			db.prepare("UPDATE tasks SET queue_reason = ?, updated_at = ?, version = version + 1 WHERE id = ? AND state = 'todo'").run(
				reason,
				iso(now),
				taskId,
			);
		}
		return { ok: true };
	});
}

function skipEntry(task, reason, message, extra = {}) {
	return { taskId: task.id, attempt: Number(task.attempt ?? 0), reason, message: message ?? reason, state: task.state, ...extra };
}

/**
 * push dispatch 主入口（async：spawn 在事务外进行）。
 * 返回 `{ok:true, board, dispatched, queued, failed, skipped, dryRun?}`。
 */
export async function dispatchTasks(input = {}, opts = {}) {
	if (input.model !== undefined && !parseKickoffModel(input.model)) return inputError("invalid-model", "expected exact provider/model ID");
	const env = opts.env ?? process.env;
	const clock = resolveClock(opts);
	const host = opts.host ?? hostName();
	const dryRun = isBoardQuery("dispatch", input) || isBoardQuery("dispatch", opts);
	const { db, error } = dryRun ? openQueryDb(opts) : openWriteDb({ env, db: opts.db });
	if (error) return error;
	const own = !opts.db;
	try {
		const scope = resolveScope(input, opts);
		if (scope.error) return scope.error;
		const board = scope.board;
		const transportAns = resolveTransport(input, { ...opts, env });
		if (transportAns.error) return transportAns.error;
		const transport = transportAns.transport;
		if (!dryRun && transport === "subagent" && typeof opts.executeTool !== "function") {
			return inputError("transport-unavailable", "transport subagent requires tool execute context (ctx.executeTool); use --transport auto|headless|peer");
		}
		const headlessBin = transport === "headless" && !dryRun ? resolveHeadlessBin(env) : null;
		if (!dryRun && transport === "headless" && !headlessBin) {
			return inputError("transport-unavailable", "pi binary not found for transport headless (set PI_TASKBOARD_PI_BIN or use --transport peer|auto)");
		}
		const rawLimit = input.limit !== undefined && input.limit !== null && input.limit !== "" ? Number(input.limit) : dispatchLimit(env);
		if (!Number.isInteger(rawLimit) || rawLimit < 0) {
			return inputError("invalid-limit", "dispatch limit must be a non-negative integer");
		}
		const explicitLimit = rawLimit > 0 ? rawLimit : null;
		const reservationTtl = reservationTtlMs(env);
		const cooldownMs = spawnCooldownMs(env);
		const workerTtlSec = parseTtlSec(input.ttl ?? opts.ttl, DEFAULT_TTL_SEC);
		const configuredTimeoutMs = intMs(env, input.spawnTimeoutMs ?? opts.spawnTimeoutMs, DEFAULT_SPAWN_TIMEOUT_MS);
		const timeoutMs = Math.min(configuredTimeoutMs, Math.max(1000, reservationTtl));
		const identity = identityOf(input, opts);
		if (!dryRun) {
			const reaped = await reapExpired({ env, now: clock(), host, db });
			if (reaped?.ok === false) return reaped;
		}

		const dispatched = [];
		const queued = [];
		const failed = [];
		const skipped = [];
		const wouldDispatch = [];
		const queueReasons = new Map();
		const constraintCache = new Map();

		const boardOk = db && boardEnabled(db, board);
		const rows = db
			?.prepare(
				`SELECT * FROM tasks WHERE board = ? AND state = 'todo' AND archived_at IS NULL
				 AND NOT EXISTS (SELECT 1 FROM task_members m WHERE m.task_id = tasks.id)
				 ORDER BY ${ORDER_SQL}`,
			)
			.all(board) ?? [];
		let reservationsMade = 0;
		let boardBackoffUntil = null;

		for (const snapshotTask of rows) {
			if (!boardOk) {
				skipped.push(skipEntry(snapshotTask, "board-disabled", `board ${board} is disabled`));
				continue;
			}
			const now = clock();
			if (!dryRun) {
				const expiredLease = db.prepare("SELECT 1 AS x FROM leases WHERE expires_at <= ? LIMIT 1").get(iso(now));
				if (expiredLease) {
					const reapedNow = await reapExpired({ env, now, host, db });
					if (reapedNow?.ok === false) return reapedNow;
				}
			}
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(snapshotTask.id);
			if (!task || task.state !== "todo" || task.archived_at) {
				skipped.push(skipEntry(task ?? snapshotTask, "dispatch-race", `task ${snapshotTask.id} is no longer todo`));
				continue;
			}
			const skipFail = (reason, message, extra = {}) => {
				const entry = skipEntry(task, reason, message, { queue_reason: extra.queue_reason ?? reason, ...extra });
				skipped.push(entry);
				if (!dryRun && reason !== "spawn-cooldown") queueReasons.set(task.id, extra.queue_reason ?? reason);
			};
			const queueFail = (reason, message, extra = {}) => {
				const entry = skipEntry(task, reason, message, { queue_reason: extra.queue_reason ?? reason, ...extra });
				queued.push(entry);
				if (!dryRun) queueReasons.set(task.id, extra.queue_reason ?? reason);
			};

			const waiting = waitingOn(db, task.id);
			if (waiting.length > 0) {
				skipFail("deps-unmet", `dependencies not done: ${waiting.map((w) => w.id).join(",")}`, { waiting });
				continue;
			}
			if (task.expires_at && Date.parse(task.expires_at) <= now) {
				skipFail("task-stale", `task ${task.id} is stale (expired at ${task.expires_at})`);
				continue;
			}
			const cooldown = parseSpawnCooldown(task.queue_reason, now);
			if (cooldown) {
				queueFail("spawn-cooldown", `spawn cooldown until ${cooldown.until}`, { queue_reason: task.queue_reason, until: cooldown.until, cooldownReason: cooldown.reason });
				continue;
			}
			// Never override an existing pin, including on an automatic retry. The version
			// check in reserveCandidate fences updates during the out-of-transaction probes.
			const model = task.model ?? input.model ?? null;
			if (model !== null && !parseKickoffModel(model)) {
				skipFail("invalid-model", "invalid stored worker model");
				continue;
			}
			if (model && input.model && model !== input.model) {
				skipped.push(skipEntry(task, "model-conflict", "task requires " + model, { model }));
				continue;
			}
			if (model && transport === "subagent") {
				skipFail("model-unsupported", "subagent cannot confirm the model before kickoff; use headless or peer", { model });
				continue;
			}
			if (boardBackoffUntil && now < boardBackoffUntil) {
				queueFail("board-backoff", `provider backoff until ${boardBackoffUntil}`, {
					queue_reason: `spawn:board-backoff@${boardBackoffUntil}`,
					until: boardBackoffUntil,
				});
				continue;
			}
			const locks = parseLocksJson(task.locks_json);
			const lockCheck = locksAvailable(db, locks);
			if (!lockCheck.ok) {
				skipFail("lock-busy", `resource ${lockCheck.resource} busy (${lockCheck.used}/${lockCheck.cap})`);
				continue;
			}
			const constraintCheck = checkTaskConstraints(db, task, { env, cache: constraintCache, clock });
			if (constraintCheck.configChanged) {
				skipFail("dispatch-race", `probe config changed while checking task ${task.id}`);
				continue;
			}
			if (!constraintCheck.ok) {
				skipFail("resource-blocked", `resource constraints not satisfied: ${constraintCheck.blocked.map((b) => `${b.spec} (${b.reason})`).join("; ")}`, {
					blocked: constraintCheck.blocked,
					constraints: constraintCheck.results,
				});
				continue;
			}
			const capErr = capacityCheck(db, env, board, null, false);
			if (capErr) {
				queueFail("max-parallel", capErr.message);
				continue;
			}
			if (explicitLimit !== null && reservationsMade >= explicitLimit) {
				queueFail("dispatch-limit", `dispatch limit ${explicitLimit} reached`);
				continue;
			}
			if (dryRun) {
				const remaining = dispatchSlots(db, env, board).remaining;
				if (remaining !== Number.POSITIVE_INFINITY && reservationsMade >= remaining) {
					queueFail("max-parallel", "no dispatch slots remaining");
					continue;
				}
			}

			if (dryRun) {
				wouldDispatch.push({
					taskId: task.id,
					...roundStatus(db, task),
					attempt: Number(task.attempt) + 1,
					role: task.role,
					title: task.title,
					...(model ? { model } : {}),
					transport,
				});
				reservationsMade += 1;
				continue;
			}

			const reserved = reserveCandidate(db, {
				taskId: task.id,
				env,
				clock,
				host,
				board,
				transport,
				model,
				identity,
				reservationTtl,
				constraintCheck,
				expectedVersion: task.version,
				expectedConstraintsJson: task.constraints_json,
			});
			if (!reserved.ok) {
				if (reserved.reason === "dispatch-race" || reserved.reason === "task-not-found" || reserved.reason === "task-archived") {
					skipped.push(skipEntry(task, reserved.reason, reserved.message));
				} else if (reserved.reason === "max-parallel") {
					queueFail("max-parallel", reserved.message);
				} else if (reserved.reason === "spawn-cooldown") {
					queueFail("spawn-cooldown", reserved.message, { queue_reason: reserved.queueReason });
				} else if (reserved.reason === "task-stale") {
					skipFail("task-stale", reserved.message);
				} else {
					skipFail(reserved.reason, reserved.message);
				}
				continue;
			}
			reservationsMade += 1;
			const reservation = reserved.reservation;
			const reservationTask = {
				id: reservation.taskId,
				model: reservation.model,
				board,
				title: reservation.title,
				cwd: reservation.cwd,
				role: reservation.role,
				spec: reservation.spec,
				acceptance: reservation.acceptance,
				expires_at: reservation.expiresAt,
			};

			try {
				writeBriefFile(reservation.briefPath, reservation.briefContent);
			} catch (error) {
				const classification = { kind: "failure", retryable: false, reasonCode: "brief-write-failed", message: String(error?.message ?? error) };
				const fin = finalizeFailure(db, env, clock, reservation, classification, { transport });
				if (fin.ok) {
					failed.push(fin.entry);
				} else {
					failed.push({ taskId: reservation.taskId, attempt: reservation.attempt, reason: "brief-write-failed", message: classification.message, state: "failed" });
				}
				continue;
			}

			const preSpawnNow = clock();
			const staleBeforeSpawn = reservation.expiresAt && Date.parse(reservation.expiresAt) <= preSpawnNow;
			if (reservation.expiresAtMs <= preSpawnNow || staleBeforeSpawn) {
				const reason = staleBeforeSpawn ? "task-stale" : "reservation-expired";
				const fin = finalizeReservationExpired(db, env, preSpawnNow, reservation, { transport, reason, cooldownMs });
				if (fin.ok) queued.push(fin.entry);
				else failed.push({ taskId: reservation.taskId, attempt: reservation.attempt, reason: fin.reason, message: fin.message, state: "unknown" });
				continue;
			}

			let classification;
			if (transport === "subagent") {
				classification = await spawnSubagent({
					task: reservationTask,
					briefPath: reservation.briefPath,
					executeTool: opts.executeTool,
					signal: opts.signal,
					timeoutMs,
				});
			} else if (transport === "headless") {
				classification = await spawnHeadless({
					task: reservationTask,
					briefPath: reservation.briefPath,
					attempt: reservation.attempt,
					workerRef: reservation.workerRef,
					env,
					bin: headlessBin,
					timeoutMs,
				});
			} else if (transport === "peer") {
				classification = spawnPeer({ task: reservationTask, briefPath: reservation.briefPath, parentSessionId: reservation.sessionId, env, timeoutMs, peerRun: opts.peerRun });
			} else {
				classification = { kind: "failure", retryable: false, reasonCode: "invalid-transport", message: spawnUnavailableMessage(transport) };
			}

			if (classification.kind === "success") {
				try {
					const fin = finalizeSuccess(db, env, clock, reservation, classification, { ttlSec: workerTtlSec, transport, host });
					if (fin.ok && fin.requeued) queued.push(fin.entry);
					else if (!fin.ok) failed.push({ taskId: reservation.taskId, attempt: reservation.attempt, reason: fin.reason, message: fin.message, state: "unknown" });
					else if (classification.deliver && !await classification.deliver()) {
						// The worker owns the lease. Never retry an ambiguous send or undo its binding.
						queued.push({ ...fin.entry, reason: "kickoff-unconfirmed", state: "doing" });
					} else dispatched.push(fin.entry);
				} finally {
					classification.cancel?.();
				}
			} else if (classification.kind === "unknown") {
				const fin = finalizeUnknown(db, env, clock, reservation, classification, { transport, host });
				if (fin.ok) queued.push(fin.entry);
				else queued.push({ taskId: reservation.taskId, attempt: reservation.attempt, reason: "spawn-unknown", message: fin.message, state: "unknown" });
			} else if (classification.kind === "unavailable") {
				const fin = finalizeFailure(
					db,
					env,
					clock,
					reservation,
					{ kind: "failure", retryable: true, reasonCode: "transport-unavailable", message: classification.message },
					{ transport },
				);
				if (fin.ok) failed.push({ ...fin.entry, retryable: true, state: fin.entry.state });
				else failed.push({ taskId: reservation.taskId, attempt: reservation.attempt, reason: "transport-unavailable", message: classification.message });
			} else {
				const fin = finalizeFailure(db, env, clock, reservation, classification, { transport });
				if (fin.ok) {
					failed.push(fin.entry);
					if (fin.entry.boardBackoffUntil) boardBackoffUntil = fin.entry.boardBackoffUntil;
				} else {
					failed.push({ taskId: reservation.taskId, attempt: reservation.attempt, reason: classification.reasonCode, message: classification.message, state: "failed" });
				}
			}
		}

		if (!dryRun) recordQueueReasons(db, env, clock(), queueReasons);
		return {
			ok: true,
			board,
			transport,
			...(dryRun ? { dryRun: true, wouldDispatch } : {}),
			dispatched,
			queued,
			failed,
			skipped,
		};
	} finally {
		if (own) db?.close();
	}
}
