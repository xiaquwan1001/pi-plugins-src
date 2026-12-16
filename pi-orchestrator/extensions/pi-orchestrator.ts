/**
 * pi-orchestrator —— 薄宿主适配：只注册工具/命令/事件，业务规则全在 src/*.mjs。
 *
 * 边界：
 *   - 子进程（subagent）整包不注册：不自派、不写别的结果；worker 用 `pi-orch` CLI 提交；
 *   - 派发（subagent/spawn）只在工具 execute 的 ctx（有 executeTool）里做，钩子/命令只做文件 IO + mailbox-send；
 *   - 不写 model 字段；不直接写 mailbox inbox / 不拼 hub 请求。
 */
import fs from "node:fs";
import path from "node:path";

import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expandHome, inChildProcess, sessionIdentity } from "pi-plugin-kit";
import { Type } from "typebox";

import { ownSource, readPresence } from "../src/budget.mjs";
import { mailboxSendArgv, notifyResult as notifyResultRaw, sendViaMailbox, spawnPeerFromProvider } from "../src/dispatch.mjs";
import { appendAudit, readGoal, readOrchestrators, readResult, readTask, upsertOrchestrator, writeGoal, writeResultCas } from "../src/ledger.mjs";
import { planGoal as planGoalRaw, statusReport as statusReportRaw, submitResult as submitResultRaw, tickGoal as tickGoalRaw } from "../src/ops.mjs";
import * as P from "../src/paths.mjs";
import { clampSummary, formatGoalTag, isoNow, parseOrchTags, validateGoal, validateResult as validateResultRaw } from "../src/protocol.mjs";

// .mjs 无手写 .d.mts：TS 对可选参数对象的推断过窄，这里按「无类型模块」收口。
const planGoal: any = planGoalRaw;
const statusReport: any = statusReportRaw;
const submitResult: any = submitResultRaw;
const tickGoal: any = tickGoalRaw;
const validateResult: any = validateResultRaw;
const notifyResult: any = notifyResultRaw;
import { reconstructKickoff } from "../src/recover.mjs";

type Role = "main" | "orchestrator" | "worker";

let role: Role = "main";

function toolResult(text: string, details: Record<string, unknown>, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		details,
		...(isError ? { isError: true } : {}),
	};
}

function realCwd(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

function currentIdentity(ctx: any) {
	return sessionIdentity(ctx);
}

function orchestratorEntry(ctx: any) {
	const id = currentIdentity(ctx);
	const byCwd = readOrchestrators({ env: process.env }) as Record<string, any>;
	for (const [cwd, entry] of Object.entries(byCwd)) {
		if (entry?.sessionId && entry.sessionId === id.sessionId) return { cwd, entry };
	}
	return undefined;
}

function isOrchestrator(ctx: any): boolean {
	if (role === "orchestrator") return true;
	return Boolean(orchestratorEntry(ctx));
}

function textOfMessage(message: any): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((b: any) => b && b.type === "text" && typeof b.text === "string")
			.map((b: any) => b.text)
			.join("\n");
	}
	return "";
}

function parseCommandArgs(args: string): { tokens: string[]; flags: Record<string, string | true> } {
	const tokens: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(args))) tokens.push(m[1] ?? m[2] ?? m[3] ?? "");
	const flags: Record<string, string | true> = {};
	const out: string[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i]!;
		if (tok === "--lines" && tokens[i + 1]) {
			flags.lines = tokens[i + 1]!;
			i += 1;
		} else if (tok.startsWith("--")) {
			flags[tok.slice(2)] = true;
		} else {
			out.push(tok);
		}
	}
	return { tokens: out, flags };
}

function orchestratorSessionForGoal(goalId: string): string | null {
	const goal = readGoal(goalId, { env: process.env });
	const byCwd = readOrchestrators({ env: process.env }) as Record<string, any>;
	if (goal?.main?.cwd && byCwd[goal.main.cwd]?.sessionId) return byCwd[goal.main.cwd].sessionId;
	for (const entry of Object.values(byCwd)) {
		if (Array.isArray((entry as any)?.goalIds) && (entry as any).goalIds.includes(goalId) && (entry as any).sessionId) {
			return (entry as any).sessionId;
		}
	}
	return null;
}

