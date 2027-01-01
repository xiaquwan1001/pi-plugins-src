// cli.mjs —— taskboard CLI（与 pi 工具共用 core.mjs）。退出码 0/2/3/4；--json 单行输出。
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import { procStart } from "pi-plugin-kit";

import {
	advanceTask,
	continueTask,
	blockTask,
	brief,
	cancelTask,
	checkTask,
	claimTask,
	completeTask,
	createTask,
	depTask,
	dispatchTasks,
	autoDispatchAfterWrite,
	failTask,
	formatClaimText,
	formatDispatchText,
	formatListText,
	formatResultText,
	formatShowText,
	heartbeatTask,
	handoffTask,
	listResources,
	listTasks,
	parseTtlSec,
	progressTask,
	promoteTask,
	reapExpired,
	reclaimTask,
	reviewTask,
	resumeTask,
	releaseTask,
	reopenTask,
	rotateTasks,
	setBoardConfig,
	setResourceCapacity,
	setResourceProbe,
	listResourceProbes,
	removeResourceProbe,
	readTaskReport,
	showTask,
	updateTask,
	boardForCwd,
	LEVELS,
	ROLES,
	STATES,
} from "./core.mjs";
import { invalidRoundArgs } from "./core/rounds.mjs";
import { WorkerBinding } from "./core/worker-binding.mjs";
import { callerWorkspace } from "./core/workspace.mjs";
import { workspaceInbox, formatInbox } from "./core/inbox.mjs";
import { pointerCommand } from "./pointer.mjs";
import { hasMemberInput, retiredMembers, envError, inputError } from "./errors.mjs";

const WORKER_ACTIONS = new Set(["heartbeat", "progress", "note", "advance", "done", "fail", "block"]);
const BOOLEAN_FLAGS = new Set([
	"json",
	"draft",
	"ready",
	"all",
	"new",
	"force",
	"dry-run",
	"strict",
	"allow-degraded",
	"once",
	"help",
	"disabled",
	"enabled",
	"due",
	"overdue",
	"stale",
	"archived",
	"write",
	"check",
	"dispatchable",
]);
const REPEAT_FLAGS = new Set(["evidence", "artifact", "lock", "dep", "require", "constraint"]);
// claim --wait 期间至少每分钟写一行 stderr：避免 pi-bash-timeout 的 600s 无输出 idle 看门狗误杀。
const CLAIM_WAIT_HEARTBEAT_MS = 60_000;

function toArray(v) {
	if (v === undefined || v === null) return [];
	return Array.isArray(v) ? v : [v];
}

export function parseArgv(argv) {
	const positionals = [];
	const flags = {};
	let workerAt;
	for (let i = 0; i < argv.length; i += 1) {
		const tok = argv[i];
		if (tok === "--") {
			positionals.push(...argv.slice(i + 1));
			break;
		}
		if (tok.startsWith("--")) {
			let key = tok.slice(2);
			let value;
			const eq = key.indexOf("=");
			if (eq > 0) {
				value = key.slice(eq + 1);
				key = key.slice(0, eq);
			}
			// A misspelled safety flag must not silently fall through to a real dispatch.
			if (["draft", "dry-run", "check"].includes(key) && value !== undefined) {
				if (value !== "true") return { error: `use --${key} without a value, or omit it` };
				flags[key] = true;
				continue;
			}
			if (BOOLEAN_FLAGS.has(key) && value === undefined) {
				flags[key] = true;
				continue;
			}
			if (value === undefined) {
				value = argv[i + 1];
				if (value === undefined || (value.startsWith("--") && !/^--\d/.test(value))) {
					return { error: `--${key} needs a value` };
				}
				i += 1;
			}
			if (key === "worker") workerAt = positionals.length;
			if (key === "model" && Object.hasOwn(flags, key)) return { error: "duplicate --model" };
			if (REPEAT_FLAGS.has(key)) {
				flags[key] = [...(Array.isArray(flags[key]) ? flags[key] : flags[key] ? [flags[key]] : []), value];
			} else {
				flags[key] = value;
			}
			continue;
		}
		positionals.push(tok);
	}
	return { positionals, flags, workerAt };
}

