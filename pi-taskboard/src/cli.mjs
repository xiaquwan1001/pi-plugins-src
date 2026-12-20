// cli.mjs —— taskboard CLI（与 pi 工具共用 core.mjs）。退出码 0/2/3/4；--json 单行输出。
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import { procStart } from "pi-plugin-kit";

import {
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
	listTasks,
	parseTtlSec,
	progressTask,
	promoteTask,
	reapExpired,
	releaseTask,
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
		"                 [--dep ID]... [--lock key[:n]]... [--priority N] [--level p0|p1|p2|p3]",
		"                 [--due-at ISO|YYYY-MM-DD] [--expires-at ISO|YYYY-MM-DD] [--max-attempts N] [--draft] [--key K]",
		"                 [--notify-session SID] [--notify-label LABEL]",
		"  list [--board B|--cwd DIR] [--state S] [--ready] [--new] [--all] [--level pN] [--due] [--stale] [--archived]",
		"  update <id> [--level pN] [--priority N] [--due-at WHEN|none] [--expires-at WHEN|none] [--title T] [--acceptance TEXT]",
		"  rotate [--board B|--cwd DIR] [--keep N] [--older-than DAYS]",
		"  index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]",
		"  show <id>",
		"  promote <id>",
		"  claim [<id>] [--board B|--cwd DIR] [--role R] [--ttl 30m] [--reserve TOKEN] [--force] [--wait SEC] [--pid N]",
		"  heartbeat <id> --token T [--ttl 30m]",
		"  progress <id> --token T [--percent N] [--note TEXT] [--checkpoints '<JSON array>']",
		"  note <id> --token T <text>",
		"  done <id> --token T [--gate pass|fail|unverified] [--summary TEXT] [--evidence E]... [--artifact A]... [--result-file F]",
		"           [--notify-session SID] [--notify-label LABEL]",
		"  fail <id> --token T --error TEXT [--notify-session SID] [--notify-label LABEL]",
		"  block <id> --token T --needs TEXT [--notify-session SID] [--notify-label LABEL]",
		"  release <id> --token T",
		"  unblock <id> | retry <id>",
		"  cancel <id> [--token T] [--owner O] [--force] [--notify-session SID] [--notify-label LABEL]",
		"  dep add|rm <id> <depId>",
		"  resource set <key> <capacity> | resource list",
		"  config <board> --max-parallel N | --enabled|--disabled | --pointer-file F|none",
		"  reap | brief [--board B] | pump --once [--dry-run]",
		"  boot [--tick boot|schedule|all] [--dry-run] [--json] [--config F] [--state F] [--list-file F] [--aliases-file F] [--no-list]",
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
	try {
		let result;
		const identity = actorIdentity(flags, env);
		const id = positionals[1];
		switch (cmd) {
			case "create": {
				const title = flags.title ?? positionals[1];
				if (!title) return { code: 2, stdout: "", stderr: "create requires <title>\n" };
				const deps = [...(Array.isArray(flags.dep) ? flags.dep : flags.dep ? [flags.dep] : []), ...(flags.deps ? String(flags.deps).split(",") : [])]
					.flat()
					.map((s) => String(s).trim())
					.filter(Boolean);
				result = createTask(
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
				break;
			}
			case "list": {
				result = listTasks(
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
				break;
			}
			case "show": {
				if (!id) return { code: 2, stdout: "", stderr: "show requires <id>\n" };
				result = showTask(id, { env, now });
				break;
			}
			case "update": {
				if (!id) return { code: 2, stdout: "", stderr: "update requires <id>\n" };
				const input = {};
				if (flags.level !== undefined) input.level = flags.level;
				if (flags.priority !== undefined) input.priority = flags.priority;
				if (flags.title !== undefined) input.title = flags.title;
				if (flags["due-at"] !== undefined) input.dueAt = flags["due-at"];
				if (flags["expires-at"] !== undefined) input.expiresAt = flags["expires-at"];
				if (flags.acceptance !== undefined) input.acceptance = flags.acceptance;
				input.actor = identity.owner;
				result = updateTask(id, input, { env, now });
				break;
			}
			case "rotate": {
				result = rotateTasks(
					{
						board: flags.board,
						cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault),
						keep: flags.keep,
						olderThan: flags["older-than"],
						actor: identity.owner,
					},
					{ env, now },
				);
				break;
			}
			case "index": {
				const mode = flags.check === true ? "check" : flags["dry-run"] === true ? "dry-run" : "write";
				result = pointerCommand({
					env,
					now,
					board: flags.board ?? (flags.cwd ? boardForCwd(flags.cwd) : null),
					file: flags.file,
					recent: flags.recent !== undefined ? Number(flags.recent) : 10,
					mode,
				});
				break;
			}
			case "promote": {
				if (!id) return { code: 2, stdout: "", stderr: "promote requires <id>\n" };
				result = promoteTask(id, { env, now, actor: identity.owner });
				break;
			}
			case "claim": {
				const waitSec = flags.wait !== undefined ? Math.max(0, Math.min(3600, Number(flags.wait) || 0)) : 0;
				const deadline = Date.now() + waitSec * 1000;
				for (;;) {
					result = claimTask(
						{
							id: flags.task ?? (id && !flags.board && cmd === "claim" && /^t-/.test(id) ? id : undefined),
							board: flags.board,
							cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault),
							role: flags.role,
							ttl: flags.ttl,
							reserve: flags.reserve,
							force: flags.force === true,
							...identity,
						},
						{ env, now },
					);
					if (result.ok || result.reason !== "no-ready" || Date.now() >= deadline) break;
					await new Promise((r) => setTimeout(r, 500));
				}
				break;
			}
			case "heartbeat": {
				if (!id || !flags.token) return { code: 2, stdout: "", stderr: "heartbeat requires <id> --token T\n" };
				result = heartbeatTask(id, flags.token, { env, now, ttl: flags.ttl });
				break;
			}
			case "progress": {
				if (!id || !flags.token) return { code: 2, stdout: "", stderr: "progress requires <id> --token T\n" };
				result = progressTask(id, flags.token, { percent: flags.percent, note: flags.note, checkpoints: flags.checkpoints }, { env, now });
				break;
			}
			case "note": {
				if (!id || !flags.token) return { code: 2, stdout: "", stderr: "note requires <id> --token T <text>\n" };
				const text = flags.note ?? positionals.slice(2).join(" ");
				result = progressTask(id, flags.token, { note: text }, { env, now });
				break;
			}
			case "done": {
				if (!id || !flags.token) return { code: 2, stdout: "", stderr: "done requires <id> --token T\n" };
				result = completeTask(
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
					{ env, now },
				);
				break;
			}
			case "fail": {
				if (!id || !flags.token) return { code: 2, stdout: "", stderr: "fail requires <id> --token T\n" };
				result = failTask(
					id,
					flags.token,
					{ error: flags.error ?? flags.summary, notifySession: flags["notify-session"], notifyLabel: flags["notify-label"] },
					{ env, now },
				);
				break;
			}
			case "block": {
				if (!id || !flags.token) return { code: 2, stdout: "", stderr: "block requires <id> --token T\n" };
				result = blockTask(
					id,
					flags.token,
					{ needs: flags.needs, notifySession: flags["notify-session"], notifyLabel: flags["notify-label"] },
					{ env, now },
				);
				break;
			}
			case "release": {
				if (!id || !flags.token) return { code: 2, stdout: "", stderr: "release requires <id> --token T\n" };
				result = releaseTask(id, flags.token, { env, now });
				break;
			}
			case "unblock": {
				if (!id) return { code: 2, stdout: "", stderr: "unblock requires <id>\n" };
				result = reopenTask(id, "unblock", { env, now, actor: identity.owner });
				break;
			}
			case "retry": {
				if (!id) return { code: 2, stdout: "", stderr: "retry requires <id>\n" };
				result = reopenTask(id, "retry", { env, now, actor: identity.owner });
				break;
			}
			case "cancel": {
				if (!id) return { code: 2, stdout: "", stderr: "cancel requires <id>\n" };
				result = cancelTask(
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
				break;
			}
			case "dep": {
				const action = positionals[1];
				const taskId = positionals[2];
				const depId = positionals[3];
				if (!["add", "rm"].includes(action) || !taskId || !depId) {
					return { code: 2, stdout: "", stderr: "dep add|rm <id> <depId>\n" };
				}
				result = depTask(taskId, depId, action, { env, now, actor: identity.owner });
				break;
			}
			case "resource": {
				const sub = positionals[1];
				if (sub === "set") {
					result = setResourceCapacity(positionals[2], positionals[3], { env, now });
				} else if (sub === "list" || !sub) {
					result = listResources({ env, now });
				} else {
					return { code: 2, stdout: "", stderr: "resource set <key> <capacity> | resource list\n" };
				}
				break;
			}
			case "config": {
				const board = positionals[1];
				if (!board) return { code: 2, stdout: "", stderr: "config <board> --max-parallel N | --enabled | --disabled\n" };
				result = setBoardConfig(
					board,
					{
						maxParallel: flags["max-parallel"],
						enabled: flags.enabled === true ? true : flags.disabled === true ? false : undefined,
						pointerFile: flags["pointer-file"],
					},
					{ env, now },
				);
				break;
			}
			case "reap":
				result = reapExpired({ env, now });
				break;
			case "brief":
				result = brief({
					env,
					now,
					board: flags.board,
					cwd: flags.cwd ?? (flags.board ? undefined : opts.cwdDefault),
				});
				break;
			case "pump": {
				if (flags.once !== true && flags["dry-run"] !== true) {
					// 允许直接 `pump --once`；不带 --once 也按一次执行（由 systemd timer 驱动）。
				}
				result = pumpOnce({ env, now, dryRun: flags["dry-run"] === true });
				// opt-in 唤醒是异步的：结单前 await 并在 result 上写回汇总（--json 才含 wake；退出码仍以派发为准）。
				if (result.wake && typeof result.wake.then === "function") {
					const wake = await result.wake;
					Object.defineProperty(result, "wake", { value: wake, enumerable: true, writable: true, configurable: true });
				}
				break;
			}
			case "run":
				result = await runWrapped(positionals, flags, env, opts);
				break;
			case "boot":
				return await runBoot({
					tick: flags.tick ?? "all",
					dryRun: flags["dry-run"] === true,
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
				});
			default:
				return { code: 2, stdout: "", stderr: `unknown command: ${cmd}\n${usage()}\n` };
		}

		if (!result) return { code: 4, stdout: "", stderr: "internal: no result\n" };
		if (asJson) {
			return { code: result.ok ? 0 : result.exitCode ?? 3, stdout: `${JSON.stringify(result)}\n`, stderr: "" };
		}
		if (!result.ok) {
			return { code: result.exitCode ?? 3, stdout: "", stderr: `${result.reason}: ${result.message}\n` };
		}
		let text = "";
		switch (cmd) {
			case "create":
				text = `created ${result.task.id} state=${result.task.state} board=${result.task.board}${result.idempotent_replay ? " (replay)" : ""}`;
				break;
			case "list":
				text = formatListText(result);
				break;
			case "show":
				text = formatShowText(result);
				break;
			case "claim":
				text = formatClaimText(result);
				break;
			case "heartbeat":
				text = `heartbeat ${result.id} attempt=${result.attempt} expires=${result.expiresAt}`;
				break;
			case "progress":
			case "note":
				text = `task ${result.task.id} progress=${result.task.progress}% state=${result.task.state}`;
				break;
			case "done":
			case "fail":
			case "run":
				text = formatResultText(result);
				break;
			case "block":
				text = `blocked ${result.task.id} needs=${result.task.needs}`;
				break;
			case "release":
			case "promote":
			case "unblock":
			case "retry":
			case "cancel":
			case "dep":
			case "update":
				text = `task ${result.task.id} state=${result.task.state}`;
				break;
			case "rotate":
				text = `rotated ${result.count}${result.count ? `: ${result.rotated.join(", ")}` : ""} (keep=${result.policy.keep} older-than=${result.policy.olderDays}d)`;
				break;
			case "index":
				text = result.dryRun
					? result.changed
						? result.diff.trimEnd()
						: `(no change) ${result.file}`
					: result.changed
						? `updated ${result.file} (${result.bytes} bytes)`
						: `(no change) ${result.file}`;
				break;
			case "resource":
				text = result.resources
					? result.resources.map((r) => `${r.resource} used=${r.used}/${r.capacity} free=${r.free}`).join("\n") || "(no resources)"
					: `resource ${result.resource} capacity=${result.capacity}`;
				break;
			case "config":
				text = `board ${result.board} max_parallel=${result.config.max_parallel} enabled=${result.config.enabled}${result.config.pointer_file ? ` pointer_file=${result.config.pointer_file}` : ""}`;
				break;
			case "reap":
				text = `reaped ${result.reaped.length}${result.reaped.length ? `: ${result.reaped.map((r) => `${r.task_id}(${r.reason})`).join(", ")}` : ""}`;
				break;
			case "brief":
				text = result.line;
				break;
			case "pump": {
				text = result.dryRun
					? result.planned.map((p) => `${p.taskId} ${p.action}${p.queueReason ? ` ${p.queueReason}` : ""}`).join("\n") || "(nothing to dispatch)"
					: result.dispatched.map((d) => `${d.taskId} ${d.action}${d.reason ? ` ${d.reason}` : ""}`).join("\n") || "(nothing to dispatch)";
				if (result.wake && typeof result.wake === "object") {
					const w = result.wake;
					text += `\nwake candidates=${w.candidates} attempted=${w.attempted} resumed=${w.resumed} deferred=${w.deferred} failed=${w.failed} rejected=${w.rejected} skipped=${w.skipped}`;
				}
				break;
			}
			default:
				text = JSON.stringify(result);
		}
		return { code: 0, stdout: `${text}\n`, stderr: "" };
	} catch (error) {
		const response = envError("internal-error", String(error?.message ?? error));
		if (asJson) return { code: 4, stdout: `${JSON.stringify(response)}\n`, stderr: "" };
		return { code: 4, stdout: "", stderr: `taskboard internal error: ${response.message}\n` };
	}
}

export { ROLES, STATES, parseTtlSec };
