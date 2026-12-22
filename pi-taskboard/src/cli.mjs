// cli.mjs —— taskboard CLI（与 pi 工具共用 core.mjs）。退出码 0/2/3/4；--json 单行输出。
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import { procStart } from "pi-plugin-kit";

import {
	addTaskMember,
	blockTask,
	brief,
	cancelTask,
	claimTask,
	completeTask,
	createTask,
	depTask,
	failTask,
	formatClaimText,
	formatListText,
	formatResultText,
	formatShowText,
	heartbeatTask,
	listResources,
	listTaskMembers,
	listTasks,
	parseTtlSec,
	progressTask,
	promoteTask,
	reapExpired,
	releaseTask,
	removeTaskMember,
	reopenTask,
	rotateTasks,
	setBoardConfig,
	setResourceCapacity,
	showTask,
	updateTask,
	boardForCwd,
	LEVELS,
	ROLES,
	STATES,
} from "./core.mjs";
import { pointerCommand } from "./pointer.mjs";
import { pumpOnce } from "./pump.mjs";
import { bootUsage, runBoot } from "./boot.mjs";
import { envError, inputError } from "./errors.mjs";

const BOOLEAN_FLAGS = new Set([
	"json",
	"draft",
	"ready",
	"all",
	"new",
	"force",
	"dry-run",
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
	"no-list",
	"validate",
]);
const REPEAT_FLAGS = new Set(["evidence", "artifact", "lock", "dep"]);

export function parseArgv(argv) {
	const positionals = [];
	const flags = {};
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
			if (REPEAT_FLAGS.has(key)) {
				flags[key] = [...(Array.isArray(flags[key]) ? flags[key] : flags[key] ? [flags[key]] : []), value];
			} else {
				flags[key] = value;
			}
			continue;
		}
		positionals.push(tok);
	}
	return { positionals, flags };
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
	// CLI 默认 pid=null 时 owner 仍需非空（created_by / 事件 actor / lease owner 均依赖它）。
	const owner = flags.owner || sessionId || (pid === null ? "cli" : `pid:${pid}`);
	return {
		pid,
		sessionId,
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
		"  create <title> --cwd DIR [--board B] [--spec TEXT] [--spec-file F] [--acceptance TEXT] [--role worker|researcher|reviewer]",
		"                 [--dep ID]... [--lock key[:n]]... [--priority N] [--level p0|p1|p2|p3] [--members '<JSON array>']",
		"                 [--due-at ISO|YYYY-MM-DD] [--expires-at ISO|YYYY-MM-DD] [--max-attempts N] [--draft] [--key K]",
		"                 [--notify-session SID] [--notify-label LABEL]",
		"  list [--board B|--cwd DIR] [--state S] [--ready] [--new] [--all] [--level pN] [--due] [--stale] [--archived]",
		"  update <id> [--level pN] [--priority N] [--due-at WHEN|none] [--expires-at WHEN|none] [--title T] [--acceptance TEXT]",
		"  rotate [--board B|--cwd DIR] [--keep N] [--older-than DAYS]",
		"  index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]",
		"  show <id>",
		"  promote <id>",
		"  claim [<id>] [--board B|--cwd DIR] [--role R] [--member ID] [--ttl 30m] [--reserve TOKEN] [--force] [--wait SEC] [--pid N]",
		"  heartbeat <id> [--member ID] --token T [--ttl 30m]",
		"  progress <id> [--member ID] --token T [--percent N] [--note TEXT] [--checkpoints '<JSON array>']",
		"  note <id> [--member ID] --token T <text>",
		"  done <id> [--member ID] --token T [--gate pass|fail|unverified] [--summary TEXT] [--evidence E]... [--artifact A]... [--result-file F]",
		"           [--notify-session SID] [--notify-label LABEL]",
		"  fail <id> [--member ID] --token T --error TEXT [--notify-session SID] [--notify-label LABEL]",
		"  block <id> [--member ID] --token T --needs TEXT [--notify-session SID] [--notify-label LABEL]",
		"  release <id> [--member ID] --token T",
		"  unblock <id> | retry <id>",
		"  cancel <id> [--member ID] [--token T] [--owner O] [--force] [--notify-session SID] [--notify-label LABEL]",
		"  member add <id> <memberId> [--cwd DIR] [--role R] [--acceptance TEXT] [--lock key[:n]]... [--max-attempts N]",
		"  member rm <id> <memberId> | member list <id>",
		"  dep add|rm <id> <depId>",
		"  resource set <key> <capacity> | resource list",
		"  config <board> --max-parallel N | --enabled|--disabled | --pointer-file F|none",
		"  reap | brief [--board B] | pump --once [--dry-run]",
		"  boot [--tick boot|schedule|all] [--dry-run|--validate] [--json] [--config F] [--state F] [--list-file F] [--aliases-file F] [--no-list]",
		"       [--wait-ready 60s] [--desktop-grace 5m] [--port N]",
		"  run [--board B|--cwd DIR] [--role R] [--ttl 30m] [--summary TEXT] -- <cmd...>",
	].join("\n");
}

