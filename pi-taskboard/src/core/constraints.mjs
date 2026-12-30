// core/constraints.mjs —— 任务「资源约束」抽象层：声明式 spec + 可插拔探针（内置/项目注册）+ 派发前检测。
// 约束只做「现在能不能派发」的预检：检测不通过则跳过该任务（自动领取）或返回 resource-blocked（显式领取），
// 不代替任务体内的真实占用（如 dev-lease run / build-slot run / cargo_q）。
import { spawnSync } from "node:child_process";
import path from "node:path";

import { openDb, withRead, withTx } from "../db.mjs";
import { inputError, stateError } from "../errors.mjs";
import { realCwd } from "../paths.mjs";
import { iso, boardForCwd, parseConstraintsJson, splitConstraint, resolveClock, LIMITS } from "./state.mjs";

const DEFAULT_PROBE_TIMEOUT_MS = 3000;
const MAX_PROBE_TIMEOUT_MS = 60000;
const PROBE_OUTPUT_MAX = 64 * 1024;
const DEFAULT_OBSERVATION_MAX_AGE_MS = 5000;

function binOf(env, key, fallback) {
	const v = env?.[key];
	return v && String(v).trim() ? String(v).trim() : fallback;
}

function parseDurationMs(raw, fallback = DEFAULT_PROBE_TIMEOUT_MS) {
	if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
	if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(100, Math.min(MAX_PROBE_TIMEOUT_MS, Math.floor(raw)));
	const m = /^(\d+)\s*(ms|s)?$/i.exec(String(raw).trim());
	if (!m) return fallback;
	const n = Number(m[1]);
	const ms = (m[2] ?? "ms").toLowerCase() === "s" ? n * 1000 : n;
	return Math.max(100, Math.min(MAX_PROBE_TIMEOUT_MS, ms));
}

function resolveScope(input = {}) {
	let board = input.board ? String(input.board).trim() : "";
	if (!board && input.cwd) {
		try {
			board = boardForCwd(input.cwd);
		} catch (error) {
			return { error: inputError("invalid-cwd", String(error?.message ?? error)) };
		}
	}
	if (!board) return { error: inputError("invalid-scope", "probe requires --board or --cwd (refusing to guess across all boards)") };
	return { board };
}

export function setResourceProbe(name, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withTx(db, () => {
			const scope = resolveScope(input);
			if (scope.error) return scope.error;
			const key = String(name ?? "").trim();
			if (!/^[a-zA-Z0-9_.-]+$/.test(key) || key.length > 64) return inputError("invalid-probe", "probe name must match [a-zA-Z0-9_.-]{1,64}");
			const cmd = String(input.cmd ?? input.command ?? "").trim();
			if (!cmd) return inputError("invalid-probe", "probe requires --cmd '<shell command>'");
			if (cmd.length > LIMITS.probeCmdMax) return inputError("invalid-probe", `probe command must be ≤${LIMITS.probeCmdMax} chars`);
			const timeoutMs = parseDurationMs(input.timeout ?? input.timeoutMs);
			db.prepare(
				`INSERT INTO resource_probes(board, name, cmd, timeout_ms, created_at, updated_at) VALUES (?,?,?,?,?,?)
				 ON CONFLICT(board, name) DO UPDATE SET cmd = excluded.cmd, timeout_ms = excluded.timeout_ms, updated_at = excluded.updated_at`,
			).run(scope.board, key, cmd, timeoutMs, iso(now), iso(now));
			return { ok: true, board: scope.board, probe: { name: key, cmd, timeout_ms: timeoutMs } };
		});
	} finally {
		if (own) db.close();
	}
}

export function listResourceProbes(input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withRead(db, () => {
			const scope = resolveScope(input);
			if (scope.error) return scope.error;
			const probes = db.prepare("SELECT name, cmd, timeout_ms FROM resource_probes WHERE board = ? ORDER BY name").all(scope.board);
			return { ok: true, board: scope.board, probes: probes.map((p) => ({ ...p })) };
		});
	} finally {
		if (own) db.close();
	}
}

