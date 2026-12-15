// cli.mjs —— `pi-orch` CLI 纯函数面（bin 只做 argv→main→exitCode）。
import fs from "node:fs";
import path from "node:path";

import * as P from "./paths.mjs";
import { ORCH_PROTOCOL_VERSION, validateGoal } from "./protocol.mjs";
import { listGoals, listTasks, readGoal, readTask, updateGoal, writeGoal } from "./ledger.mjs";
import { recoverGoal } from "./recover.mjs";
import {
	digestBuild,
	digestMark,
	parseResultInput,
	planGoal,
	statusReport,
	submitResult,
	tickGoal,
} from "./ops.mjs";

const VERSION = "0.1.0";

const HELP = `pi-orch ${VERSION} — pi-orchestrator ledger CLI

用法:
  pi-orch goal add --file <goal.json|-> [--json]
  pi-orch goal show <goalId> [--json]
  pi-orch plan --goal <goalId> --file <dag.json|-> [--json]
  pi-orch task list --goal <goalId> [--state S] [--json]
  pi-orch task show <taskId> [--lines N] [--json]
  pi-orch result submit --task <taskId> --attempt <n> (--file <result.json|-> | --summary TEXT [--status S]) [--json]
  pi-orch digest build --goal <goalId> [--json]
  pi-orch digest mark  --goal <goalId> --seq <n> [--delivered|--failed] [--json]
  pi-orch tick [--goal <goalId>] [--json]
  pi-orch recover --goal <goalId> [--json]
  pi-orch status [--goal <goalId>] [--task <taskId>] [--lines N] [--json]

退出码: 0 成功 / 2 用法错或输入非法 / 3 前置不满足 / 4 环境不可用
`;

const VALUE_FLAGS = new Set(["goal", "file", "task", "attempt", "summary", "status", "lines", "seq", "state"]);
const BOOL_FLAGS = new Set(["json", "no-dispatch", "delivered", "failed", "help", "version"]);

function parseArgv(argv) {
	const flags = {};
	const positionals = [];
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "-h") {
			flags.help = true;
			continue;
		}
		if (!arg.startsWith("--")) {
			if (arg === "-") {
				positionals.push(arg);
				continue;
			}
			positionals.push(arg);
			continue;
		}
		const eq = arg.indexOf("=");
		const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
		if (BOOL_FLAGS.has(name)) {
			if (eq >= 0) return { error: `--${name} is a boolean flag` };
			flags[name] = true;
			continue;
		}
		if (VALUE_FLAGS.has(name)) {
			if (eq >= 0) {
				flags[name] = arg.slice(eq + 1);
				continue;
			}
			const v = argv[i + 1];
			if (v === undefined || (v.startsWith("--") && v !== "-")) return { error: `--${name} requires a value` };
			flags[name] = v;
			i += 1;
			continue;
		}
		return { error: `unknown option: --${name}` };
	}
	return { flags, positionals };
}

function readInput(file, deps) {
	if (file === "-") {
		if (typeof deps.stdinText === "string") return { ok: true, text: deps.stdinText };
		try {
			return { ok: true, text: fs.readFileSync(0, "utf8") };
		} catch (error) {
			return { ok: false, message: String(error?.message ?? error) };
		}
	}
	const resolved = path.isAbsolute(file) ? file : path.resolve(deps.cwd ?? process.cwd(), file);
	try {
		return { ok: true, text: fs.readFileSync(resolved, "utf8"), path: resolved };
	} catch (error) {
		return { ok: false, message: `cannot read ${resolved}: ${String(error?.message ?? error)}` };
	}
}

function okResult(command, data, human, json) {
	if (json) {
		return { code: 0, stdout: `${JSON.stringify({ ok: true, command, protocolVersion: ORCH_PROTOCOL_VERSION, data })}\n`, stderr: "", json: data };
	}
	const text = human === undefined ? JSON.stringify(data, null, 2) : human;
	return { code: 0, stdout: text.endsWith("\n") ? text : `${text}\n`, stderr: "", json: data };
}

function failResult(command, code, reason, message, json) {
	if (json) {
		return {
			code,
			stdout: `${JSON.stringify({ ok: false, command, reason, message, exitCode: code })}\n`,
			stderr: "",
			json: { ok: false, reason, message, exitCode: code },
		};
	}
	return { code, stdout: "", stderr: `${message}\n`, json: { ok: false, reason, message, exitCode: code } };
}