// 独立 CLI 进程是短命的：默认不记录 pid（pid=null，租约只按 TTL 回收）；显式 --pid 才记录并探活该 pid。
// runWrapped 是长驻到子命令结束的包装器，通过 pidOverride 显式传入自身 process.pid。
function actorIdentity(flags, env, { pidOverride } = {}) {
	let pid;
	if (flags.pid !== undefined) {
		const parsedPid = Number(flags.pid);
		// 非整数 --pid 不能回落到短命 CLI 的 process.pid：仅 run 包装器有 pidOverride。
		pid = Number.isInteger(parsedPid) ? parsedPid : pidOverride ?? null;
	} else {
		pid = pidOverride ?? null;
	}
	const sessionId = flags["session-id"] ?? env.PI_SESSION_ID ?? null;
	const sessionFile = flags["session-file"] ?? env.PI_SESSION_FILE ?? null;
	// CLI 默认 pid=null 时 owner 仍需非空（created_by / 事件 actor / lease owner 均依赖它）。
	const owner = flags.owner || sessionId || (pid === null ? "cli" : `pid:${pid}`);
	return {
		pid,
		sessionId,
		sessionFile,
		owner,
		procStart: pid !== null && pid === process.pid ? procStart(process.pid) : undefined,
	};
}

function readResultFile(file) {
	if (!file) return undefined;
	const text = fs.readFileSync(path.resolve(String(file)), "utf8");
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function usage() {
	return [
		"taskboard <command> [args] [--json]",
		"  inbox [--cwd DIR] [--all] [--recent N] [--offset N]  # outgoing tasks + peer replies, including other execution directories",
		"  ack <receipt> [--cwd DIR]  # mark a reviewed reply; no delivery or task changes",
		"  create <title> [--cwd DIR] [--scope-dir SUBDIR] [--board B] [--spec TEXT] [--spec-file F] [--acceptance TEXT] [--role worker|researcher|reviewer] [--model PROVIDER/ID]",
		"                 [--dep ID]... [--lock key[:n]]... [--require resource[:arg]]... [--priority N] [--level p0|p1|p2|p3]",
		"                 [--due-at ISO|YYYY-MM-DD] [--expires-at ISO|YYYY-MM-DD] [--max-attempts N] [--rounds N] [--draft] [--key K]",
		"                 [--notify-session SID] [--notify-label LABEL]",
		"  list [--board B|--cwd DIR] [--state S] [--intent continue|test|deepen] [--ready] [--dispatchable] [--new] [--all] [--level pN] [--due] [--stale] [--archived]",
		"  update <id> [--model PROVIDER/ID|none] [--level pN] [--priority N] [--due-at WHEN|none] [--expires-at WHEN|none] [--title T] [--acceptance TEXT] [--require resource[:arg]]...",
		"  rotate [--board B|--cwd DIR] [--keep N] [--older-than DAYS]",
		"  index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]",
		"  show <id>",
		"  report <id> [--pick N] [--max-bytes N] [--truncate head|tail] [--strict] [--allow-degraded]",
		"  dispatch [--board B|--cwd DIR] [--model PROVIDER/ID] [--limit N] [--dry-run] [--transport headless|peer|auto] [--json]",
		"  promote <id>",
		"  claim [<id>] [--board B|--cwd DIR] [--role R] [--ttl 30m] [--force] [--wait SEC] [--pid N]   # 显式 <id> 优先，--board/--cwd 仅校验归属；--force on doing = takeover",
		"  派发 worker：heartbeat/progress/note/advance/done/fail/block 用 brief 中的 --worker REF 代替 <id> --token T（限本次 Pi 运行）",
		"  heartbeat <id> --token T [--ttl 30m]",
		"  progress <id> --token T [--percent N] [--note TEXT] [--checkpoints '<JSON array>'] [--expected-version N]",
		"  note <id> --token T <text> [--expected-version N]",
		"  advance <id> --token T --intent continue|test|deepen --summary TEXT --evidence E... --next TEXT",
		"          [--percent 0..99] [--checkpoints '<JSON array>'] [--expected-version N]  # 结束本轮；有余额回 todo，否则 follow-up",
		"  continue <id> --event N [--rounds N] [--expected-version N]  # 核对 followup.eventId 再加轮；建单/加轮默认 1，最多 20",
		"  done <id> (--token T | --force) [--gate pass|fail|unverified] [--summary TEXT] [--evidence E]... [--artifact A]... [--result-file F]",
		"           [--notify-session SID] [--notify-label LABEL] [--expected-version N]",
		"  fail <id> (--token T | --force) --error TEXT [--notify-session SID] [--notify-label LABEL] [--expected-version N]",
		"  block <id> --token T --needs TEXT [--notify-session SID] [--notify-label LABEL] [--expected-version N]",
		"  release <id> (--token T | --force) [--expected-version N]",
		"  handoff <id> --token T [--ttl 30m] [--owner O] [--expected-version N]  # 保留 attempt/进度/锁，原子替换租约",
		"  reclaim <id> --expected-version N  # 按任务回收已过期租约，旧绑定立即失效",
		"  unblock <id> | retry <id> [--force]",
		"  cancel <id> [--token T] [--owner O] [--force] [--notify-session SID] [--notify-label LABEL]",
		"  dep add|rm <id> <depId>",
		"  resource set <key> <capacity> | resource list",
		"  probe set <name> --cmd '<shell>' [--timeout 3s] | probe list | probe rm <name>",
		"  check <id>",
		"  config <board> --max-parallel N | --enabled|--disabled | --auto-dispatch on|off | --pointer-file F|none",
		"  reap | brief [--board B]",
		"  review <id> --event N --owner REVIEWER --evidence TEXT  # confirm all writers exited; retain blocked state",
		"  resume <id> --event N  # original Pi session only: /board resume after a pid-gone freeze",
		"  run [--board B|--cwd DIR] [--role R] [--ttl 30m] [--summary TEXT] -- <cmd...>",
	].join("\n");
}

// Only repair one dropped character in an explicit id, never an unrelated id.
function missingOneChar(input, id) {
	if (!input || input.length + 1 !== id.length) return false;
	let i = 0;
	while (i < input.length && input[i] === id[i]) i++;
	return input.slice(i) === id.slice(i + 1);
}

function bindWorker({ positionals, flags, workerAt }, env, now) {
	const [cmd, supplied] = positionals;
	const override = ["token", "force", "session-id", "session-file", "owner", "pid"].some(k => Object.hasOwn(flags, k));
	if (!WORKER_ACTIONS.has(cmd) || override) {
		return inputError("invalid-worker", "--worker requires a worker action, without token, force or identity overrides");
	}
	const binding = new WorkerBinding(flags.worker, env);
	const resolved = binding.resolveTaskId(supplied, now);
	if (!resolved.ok) return resolved;
	const { id } = resolved;
	if (supplied !== undefined && supplied !== id && !missingOneChar(supplied, id)) {
		// Only `note --worker REF <text>` has positional text instead of an id.
		if (cmd !== "note" || workerAt !== 1 || flags.note !== undefined) {
			return inputError("invalid-worker", "task id does not match the worker binding");
		}
		positionals.splice(1, 0, id);
	} else {
		positionals[1] = id;
	}
	flags.token = binding;
}

async function runWrapped(positionals, flags, env, opts = {}) {
	const sep = positionals.indexOf("--");
	const id = positionals[0];
	if (!id) {
		// `--` 被 parseArgv 吃进 positionals 之前时，cmd 在 flags? 不会；这里只处理 [cmd...]
	}
	// parseArgv 在 `--` 处把之后的全部放进 positionals（`--` 本身不保留），所以命令从 positionals[1] 开始。
	const cmd = positionals.slice(1);
	if (!cmd.length) return inputError("invalid-input", "run requires a command after --");
	const identity = actorIdentity(flags, env, { pidOverride: process.pid });
	const claimed = claimTask(
		{
			id: flags.task,
			board: flags.board,
			cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault),
			role: flags.role,
			ttl: flags.ttl,
			force: flags.force === true,
			...identity,
		},
		{ env },
	);
	if (!claimed.ok) return claimed;
	const t = claimed.task;
	const child = spawn(cmd[0], cmd.slice(1), {
		cwd: t.cwd,
		env: { ...env, TASK_ID: t.id, TASK_ATTEMPT: String(claimed.attempt), TASK_TOKEN: claimed.token },
		stdio: "inherit",
	});
	const ttlMs = claimed.ttlSec * 1000;
	const timer = setInterval(() => {
		try {
			heartbeatTask(t.id, claimed.token, { env, ttl: Math.max(10, Math.floor(claimed.ttlSec)) });
		} catch {
			/* best effort */
		}
	}, Math.max(1000, Math.floor(ttlMs / 3)));
	timer.unref?.();
	const { code, signal } = await new Promise((resolve) => {
		child.on("error", (error) => resolve({ code: 127, signal: null, error }));
		child.on("exit", (codeArg, signalArg) => resolve({ code: codeArg ?? 1, signal: signalArg }));
	});
	clearInterval(timer);
	if (code === 0) {
		const evidence = [`taskboard run exit 0: ${cmd.join(" ")}`];
		const done = completeTask(
			t.id,
			claimed.token,
			{
				gate: String(t.acceptance ?? "").trim() ? "pass" : "unverified",
				summary: flags.summary ?? `run exit 0: ${cmd.join(" ")}`,
				evidence,
			},
			{ env },
		);
		return done;
	}
	const failed = failTask(
		t.id,
		claimed.token,
		{ error: flags.summary ?? `run exit ${code}${signal ? ` (${signal})` : ""}: ${cmd.join(" ")}` },
		{ env },
	);
	return failed;
}

