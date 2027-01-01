/**
 * pi-taskboard —— 薄宿主适配：只注册一个 `taskboard` 工具 + `/board` 命令，业务全在 src/*.mjs。
 * 没有角色闸门：任何会话（主会话/peer/subagent）都能立项、领取、更新进度、完成或释放任务。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { canonPath, inChildProcess, procStart, sessionIdentity, tokenizeCommandArgs } from "pi-plugin-kit";
import { Type } from "typebox";

import * as coreRaw from "../src/core.mjs";
import * as cliRaw from "../src/cli.mjs";
import { invalidRoundArgs } from "../src/core/rounds.mjs";
import { isBoardQuery } from "../src/core/actions.mjs";
import { hasMemberInput, retiredMembers } from "../src/errors.mjs";
import { workspaceInbox, formatInbox } from "../src/core/inbox.mjs";
import { workerHandoff } from "../src/core/worker-handoff.mjs";

// .mjs 无手写 .d.mts：TS 对 .mjs 的推断按 any 收口，不复制协议类型。
const core: any = coreRaw;
const cli: any = cliRaw;

function toolResult(text: string, details: Record<string, unknown>, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		details,
		...(isError ? { isError: true } : {}),
	};
}

function identityOf(ctx: any) {
	const id: any = sessionIdentity(ctx);
	const pid = Number.isInteger(id?.pid) ? id.pid : process.pid;
	return {
		pid,
		procStart: procStart(pid),
		sessionId: id?.sessionId ?? process.env.PI_SESSION_ID ?? null,
		sessionFile: id?.sessionFile ?? process.env.PI_SESSION_FILE ?? null,
		owner: id?.sessionId ?? process.env.PI_SESSION_ID ?? `pid:${pid}`,
		cwd: id?.cwd ?? ctx?.cwd ?? process.cwd(),
	};
}

function parseCommandArgs(args: string): string[] {
	return tokenizeCommandArgs(args);
}

export default function (pi: ExtensionAPI) {
	// 子代理进程：不注册工具/命令（子代理要用就调 CLI，避免工具面膨胀）。
	if (inChildProcess()) return;
	if (process.env.PI_TASKBOARD_WORKER === "1") {
		pi.events?.on?.("pi-taskboard:worker-handoff:v1", data => {
			if (data && typeof data === "object") Object.assign(data, { transfer: workerHandoff(data) });
		});
	}

	pi.registerTool({
		name: "taskboard",
		label: "Taskboard",
		description:
			"Task queue. advance: close a round with intent, summary, evidence, next; requeue within budget, else follow-up. continue: authorize more. " +
			"Actions: create/list/inbox/ack/show/report/update/dispatch/claim/heartbeat/progress/note/advance/continue/done/fail/block/release/promote/unblock/retry/cancel/resume/dep/resource/probe/check/config/rotate/index/brief/reap. " +
			"Help: `taskboard --help` / `/board`.",
		// 延迟暴露：不常驻申明完整 schema；tool_search/codemode 可按需发现与调用（完整动词/参数契约保留在 parameters 里）。
		exposure: "deferred",
		namespace: {
			name: "taskboard",
			description: "机械任务领取栏：advance 分轮推进，inbox 查原工作区任务与 peer 回报，ack 确认；见 taskboard --help / /board",
		},
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("create"),
				Type.Literal("list"),
				Type.Literal("inbox"),
				Type.Literal("ack"),
				Type.Literal("show"),
				Type.Literal("dispatch"),
				Type.Literal("claim"),
				Type.Literal("heartbeat"),
				Type.Literal("progress"),
				Type.Literal("note"),
				Type.Literal("advance"),
				Type.Literal("continue"),
				Type.Literal("done"),
				Type.Literal("fail"),
				Type.Literal("block"),
				Type.Literal("release"),
				Type.Literal("promote"),
				Type.Literal("unblock"),
				Type.Literal("retry"),
				Type.Literal("cancel"),
				Type.Literal("dep"),
				Type.Literal("resource"),
				Type.Literal("probe"),
				Type.Literal("check"),
				Type.Literal("config"),
				Type.Literal("brief"),
				Type.Literal("reap"),
				Type.Literal("update"),
				Type.Literal("rotate"),
				Type.Literal("index"),
				Type.Literal("report"),
				Type.Literal("resume"),
			]),
			id: Type.Optional(Type.String({ description: "Task id; ack: exact receipt from inbox" })),
			title: Type.Optional(Type.String({ description: "create: task title (≤160 chars)" })),
			cwd: Type.Optional(Type.String({ description: "Pi workspace root (default: current). Prefer scopeDir for a subdirectory." })),
			scopeDir: Type.Optional(Type.String({ description: "create: subdirectory to work in (brief instruction only); keeps worker and board at cwd" })),
			board: Type.Optional(Type.String({ description: "Board key; default derived from cwd" })),
			spec: Type.Optional(Type.String({ description: "create: task brief/spec text (≤12KiB)" })),
			specFile: Type.Optional(Type.String({ description: "create: read spec from file" })),
			acceptance: Type.Optional(
				Type.String({
					description: "create/update: acceptance criteria (executable command/expected result or verifiable pointer, ≤4KiB); required before done --gate pass",
				}),
			),
			model: Type.Optional(Type.String({ description: "create/update/dispatch: exact provider/model for headless/peer; dispatch skips conflicts; update: none clears." })),
			role: Type.Optional(Type.String({ description: "worker | researcher | reviewer" })),
			deps: Type.Optional(Type.Array(Type.String(), { description: "create: task ids this task waits for" })),
			locks: Type.Optional(Type.Array(Type.String(), { description: "create: resource locks key[:amount]" })),
			constraints: Type.Optional(Type.Array(Type.String(), { description: "create/update: pre-dispatch resource constraints (cpu:8, mem:12G, device[:serial], lockfile:PATH, or registered probe[:arg]); unmet => skipped/not claimed" })),
			dispatchable: Type.Optional(Type.Boolean({ description: "list: run probes and filter dispatchable tasks" })),
			probeAction: Type.Optional(Type.String({ description: "probe: set | list | rm" })),
			probeName: Type.Optional(Type.String({ description: "probe: name" })),
			probeCmd: Type.Optional(Type.String({ description: "probe set: shell command (exit 0=ok, 3/75=busy, else fail-closed; JSON {ok,reason} supported)" })),
			probeTimeout: Type.Optional(Type.String({ description: "probe set: timeout like 3s / 3000ms" })),
			priority: Type.Optional(Type.Number()),
			level: Type.Optional(Type.String({ description: "Task level: p0 | p1 | p2 | p3 (default p2)" })),
			dueAt: Type.Optional(Type.String({ description: "create/update: due time ISO 8601 or YYYY-MM-DD (or 'none' to clear)" })),
			expiresAt: Type.Optional(
				Type.String({ description: "create/update: stale after ISO date; none clears" }),
			),
			archived: Type.Optional(Type.Boolean({ description: "list: include rotated/archived tasks" })),
			due: Type.Optional(Type.Boolean({ description: "list: only overdue (due_at <= now) non-terminal tasks" })),
			stale: Type.Optional(Type.Boolean({ description: "list: only stale (expires_at <= now) non-terminal tasks" })),
			file: Type.Optional(Type.String({ description: "index: pointer markdown file (default: board config / env / state POINTER.md)" })),
			recent: Type.Optional(Type.Number({ description: "inbox: 1..500 rows (default 20); index: recent done tasks (default 10)" })),
			mode: Type.Optional(Type.String({ description: "index: write (default) | check | dry-run" })),
			keep: Type.Optional(Type.Number({ description: "rotate: keep newest N terminal tasks per board" })),
			olderThan: Type.Optional(Type.Number({ description: "rotate: only rotate terminal tasks finished more than DAYS ago" })),
			pointerFile: Type.Optional(Type.String({ description: "config: markdown pointer file to auto-refresh (or 'none'; not in project .pi/)" })),
			draft: Type.Optional(Type.Boolean({ description: "create: save as new without auto-dispatch" })),
			key: Type.Optional(Type.String({ description: "create: idempotency key" })),
			maxAttempts: Type.Optional(Type.Number()),
			rounds: Type.Optional(Type.Integer({ description: "create/continue: grant 1..20 rounds (default 1)" })),
			intent: Type.Optional(Type.String({ description: "advance/list: continue | test | deepen" })),
			next: Type.Optional(Type.String({ description: "advance: next work + pending tests" })),
			expectedVersion: Type.Optional(Type.Integer({ description: "progress/note/advance/continue/done/fail/block/release: task.version" })),
			checkpoints: Type.Optional(Type.String({ description: "progress/advance: JSON array" })),
			notifySession: Type.Optional(
				Type.String({ description: "create/done/fail/block/cancel: mailbox sessionId to notify on terminal/blocked (mailbox-send --session-id)" }),
			),
			notifyLabel: Type.Optional(
				Type.String({ description: "create/done/fail/block/cancel: mailbox label to notify on terminal/blocked (mailbox-send --to)" }),
			),
			ttl: Type.Optional(Type.String({ description: "claim/heartbeat: lease ttl like 30m / 2h / 90s" })),
			token: Type.Optional(Type.String({ description: "Lease token returned by claim" })),
			force: Type.Optional(Type.Boolean({ description: "claim: takeover or skip stale/capacity/constraints; done/fail/release/retry: override; never advance/continue" })),
			gate: Type.Optional(Type.String({ description: "done: pass | fail | unverified (default unverified; pass requires acceptance + evidence + summary)" })),
			summary: Type.Optional(Type.String()),
			evidence: Type.Optional(Type.Array(Type.String())),
			artifacts: Type.Optional(Type.Array(Type.String())),
			error: Type.Optional(Type.String()),
			needs: Type.Optional(Type.String()),
			percent: Type.Optional(Type.Number()),
			note: Type.Optional(Type.String()),
			state: Type.Optional(Type.String()),
			ready: Type.Optional(Type.Boolean()),
			all: Type.Optional(Type.Boolean({ description: "inbox: include reviewed and historical rows" })),
			offset: Type.Optional(Type.Number({ description: "inbox: skip N rows" })),
			depAction: Type.Optional(Type.String({ description: "dep: add | rm" })),
			depId: Type.Optional(Type.String({ description: "dep: other task id" })),
			resource: Type.Optional(Type.String()),
			capacity: Type.Optional(Type.Number()),
			resourceAction: Type.Optional(Type.String({ description: "resource: set | list" })),
			maxParallel: Type.Optional(Type.Number()),
			enabled: Type.Optional(Type.Boolean()),
			autoDispatch: Type.Optional(Type.Boolean({ description: "config: enable auto dispatch after task writes (default off)" })),
			dispatchLimit: Type.Optional(Type.Number({ description: "dispatch: max tasks to dispatch this pass (default: remaining slots)" })),
			dispatchProvider: Type.Optional(Type.String({ description: "dispatch: headless | peer | subagent | auto (default auto: local pi process first)" })),
			dryRun: Type.Optional(Type.Boolean({ description: "dispatch: preview; may run probes, no spawn" })),
			wait: Type.Optional(Type.Number({ description: "claim: poll seconds when no ready task" })),
			pick: Type.Optional(Type.Number({ description: "report: Nth formal report from the end" })),
			event: Type.Optional(Type.Number({ description: "resume: review.eventId; continue: followup.eventId" })),
			maxBytes: Type.Optional(Type.Number({ description: "report: maximum report UTF-8 bytes (0 = unlimited)" })),
			strict: Type.Optional(Type.Boolean({ description: "report: reject length/stale reports" })),
			allowDegraded: Type.Optional(Type.Boolean({ description: "report: allow non-stop text when no formal report exists" })),
			truncate: Type.Optional(Type.String({ description: "report: head | tail when maxBytes truncates" })),
		}),
		async execute(_id, params: any, _signal, _onUpdate, ctx) {
			const env = process.env;
			// Let core sample the production clock after acquiring the write lock.
			const identity = identityOf(ctx);
			if (hasMemberInput(params)) {
				const err = retiredMembers();
				return toolResult(err.message, err, true);
			}
			if (params.model !== undefined && !["create", "update", "dispatch"].includes(params.action)) {
				return toolResult("model is only valid for create, update and dispatch", { ok: false, reason: "invalid-model" }, true);
			}
			const invalid = invalidRoundArgs(params.action, params);
			if (invalid) return toolResult(invalid, { ok: false, reason: "invalid-round" }, true);
			const draft = params.action === "create" && params.draft === true;
			if (identity.sessionId && !draft && !["ack", "advance", "continue"].includes(params.action) && !isBoardQuery(params.action, params)) {
				try {
					core.touchSessionLeases(identity.sessionId, { env, identity });
				} catch {
					/* best effort */
				}
			}
			try {
				let result: any;
				switch (params.action) {
					case "inbox":
					case "ack":
						result = await workspaceInbox({
							cwd: params.cwd ?? identity.cwd, board: params.board, recent: params.recent, offset: params.offset, all: params.all,
							ack: params.action === "ack" ? (params.id ?? "") : undefined,
						}, { env });
						break;
					case "create":
						result = core.createTask(
							{
								title: params.title,
								cwd: params.cwd ?? identity.cwd,
								originCwd: canonPath(identity.cwd),
								scopeDir: params.scopeDir,
								model: params.model,
								board: params.board,
								spec: params.spec,
								specFile: params.specFile,
								acceptance: params.acceptance,
								role: params.role,
								deps: params.deps,
								locks: params.locks,
								constraints: params.constraints,
								priority: params.priority,
								level: params.level,
								dueAt: params.dueAt,
								expiresAt: params.expiresAt,
								draft,
								key: params.key,
								maxAttempts: params.maxAttempts,
								rounds: params.rounds,
								notifySession: params.notifySession,
								notifyLabel: params.notifyLabel,
								pid: identity.pid,
								sessionId: identity.sessionId,
								owner: identity.owner,
							},
							{ env },
						);
						break;
					case "list":
						result = core.listTasks(
							{
								board: params.board,
								cwd: params.board ? undefined : (params.cwd ?? identity.cwd),
								state: params.state,
								intent: params.intent,
								role: params.role,
								level: params.level,
								ready: params.ready === true,
								dispatchable: params.dispatchable === true,
								all: params.all === true,
								due: params.due === true,
								stale: params.stale === true,
								archived: params.archived === true,
							},
							{ env },
						);
						break;
					case "show":
						result = core.showTask(params.id, { env });
						break;
					case "report":
						result = core.readTaskReport(
							params.id,
							{
								pick: params.pick,
								maxBytes: params.maxBytes,
								truncate: params.truncate,
								strict: params.strict === true,
								allowDegraded: params.allowDegraded === true,
							},
							{ env, ownSessionId: identity.sessionId, ownSessionFile: identity.sessionFile },
						);
						break;
					case "update":
						result = core.updateTask(
							params.id,
							{
								level: params.level,
								priority: params.priority,
								dueAt: params.dueAt,
								expiresAt: params.expiresAt,
								title: params.title,
								model: params.model,
								acceptance: params.acceptance,
								...(params.constraints !== undefined ? { constraints: params.constraints } : {}),
								actor: identity.owner,
							},
							{ env },
						);
						break;
					case "rotate":
						result = core.rotateTasks(
							{ board: params.board, cwd: params.cwd ?? identity.cwd, keep: params.keep, olderThan: params.olderThan, actor: identity.owner },
							{ env },
						);
						break;
					case "index":
						result = (await import("../src/pointer.mjs")).pointerCommand({
							env,
							board: params.board ?? (params.cwd ? core.boardForCwd(params.cwd) : core.boardForCwd(identity.cwd)),
							file: params.file,
							recent: params.recent ?? 10,
							mode: params.mode === "check" ? "check" : params.mode === "dry-run" ? "dry-run" : "write",
						});
						break;
					case "dispatch": {
						const executeTool = typeof ctx?.executeTool === "function" ? ctx.executeTool.bind(ctx) : undefined;
						result = await core.dispatchTasks(
							{
								board: params.board,
								cwd: params.board ? undefined : (params.cwd ?? identity.cwd),
								limit: params.dispatchLimit,
								model: params.model,
								originCwd: canonPath(identity.cwd),
								dryRun: params.dryRun === true,
								transport: params.dispatchProvider ?? "auto",
								pid: identity.pid,
								sessionId: identity.sessionId,
								owner: identity.owner,
							},
							{ env, executeTool },
						);
						break;
					}
					case "claim": {
						const deadline = Date.now() + Math.max(0, Math.min(3600, Number(params.wait ?? 0))) * 1000;
						for (;;) {
							result = core.claimTask(
								{
									id: params.id,
									board: params.board,
									cwd: params.cwd ?? (params.board ? undefined : identity.cwd),
									role: params.role,
									ttl: params.ttl,
									force: params.force === true,
									pid: identity.pid,
									sessionId: identity.sessionId,
									owner: identity.owner,
								},
								{ env },
							);
							if (result.ok || !["no-ready", "resource-blocked"].includes(result.reason) || Date.now() >= deadline) break;
							await new Promise((r) => setTimeout(r, 500));
						}
						break;
					}
					case "heartbeat":
						result = core.heartbeatTask(params.id, params.token, { env, ttl: params.ttl });
						break;
					case "progress":
					case "note":
						result = core.progressTask(params.id, params.token, { percent: params.percent, note: params.note, checkpoints: params.checkpoints, expectedVersion: params.expectedVersion }, { env });
						break;
					case "advance":
						result = core.advanceTask(params.id, params.token, params, { env });
						break;
					case "continue":
						result = core.continueTask(params.id, { ...params, eventId: params.event, actor: identity.owner }, { env, sessionId: identity.sessionId });
						break;
					case "done":
						result = core.completeTask(
							params.id,
							params.token,
							{
								gate: params.gate,
								expectedVersion: params.expectedVersion,
								summary: params.summary,
								evidence: params.evidence,
								artifacts: params.artifacts,
								notifySession: params.notifySession,
								notifyLabel: params.notifyLabel,
								force: params.force === true,
								actor: identity.owner,
							},
							{ env },
						);
						break;
					case "fail":
						result = core.failTask(
							params.id,
							params.token,
							{
								error: params.error ?? params.summary,
								expectedVersion: params.expectedVersion,
								notifySession: params.notifySession,
								notifyLabel: params.notifyLabel,
								force: params.force === true,
								actor: identity.owner,
							},
							{ env },
						);
						break;
					case "block":
						result = core.blockTask(
							params.id,
							params.token,
							{ needs: params.needs, expectedVersion: params.expectedVersion, notifySession: params.notifySession, notifyLabel: params.notifyLabel },
							{ env },
						);
						break;
					case "release":
						result = core.releaseTask(params.id, params.token, { env, expectedVersion: params.expectedVersion, force: params.force === true, actor: identity.owner });
						break;
					case "promote":
						result = core.promoteTask(params.id, { env, actor: identity.owner });
						break;
					case "unblock":
						result = core.reopenTask(params.id, "unblock", { env, actor: identity.owner });
						break;
					case "retry":
						result = core.reopenTask(params.id, "retry", { env, actor: identity.owner, force: params.force === true });
						break;
					case "cancel":
						result = core.cancelTask(
							params.id,
							{
								token: params.token,
								owner: identity.owner,
								force: params.force === true,
								notifySession: params.notifySession,
								notifyLabel: params.notifyLabel,
							},
							{ env },
						);
						break;
					case "dep":
						result = core.depTask(params.id, params.depId, params.depAction ?? "add", { env, actor: identity.owner });
						break;
					case "resource":
						if (!isBoardQuery("resource", params)) {
							result = core.setResourceCapacity(params.resource, params.capacity, { env });
						} else {
							result = core.listResources({ env });
						}
						break;
					case "probe": {
						const scope = { board: params.board, cwd: params.board ? undefined : (params.cwd ?? identity.cwd) };
						const action = params.probeAction ?? "list";
						if (action === "set") result = core.setResourceProbe(params.probeName, { ...scope, cmd: params.probeCmd, timeout: params.probeTimeout }, { env });
						else if (action === "rm" || action === "remove") result = core.removeResourceProbe(params.probeName, scope, { env });
						else result = core.listResourceProbes(scope, { env });
						break;
					}
					case "check":
						result = core.checkTask(params.id, { env });
						break;
					case "config": {
						const board = params.board || core.boardForCwd(identity.cwd);
						result = core.setBoardConfig(
							board,
							{
								maxParallel: params.maxParallel,
								enabled: params.enabled === undefined ? undefined : params.enabled === true,
								autoDispatch: params.autoDispatch,
								pointerFile: params.pointerFile,
							},
							{ env },
						);
						break;
					}
					case "brief":
						result = core.brief({ env, board: params.board, cwd: params.board ? undefined : (params.cwd ?? identity.cwd) });
						break;
					case "resume":
						result = core.resumeTask(params.id, { eventId: Number(params.event), host: identity }, { env });
						break;
					case "reap":
						result = core.reapExpired({ env, force: params.force === true });
						break;
					default:
						result = { ok: false, reason: "invalid-action", message: `unknown action: ${params.action}`, exitCode: 2 };
				}
				const executeTool = typeof ctx?.executeTool === "function" ? ctx.executeTool.bind(ctx) : undefined;
				const autoResult = draft ? null : await core.autoDispatchAfterWrite({
					action: params.action,
					result,
					identity,
					limit: params.dispatchLimit,
					transport: params.dispatchProvider ?? "auto",
					executeTool,
				}, { env });
				if (autoResult) {
					result.autoDispatch = autoResult;
					if (result.task?.id && (["advance", "continue"].includes(params.action) || autoResult.dispatched?.some((d: any) => d.taskId === result.task.id))) {
						try {
							const shown = core.showTask(result.task.id, { env, now: Date.now() });
							if (shown?.ok) result.task = shown.task;
						} catch {
							/* best effort refresh */
						}
					}
				}
				if (!result.ok) {
					return toolResult(`${params.action} failed (${result.reason}): ${result.message}`, result, true);
				}
				let text: string;
				if (params.action === "claim") text = core.formatClaimText(result);
				else if (params.action === "list") text = core.formatListText(result);
				else if (params.action === "inbox" || params.action === "ack") text = formatInbox(result);
				else if (params.action === "show") text = core.formatShowText(result);
				else if (["advance", "done", "fail"].includes(params.action)) text = core.formatResultText(result);
				else if (params.action === "dispatch") text = core.formatDispatchText(result);
				else if (params.action === "report") text = result.text ?? JSON.stringify(result);
				else if (params.action === "brief") text = result.line;
				else if (params.action === "resource")
					text = result.resources
						? result.resources.map((r: any) => `${r.resource} used=${r.used}/${r.capacity}`).join("\n") || "(no resources)"
						: `resource ${result.resource} capacity=${result.capacity}`;
				else if (params.action === "create") text = `created ${result.task.id} state=${result.task.state} board=${result.task.board}`;
				else if (["heartbeat"].includes(params.action)) text = `heartbeat ${result.id} attempt=${result.attempt} expires=${result.expiresAt}`;
				else if (params.action === "resume") text = `resumed ${result.task.id} attempt=${result.attempt} expires=${result.expiresAt} worker=${result.workerRef} brief=${result.briefFile}`;
				else if (params.action === "probe") text = result.probes ? result.probes.map((p: any) => `${p.name} timeout=${p.timeout_ms}ms cmd=${p.cmd}`).join("\n") || "(no probes)" : result.removed ? `removed probe ${result.removed}` : `probe ${result.probe.name} board=${result.board}`;
				else if (params.action === "check") text = `ok ${result.task_id} constraints=${result.constraints.map((c: any) => c.spec).join(",") || "-"}`;
				else if (params.action === "config") text = `board ${result.board} max_parallel=${result.config.max_parallel} enabled=${result.config.enabled} auto_dispatch=${result.config.auto_dispatch ?? 0}`;
				else if (params.action === "rotate") text = `rotated ${result.count}${result.count ? `: ${result.rotated.join(", ")}` : ""}`;
				else if (params.action === "index") text = `pointer ${result.file} ${result.changed ? "updated" : "unchanged"}`;
				else if (result.task) text = `task ${result.task.id} state=${result.task.state}${result.task.progress !== undefined ? ` progress=${result.task.progress}%` : ""}`;
				else if (result.reaped) text = `reaped ${result.reaped.length}`;
				else text = JSON.stringify(result);
				if (result.autoDispatch?.ok && result.autoDispatch.dispatched?.length) {
					text += ` ; auto-dispatched ${result.autoDispatch.dispatched.length}`;
				}
				return toolResult(text, result);
			} catch (error: any) {
				const result = { ok: false, reason: "internal-error", message: String(error?.message ?? error) };
				return toolResult(`taskboard error: ${result.message}`, result, true);
			}
		},
	});

	// 不再注册 session_start：不自动把 tool_search / taskboard 塞进 active（工具面由用户/宿主决定）。
	pi.registerCommand("board", {
		description: "Taskboard CLI: /board [inbox|ack RECEIPT|list|show ID|claim|brief|...] (same verbs as `taskboard`)",
		handler: async (args, ctx) => {
			const identity = identityOf(ctx);
			const tokens = parseCommandArgs(String(args ?? ""));
			const argv = tokens.length ? tokens : ["list"];
			const result = await cli.main(argv, {
				env: ["create", "dispatch", "report", "resume", "continue"].includes(argv[0])
					? { ...process.env, PI_SESSION_ID: identity.sessionId ?? "", PI_SESSION_FILE: identity.sessionFile ?? "" }
					: process.env,
				cwdDefault: identity.cwd, workspace: canonPath(identity.cwd),
				hostIdentity: identity,
			});
			const text = ([result.stdout, result.stderr].filter(Boolean).join("").trim() || "(no output)") +
				(tokens.length === 0 ? "\n派出去的任务与 peer 回报（包括其他目录）：/board inbox" : "");
			try {
				ctx.ui.notify(text, result.code === 0 ? "info" : "warning");
			} catch {
				/* ignore */
			}
		},
	});
}