function parseAttempt(raw) {
	const n = Number(String(raw ?? "").trim());
	if (!Number.isInteger(n) || n < 1) return null;
	return n;
}

export async function main(argv = [], deps = {}) {
	const env = deps.env ?? process.env;
	const getNow = () => (typeof deps.now === "function" ? deps.now() : Number.isFinite(deps.now) ? deps.now : Date.now());
	const parsed = parseArgv(argv);
	if (parsed.error) return failResult(argv.slice(0, 2).join(" "), 2, "usage", parsed.error, false);
	const { flags, positionals } = parsed;
	if (flags.help) {
		return { code: 0, stdout: HELP, stderr: "", json: undefined };
	}
	if (flags.version) return { code: 0, stdout: `pi-orch ${VERSION}\n`, stderr: "", json: undefined };
	if (positionals.length === 0) return failResult("pi-orch", 2, "usage", "missing subcommand (try --help)", flags.json === true);
	const cmd0 = positionals[0];
	const cmd1 = positionals[1];
	const json = flags.json === true;
	const command = [cmd0, cmd1].filter(Boolean).join(" ");

	// ---- goal ----
	if (cmd0 === "goal") {
		if (cmd1 === "add") {
			if (typeof flags.file !== "string") return failResult(command, 2, "usage", "goal add requires --file <goal.json|->", json);
			const input = readInput(flags.file, deps);
			if (!input.ok) return failResult(command, 2, "invalid-input", input.message, json);
			const parsedJson = parseResultInput(input.text);
			if (!parsedJson.ok) return failResult(command, 2, "invalid-json", parsedJson.message, json);
			const obj = parsedJson.value;
			const now = getNow();
			const existing = typeof obj.goalId === "string" ? readGoal(obj.goalId, { env }) : undefined;
			const main = obj.main && typeof obj.main === "object"
				? obj.main
				: { sessionId: env.PI_ORCH_MAIN_SESSION ?? null, pid: process.pid, cwd: deps.cwd ?? process.cwd() };
			if (existing) {
				if ((existing.main?.sessionId ?? null) !== (main.sessionId ?? null)) {
					return failResult(command, 3, "not-your-goal", `goal ${existing.goalId} belongs to another main session`, json);
				}
				const mergedConstraints = [...new Set([...(existing.constraints ?? []), ...(Array.isArray(obj.constraints) ? obj.constraints : [])])];
				const mergedAcceptance = [...new Set([...(existing.acceptance ?? []), ...(Array.isArray(obj.acceptance) ? obj.acceptance : [])])];
				const merged = { ...existing, constraints: mergedConstraints.slice(0, 12), acceptance: mergedAcceptance.slice(0, 8), updatedAt: new Date(now).toISOString(), revision: (existing.revision ?? 1) + 1 };
				if (!writeGoal(merged, { env })) return failResult(command, 4, "write-failed", "cannot write goal", json);
				return okResult(command, { goalId: merged.goalId, path: P.goalFile(merged.goalId, env), state: merged.state }, `goal ${merged.goalId} updated (rev ${merged.revision})`, json);
			}
			const validated = validateGoal({ ...obj, main, source: "cli" }, { now });
			if (!validated.ok) return failResult(command, 2, validated.reason, validated.message, json);
			if (!writeGoal(validated.value, { env })) return failResult(command, 4, "write-failed", "cannot write goal", json);
			return okResult(command, { goalId: validated.value.goalId, path: P.goalFile(validated.value.goalId, env), state: validated.value.state }, `goal ${validated.value.goalId}`, json);
		}
		if (cmd1 === "show") {
			const gid = positionals[2] ?? flags.goal;
			if (!gid) return failResult(command, 2, "usage", "goal show requires <goalId>", json);
			const goal = readGoal(gid, { env });
			if (!goal) return failResult(command, 3, "goal-not-found", `goal not found: ${gid}`, json);
			return okResult(command, { goal }, `${goal.goalId} ${goal.state} (${goal.objective.slice(0, 100)})`, json);
		}
		return failResult(command, 2, "usage", `unknown goal subcommand: ${cmd1 ?? ""}`, json);
	}

	// ---- plan ----
	if (cmd0 === "plan" && positionals.length === 1) {
		if (typeof flags.goal !== "string" || typeof flags.file !== "string") {
			return failResult(command, 2, "usage", "plan requires --goal <goalId> --file <dag.json|->", json);
		}
		const input = readInput(flags.file, deps);
		if (!input.ok) return failResult(command, 2, "invalid-input", input.message, json);
		const parsedJson = parseResultInput(input.text);
		if (!parsedJson.ok) return failResult(command, 2, "invalid-json", parsedJson.message, json);
		const dag = Array.isArray(parsedJson.value) ? parsedJson.value : parsedJson.value.tasks;
		if (!Array.isArray(dag)) return failResult(command, 2, "invalid-plan", "plan file must be {tasks:[...]} or an array", json);
		const now = getNow();
		const r = planGoal({ goalId: flags.goal, tasks: dag, env, now, actorSessionId: env.PI_ORCH_ACTOR ?? undefined });
		if (!r.ok) return failResult(command, r.code ?? 3, r.reason, r.message, json);
		const human = [
			`planned ${r.created.length} task(s) for ${r.goalId}: ${r.created.map((t) => t.slice(r.goalId.length + 1)).join(",")}`,
			r.waiting.length ? `waiting on deps: ${r.waiting.map((t) => t.slice(r.goalId.length + 1)).join(",")}` : "all ready",
			...(r.warnings.length ? [`warnings: ${r.warnings.join("; ")}`] : []),
		].join("\n");
		return okResult(command, r, human, json);
	}

	// ---- task ----
	if (cmd0 === "task") {
		if (cmd1 === "list") {
			if (typeof flags.goal !== "string") return failResult(command, 2, "usage", "task list requires --goal <goalId>", json);
			const goal = readGoal(flags.goal, { env });
			if (!goal) return failResult(command, 3, "goal-not-found", `goal not found: ${flags.goal}`, json);
			let tasks = listTasks(flags.goal, { env });
			if (typeof flags.state === "string") tasks = tasks.filter((t) => t.state === flags.state);
			const rows = tasks.map((t) => ({
				taskId: t.taskId,
				state: t.state,
				kind: t.kind,
				role: t.role,
				attempt: t.dispatch?.attempt ?? 0,
				...(t.queueReason ? { queueReason: t.queueReason } : {}),
			}));
			const human = rows.length
				? rows.map((r) => `${r.taskId.slice(flags.goal.length + 1)} ${r.state} ${r.kind}/${r.role} a${r.attempt}${r.queueReason ? ` queue=${r.queueReason}` : ""}`).join("\n")
				: "(no tasks)";
			return okResult(command, { goalId: flags.goal, tasks: rows }, human, json);
		}
		if (cmd1 === "show") {
			const tid = positionals[2] ?? flags.task;
			if (!tid) return failResult(command, 2, "usage", "task show requires <taskId>", json);
			const lines = flags.lines ? Math.min(40, Math.max(4, Number(flags.lines) || 20)) : 20;
			const r = statusReport({ taskId: tid, lines, env, now: getNow() });
			if (!r.ok) return failResult(command, r.code ?? 3, r.reason, r.message, json);
			return okResult(command, { task: r.task, result: r.result }, r.text, json);
		}
		return failResult(command, 2, "usage", `unknown task subcommand: ${cmd1 ?? ""}`, json);
	}

	// ---- result ----
	if (cmd0 === "result" && cmd1 === "submit") {
		if (typeof flags.task !== "string" || flags.attempt === undefined) {
			return failResult(command, 2, "usage", "result submit requires --task <taskId> --attempt <n>", json);
		}
		const attempt = parseAttempt(flags.attempt);
		if (attempt === null) return failResult(command, 2, "invalid-attempt", "--attempt must be a positive integer", json);
		let payload;
		if (typeof flags.file === "string") {
			const input = readInput(flags.file, deps);
			if (!input.ok) return failResult(command, 2, "invalid-input", input.message, json);
			const p = parseResultInput(input.text);
			if (!p.ok) return failResult(command, 2, "invalid-json", p.message, json);
			payload = p.value;
		} else if (typeof flags.summary === "string") {
			const status = flags.status ?? "done";
			if (!["done", "blocked", "failed"].includes(status)) return failResult(command, 2, "invalid-status", "--status must be done|blocked|failed", json);
			payload = { status, summary: flags.summary };
		} else {
			return failResult(command, 2, "usage", "result submit requires --file <json|-> or --summary TEXT", json);
		}
		const now = getNow();
		const r = submitResult({ taskId: flags.task, attempt, payload, env, now, actorSessionId: env.PI_ORCH_ACTOR ?? undefined });
		if (!r.ok) return failResult(command, r.code ?? 3, r.reason, r.message, json);
		const human = `result recorded: ${r.taskId} a${r.attempt} (${r.path})${r.warnings?.length ? ` warnings=${r.warnings.join(",")}` : ""}`;
		return okResult(command, { taskId: r.taskId, attempt: r.attempt, path: r.path, warnings: r.warnings }, human, json);
	}

	// ---- digest ----
	if (cmd0 === "digest") {
		if (cmd1 === "build") {
			if (typeof flags.goal !== "string") return failResult(command, 2, "usage", "digest build requires --goal <goalId>", json);
			const r = digestBuild({ goalId: flags.goal, env, now: getNow(), send: false });
			if (!r.ok) return failResult(command, r.code ?? 3, r.reason, r.message, json);
			const data = { goalId: r.goalId, seq: r.seq, path: r.path, lines: r.lines, bytes: r.bytes, text: r.text };
			return okResult(command, data, r.text, json);
		}
		if (cmd1 === "mark") {
			if (typeof flags.goal !== "string" || flags.seq === undefined) {
				return failResult(command, 2, "usage", "digest mark requires --goal <goalId> --seq <n>", json);
			}
			const seq = Number(flags.seq);
			if (!Number.isInteger(seq) || seq < 1) return failResult(command, 2, "invalid-seq", "--seq must be a positive integer", json);
			const r = digestMark({ goalId: flags.goal, seq, delivered: flags.delivered === true, failed: flags.failed === true, env, now: getNow() });
			if (!r.ok) return failResult(command, r.code ?? 3, r.reason, r.message, json);
			return okResult(command, { goalId: r.goalId, seq: r.seq, deliveredAt: r.deliveredAt, deliveryError: r.deliveryError }, `digest ${r.goalId} seq=${r.seq} marked`, json);
		}
		return failResult(command, 2, "usage", `unknown digest subcommand: ${cmd1 ?? ""}`, json);
	}

	// ---- tick ----
	if (cmd0 === "tick" && positionals.length === 1) {
		const r = await tickGoal({ goalId: flags.goal, env, now: getNow(), dispatch: false });
		if (!r.ok) return failResult(command, r.code ?? 3, r.reason, r.message, json);
		const data = { goalId: flags.goal ?? null, reaped: r.reaped, recovered: r.recovered, digests: r.digests, queued: r.queued, dispatched: [], warnings: r.warnings };
		const human = [
			`tick: reaped=${r.reaped.length} recovered=${r.recovered.length} digests=${r.digests.length} queued=${r.queued.length}${r.warnings.length ? ` warnings=${r.warnings.join(",")}` : ""}`,
			...(r.digests.map((d) => `digest seq=${d.seq} lines=${d.lines}`)),
		].join("\n");
		return okResult(command, data, human, json);
	}

	// ---- recover ----
	if (cmd0 === "recover" && positionals.length === 1) {
		if (typeof flags.goal !== "string") return failResult(command, 2, "usage", "recover requires --goal <goalId>", json);
		const r = recoverGoal(flags.goal, { env, now: getNow(), actorSessionId: env.PI_ORCH_ACTOR ?? undefined });
		if (!r.ok) return failResult(command, r.code ?? 3, r.reason, r.message, json);
		const data = { goalId: flags.goal, fixed: r.fixed, untouched: r.untouched, unverified: r.unverified };
		return okResult(command, data, `recover ${flags.goal}: fixed=${r.fixed.length} untouched=${r.untouched.length}`, json);
	}

	// ---- status ----
	if (cmd0 === "status" && positionals.length === 1) {
		const lines = flags.lines ? Math.min(40, Math.max(4, Number(flags.lines) || 20)) : 20;
		const r = statusReport({ goalId: flags.goal, taskId: flags.task, lines, env, now: getNow() });
		if (!r.ok) return failResult(command, r.code ?? 3, r.reason, r.message, json);
		return okResult(command, r.details, r.text, json);
	}

	return failResult(command, 2, "usage", `unknown command: ${positionals.join(" ")} (try --help)`, json);
}