function cliFail(stderr) {
	return { __cliResponse: { code: 2, stdout: "", stderr } };
}

/** 命令 handler 表：每个 handler 返回 core 结果，或 `cliFail(...)` 提前返回退出码 2。 */
const COMMANDS = {
	inbox({ flags, opts, env, now }) {
		return workspaceInbox({ cwd: flags.cwd ?? opts.workspace, board: flags.board, recent: flags.recent, offset: flags.offset, all: flags.all === true }, { env, now });
	},
	ack({ id, flags, opts, env, now }) {
		return workspaceInbox({ cwd: flags.cwd ?? opts.workspace, board: flags.board, ack: id ?? "" }, { env, now });
	},
	create({ flags, positionals, identity, env, now, opts }) {
		const title = flags.title ?? positionals[1];
		if (!title) return cliFail("create requires <title>\n");
		const deps = [...(Array.isArray(flags.dep) ? flags.dep : flags.dep ? [flags.dep] : []), ...(flags.deps ? String(flags.deps).split(",") : [])]
			.flat()
			.map((s) => String(s).trim())
			.filter(Boolean);
		const constraints = [...toArray(flags.require), ...toArray(flags.constraint)];
		return createTask(
			{
				title,
				cwd: flags.cwd ?? (flags["scope-dir"] !== undefined ? opts.workspace : opts.cwdDefault),
				originCwd: opts.workspace,
				scopeDir: flags["scope-dir"],
				model: flags.model,
				board: flags.board,
				spec: flags.spec,
				specFile: flags["spec-file"],
				acceptance: flags.acceptance,
				role: flags.role,
				deps,
				locks: flags.lock,
				...(flags.require !== undefined || flags.constraint !== undefined ? { constraints } : {}),
				priority: flags.priority,
				level: flags.level,
				dueAt: flags["due-at"],
				expiresAt: flags["expires-at"],
				draft: flags.draft === true,
				key: flags.key,
				maxAttempts: flags["max-attempts"],
				rounds: flags.rounds,
				notifySession: flags["notify-session"],
				notifyLabel: flags["notify-label"],
				...identity,
			},
			{ env, now },
		);
	},
	list({ flags, env, now, opts }) {
		return listTasks(
			{
				board: flags.board,
				cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault),
				state: flags.state,
				intent: flags.intent,
				role: flags.role,
				level: flags.level,
				ready: flags.ready === true,
				dispatchable: flags.dispatchable === true,
				new: flags.new === true,
				all: flags.all === true,
				due: flags.due === true || flags.overdue === true,
				stale: flags.stale === true,
				archived: flags.archived === true,
			},
			{ env, now },
		);
	},
	show({ id, env, now }) {
		if (!id) return cliFail("show requires <id>\n");
		return showTask(id, { env, now });
	},
	report({ id, flags, identity, env, now }) {
		if (!id) return cliFail("report requires <id>\n");
		return readTaskReport(
			id,
			{
				pick: flags.pick !== undefined ? Number(flags.pick) : undefined,
				maxBytes: flags["max-bytes"] !== undefined ? Number(flags["max-bytes"]) : undefined,
				truncate: flags.truncate,
				strict: flags.strict === true,
				allowDegraded: flags["allow-degraded"] === true,
			},
			{ env, now, ownSessionId: identity.sessionId, ownSessionFile: identity.sessionFile },
		);
	},
	update({ id, flags, identity, env, now }) {
		if (!id) return cliFail("update requires <id>\n");
		const input = {};
		if (flags.model !== undefined) input.model = flags.model;
		if (flags.level !== undefined) input.level = flags.level;
		if (flags.priority !== undefined) input.priority = flags.priority;
		if (flags.title !== undefined) input.title = flags.title;
		if (flags["due-at"] !== undefined) input.dueAt = flags["due-at"];
		if (flags["expires-at"] !== undefined) input.expiresAt = flags["expires-at"];
		if (flags.acceptance !== undefined) input.acceptance = flags.acceptance;
		if (flags.require !== undefined || flags.constraint !== undefined) input.constraints = [...toArray(flags.require), ...toArray(flags.constraint)];
		input.actor = identity.owner;
		return updateTask(id, input, { env, now });
	},
	rotate({ flags, identity, env, now, opts }) {
		return rotateTasks(
			{
				board: flags.board,
				cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault),
				keep: flags.keep,
				olderThan: flags["older-than"],
				actor: identity.owner,
			},
			{ env, now },
		);
	},
	index({ flags, env, now, opts }) {
		const mode = flags.check === true ? "check" : flags["dry-run"] === true ? "dry-run" : "write";
		const scopeCwd = flags.cwd ?? opts.cwdDefault;
		return pointerCommand({
			env,
			now,
			board: flags.board ?? (scopeCwd ? boardForCwd(scopeCwd) : null),
			file: flags.file,
			recent: flags.recent !== undefined ? Number(flags.recent) : 10,
			mode,
		});
	},
	async dispatch({ flags, identity, env, now, opts }) {
		const transport = flags.transport ?? "auto";
		return dispatchTasks(
			{
				board: flags.board,
				cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault),
				limit: flags.limit,
				model: flags.model,
				dryRun: flags["dry-run"] === true,
				transport,
				originCwd: opts.workspace,
				pid: identity.pid,
				sessionId: identity.sessionId,
				owner: identity.owner,
			},
			{ env, now },
		);
	},
	promote({ id, identity, env, now }) {
		if (!id) return cliFail("promote requires <id>\n");
		return promoteTask(id, { env, now, actor: identity.owner });
	},
	async claim({ id, flags, identity, env, now, opts }) {
		const waitSec = flags.wait !== undefined ? Math.max(0, Math.min(3600, Number(flags.wait) || 0)) : 0;
		const deadline = Date.now() + waitSec * 1000;
		const startedAt = Date.now();
		const explicitId = flags.task ?? (id && /^t-/.test(id) ? id : undefined);
		let lastWaitNoticeAt = 0;
		for (;;) {
			const result = claimTask(
				{
					id: explicitId,
					board: flags.board,
					// 显式 id 不再隐式叠加 cwdDefault；显式 --cwd 仍传给 core 做板一致性校验。
					cwd: flags.cwd ?? (flags.board || explicitId ? undefined : opts.cwdDefault),
					role: flags.role,
					ttl: flags.ttl,
					force: flags.force === true,
					...identity,
				},
				{ env, now },
			);
			if (result.ok || !["no-ready", "resource-blocked"].includes(result.reason) || Date.now() >= deadline) return result;
			if (Date.now() - lastWaitNoticeAt >= CLAIM_WAIT_HEARTBEAT_MS) {
				lastWaitNoticeAt = Date.now();
				process.stderr.write(`taskboard: waiting for a ready task (${Math.floor((lastWaitNoticeAt - startedAt) / 1000)}s/${waitSec}s)\n`);
			}
			await new Promise((r) => setTimeout(r, 500));
		}
	},
	heartbeat({ id, flags, env, now }) {
		if (!id || !flags.token) return cliFail("heartbeat requires <id> --token T\n");
		return heartbeatTask(id, flags.token, { env, now, ttl: flags.ttl });
	},
	progress({ id, flags, env, now }) {
		if (!id || !flags.token) return cliFail("progress requires <id> --token T\n");
		return progressTask(id, flags.token, { percent: flags.percent, note: flags.note, checkpoints: flags.checkpoints, expectedVersion: flags["expected-version"] }, { env, now });
	},
	note({ id, flags, positionals, env, now }) {
		if (!id || !flags.token) return cliFail("note requires <id> --token T <text>\n");
		const text = flags.note ?? positionals.slice(2).join(" ");
		return progressTask(id, flags.token, { note: text, expectedVersion: flags["expected-version"] }, { env, now });
	},
	advance({ id, flags, env, now }) {
		return advanceTask(id, flags.token, {
			intent: flags.intent, summary: flags.summary, evidence: flags.evidence, next: flags.next,
			percent: flags.percent, checkpoints: flags.checkpoints, expectedVersion: flags["expected-version"], force: flags.force,
		}, { env, now });
	},
	continue({ id, flags, identity, env, now }) {
		return continueTask(id, {
			eventId: Number(flags.event), rounds: flags.rounds, expectedVersion: flags["expected-version"],
			actor: identity.owner, force: flags.force, token: flags.token,
		}, { env, now });
	},
	done({ id, flags, identity, env, now }) {
		if (!id || (!flags.token && flags.force !== true)) return cliFail("done requires <id> --token T (or --force)\n");
		return completeTask(
			id,
			flags.token,
			{
				gate: flags.gate,
				summary: flags.summary,
				evidence: flags.evidence,
				artifacts: flags.artifact,
				result: readResultFile(flags["result-file"]),
				notifySession: flags["notify-session"],
				notifyLabel: flags["notify-label"],
				force: flags.force === true,
				actor: identity.owner,
				expectedVersion: flags["expected-version"],
			},
			{ env, now },
		);
	},
	fail({ id, flags, identity, env, now }) {
		if (!id || (!flags.token && flags.force !== true)) return cliFail("fail requires <id> --token T (or --force)\n");
		return failTask(
			id,
			flags.token,
			{
				error: flags.error ?? flags.summary,
				notifySession: flags["notify-session"],
				notifyLabel: flags["notify-label"],
				force: flags.force === true,
				actor: identity.owner,
				expectedVersion: flags["expected-version"],
			},
			{ env, now },
		);
	},
	block({ id, flags, env, now }) {
		if (!id || !flags.token) return cliFail("block requires <id> --token T\n");
		return blockTask(
			id,
			flags.token,
			{ needs: flags.needs, notifySession: flags["notify-session"], notifyLabel: flags["notify-label"], expectedVersion: flags["expected-version"] },
			{ env, now },
		);
	},
	release({ id, flags, identity, env, now }) {
		if (!id || (!flags.token && flags.force !== true)) return cliFail("release requires <id> --token T (or --force)\n");
		return releaseTask(id, flags.token, { env, now, force: flags.force === true, actor: identity.owner, expectedVersion: flags["expected-version"] });
	},
	handoff({ id, flags, env, now }) {
		if (!id || !flags.token) return cliFail("handoff requires <id> --token T [--ttl 30m] [--owner O] [--expected-version N]\n");
		return handoffTask(id, flags.token, {
			ttl: flags.ttl,
			owner: flags.owner,
			expectedVersion: flags["expected-version"],
		}, { env, now });
	},
	unblock({ id, identity, env, now }) {
		if (!id) return cliFail("unblock requires <id>\n");
		return reopenTask(id, "unblock", { env, now, actor: identity.owner });
	},
	retry({ id, flags, identity, env, now }) {
		if (!id) return cliFail("retry requires <id>\n");
		return reopenTask(id, "retry", { env, now, actor: identity.owner, force: flags.force === true });
	},
	cancel({ id, flags, identity, env, now }) {
		if (!id) return cliFail("cancel requires <id>\n");
		return cancelTask(
			id,
			{
				token: flags.token,
				owner: identity.owner,
				force: flags.force === true,
				notifySession: flags["notify-session"],
				notifyLabel: flags["notify-label"],
			},
			{ env, now },
		);
	},
	dep({ positionals, identity, env, now }) {
		const action = positionals[1];
		const taskId = positionals[2];
		const depId = positionals[3];
		if (!["add", "rm"].includes(action) || !taskId || !depId) return cliFail("dep add|rm <id> <depId>\n");
		return depTask(taskId, depId, action, { env, now, actor: identity.owner });
	},
	resource({ positionals, env, now }) {
		const sub = positionals[1];
		if (sub === "set") return setResourceCapacity(positionals[2], positionals[3], { env, now });
		if (sub === "list" || !sub) return listResources({ env, now });
		return cliFail("resource set <key> <capacity> | resource list\n");
	},
	probe({ positionals, flags, env, now, opts }) {
		const sub = positionals[1];
		const name = positionals[2];
		const scope = { board: flags.board, cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault) };
		if (sub === "set") {
			if (!name || flags.cmd === undefined) return cliFail("probe set <name> --cmd '<shell>' [--timeout 3s]\n");
			return setResourceProbe(name, { ...scope, cmd: flags.cmd, timeout: flags.timeout }, { env, now });
		}
		if (sub === "rm" || sub === "remove") {
			if (!name) return cliFail("probe rm <name>\n");
			return removeResourceProbe(name, scope, { env, now });
		}
		if (sub === "list" || !sub) return listResourceProbes(scope, { env, now });
		return cliFail("probe set <name> --cmd '<shell>' | probe list | probe rm <name>\n");
	},
	check({ id, env, now }) {
		if (!id) return cliFail("check requires <id>\n");
		return checkTask(id, { env, now });
	},
	config({ positionals, flags, env, now }) {
		const board = positionals[1];
		if (!board) return cliFail("config <board> --max-parallel N | --enabled | --disabled\n");
		return setBoardConfig(
			board,
			{
				maxParallel: flags["max-parallel"],
				enabled: flags.enabled === true ? true : flags.disabled === true ? false : undefined,
				autoDispatch: flags["auto-dispatch"],
				pointerFile: flags["pointer-file"],
			},
			{ env, now },
		);
	},
	review({ id, flags, env, now }) {
		if (!id || !flags.owner || !flags.evidence) return cliFail("review requires <id> --event N --owner REVIEWER --evidence TEXT\n");
		return reviewTask(id, { eventId: Number(flags.event), actor: flags.owner, evidence: flags.evidence.join("; ") }, { env, now });
	},
	resume({ id, flags, env, now, opts }) {
		if (!id || flags.event === undefined) return cliFail("resume requires <id> --event N\n");
		if (!opts.hostIdentity) {
			return inputError("host-required", "resume must be invoked from the original Pi session (/board resume <id> --event N)");
		}
		return resumeTask(id, { eventId: Number(flags.event), host: opts.hostIdentity }, { env, now });
	},
	reap({ flags, env, now }) {
		return reapExpired({ env, now, force: flags.force === true });
	},
	reclaim({ id, flags, identity, env, now }) {
		if (!id) return cliFail("reclaim requires <id> --expected-version N\n");
		return reclaimTask(id, { expectedVersion: flags["expected-version"], actor: identity.owner, env, now });
	},
	brief({ flags, env, now, opts }) {
		return brief({
			env,
			now,
			board: flags.board,
			cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault),
		});
	},
	async run(ctx) {
		return runWrapped(ctx.positionals, ctx.flags, ctx.env, ctx.opts);
	},

};

