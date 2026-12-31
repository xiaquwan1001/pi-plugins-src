// core/tasks-write/create.mjs —— 创建任务（含幂等键）与规格校验。
import fs from "node:fs";
import path from "node:path";
import { parseKickoffModel } from "pi-plugin-kit";

import { openDb } from "../../db.mjs";
import { inputError, stateError } from "../../errors.mjs";
import { normalizeNotifySession, parseNotifyInput } from "../../mailbox.mjs";
import { realCwd } from "../../paths.mjs";
import {
	ROLES,
	DEFAULT_LEVEL,
	LIMITS,
	iso,
	newTaskId,
	boardForCwd,
	parseLevel,
	parseWhen,
	parseLockSpecs,
	parseLocksJson,
	parseConstraintSpecs,
	parseConstraintsJson,
	appendEvent,
	notifyOfTask,
	decorate,
	depsOf,
	memberRows,
} from "../state.mjs";
import { validateMembers, mergeLocks } from "../members.mjs";
import { defaults, runWrite } from "../tx.mjs";

function canonicalMembers(list) {
	return [...list].sort((a, b) => String(a.id).localeCompare(String(b.id))).map((m) => ({ id: m.id, cwd: m.cwd, role: m.role, acceptance: m.acceptance ?? "", maxAttempts: Number(m.maxAttempts) }));
}

function membersSame(db, taskId, members) {
	const existing = memberRows(db, taskId).map((r) => ({ id: r.member_id, cwd: r.cwd, role: r.role, acceptance: r.acceptance ?? "", maxAttempts: Number(r.max_attempts) }));
	return JSON.stringify(canonicalMembers(existing)) === JSON.stringify(canonicalMembers(members));
}