export function removeResourceProbe(name, input = {}, opts = {}) {
	const env = opts.env ?? process.env;
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return withTx(db, () => {
			const scope = resolveScope(input);
			if (scope.error) return scope.error;
			const key = String(name ?? "").trim();
			if (!key) return inputError("invalid-probe", "probe rm requires <name>");
			const info = db.prepare("DELETE FROM resource_probes WHERE board = ? AND name = ?").run(scope.board, key);
			if (info.changes !== 1) return stateError("probe-not-found", `probe not found: ${key}`);
			return { ok: true, board: scope.board, removed: key };
		});
	} finally {
		if (own) db.close();
	}
}

function clampText(text, max = 240) {
	const s = String(text ?? "").replace(/\s+/g, " ").trim();
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function parseProbeStdout(stdout) {
	const text = String(stdout ?? "").trim();
	if (!text) return null;
	try {
		const parsed = JSON.parse(text);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function resultOf(spec, extra) {
	const { name, arg } = splitConstraint(spec);
	return { spec, name, arg, ...extra };
}

function runRegisteredProbe(probe, { spec, arg, task, env, timeoutMs }) {
	const { name } = splitConstraint(spec);
	const started = Date.now();
	const childEnv = {
		...env,
		TASKBOARD_RESOURCE: name,
		TASKBOARD_RESOURCE_SPEC: spec,
		TASKBOARD_RESOURCE_ARG: arg,
		TASKBOARD_TASK_ID: task?.id ? String(task.id) : "",
		TASKBOARD_BOARD: task?.board ? String(task.board) : "",
		TASKBOARD_TASK_CWD: task?.cwd ? String(task.cwd) : "",
	};
	const res = spawnSync("/bin/sh", ["-c", probe.cmd], {
		cwd: task?.cwd || process.cwd(),
		env: childEnv,
		timeout: timeoutMs ?? probe.timeout_ms ?? DEFAULT_PROBE_TIMEOUT_MS,
		encoding: "utf8",
		maxBuffer: PROBE_OUTPUT_MAX,
		killSignal: "SIGKILL",
	});
	const ms = Date.now() - started;
	if (res.error) {
		const timedOut = res.error.code === "ETIMEDOUT";
		return resultOf(spec, {
			ok: false,
			status: "error",
			reason: timedOut ? `probe ${name} timed out after ${timeoutMs ?? probe.timeout_ms ?? DEFAULT_PROBE_TIMEOUT_MS}ms` : `probe ${name} failed to run: ${clampText(res.error.message)}`,
			ms,
		});
	}
	const parsed = parseProbeStdout(res.stdout);
	const rawReason = parsed?.reason ?? (res.stderr || res.stdout || "").trim();
	if (res.status === 0) {
		if (parsed && parsed.ok === false) {
			return resultOf(spec, { ok: false, status: "busy", reason: clampText(rawReason || `probe ${name} reported not ready`), exitCode: 0, ms, detail: parsed.detail });
		}
		return resultOf(spec, { ok: true, status: "ok", reason: clampText(rawReason || ""), exitCode: 0, ms, ...(parsed?.detail !== undefined ? { detail: parsed.detail } : {}) });
	}
	if (res.status === 3 || res.status === 75) {
		return resultOf(spec, { ok: false, status: "busy", reason: clampText(rawReason || `probe ${name} busy (exit ${res.status})`), exitCode: res.status, ms });
	}
	return resultOf(spec, {
		ok: false,
		status: "error",
		reason: clampText(rawReason || `probe ${name} failed (exit ${res.status})`),
		exitCode: res.status,
		ms,
	});
}

function runBin(env, key, fallback, args, timeoutMs) {
	const bin = binOf(env, key, fallback);
	const res = spawnSync(bin, args, { env, timeout: timeoutMs, encoding: "utf8", maxBuffer: PROBE_OUTPUT_MAX, killSignal: "SIGKILL" });
	if (res.error) {
		const timedOut = res.error.code === "ETIMEDOUT";
		return { error: timedOut ? `${bin} timed out` : `${bin} unavailable: ${clampText(res.error.message)}`, raw: res };
	}
	return { res };
}

function builtinCpu(spec, arg, { env, timeoutMs }) {
	const need = arg === "" ? 1 : Number(arg);
	if (!Number.isInteger(need) || need < 1) return resultOf(spec, { ok: false, status: "error", reason: `cpu constraint needs a positive integer like cpu:8 (got '${arg}')` });
	const out = runBin(env, "PI_TASKBOARD_BUILD_SLOT_BIN", "build-slot", ["free"], timeoutMs);
	if (out.error) return resultOf(spec, { ok: false, status: "error", reason: out.error });
	const free = Number(String(out.res.stdout ?? "").trim());
	if (!Number.isInteger(free)) return resultOf(spec, { ok: false, status: "error", reason: `build-slot free returned non-integer: ${clampText(out.res.stdout)}` });
	return free >= need
		? resultOf(spec, { ok: true, status: "ok", reason: `cpu need -j${need}, free -j${free}` })
		: resultOf(spec, { ok: false, status: "busy", reason: `cpu need -j${need} > free -j${free}` });
}

function parseMemMb(arg) {
	const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)(?:i?b)?$/i.exec(String(arg ?? "").trim());
	if (!m) return null;
	const n = Number(m[1]);
	const unit = m[2].toLowerCase();
	const factor = unit === "t" ? 1024 * 1024 : unit === "g" ? 1024 : unit === "k" ? 1 / 1024 : 1;
	const mb = Math.ceil(n * factor);
	return Number.isFinite(mb) && mb >= 1 ? mb : null;
}

function builtinMem(spec, arg, { env, timeoutMs }) {
	const need = parseMemMb(arg);
	if (!need) return resultOf(spec, { ok: false, status: "error", reason: `mem constraint needs an amount like mem:12G or mem:8192 (got '${arg}')` });
	const out = runBin(env, "PI_TASKBOARD_MEM_SLOT_BIN", "mem-slot", ["avail"], timeoutMs);
	if (out.error) return resultOf(spec, { ok: false, status: "error", reason: out.error });
	const avail = Number(String(out.res.stdout ?? "").trim());
	if (!Number.isInteger(avail)) return resultOf(spec, { ok: false, status: "error", reason: `mem-slot avail returned non-integer: ${clampText(out.res.stdout)}` });
	return avail >= need
		? resultOf(spec, { ok: true, status: "ok", reason: `mem need ${need}MB, avail ${avail}MB` })
		: resultOf(spec, { ok: false, status: "busy", reason: `mem need ${need}MB > avail ${avail}MB` });
}

function builtinDevice(spec, arg, { env, timeoutMs }) {
	const fail = (reason) => resultOf(spec, { ok: false, status: "error", reason });
	const probe = (args, ms) => runBin(env, "PI_TASKBOARD_DEV_LEASE_BIN", "dev-lease", args, ms);
	const deadline = Date.now() + timeoutMs;
	// Bare status is a global report, not the default device. Let the scheduler
	// resolve its own environment, config and aliases before requesting status.
	let serial = arg;
	if (!serial) {
		const target = probe(["serial"], timeoutMs);
		if (target.error) return fail(target.error);
		serial = target.res.stdout.trim();
		if (target.res.status !== 0 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:@+-]{0,199}$/.test(serial)) {
			return fail("dev-lease serial: no valid default device");
		}
	}
	const remaining = deadline - Date.now();
	if (remaining <= 0) return fail("dev-lease timed out");
	const out = probe(["status", "--json", "--serial", serial], remaining);
	if (out.error) return fail(out.error);
	if (out.res.status !== 0) return fail("dev-lease status failed");
	let report;
	try {
		report = JSON.parse(out.res.stdout);
	} catch {
		return fail("dev-lease status --json invalid JSON");
	}
	if (!Array.isArray(report?.leases) || (report.queue !== undefined && !Array.isArray(report.queue)) ||
		(report.leased !== undefined && report.leased !== report.leases.length) ||
		(report.free !== undefined && report.free !== 0 && report.free !== 1)) {
		return fail("dev-lease status --json invalid report");
	}
	// --serial already scopes by physical device. Comparing an alias to row.serial
	// would miss its holder. An exclusive preflight also respects queued jobs.
	if (report.leases.length || report.queue?.length || report.free === 0) {
		const owner = report.leases[0]?.owner || report.queue?.[0]?.owner;
		const who = owner ? ` by ${owner}` : "";
		return resultOf(spec, { ok: false, status: "busy", reason: `device ${serial} busy${who}` });
	}
	return resultOf(spec, { ok: true, status: "ok", reason: `device ${serial} free` });
}

function builtinLockfile(spec, arg, { task, timeoutMs }) {
	if (!arg) return resultOf(spec, { ok: false, status: "error", reason: "lockfile constraint needs a path like lockfile:runs/.verify.lock" });
	const lockPath = path.isAbsolute(arg) ? arg : path.resolve(task?.cwd || process.cwd(), arg);
	const res = spawnSync("flock", ["-n", lockPath, "true"], { timeout: timeoutMs, encoding: "utf8", killSignal: "SIGKILL" });
	if (res.error) return resultOf(spec, { ok: false, status: "error", reason: `flock unavailable: ${clampText(res.error.message)}` });
	if (res.status === 0) return resultOf(spec, { ok: true, status: "ok", reason: `lockfile free: ${arg}` });
	if (res.status === 1) return resultOf(spec, { ok: false, status: "busy", reason: `lockfile busy: ${arg}` });
	return resultOf(spec, { ok: false, status: "error", reason: `flock check failed (exit ${res.status}): ${clampText(res.stderr)}` });
}

const BUILTINS = {
	cpu: builtinCpu,
	mem: builtinMem,
	device: builtinDevice,
	lockfile: builtinLockfile,
};

/** 注册探针配置指纹：配置（cmd/timeout/updated_at）变化后旧观测不再是有效缓存。 */
export function probeConfigFingerprint(db, board, specsOrRow) {
	const specs = Array.isArray(specsOrRow) ? specsOrRow : parseConstraintsJson(specsOrRow?.constraints_json);
	const names = [...new Set(specs.map((spec) => splitConstraint(spec).name).filter(Boolean))].sort();
	if (!board || names.length === 0) return "[]";
	const placeholders = names.map(() => "?").join(",");
	const rows = db
		.prepare(`SELECT name, cmd, timeout_ms, updated_at FROM resource_probes WHERE board = ? AND name IN (${placeholders}) ORDER BY name`)
		.all(board, ...names);
	return JSON.stringify(rows.map((row) => [row.name, row.cmd, row.timeout_ms, row.updated_at]));
}

/** 只有可证明与任务身份无关的内置查询才共享观测值；lockfile 按任务 cwd 解析出的路径入键。 */
function builtinCacheKey(name, spec, arg, task) {
	if (name === "lockfile") {
		const lockPath = path.isAbsolute(arg) ? arg : path.resolve(task?.cwd || process.cwd(), arg);
		return `builtin\u0000lockfile\u0000${lockPath}`;
	}
	return `builtin\u0000${name}\u0000${spec}`;
}

/** 求值单条约束；registry 优先于内置适配器，避免项目自定义覆盖同名的内置名。 */
export function evaluateConstraint(db, spec, ctx) {
	const { env, task, cache } = ctx;
	const clock = typeof ctx.clock === "function" ? ctx.clock : resolveClock(ctx);
	const { name, arg } = splitConstraint(spec);
	const timeoutMs = ctx.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const row = task?.board ? db.prepare("SELECT name, cmd, timeout_ms FROM resource_probes WHERE board = ? AND name = ?").get(task.board, name) : null;
	if (row) {
		// 注册探针读取任务身份/环境/仓内配置：不跨任务、也不跨调用复用缓存。
		const observedAt = Number(clock());
		const result = runRegisteredProbe(row, { spec, arg, task, env, timeoutMs: row.timeout_ms ?? timeoutMs });
		return { ...result, observedAt, observed_at: iso(observedAt) };
	}
	if (Object.hasOwn(BUILTINS, name)) {
		const observedNow = Number(clock());
		const maxAge = Number.isFinite(ctx.cacheMaxAgeMs) ? Math.max(0, ctx.cacheMaxAgeMs) : DEFAULT_OBSERVATION_MAX_AGE_MS;
		const cacheKey = builtinCacheKey(name, spec, arg, task);
		const cached = cache?.get(cacheKey);
		if (cached) {
			const age = observedNow - Number(cached.observedAt);
			if (Number.isFinite(age) && age >= 0 && age <= maxAge) return { ...cached.result };
		}
		const result = { ...BUILTINS[name](spec, arg, { env, task, timeoutMs }), observedAt: observedNow, observed_at: iso(observedNow) };
		if (cache) cache.set(cacheKey, { observedAt: observedNow, result });
		return result;
	}
	const observedAt = Number(clock());
	return {
		...resultOf(spec, { ok: false, status: "error", reason: `unknown resource probe '${name}' (register with: taskboard probe set ${name} --cmd '...')` }),
		observedAt,
		observed_at: iso(observedAt),
	};
}

export function evaluateConstraints(db, specs, ctx = {}) {
	const list = Array.isArray(specs) ? specs : parseConstraintsJson(specs);
	const clock = typeof ctx.clock === "function" ? ctx.clock : resolveClock(ctx);
	const effective = { ...ctx, clock };
	const results = list.map((spec) => evaluateConstraint(db, spec, effective));
	const failed = results.filter((r) => !r.ok);
	return {
		ok: failed.length === 0,
		results,
		blocked: failed.map((r) => ({ spec: r.spec, status: r.status, reason: r.reason })),
	};
}

/** 任务约束预检：claim 派发路径与 `taskboard check <id>` 共用。 */
export function checkTaskConstraints(db, taskRow, opts = {}) {
	const env = opts.env ?? process.env;
	const clock = typeof opts.clock === "function" ? opts.clock : resolveClock(opts);
	const specs = parseConstraintsJson(taskRow?.constraints_json);
	const fingerprintBefore = probeConfigFingerprint(db, taskRow?.board, specs);
	if (specs.length === 0) return { ok: true, results: [], blocked: [], configFingerprint: fingerprintBefore, configChanged: false };
	const check = evaluateConstraints(db, specs, {
		env,
		task: taskRow,
		cache: opts.cache,
		timeoutMs: opts.timeoutMs,
		cacheMaxAgeMs: opts.cacheMaxAgeMs,
		clock,
	});
	const fingerprintAfter = probeConfigFingerprint(db, taskRow?.board, specs);
	return { ...check, configFingerprint: fingerprintAfter, configChanged: fingerprintBefore !== fingerprintAfter };
}

export function checkTask(id, opts = {}) {
	const env = opts.env ?? process.env;
	const clock = typeof opts.clock === "function" ? opts.clock : resolveClock(opts);
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		const row = withRead(db, () => db.prepare("SELECT * FROM tasks WHERE id = ?").get(id));
		if (!row) return stateError("task-not-found", `task not found: ${id}`);
		// 探针在只读事务外求值：慢探针期间不占数据库事务。
		const check = checkTaskConstraints(db, row, { env, cache: new Map(), clock });
		if (!check.ok) {
			return stateError("resource-blocked", `resource constraints not satisfied: ${check.blocked.map((b) => `${b.spec} (${b.reason})`).join("; ")}`, {
				task_id: id,
				constraints: check.results,
				blocked: check.blocked,
			});
		}
		return { ok: true, task_id: id, constraints: check.results };
	} finally {
		if (own) db.close();
	}
}