function formatCommandResult(cmd, result) {
	switch (cmd) {
		case "inbox":
		case "ack":
			return formatInbox(result);
		case "create":
			return `created ${result.task.id} state=${result.task.state} board=${result.task.board}${result.idempotent_replay ? " (replay)" : ""}`;
		case "list":
			return formatListText(result);
		case "show":
			return formatShowText(result);
		case "report":
			return result.text ?? JSON.stringify(result);
		case "dispatch":
			return formatDispatchText(result);
		case "claim":
			return formatClaimText(result);
		case "heartbeat":
			return `heartbeat ${result.id} attempt=${result.attempt} expires=${result.expiresAt}`;
		case "progress":
		case "note":
			return `task ${result.task.id} progress=${result.task.progress}% state=${result.task.state}`;
		case "advance":
		case "done":
		case "fail":
		case "run":
			return formatResultText(result);
		case "block":
			return `blocked ${result.task.id} needs=${result.task.needs}`;
		case "resume":
			return `resumed ${result.task.id} attempt=${result.task.attempt} expires=${result.expiresAt} worker=${result.workerRef} brief=${result.briefFile}`;
		case "handoff":
			return `handoff ${result.task.id} attempt=${result.attempt} token=${result.token} expires=${result.expiresAt}`;
		case "review":
		case "release":
		case "continue":
		case "promote":
		case "unblock":
		case "retry":
		case "cancel":
		case "dep":
		case "update":
			return `task ${result.task.id} state=${result.task.state}`;
		case "rotate":
			return `rotated ${result.count}${result.count ? `: ${result.rotated.join(", ")}` : ""} (keep=${result.policy.keep} older-than=${result.policy.olderDays}d)`;
		case "index":
			return result.dryRun
				? result.changed
					? result.diff.trimEnd()
					: `(no change) ${result.file}`
				: result.changed
					? `updated ${result.file} (${result.bytes} bytes)`
					: `(no change) ${result.file}`;
		case "resource":
			return result.resources
				? result.resources.map((r) => `${r.resource} used=${r.used}/${r.capacity} free=${r.free}`).join("\n") || "(no resources)"
				: `resource ${result.resource} capacity=${result.capacity}`;
		case "probe":
			if (result.probes) return result.probes.map((p) => `${p.name} timeout=${p.timeout_ms}ms cmd=${p.cmd}`).join("\n") || "(no probes)";
			if (result.removed) return `removed probe ${result.removed} (board ${result.board})`;
			return `probe ${result.probe.name} board=${result.board} timeout=${result.probe.timeout_ms}ms`;
		case "check":
			return `ok ${result.task_id} constraints=${result.constraints.map((c) => c.spec).join(",") || "-"}`;
		case "config":
			return `board ${result.board} max_parallel=${result.config.max_parallel} enabled=${result.config.enabled} auto_dispatch=${result.config.auto_dispatch ?? 0}${result.config.pointer_file ? ` pointer_file=${result.config.pointer_file}` : ""}`;
		case "reap":
			return `reaped ${result.reaped.length}${result.reaped.length ? `: ${result.reaped.map((r) => `${r.task_id}(${r.reason})`).join(", ")}` : ""}`;
		case "reclaim":
			return `reclaimed ${result.task.id} state=${result.task.state} reason=${result.reaped.reason}`;
		case "brief":
			return result.line;
		default:
			return JSON.stringify(result);
	}
}