function findTaskId(positionals) {
	const id = positionals[0];
	if (!id) return null;
	return /^t-[0-9a-z-]+$/i.test(id) || id.length > 0 ? String(id) : null;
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
	create({ flags, positionals, identity, env, now, opts }) {
		const title = flags.title ?? positionals[1];
		if (!title) return cliFail("create requires <title>\n");
		const deps = [...(Array.isArray(flags.dep) ? flags.dep : flags.dep ? [flags.dep] : []), ...(flags.deps ? String(flags.deps).split(",") : [])]
			.flat()
			.map((s) => String(s).trim())
			.filter(Boolean);
		return createTask(
			{
				title,
				cwd: flags.cwd ?? opts.cwdDefault ?? process.cwd(),
				board: flags.board,
				spec: flags.spec,
				specFile: flags["spec-file"],
				acceptance: flags.acceptance,
				role: flags.role,
				deps,
				locks: flags.lock,
				members: flags.members,
				priority: flags.priority,
				level: flags.level,
				dueAt: flags["due-at"],
				expiresAt: flags["expires-at"],
				draft: flags.draft === true,
				key: flags.key,
				maxAttempts: flags["max-attempts"],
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
				role: flags.role,
				level: flags.level,
				ready: flags.ready === true,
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
	update({ id, flags, identity, env, now }) {
		if (!id) return cliFail("update requires <id>\n");
		const input = {};
		if (flags.level !== undefined) input.level = flags.level;
		if (flags.priority !== undefined) input.priority = flags.priority;
		if (flags.title !== undefined) input.title = flags.title;
		if (flags["due-at"] !== undefined) input.dueAt = flags["due-at"];
		if (flags["expires-at"] !== undefined) input.expiresAt = flags["expires-at"];
		if (flags.acceptance !== undefined) input.acceptance = flags.acceptance;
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
	index({ flags, env, now }) {
		const mode = flags.check === true ? "check" : flags["dry-run"] === true ? "dry-run" : "write";
		return pointerCommand({
			env,
			now,
			board: flags.board ?? (flags.cwd ? boardForCwd(flags.cwd) : null),
			file: flags.file,
			recent: flags.recent !== undefined ? Number(flags.recent) : 10,
			mode,
		});
	},
	promote({ id, identity, env, now }) {
		if (!id) return cliFail("promote requires <id>\n");
		return promoteTask(id, { env, now, actor: identity.owner });
	},
	async claim({ id, flags, identity, env, now, opts }) {
		const waitSec = flags.wait !== undefined ? Math.max(0, Math.min(3600, Number(flags.wait) || 0)) : 0;
		const deadline = Date.now() + waitSec * 1000;
		for (;;) {
			const result = claimTask(
				{
					id: flags.task ?? (id && !flags.board && /^t-/.test(id) ? id : undefined),
					board: flags.board,
					cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault),
					role: flags.role,
					ttl: flags.ttl,
					reserve: flags.reserve,
					member: flags.member,
					force: flags.force === true,
					...identity,
				},
				{ env, now },
			);
			if (result.ok || result.reason !== "no-ready" || Date.now() >= deadline) return result;
			await new Promise((r) => setTimeout(r, 500));
		}
	},
	heartbeat({ id, flags, env, now }) {
		if (!id || !flags.token) return cliFail("heartbeat requires <id> --token T\n");
		return heartbeatTask(id, flags.token, { env, now, ttl: flags.ttl, member: flags.member });
	},
	progress({ id, flags, env, now }) {
		if (!id || !flags.token) return cliFail("progress requires <id> --token T\n");
		return progressTask(id, flags.token, { percent: flags.percent, note: flags.note, checkpoints: flags.checkpoints }, { env, now, member: flags.member });
	},
	note({ id, flags, positionals, env, now }) {
		if (!id || !flags.token) return cliFail("note requires <id> --token T <text>\n");
		const text = flags.note ?? positionals.slice(2).join(" ");
		return progressTask(id, flags.token, { note: text }, { env, now, member: flags.member });
	},
	done({ id, flags, env, now }) {
		if (!id || !flags.token) return cliFail("done requires <id> --token T\n");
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
			},
			{ env, now, member: flags.member },
		);
	},
	fail({ id, flags, env, now }) {
		if (!id || !flags.token) return cliFail("fail requires <id> --token T\n");
		return failTask(
			id,
			flags.token,
			{ error: flags.error ?? flags.summary, notifySession: flags["notify-session"], notifyLabel: flags["notify-label"] },
			{ env, now, member: flags.member },
		);
	},
	block({ id, flags, env, now }) {
		if (!id || !flags.token) return cliFail("block requires <id> --token T\n");
		return blockTask(
			id,
			flags.token,
			{ needs: flags.needs, notifySession: flags["notify-session"], notifyLabel: flags["notify-label"] },
			{ env, now, member: flags.member },
		);
	},
	release({ id, flags, env, now }) {
		if (!id || !flags.token) return cliFail("release requires <id> --token T\n");
		return releaseTask(id, flags.token, { env, now, member: flags.member });
	},
	unblock({ id, identity, env, now }) {
		if (!id) return cliFail("unblock requires <id>\n");
		return reopenTask(id, "unblock", { env, now, actor: identity.owner });
	},
	retry({ id, identity, env, now }) {
		if (!id) return cliFail("retry requires <id>\n");
		return reopenTask(id, "retry", { env, now, actor: identity.owner });
	},
	cancel({ id, flags, identity, env, now }) {
		if (!id) return cliFail("cancel requires <id>\n");
		return cancelTask(
			id,
			{
				token: flags.token,
				member: flags.member,
				owner: identity.owner,
				force: flags.force === true,
				notifySession: flags["notify-session"],
				notifyLabel: flags["notify-label"],
			},
			{ env, now, member: flags.member },
		);
	},
	member({ positionals, flags, identity, env, now }) {
		const sub = positionals[1];
		const taskId = positionals[2];
		const memberId = positionals[3];
		if (sub === "list") {
			if (!taskId) return cliFail("member list requires <id>\n");
			return listTaskMembers(taskId, { env, now });
		}
		if (sub === "add") {
			if (!taskId || !memberId) return cliFail("member add requires <id> <memberId>\n");
			return addTaskMember(
				taskId,
				memberId,
				{
					cwd: flags.cwd,
					role: flags.role,
					acceptance: flags.acceptance,
					locks: flags.lock,
					maxAttempts: flags["max-attempts"],
				},
				{ env, now, actor: identity.owner },
			);
		}
		if (sub === "rm") {
			if (!taskId || !memberId) return cliFail("member rm requires <id> <memberId>\n");
			return removeTaskMember(taskId, memberId, { env, now, actor: identity.owner });
		}
		return cliFail("member add|rm|list ...\n");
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
	config({ positionals, flags, env, now }) {
		const board = positionals[1];
		if (!board) return cliFail("config <board> --max-parallel N | --enabled | --disabled\n");
		return setBoardConfig(
			board,
			{
				maxParallel: flags["max-parallel"],
				enabled: flags.enabled === true ? true : flags.disabled === true ? false : undefined,
				pointerFile: flags["pointer-file"],
			},
			{ env, now },
		);
	},
	reap({ env, now }) {
		return reapExpired({ env, now });
	},
	brief({ flags, env, now, opts }) {
		return brief({
			env,
			now,
			board: flags.board,
			cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault),
		});
	},
	async pump({ flags, env, now }) {
		const result = pumpOnce({ env, now, dryRun: flags["dry-run"] === true });
		// opt-in 唤醒是异步的：结单前 await 并在 result 上写回汇总（--json 才含 wake；退出码仍以派发为准）。
		if (result.wake && typeof result.wake.then === "function") {
			const wake = await result.wake;
			Object.defineProperty(result, "wake", { value: wake, enumerable: true, writable: true, configurable: true });
		}
		return result;
	},
	async run(ctx) {
		return runWrapped(ctx.positionals, ctx.flags, ctx.env, ctx.opts);
	},
	async boot({ flags, env, opts, asJson }) {
		return {
			__cliResponse: await runBoot({
				tick: flags.tick ?? "all",
				dryRun: flags["dry-run"] === true,
				validate: flags.validate === true,
				json: asJson,
				config: flags.config ?? null,
				state: flags.state ?? null,
				waitReady: flags["wait-ready"] ?? null,
				desktopGrace: flags["desktop-grace"] ?? null,
				port: flags.port ?? null,
				listFile: flags["list-file"] ?? null,
				aliasesFile: flags["aliases-file"] ?? null,
				noList: flags["no-list"] === true,
				env,
				now: () => (typeof opts.now === "function" ? opts.now() : opts.now ?? Date.now()),
			}),
		};
	},
};

function formatCommandResult(cmd, result) {
	switch (cmd) {
		case "create":
			return `created ${result.task.id} state=${result.task.state} board=${result.task.board}${result.idempotent_replay ? " (replay)" : ""}`;
		case "list":
			return formatListText(result);
		case "show":
			return formatShowText(result);
		case "claim":
			return formatClaimText(result);
		case "heartbeat":
			return `heartbeat ${result.id} attempt=${result.attempt} expires=${result.expiresAt}`;
		case "progress":
		case "note":
			return `task ${result.task.id} progress=${result.task.progress}% state=${result.task.state}`;
		case "done":
		case "fail":
		case "run":
			return formatResultText(result);
		case "block":
			return `blocked ${result.task.id} needs=${result.task.needs}`;
		case "release":
		case "promote":
		case "unblock":
		case "retry":
		case "cancel":
		case "dep":
		case "update":
			return `task ${result.task.id} state=${result.task.state}`;
		case "member":
			if (Array.isArray(result.members)) {
				return result.members.length
					? result.members.map((m) => `${m.member_id} state=${m.state} attempt=${m.attempt} cwd=${m.cwd}`).join("\n")
					: "(no members)";
			}
			return `member ${result.memberId} ${result.removed ? "removed" : "added"} task=${result.task.id}`;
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
		case "config":
			return `board ${result.board} max_parallel=${result.config.max_parallel} enabled=${result.config.enabled}${result.config.pointer_file ? ` pointer_file=${result.config.pointer_file}` : ""}`;
		case "reap":
			return `reaped ${result.reaped.length}${result.reaped.length ? `: ${result.reaped.map((r) => `${r.task_id}(${r.reason})`).join(", ")}` : ""}`;
		case "brief":
			return result.line;
		case "pump": {
			let text = result.dryRun
				? result.planned.map((p) => `${p.taskId} ${p.action}${p.queueReason ? ` ${p.queueReason}` : ""}`).join("\n") || "(nothing to dispatch)"
				: result.dispatched.map((d) => `${d.taskId} ${d.action}${d.reason ? ` ${d.reason}` : ""}`).join("\n") || "(nothing to dispatch)";
			if (result.wake && typeof result.wake === "object") {
				const w = result.wake;
				text += `\nwake candidates=${w.candidates} attempted=${w.attempted} resumed=${w.resumed} deferred=${w.deferred} failed=${w.failed} rejected=${w.rejected} skipped=${w.skipped}`;
			}
			return text;
		}
		default:
			return JSON.stringify(result);
	}
}

export async function main(argv, opts = {}) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? Date.now();
	const parsed = parseArgv(argv);
	if (parsed.error) return { code: 2, stdout: "", stderr: `${parsed.error}\n${usage()}\n` };
	const { positionals, flags } = parsed;
	const asJson = flags.json === true;
	const cmd = positionals[0];
	if (cmd === "boot" && flags.help === true) {
		return { code: 0, stdout: `${bootUsage()}\n`, stderr: "" };
	}
	if (!cmd || cmd === "help" || flags.help === true) {
		return { code: 0, stdout: `${usage()}\n`, stderr: "" };
	}
	if (flags.watchOnly) return { code: 2, stdout: "", stderr: "unexpected flag\n" };
	const handler = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : null;
	if (!handler) return { code: 2, stdout: "", stderr: `unknown command: ${cmd}\n${usage()}\n` };
	try {
		const identity = actorIdentity(flags, env);
		const outcome = await handler({ env, now, opts, positionals, flags, identity, id: positionals[1], asJson });
		if (outcome && typeof outcome === "object" && Object.hasOwn(outcome, "__cliResponse")) return outcome.__cliResponse;
		const result = outcome;
		if (!result) return { code: 4, stdout: "", stderr: "internal: no result\n" };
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