async function ensureOrchestrator(goal: any, identity: any) {
	const env = process.env;
	const cwd = realCwd(goal.main.cwd);
	const byCwd = readOrchestrators({ env }) as Record<string, any>;
	const entry = byCwd[cwd] ?? byCwd[goal.main.cwd];
	const presence = readPresence({ env, now: Date.now() }) as any[];
	const alive = Boolean(entry?.sessionId && presence.some((e) => e.sessionId === entry.sessionId && e.fresh));
	const ledgerPath = P.goalFile(goal.goalId, env);
	if (alive) {
		const sent = sendViaMailbox(
			mailboxSendArgv({
				sessionId: entry.sessionId,
				id: `goal:${goal.goalId}:${goal.revision ?? 1}`,
				text: formatGoalTag({ goalId: goal.goalId, ledgerPath, objective: goal.objective }),
			}),
			{ env },
		);
		return { ok: sent.ok === true, reused: true, spawned: false, sessionGal: undefined, sessionId: entry.sessionId, pid: entry.pid, reason: sent.reason, message: sent.message };
	}
	const kickoff = [
		reconstructKickoff(goal.goalId, { env }),
		"",
		"你是编排 peer：先用 orch_status / pi-orch recover 看现场，再用 orch_plan 接收或制定任务，用 orch_tick 调度（预算与 digest 由它负责）。",
		"不要派同 cwd 的 peer（同仓任务一律 subagent）。",
	].join("\n");
	const spawned = await spawnPeerFromProvider(
		{
			cwd: goal.main.cwd,
			kickoff,
			goal: goal.goalId,
			source: ownSource({ sessionId: identity.sessionId, env }),
			parentSessionId: identity.sessionId ?? undefined,
			from: env.PI_HUB === "1" ? identity.sessionId ?? undefined : undefined,
			parentPid: identity.pid ?? process.pid,
		},
		{ env },
	);
	if (!spawned?.ok) {
		appendAudit({ event: "delegate.spawn_failed", goalId: goal.goalId, reason: spawned?.reason, message: spawned?.message }, { env, now: Date.now() });
		return { ok: false, reused: false, spawned: false, reason: spawned?.reason ?? "spawn_rejected", message: spawned?.message };
	}
	const goalIds = Array.isArray(entry?.goalIds) ? [...new Set([...entry.goalIds, goal.goalId])] : [goal.goalId];
	upsertOrchestrator(cwd, {
		sessionId: spawned.sessionId,
		pid: spawned.pid,
		goalIds,
		lastSeenAt: isoNow(),
		spawnedAt: isoNow(),
	}, { env });
	return { ok: true, reused: false, spawned: true, sessionId: spawned.sessionId, pid: spawned.pid };
}

