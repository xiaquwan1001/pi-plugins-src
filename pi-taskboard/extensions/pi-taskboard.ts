/**
 * pi-taskboard —— 薄宿主适配：只注册一个 `taskboard` 工具 + `/board` 命令，业务全在 src/*.mjs。
 * 没有角色闸门：任何会话（主会话/peer/subagent）都能立项、领取、更新进度、完成或释放任务。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inChildProcess, sessionIdentity, tokenizeCommandArgs } from "pi-plugin-kit";
import { Type } from "typebox";

import * as coreRaw from "../src/core.mjs";
import * as cliRaw from "../src/cli.mjs";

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
		sessionId: id?.sessionId ?? process.env.PI_SESSION_ID ?? null,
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

	pi.registerTool({
		name: "taskboard",
		label: "Taskboard",
		description:
			"Mechanical task claim board (SQLite queue): atomic lease claims with fencing tokens, dependency gates, resource mutexes, levels/expiry/archive and pointer files. " +
			"Any session can create/claim; no orchestrator role. " +
			"Actions: create/list/show/update/claim/heartbeat/progress/note/done/fail/block/release/promote/unblock/retry/cancel/dep/member/resource/config/rotate/index/brief/reap. " +
			"Full usage: `taskboard --help` or `/board`.",
		// 延迟暴露：不常驻申明完整 schema；tool_search/codemode 可按需发现与调用（完整动词/参数契约保留在 parameters 里）。
		exposure: "deferred",
		namespace: {
			name: "taskboard",
			description: "机械任务领取栏：create/list/claim/progress/done 等，完整动词见 taskboard --help / /board",
		},
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("create"),
				Type.Literal("list"),
				Type.Literal("show"),
				Type.Literal("claim"),
				Type.Literal("heartbeat"),
				Type.Literal("progress"),
				Type.Literal("note"),
				Type.Literal("done"),
				Type.Literal("fail"),
				Type.Literal("block"),
				Type.Literal("release"),
				Type.Literal("promote"),
				Type.Literal("unblock"),
				Type.Literal("retry"),
				Type.Literal("cancel"),
				Type.Literal("dep"),
				Type.Literal("member"),
				Type.Literal("resource"),
				Type.Literal("config"),
				Type.Literal("brief"),
				Type.Literal("reap"),
				Type.Literal("update"),
				Type.Literal("rotate"),
				Type.Literal("index"),
			]),
			id: Type.Optional(Type.String({ description: "Task id (t-YYYYMMDD-xxxxxx); prefix accepted where unambiguous" })),
			title: Type.Optional(Type.String({ description: "create: task title (≤160 chars)" })),
			cwd: Type.Optional(Type.String({ description: "Target project directory; defaults to this session cwd" })),
			board: Type.Optional(Type.String({ description: "Board key; default derived from cwd" })),
			spec: Type.Optional(Type.String({ description: "create: task brief/spec text (≤12KiB)" })),
			specFile: Type.Optional(Type.String({ description: "create: read spec from file" })),
			acceptance: Type.Optional(
				Type.String({
					description: "create/update: acceptance criteria (executable command/expected result or verifiable pointer, ≤4KiB); required before done --gate pass",
				}),
			),
			role: Type.Optional(Type.String({ description: "worker | researcher | reviewer" })),
			deps: Type.Optional(Type.Array(Type.String(), { description: "create: task ids this task waits for" })),
			locks: Type.Optional(Type.Array(Type.String(), { description: "create: resource locks key[:amount]" })),
			priority: Type.Optional(Type.Number()),
			level: Type.Optional(Type.String({ description: "Task level: p0 | p1 | p2 | p3 (default p2)" })),
			dueAt: Type.Optional(Type.String({ description: "create/update: due time ISO 8601 or YYYY-MM-DD (or 'none' to clear)" })),
			expiresAt: Type.Optional(
				Type.String({ description: "create/update: stale-after time ISO 8601 or YYYY-MM-DD (expired/stale tasks are skipped by claim; 'none' clears)" }),
			),
			archived: Type.Optional(Type.Boolean({ description: "list: include rotated/archived tasks" })),
			due: Type.Optional(Type.Boolean({ description: "list: only overdue (due_at <= now) non-terminal tasks" })),
			stale: Type.Optional(Type.Boolean({ description: "list: only stale (expires_at <= now) non-terminal tasks" })),
			file: Type.Optional(Type.String({ description: "index: pointer markdown file (default: board config pointer_file / env / POINTER.md)" })),
			recent: Type.Optional(Type.Number({ description: "index: number of recent done tasks to list (default 10)" })),
			mode: Type.Optional(Type.String({ description: "index: write (default) | check | dry-run" })),
			keep: Type.Optional(Type.Number({ description: "rotate: keep newest N terminal tasks per board" })),
			olderThan: Type.Optional(Type.Number({ description: "rotate: only rotate terminal tasks finished more than DAYS ago" })),
			pointerFile: Type.Optional(Type.String({ description: "config: markdown file to auto-refresh as task pointer (or 'none' to clear)" })),
			draft: Type.Optional(Type.Boolean({ description: "create: start in state new (unrefined) instead of todo" })),
			key: Type.Optional(Type.String({ description: "create: idempotency key" })),
			maxAttempts: Type.Optional(Type.Number()),
			notifySession: Type.Optional(
				Type.String({ description: "create/done/fail/block/cancel: mailbox sessionId to notify on terminal/blocked (mailbox-send --session-id)" }),
			),
			notifyLabel: Type.Optional(
				Type.String({ description: "create/done/fail/block/cancel: mailbox label to notify on terminal/blocked (mailbox-send --to)" }),
			),
			ttl: Type.Optional(Type.String({ description: "claim/heartbeat: lease ttl like 30m / 2h / 90s" })),
			token: Type.Optional(Type.String({ description: "Lease token returned by claim" })),
			reserve: Type.Optional(Type.String({ description: "claim: reservation token handed by pump" })),
			force: Type.Optional(Type.Boolean()),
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
			all: Type.Optional(Type.Boolean()),
			depAction: Type.Optional(Type.String({ description: "dep: add | rm" })),
			depId: Type.Optional(Type.String({ description: "dep: other task id" })),
			member: Type.Optional(Type.String({ description: "member slot id" })),
			members: Type.Optional(Type.String({ description: "create: members JSON array" })),
			memberAction: Type.Optional(Type.String({ description: "member: add | rm | list" })),
			resource: Type.Optional(Type.String()),
			capacity: Type.Optional(Type.Number()),
			resourceAction: Type.Optional(Type.String({ description: "resource: set | list" })),
			maxParallel: Type.Optional(Type.Number()),
			enabled: Type.Optional(Type.Boolean()),
			wait: Type.Optional(Type.Number({ description: "claim: poll seconds when no ready task" })),
		}),
		async execute(_id, params: any, _signal, _onUpdate, ctx) {
			const env = process.env;
			const now = Date.now();
			const identity = identityOf(ctx);
			if (identity.sessionId) {
				try {
					core.touchSessionLeases(identity.sessionId, { env, now });
				} catch {
					/* best effort */
				}
			}
			try {
				let result: any;
				switch (params.action) {
					case "create":
						result = core.createTask(
							{
								title: params.title,
								cwd: params.cwd ?? identity.cwd,
								board: params.board,
								spec: params.spec,
								specFile: params.specFile,
								acceptance: params.acceptance,
								role: params.role,
								deps: params.deps,
								locks: params.locks,
								members: params.members,
								priority: params.priority,
								level: params.level,
								dueAt: params.dueAt,
								expiresAt: params.expiresAt,
								draft: params.draft === true,
								key: params.key,
								maxAttempts: params.maxAttempts,
								notifySession: params.notifySession,
								notifyLabel: params.notifyLabel,
								pid: identity.pid,
								sessionId: identity.sessionId,
								owner: identity.owner,
							},
							{ env, now },
						);
						break;
					case "list":
						result = core.listTasks(
							{
								board: params.board,
								cwd: params.board ? undefined : (params.cwd ?? identity.cwd),
								state: params.state,
								role: params.role,
								level: params.level,
								ready: params.ready === true,
								all: params.all === true,
								due: params.due === true,
								stale: params.stale === true,
								archived: params.archived === true,
							},
							{ env, now },
						);
						break;
					case "show":
						result = core.showTask(params.id, { env, now });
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
								acceptance: params.acceptance,
								actor: identity.owner,
							},
							{ env, now },
						);
						break;
					case "rotate":
						result = core.rotateTasks(
							{ board: params.board, cwd: params.cwd ?? identity.cwd, keep: params.keep, olderThan: params.olderThan, actor: identity.owner },
							{ env, now },
						);
						break;
					case "index":
						result = (await import("../src/pointer.mjs")).pointerCommand({
							env,
							now,
							board: params.board ?? (params.cwd ? core.boardForCwd(params.cwd) : core.boardForCwd(identity.cwd)),
							file: params.file,
							recent: params.recent ?? 10,
							mode: params.mode === "check" ? "check" : params.mode === "dry-run" ? "dry-run" : "write",
						});
						break;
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
									reserve: params.reserve,
									member: params.member,
									force: params.force === true,
									pid: identity.pid,
									sessionId: identity.sessionId,
									owner: identity.owner,
								},
								{ env, now: Date.now() },
							);
							if (result.ok || result.reason !== "no-ready" || Date.now() >= deadline) break;
							await new Promise((r) => setTimeout(r, 500));
						}
						break;
					}
					case "heartbeat":
						result = core.heartbeatTask(params.id, params.token, { env, now, ttl: params.ttl, member: params.member });
						break;
					case "progress":
					case "note":
						result = core.progressTask(params.id, params.token, { percent: params.percent, note: params.note }, { env, now, member: params.member });
						break;
					case "done":
						result = core.completeTask(
							params.id,
							params.token,
							{
								gate: params.gate,
								summary: params.summary,
								evidence: params.evidence,
								artifacts: params.artifacts,
								notifySession: params.notifySession,
								notifyLabel: params.notifyLabel,
							},
							{ env, now, member: params.member },
						);
						break;
					case "fail":
						result = core.failTask(
							params.id,
							params.token,
							{ error: params.error ?? params.summary, notifySession: params.notifySession, notifyLabel: params.notifyLabel },
							{ env, now, member: params.member },
						);
						break;
					case "block":
						result = core.blockTask(
							params.id,
							params.token,
							{ needs: params.needs, notifySession: params.notifySession, notifyLabel: params.notifyLabel },
							{ env, now, member: params.member },
						);
						break;
					case "release":
						result = core.releaseTask(params.id, params.token, { env, now, member: params.member });
						break;
					case "promote":
						result = core.promoteTask(params.id, { env, now, actor: identity.owner });
						break;
					case "unblock":
						result = core.reopenTask(params.id, "unblock", { env, now, actor: identity.owner });
						break;
					case "retry":
						result = core.reopenTask(params.id, "retry", { env, now, actor: identity.owner });
						break;
					case "cancel":
						result = core.cancelTask(
							params.id,
							{
								token: params.token,
								member: params.member,
								owner: identity.owner,
								force: params.force === true,
								notifySession: params.notifySession,
								notifyLabel: params.notifyLabel,
							},
							{ env, now, member: params.member },
						);
						break;
					case "dep":
						result = core.depTask(params.id, params.depId, params.depAction ?? "add", { env, now, actor: identity.owner });
						break;
					case "member": {
						const sub = params.memberAction ?? "list";
						if (sub === "add") {
							result = core.addTaskMember(
								params.id,
								params.member,
								{
									cwd: params.cwd,
									role: params.role,
									acceptance: params.acceptance,
									locks: params.locks,
									maxAttempts: params.maxAttempts,
								},
								{ env, now, actor: identity.owner },
							);
						} else if (sub === "rm") {
							result = core.removeTaskMember(params.id, params.member, { env, now, actor: identity.owner });
						} else {
							result = core.listTaskMembers(params.id, { env, now });
						}
						break;
					}
					case "resource":
						if (params.resourceAction === "set" || params.resource) {
							result = core.setResourceCapacity(params.resource, params.capacity, { env, now });
						} else {
							result = core.listResources({ env, now });
						}
						break;
					case "config": {
						const board = params.board || core.boardForCwd(identity.cwd);
						result = core.setBoardConfig(
							board,
							{
								maxParallel: params.maxParallel,
								enabled: params.enabled === undefined ? undefined : params.enabled === true,
								pointerFile: params.pointerFile,
							},
							{ env, now },
						);
						break;
					}
					case "brief":
						result = core.brief({ env, now, board: params.board, cwd: params.board ? undefined : (params.cwd ?? identity.cwd) });
						break;
					case "reap":
						result = core.reapExpired({ env, now });
						break;
					default:
						result = { ok: false, reason: "invalid-action", message: `unknown action: ${params.action}`, exitCode: 2 };
				}
				if (!result.ok) {
					return toolResult(`${params.action} failed (${result.reason}): ${result.message}`, result, true);
				}
				let text: string;
				if (params.action === "claim") text = core.formatClaimText(result);
				else if (params.action === "list") text = core.formatListText(result);
				else if (params.action === "show") text = core.formatShowText(result);
				else if (["done", "fail"].includes(params.action)) text = core.formatResultText(result);
				else if (params.action === "brief") text = result.line;
				else if (params.action === "resource")
					text = result.resources
						? result.resources.map((r: any) => `${r.resource} used=${r.used}/${r.capacity}`).join("\n") || "(no resources)"
						: `resource ${result.resource} capacity=${result.capacity}`;
				else if (params.action === "create") text = `created ${result.task.id} state=${result.task.state} board=${result.task.board}`;
				else if (params.action === "member") {
					text = Array.isArray(result.members)
						? result.members.map((m: any) => `${m.member_id} state=${m.state} attempt=${m.attempt} cwd=${m.cwd}`).join("\n") || "(no members)"
						: `member ${result.memberId} ${result.removed ? "removed" : "added"} task=${result.task.id}`;
				}
				else if (["heartbeat"].includes(params.action)) text = `heartbeat ${result.id} attempt=${result.attempt} expires=${result.expiresAt}`;
				else if (params.action === "config") text = `board ${result.board} max_parallel=${result.config.max_parallel} enabled=${result.config.enabled}`;
				else if (params.action === "rotate") text = `rotated ${result.count}${result.count ? `: ${result.rotated.join(", ")}` : ""}`;
				else if (params.action === "index") text = `pointer ${result.file} ${result.changed ? "updated" : "unchanged"}`;
				else if (result.task) text = `task ${result.task.id} state=${result.task.state}${result.task.progress !== undefined ? ` progress=${result.task.progress}%` : ""}`;
				else if (result.reaped) text = `reaped ${result.reaped.length}`;
				else text = JSON.stringify(result);
				return toolResult(text, result);
			} catch (error: any) {
				const result = { ok: false, reason: "internal-error", message: String(error?.message ?? error) };
				return toolResult(`taskboard error: ${result.message}`, result, true);
			}
		},
	});

	// 不再注册 session_start：不自动把 tool_search / taskboard 塞进 active（工具面由用户/宿主决定）。
	pi.registerCommand("board", {
		description: "Taskboard CLI: /board [list|show ID|claim|brief|...] (same verbs as `taskboard`)",
		handler: async (args, ctx) => {
			const identity = identityOf(ctx);
			const tokens = parseCommandArgs(String(args ?? ""));
			const argv = tokens.length ? tokens : ["list"];
			const result = await cli.main(argv, { env: process.env, cwdDefault: identity.cwd });
			const text = [result.stdout, result.stderr].filter(Boolean).join("").trim() || "(no output)";
			try {
				ctx.ui.notify(text, result.code === 0 ? "info" : "warning");
			} catch {
				/* ignore */
			}
		},
	});
}