export async function main(argv, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now; // Keep production clocks live through probes, spawn and SQLite lock waits.
	// 默认把缺省作用域钉在当前工作目录，避免 `taskboard list/brief/claim` 在 CLI 直跑时落到全库各板。
	opts = { ...opts, cwdDefault: opts.cwdDefault ?? process.cwd() };
	const parsed = parseArgv(argv);
	if (parsed.error) return { code: 2, stdout: "", stderr: `${parsed.error}\n${usage()}\n` };
	const { positionals, flags } = parsed;
	const asJson = flags.json === true;
	const cmd = positionals[0];
	if (!cmd || cmd === "help" || flags.help === true) {
		return { code: 0, stdout: `${usage()}\n`, stderr: "" };
	}
	if (flags.watchOnly) return { code: 2, stdout: "", stderr: "unexpected flag\n" };
	const handler = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : null;
	if (!handler) return { code: 2, stdout: "", stderr: `unknown command: ${cmd}\n${usage()}\n` };
	try {
		if (hasMemberInput(flags)) {
			const err = retiredMembers();
			return { code: err.exitCode, stdout: asJson ? JSON.stringify(err) + "\n" : "", stderr: asJson ? "" : err.message + "\n" };
		}
		if (flags.model !== undefined && !["create", "update", "dispatch"].includes(cmd)) {
			const err = inputError("invalid-model", "--model is only valid for create, update and dispatch");
			return { code: 2, stdout: asJson ? JSON.stringify(err) + "\n" : "", stderr: asJson ? "" : err.message + "\n" };
		}
		const invalid = invalidRoundArgs(cmd, flags);
		if (invalid) {
			const err = inputError("invalid-round", invalid);
			return { code: 2, stdout: asJson ? JSON.stringify(err) + "\n" : "", stderr: asJson ? "" : err.message + "\n" };
		}
		const identity = actorIdentity(flags, env);
		if (["create", "dispatch", "inbox", "ack"].includes(cmd)) {
			opts.workspace ??= callerWorkspace(env, opts.cwdDefault);
		}
		if (Object.hasOwn(flags, "worker")) {
			const err = bindWorker(parsed, env, now);
			if (err) return { code: err.exitCode, stdout: asJson ? JSON.stringify(err) + "\n" : "", stderr: asJson ? "" : err.message + "\n" };
		}
		const outcome = await handler({ env, now, opts, positionals, flags, identity, id: positionals[1], asJson });
		if (outcome && typeof outcome === "object" && Object.hasOwn(outcome, "__cliResponse")) return outcome.__cliResponse;
		const result = outcome;
		if (!result) return { code: 4, stdout: "", stderr: "internal: no result\n" };
		// 与扩展工具共用同一补槽入口：headless worker 用 CLI done/fail/block 收口后也能按依赖链自动接力。
		const autoResult = cmd === "create" && flags.draft === true ? null : await autoDispatchAfterWrite(
			{
				action: cmd,
				result,
				identity,
				...(flags.limit !== undefined ? { limit: flags.limit } : {}),
				...(flags.transport !== undefined ? { transport: flags.transport } : {}),
				...(flags["dry-run"] === true ? { dryRun: true } : {}),
			},
			{ env, now },
		);
		if (autoResult) {
			result.autoDispatch = autoResult;
			if (result.task?.id && (["advance", "continue"].includes(cmd) || autoResult.dispatched?.some((d) => d.taskId === result.task.id))) {
				try {
					const shown = showTask(result.task.id, { env, now });
					if (shown?.ok) result.task = shown.task;
				} catch {
					/* best effort refresh */
				}
			}
		}
		if (asJson) {
			return { code: result.ok ? 0 : result.exitCode ?? 3, stdout: `${JSON.stringify(result)}\n`, stderr: "" };
		}
		if (!result.ok) {
			return { code: result.exitCode ?? 3, stdout: "", stderr: `${result.reason}: ${result.message}\n` };
		}
		return { code: 0, stdout: `${formatCommandResult(cmd, result)}\n`, stderr: "" };
	} catch (error) {
		const response = envError("internal-error", String(error?.message ?? error));
		if (asJson) return { code: 4, stdout: `${JSON.stringify(response)}\n`, stderr: "" };
		return { code: 4, stdout: "", stderr: `taskboard internal error: ${response.message}\n` };
	}
}

export { ROLES, STATES, parseTtlSec };