export default function (pi: ExtensionAPI) {
	// 子进程（subagent）：整包退化为零注册（worker 走 `pi-orch` CLI）。
	if (inChildProcess()) return;

	pi.registerTool({
		name: "delegate_goal",
		label: "Delegate Goal",
		description:
			"Hand a whole goal to an orchestrator peer: writes a goal packet (<=2000 chars) to the ledger and makes sure an orchestrator peer exists in this cwd (spawn if absent, mailbox-send if present). Returns only the goalId, orchestrator sessionId and ledger path — never worker output.",
		promptSnippet: "Hand a multi-task goal to an orchestrator peer and keep only a 3-line pointer.",
		promptGuidelines: [
			"Use delegate_goal instead of doing multi-step planning inline: the orchestrator plans, dispatches (subagent for same-repo, peer for cross-repo) and reports back in <=12-line digests.",
			"objective must be the whole task in <=2000 chars (background, absolute paths, acceptance). Never paste conversation history or worker output.",
			"Pass goalId to append constraints/acceptance to an existing goal instead of creating a second goal.",
		],
		parameters: Type.Object({
			objective: Type.String({ description: "Whole goal in <=2000 chars" }),
			cwd: Type.Optional(Type.String({ description: "Target project root (absolute or ~/...); defaults to this session cwd" })),
			constraints: Type.Optional(Type.Array(Type.String())),
			acceptance: Type.Optional(Type.Array(Type.String())),
			budget: Type.Optional(
				Type.Object({
					maxMinutes: Type.Optional(Type.Number()),
					maxTasks: Type.Optional(Type.Number()),
					maxParallel: Type.Optional(Type.Number()),
					maxDigestLines: Type.Optional(Type.Number()),
				}),
			),
			goalId: Type.Optional(Type.String({ description: "Append constraints/acceptance to an existing goal" })),
		}),
		async execute(_id, params: any, _signal, _onUpdate, ctx) {
			const env = process.env;
			const identity = currentIdentity(ctx);
			const now = Date.now();
			const cwdRaw = typeof params.cwd === "string" && params.cwd.trim() ? expandHome(params.cwd.trim()) : identity.cwd ?? ctx.cwd;
			const mainCwd = path.resolve(String(cwdRaw));
			const main = { sessionId: identity.sessionId, pid: identity.pid ?? process.pid, cwd: mainCwd };
			let goal: any;
			if (typeof params.goalId === "string" && params.goalId) {
				const existing: any = readGoal(params.goalId, { env });
				if (!existing) {
					return toolResult(`delegate_goal rejected (goal-not-found): ${params.goalId}`, { ok: false, reason: "goal-not-found", goalId: params.goalId }, true);
				}
				if ((existing.main?.sessionId ?? null) !== (main.sessionId ?? null)) {
					return toolResult(`delegate_goal rejected (not-your-goal): ${params.goalId}`, { ok: false, reason: "not-your-goal", goalId: params.goalId }, true);
				}
				if (typeof params.objective === "string" && params.objective.trim() && params.objective.trim() !== existing.objective) {
					return toolResult("delegate_goal rejected (invalid-input): objective cannot change for an existing goal", { ok: false, reason: "invalid_input", goalId: existing.goalId }, true);
				}
				const constraints = [...new Set([...(existing.constraints ?? []), ...(Array.isArray(params.constraints) ? params.constraints : [])])];
				const acceptance = [...new Set([...(existing.acceptance ?? []), ...(Array.isArray(params.acceptance) ? params.acceptance : [])])];
				const candidate = {
					...existing,
					constraints,
					acceptance,
					updatedAt: isoNow(now),
					revision: (existing.revision ?? 1) + 1,
					...(params.budget ? { budget: { ...existing.budget, ...params.budget } } : {}),
				};
				const revalidated = validateGoal(candidate, { now });
				if (!revalidated.ok) {
					return toolResult(`delegate_goal rejected (${revalidated.reason}): ${revalidated.message}`, { ok: false, reason: revalidated.reason, goalId: existing.goalId }, true);
				}
				goal = revalidated.value;
				if (!writeGoal(goal, { env })) {
					return toolResult("delegate_goal rejected (ledger-write-failed)", { ok: false, reason: "ledger_write_failed", goalId: goal.goalId }, true);
				}
			} else {
				const validated = validateGoal(
					{
						objective: params.objective,
						constraints: params.constraints,
						acceptance: params.acceptance,
						budget: params.budget,
						main,
						source: "delegate_goal",
					},
					{ now },
				);
				if (!validated.ok) {
					return toolResult(`delegate_goal rejected (${validated.reason}): ${validated.message}`, { ok: false, reason: validated.reason, goalId: "" }, true);
				}
				goal = validated.value;
				if (!writeGoal(goal, { env })) {
					return toolResult("delegate_goal rejected (ledger-write-failed)", { ok: false, reason: "ledger_write_failed", goalId: goal.goalId }, true);
				}
			}
			const orch = await ensureOrchestrator(goal, identity);
			const ledgerPath = P.goalFile(goal.goalId, env);
			if (!orch.ok) {
				const details = { ok: false, reason: "spawn_rejected", message: orch.message, goalId: goal.goalId, ledgerPath, orchestrator: { spawned: false, reused: false }, queued: true, retryable: true };
				return toolResult(`delegate_goal queued (${orch.reason ?? "spawn_rejected"}): goal=${goal.goalId} ledger=${ledgerPath}`, details, true);
			}
			const text = [
				`delegated goal ${goal.goalId} (${goal.state}, ${goal.budget?.maxTasks ?? 16} tasks max)`,
				`orchestrator: session ${orch.sessionId ?? "?"} pid ${orch.pid ?? "?"} (${orch.spawned ? "spawned" : "reused"})`,
				`ledger: ${ledgerPath}`,
				"next: wait for the digest; use `pi-orch task show <taskId>` for detail",
			].join("\n");
			return toolResult(text, {
				ok: true,
				goalId: goal.goalId,
				ledgerPath,
				orchestrator: { sessionId: orch.sessionId, pid: orch.pid, spawned: orch.spawned, reused: orch.reused },
			});
		},
	});

	pi.registerTool({
		name: "orch_plan",
		label: "Orchestrator Plan",
		description:
			"Validate a task DAG for a goal and write one task record per task (state=proposed) plus each task's brief under <ledger>/briefs/<taskId>.md. Pure planning: dispatches nothing.",
		promptSnippet: "Write the goal's task DAG (<=maxTasks, depth<=2) into the ledger.",
		promptGuidelines: [
			"Plan once per goal; keep task ids tNN (t01..t99) or tNN-rN for a resumed blocked task, and deps pointing at earlier/equal ids only.",
			"kind=subagent for anything inside the main repo; kind=peer only for another repo or when the target project needs its own resumable agent (then put justification).",
			"Each brief is self-contained: background, absolute paths, what to do, how it is verified, and the exact `pi-orch result submit` command (with taskId/attempt) it must run.",
		],
		parameters: Type.Object({
			goalId: Type.String(),
			tasks: Type.Optional(Type.Array(Type.Object({
				id: Type.String(),
				title: Type.String(),
				kind: Type.Union([Type.Literal("subagent"), Type.Literal("peer")]),
				role: Type.Union([Type.Literal("researcher"), Type.Literal("worker"), Type.Literal("reviewer")]),
				cwd: Type.Optional(Type.String()),
				deps: Type.Optional(Type.Array(Type.String())),
				priority: Type.Optional(Type.Number()),
				brief: Type.String(),
				acceptance: Type.Optional(Type.Array(Type.String())),
				writeScope: Type.Optional(Type.Array(Type.String())),
				deadlineMs: Type.Optional(Type.Number()),
				maxAttempts: Type.Optional(Type.Number()),
				justification: Type.Optional(Type.String()),
				resumedFrom: Type.Optional(Type.String()),
			}))),
			file: Type.Optional(Type.String({ description: "JSON file {tasks:[...]} (mutually exclusive with tasks)" })),
			replace: Type.Optional(Type.Boolean()),
		}),
		async execute(_id, params: any, _signal, _onUpdate, ctx) {
			if (!isOrchestrator(ctx)) {
				return toolResult("orch_plan rejected (not-orchestrator): only the orchestrator peer may plan", { ok: false, reason: "not-orchestrator" }, true);
			}
			const env = process.env;
			const now = Date.now();
			let tasks = params.tasks;
			if (params.file) {
				if (tasks) return toolResult("orch_plan rejected (invalid-input): give tasks or file, not both", { ok: false, reason: "invalid_input" }, true);
				const file = path.isAbsolute(params.file) ? params.file : path.resolve(ctx.cwd, params.file);
				try {
					const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
					tasks = Array.isArray(parsed) ? parsed : parsed.tasks;
				} catch (error) {
					return toolResult(`orch_plan rejected (invalid-json): ${String((error as any)?.message ?? error)}`, { ok: false, reason: "invalid_input" }, true);
				}
			}
			if (!Array.isArray(tasks)) return toolResult("orch_plan rejected (invalid-plan): tasks must be a non-empty array", { ok: false, reason: "invalid_plan" }, true);
			const identity = currentIdentity(ctx);
			const r: any = planGoal({ goalId: params.goalId, tasks, replace: params.replace === true, env, now, actorSessionId: identity.sessionId ?? undefined });
			if (!r.ok) return toolResult(`orch_plan rejected (${r.reason}): ${r.message}`, { ok: false, ...r }, true);
			const short = (t: string) => t.slice(r.goalId.length + 1);
			const lines = [
				`planned ${r.created.length} task(s) for ${r.goalId}: ${r.created.map(short).join(",")}`,
				r.waiting.length ? `waiting on deps: ${r.waiting.map(short).join(",")}` : "all ready",
				...(r.warnings?.length ? [`warnings: ${r.warnings.join("; ")}`] : []),
				`ledger: ${P.goalFile(r.goalId, env)}`,
			];
			return toolResult(lines.slice(0, 6).join("\n"), { ok: true, goalId: r.goalId, created: r.created, ready: r.ready, waiting: r.waiting, warnings: r.warnings, maxDepthUsed: r.maxDepthUsed });
		},
	});

	pi.registerTool({
		name: "orch_tick",
		label: "Orchestrator Tick",
		description:
			"One idempotent scheduling pass for this orchestrator: reaper (lease expiry / deadline), recover (pick up new result.json files), budget slots, then dispatch ready tasks (subagent in ONE batch call; peer one by one through spawn provider / CLI), and emit a digest when due. Also writes the terminal state of the goal when every task is terminal.",
		promptSnippet: "Run one scheduling pass: reap, recover, dispatch ready tasks in budget, maybe emit a digest.",
		promptGuidelines: [
			"Call orch_tick when a result notice arrives, at most every 5 minutes via auto_timer, and once at goal start.",
			"Never dispatch by hand: orch_tick owns the budget gates (hub live slots, per-cwd peers, hourly spawn quota, subagent concurrency<=3).",
			"If it returns dispatched=0 with queued reasons, do not retry immediately: wait for the next wake-up.",
		],
		parameters: Type.Object({
			goalId: Type.Optional(Type.String()),
			dispatch: Type.Optional(Type.Boolean({ description: "true (default) dispatch ready tasks inside this tool" })),
			limit: Type.Optional(Type.Number()),
		}),
		async execute(_id, params: any, signal, _onUpdate, ctx) {
			if (!isOrchestrator(ctx)) {
				return toolResult("orch_tick rejected (not-orchestrator): only the orchestrator peer may tick", { ok: false, reason: "not-orchestrator" }, true);
			}
			const env = process.env;
			const identity = currentIdentity(ctx);
			const dispatch = params.dispatch !== false;
			const executeTool = typeof (ctx as ExtensionToolContext).executeTool === "function" ? (ctx as ExtensionToolContext).executeTool.bind(ctx) : undefined;
			const r: any = await tickGoal({
				goalId: params.goalId,
				env,
				now: Date.now(),
				actorSessionId: identity.sessionId ?? undefined,
				dispatch,
				executeTool,
				signal,
				limit: params.limit,
			});
			if (!r.ok) return toolResult(`orch_tick rejected (${r.reason}): ${r.message}`, { ok: false, ...r }, true);
			const lines = [
				`tick ${params.goalId ?? r.goalIds.join(",")}: reaped=${r.reaped.length} recovered=${r.recovered.length} dispatched=${r.dispatched.length} queued=${r.queued.length}`,
				...r.dispatched.slice(0, 6).map((d: any) => `${String(d.taskId).split("-t").pop()} ${d.kind} -> delivered${d.runId ? ` run ${d.runId}` : d.sessionId ? ` session ${d.sessionId}` : ""} (attempt ${d.attempt})`),
				...r.queued.slice(0, 4).map((q: any) => `${String(q.taskId).split("-t").pop()} -> queued ${q.queueReason}`),
				...(r.digests?.length ? r.digests.map((d: any) => `digest: seq=${d.seq} ${d.lines} lines${d.delivered ? ", delivered" : ""}`) : []),
				...(r.warnings?.length ? [`warnings: ${r.warnings.join("; ")}`] : []),
			];
			return toolResult(lines.slice(0, 20).join("\n"), { ok: true, goalIds: r.goalIds, reaped: r.reaped, recovered: r.recovered, dispatched: r.dispatched, queued: r.queued, digests: r.digests, warnings: r.warnings });
		},
	});

	pi.registerTool({
		name: "orch_submit_result",
		label: "Submit Orchestrator Result",
		description:
			"Write this task attempt's result envelope to the ledger (attempt CAS: the first writer wins and a stale attempt is rejected). Use it when a task brief asks you to; summary <=600 chars / <=6 lines.",
		promptSnippet: "Record this task attempt's result (status/summary/evidence) in the orchestrator ledger.",
		promptGuidelines: [
			"Call it once, before you finish, with the taskId and attempt from the 【pi:orch:task】 line in your task message.",
			"summary is what the orchestrator and the main session will read: <=6 lines, <=600 chars, facts only.",
			"If you cannot finish, submit status=blocked with a one-line needs in summary instead of failing silently.",
		],
		parameters: Type.Object({
			taskId: Type.String(),
			attempt: Type.Number(),
			status: Type.Union([Type.Literal("done"), Type.Literal("blocked"), Type.Literal("failed")]),
			summary: Type.String(),
			evidence: Type.Optional(Type.Array(Type.String())),
			artifacts: Type.Optional(Type.Array(Type.String())),
			checks: Type.Optional(Type.Object({ gate: Type.Union([Type.Literal("pass"), Type.Literal("fail"), Type.Literal("skip")]), cmd: Type.Optional(Type.String()) })),
			sideEffects: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("idempotent"), Type.Literal("applied")])),
			needsResumeSchema: Type.Optional(Type.Any()),
		}),
		async execute(_id, params: any, _signal, _onUpdate, ctx) {
			const env = process.env;
			const identity = currentIdentity(ctx);
			const payload = {
				status: params.status,
				summary: params.summary,
				...(params.evidence ? { evidence: params.evidence } : {}),
				...(params.artifacts ? { artifacts: params.artifacts } : {}),
				...(params.checks ? { checks: params.checks } : {}),
				...(params.sideEffects ? { sideEffects: params.sideEffects } : {}),
				...(params.needsResumeSchema !== undefined ? { needsResumeSchema: params.needsResumeSchema } : {}),
			};
			const r: any = submitResult({ taskId: params.taskId, attempt: params.attempt, payload, env, now: Date.now(), allowAutoCaptured: false, actorSessionId: identity.sessionId ?? undefined });
			if (!r.ok) return toolResult(`result rejected (${r.reason}): ${r.message}`, { ok: false, ...r }, true);
			return toolResult(
				`result recorded: ${r.taskId} a${r.attempt} (${r.path})${r.warnings?.length ? ` warnings=${r.warnings.join(",")}` : ""}${r.notified ? "" : " [notify best-effort failed]"}`,
				{ ok: true, taskId: r.taskId, attempt: r.attempt, path: r.path, warnings: r.warnings, notified: r.notified },
			);
		},
	});

	pi.registerTool({
		name: "orch_status",
		label: "Orchestrator Status",
		description:
			"Read-only view of goals/tasks from the ledger: <=20 lines by default, no worker output, no thinking, no tool results. Use `pi-orch task show <taskId>` (CLI) for more lines.",
		promptSnippet: "Show the ledger state of goals/tasks (<=20 lines, read-only).",
		parameters: Type.Object({
			goalId: Type.Optional(Type.String()),
			taskId: Type.Optional(Type.String()),
			lines: Type.Optional(Type.Number()),
		}),
		async execute(_id, params: any) {
			const lines = Number.isInteger(params.lines) ? Math.min(40, Math.max(4, params.lines)) : 20;
			const r: any = statusReport({ goalId: params.goalId, taskId: params.taskId, lines, env: process.env, now: Date.now() });
			if (!r.ok) return toolResult(`orch_status rejected (${r.reason}): ${r.message}`, { ok: false, ...r }, true);
			return toolResult(r.text, r.details);
		},
	});

	pi.registerCommand("orch", {
		description: "Orchestrator ledger commands: /orch status [goalId] | task <taskId> | tick [goalId] | recover <goalId> | plan <goalId> <file>",
		handler: async (args: string, ctx) => {
			const env = process.env;
			const { tokens, flags } = parseCommandArgs(args ?? "");
			const [sub, arg1, arg2] = tokens;
			const now = Date.now();
			const lines = flags.lines ? Math.min(40, Math.max(4, Number(flags.lines) || 20)) : 20;
			try {
				if (sub === "status" || !sub) {
					const r: any = statusReport({ goalId: arg1, lines, env, now });
					ctx.ui.notify(r.ok ? r.text : `orch: ${r.message}`, r.ok ? "info" : "error");
					return;
				}
				if (sub === "task") {
					if (!arg1) return ctx.ui.notify("orch: /orch task <taskId>", "error");
					const r: any = statusReport({ taskId: arg1, lines, env, now });
					ctx.ui.notify(r.ok ? r.text : `orch: ${r.message}`, r.ok ? "info" : "error");
					return;
				}
				if (sub === "recover") {
					if (!arg1) return ctx.ui.notify("orch: /orch recover <goalId>", "error");
					const r: any = (await import("../src/recover.mjs")).recoverGoal(arg1, { env, now });
					ctx.ui.notify(r.ok ? `recover ${arg1}: fixed=${r.fixed.length} untouched=${r.untouched.length}` : `orch: ${r.message}`, r.ok ? "info" : "error");
					return;
				}
				if (sub === "plan") {
					if (!arg1 || !arg2) return ctx.ui.notify("orch: /orch plan <goalId> <file>", "error");
					const file = path.isAbsolute(arg2) ? arg2 : path.resolve(ctx.cwd, arg2);
					const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
					const tasks = Array.isArray(parsed) ? parsed : parsed.tasks;
					const r: any = planGoal({ goalId: arg1, tasks, env, now });
					ctx.ui.notify(r.ok ? `planned ${r.created.length} task(s) for ${arg1}` : `orch: ${r.message}`, r.ok ? "info" : "error");
					return;
				}
				if (sub === "tick") {
					const r: any = await tickGoal({ goalId: arg1, env, now, dispatch: false });
					if (!r.ok) return ctx.ui.notify(`orch: ${r.message}`, "error");
					ctx.ui.notify(
						`tick: reaped=${r.reaped.length} recovered=${r.recovered.length} queued=${r.queued.length}${r.warnings?.length ? ` (${r.warnings.join(",")})` : ""}`,
						"info",
					);
					return;
				}
				ctx.ui.notify(`orch: unknown subcommand ${sub}`, "error");
			} catch (error) {
				ctx.ui.notify(`orch: ${String((error as any)?.message ?? error)}`, "error");
			}
		},
	});

	pi.on("session_start", (_event, ctx) => {
		role = "main";
		const entry = orchestratorEntry(ctx);
		if (entry) {
			role = "orchestrator";
			upsertOrchestrator(entry.cwd, { lastSeenAt: isoNow() }, { env: process.env });
		}
	});

	pi.on("session_shutdown", () => {
		role = "main";
	});

	// worker 侧兜底捕获（peer 会话）：只在 agent_end 做文件 IO + mailbox-send；绝不派发。
	pi.on("agent_end", (event: any) => {
		const messages = Array.isArray(event?.messages) ? event.messages : [];
		let tag: any;
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const m = messages[i];
			if (m?.role !== "user" && m?.role !== "custom") continue;
			const parsed = parseOrchTags(textOfMessage(m)) as any;
			if (parsed?.kind === "task") {
				tag = parsed;
				break;
			}
		}
		if (!tag?.taskId) return;
		const env = process.env;
		const now = Date.now();
		const task: any = readTask(tag.taskId, { env });
		if (!task) return;
		if (task.dispatch?.attempt !== tag.attempt) return;
		const existing = readResult(tag.taskId, { env }) as any;
		if (existing && Number(existing.attempt) >= Number(tag.attempt)) return;
		let summary = "";
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const m = messages[i];
			if (m?.role !== "assistant") continue;
			const t = textOfMessage(m).trim();
			if (t) {
				summary = t;
				break;
			}
		}
		if (!summary) summary = "(no assistant text)";
		const payload = {
			protocolVersion: 1,
			taskId: tag.taskId,
			attempt: tag.attempt,
			status: "done",
			summary: clampSummary(summary, { maxChars: task.budget?.maxSummaryChars ?? 600 }),
			evidence: ["source: agent_end auto-capture"],
			artifacts: [],
			checks: { gate: "skip" },
			verification: "auto-captured",
			sideEffects: "none",
			needsResumeSchema: null,
		};
		const validated: any = validateResult(payload, { task, now, allowAutoCaptured: true });
		if (!validated.ok) return;
		const written = writeResultCas(tag.taskId, validated.value, { env, now });
		if (!written.ok) return;
		appendAudit({ event: "auto_capture", goalId: task.goalId, taskId: tag.taskId, attempt: tag.attempt }, { env, now });
		const orchSid = orchestratorSessionForGoal(task.goalId);
		try {
			notifyResult({ task, result: validated.value, orchSessionId: orchSid, env });
		} catch {
			/* best effort */
		}
	});
}