function createTaskInner(db, input, ctx) {
	const { now, env } = ctx;
	if (input.model !== undefined && !parseKickoffModel(input.model)) return inputError("invalid-model", "expected exact provider/model ID");
	const model = input.model ?? null;
	const title = String(input.title ?? "").trim();
	if (!title) return inputError("invalid-title", "title is required");
	if (title.length > LIMITS.titleChars) return inputError("invalid-title", `title must be ≤${LIMITS.titleChars} chars`);
	if (!input.cwd) return inputError("invalid-cwd", "cwd is required");
	let cwd;
	try {
		cwd = realCwd(input.cwd);
		if (!fs.statSync(cwd).isDirectory()) throw new Error("not a directory");
	} catch (error) {
		return inputError("invalid-cwd", `cwd is not an existing directory: ${String(error?.message ?? error)}`);
	}
	let spec = typeof input.spec === "string" ? input.spec : "";
	let specPath = null;
	if (input.specFile) {
		try {
			specPath = path.resolve(String(input.specFile));
			spec = fs.readFileSync(specPath, "utf8");
		} catch (error) {
			return inputError("invalid-spec-file", `cannot read spec file: ${String(error?.message ?? error)}`);
		}
	}
	if (input.scopeDir !== undefined) {
		// This is a brief scope, not a chdir or sandbox. Keep Pi and the board at cwd.
		let scope;
		try {
			if (!String(input.scopeDir).trim()) throw new Error();
			scope = realCwd(path.resolve(cwd, String(input.scopeDir)));
			const rel = path.relative(cwd, scope);
			if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel) || !fs.statSync(scope).isDirectory()) throw new Error();
		} catch {
			return inputError("invalid-scope-dir", "scopeDir must be an existing directory inside cwd");
		}
		spec = "任务目录：" + JSON.stringify(scope) + "。先读适用的项目规则；操作和验证以该目录为准，命令显式切目录。Pi 工作区仍为任务 cwd。\n" + spec;
	}
	if (Buffer.byteLength(spec, "utf8") > LIMITS.specBytes) {
		return inputError("invalid-spec", `spec must be ≤${LIMITS.specBytes} bytes`);
	}
	const acceptance = typeof input.acceptance === "string" ? input.acceptance.trim() : "";
	if (Buffer.byteLength(acceptance, "utf8") > LIMITS.acceptanceBytes) {
		return inputError("invalid-acceptance", `acceptance must be ≤${LIMITS.acceptanceBytes} bytes`);
	}
	const role = input.role === undefined || input.role === null || input.role === "" ? "worker" : String(input.role);
	if (!ROLES.includes(role)) return inputError("invalid-role", `role must be one of ${ROLES.join("|")}`);
	const board = input.board ? String(input.board).trim() : boardForCwd(cwd);
	if (!board || board.length > 80 || !/^[a-zA-Z0-9._:-]+$/.test(board)) {
		return inputError("invalid-board", "board must be 1..80 chars [a-zA-Z0-9._:-]");
	}
	const locksParsed = parseLockSpecs(input.locks);
	if (locksParsed.error) return inputError("invalid-lock", locksParsed.error);
	const constraintsParsed = parseConstraintSpecs(input.constraints ?? input.requires);
	if (constraintsParsed.error) return inputError("invalid-constraint", constraintsParsed.error);
	const finalConstraints = constraintsParsed.constraints;
	const explicitNotify = parseNotifyInput(input);
	if (explicitNotify.error) return inputError("invalid-notify", explicitNotify.error);
	// Default completion target is the trusted interactive caller session. A
	// headless worker's own PI_SESSION_ID is not its dispatcher/parent target.
	let notify = explicitNotify;
	let unbound = null;
	if (!notify.session && !notify.label) {
		if (env?.PI_TASKBOARD_WORKER === "1") {
			unbound = { delivery: "delivery-unbound", reason: "worker-context" };
		} else {
			const callerSession = input.sessionId ?? input.session_id ?? env?.PI_SESSION_ID ?? null;
			const parsedSession = normalizeNotifySession(callerSession);
			if (parsedSession.error) {
				unbound = { delivery: "delivery-unbound", reason: "invalid-session" };
			} else if (parsedSession.session) {
				notify = { session: parsedSession.session, label: null };
			} else {
				unbound = { delivery: "delivery-unbound", reason: "no-session" };
			}
		}
	}
	const deps = Array.isArray(input.deps)
		? [...new Set(input.deps.map((d) => String(d)).filter(Boolean))]
		: input.deps
			? String(input.deps).split(",").map((s) => s.trim()).filter(Boolean)
			: [];
	for (const d of deps) {
		if (d === input.id) return inputError("invalid-deps", "task cannot depend on itself");
		const exists = db.prepare("SELECT id FROM tasks WHERE id = ?").get(d);
		if (!exists) return inputError("invalid-deps", `dependency not found: ${d}`);
	}
	const priority = input.priority === undefined || input.priority === null || input.priority === "" ? 0 : Number(input.priority);
	if (!Number.isInteger(priority)) return inputError("invalid-priority", "priority must be an integer");
	const levelParsed = parseLevel(input.level);
	if (levelParsed.error) return inputError("invalid-level", levelParsed.error);
	const level = levelParsed.level;
	const dueParsed = parseWhen(input.dueAt ?? input.due_at, "due-at");
	if (dueParsed.error) return inputError("invalid-due-at", dueParsed.error);
	const dueAt = dueParsed.value ?? null;
	const expiresParsed = parseWhen(input.expiresAt ?? input.expires_at, "expires-at");
	if (expiresParsed.error) return inputError("invalid-expires-at", expiresParsed.error);
	const expiresAt = expiresParsed.value ?? null;
	const maxAttemptsRaw = input.maxAttempts === undefined ? 3 : Number(input.maxAttempts);
	if (!Number.isInteger(maxAttemptsRaw) || maxAttemptsRaw < 1 || maxAttemptsRaw > 20) {
		return inputError("invalid-max-attempts", "maxAttempts must be 1..20");
	}
	const membersParsed = validateMembers(input.members, {
		taskCwd: cwd,
		defaultRole: "worker",
		defaultMaxAttempts: maxAttemptsRaw,
	});
	if (membersParsed.error) {
		return membersParsed.lockError ? inputError("invalid-lock", membersParsed.error) : inputError("invalid-member", membersParsed.error);
	}
	const members = membersParsed.members;
	if (model && members.length) return inputError("invalid-model", "member tasks do not support dispatch models");
	const finalLocks = mergeLocks(locksParsed.locks, membersParsed.locks);
	const state = input.draft === true ? "new" : "todo";
	const idemKey = input.key ? String(input.key) : null;
	if (idemKey) {
		const existing = db.prepare("SELECT * FROM tasks WHERE idem_key = ?").get(idemKey);
		if (existing) {
			const sameLocks = JSON.stringify(parseLocksJson(existing.locks_json)) === JSON.stringify(finalLocks);
			const sameConstraints = JSON.stringify(parseConstraintsJson(existing.constraints_json)) === JSON.stringify(finalConstraints);
			const sameDeps = JSON.stringify(depsOf(db, existing.id)) === JSON.stringify([...deps].sort());
			const sameMembers = membersSame(db, existing.id, members);
			const existingNotify = notifyOfTask(db, existing.id);
			const sameNotify = existingNotify.session === notify.session && existingNotify.label === notify.label;
			const same =
				existing.title === title &&
				existing.cwd === cwd &&
				existing.spec === spec &&
				existing.model === model &&
				(existing.acceptance ?? "") === acceptance &&
				existing.board === board &&
				(existing.level ?? DEFAULT_LEVEL) === level &&
				(existing.due_at ?? null) === dueAt &&
				(existing.expires_at ?? null) === expiresAt &&
				sameLocks &&
				sameConstraints &&
				sameDeps &&
				sameMembers &&
				sameNotify;
			if (!same) return stateError("idem-conflict", `idempotency key ${idemKey} already used with different payload`, { taskId: existing.id });
			return { ok: true, idempotent_replay: true, task: decorate(db, existing, { now }) };
		}
	}
	const seqRow = db.prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM tasks").get();
	const seq = Number(seqRow.maxSeq) + 1;
	let id = input.id ? String(input.id) : newTaskId(now);
	while (db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(id)) id = newTaskId(now);
	const createdBy = input.createdBy ?? input.owner ?? input.sessionId ?? null;
	const callerSessionId = input.sessionId ?? input.session_id ?? env?.PI_SESSION_ID ?? null;
	db.prepare(
		`INSERT INTO tasks(id, board, cwd, title, spec, spec_path, model, acceptance, role, state, priority, level, due_at, expires_at, seq, max_attempts, idem_key, created_by, created_at, updated_at, locks_json, constraints_json)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
	).run(
		id,
		board,
		cwd,
		title,
		spec,
		specPath,
		model,
		acceptance,
		role,
		state,
		priority,
		level,
		dueAt,
		expiresAt,
		seq,
		maxAttemptsRaw,
		idemKey,
		createdBy,
		iso(now),
		iso(now),
		JSON.stringify(finalLocks),
		JSON.stringify(finalConstraints),
	);
	for (const d of deps) db.prepare("INSERT OR IGNORE INTO task_deps(task_id, depends_on) VALUES (?,?)").run(id, d);
	for (const m of members) {
		db.prepare(
			`INSERT INTO task_members(task_id, member_id, cwd, role, acceptance, state, max_attempts, created_at, updated_at, version)
			 VALUES (?,?,?,?,?,'todo',?,?,?,0)`,
		).run(id, m.id, m.cwd, m.role, m.acceptance, m.maxAttempts, iso(now), iso(now));
	}
	if (notify.session || notify.label) {
		db.prepare("INSERT INTO task_notify(task_id, session, label) VALUES (?,?,?)").run(id, notify.session ?? null, notify.label ?? null);
	}
	appendEvent(db, {
		now,
		board,
		taskId: id,
		event: "create",
		actor: createdBy,
		detail: {
			originCwd: input.originCwd ?? cwd,
			...(model ? { model } : {}),
			// --owner can be a display name, not the caller's session ID.
			...(notify.session && callerSessionId ? { originSessionId: callerSessionId } : {}),
			state,
			deps,
			locks: finalLocks,
			...(finalConstraints.length ? { constraints: finalConstraints } : {}),
			level,
			...(members.length ? { members: members.map((m) => ({ id: m.id, cwd: m.cwd, role: m.role })) } : {}),
			...(acceptance ? { hasAcceptance: true } : {}),
			...(dueAt ? { dueAt } : {}),
			...(expiresAt ? { expiresAt } : {}),
			...(notify.session || notify.label
				? { notify: { session: notify.session, label: notify.label } }
				: unbound ? { notify: unbound } : {}),
		},
	});
	const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
	return { ok: true, idempotent_replay: false, task: decorate(db, row, { now }) };
}

export function createTask(input, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const db = opts.db ?? openDb({ env });
	const own = !opts.db;
	try {
		return runWrite(db, env, now, () => createTaskInner(db, input, defaults({ env, now })), { draft: input.draft === true });
	} finally {
		if (own) db.close();
	}
}

