#!/usr/bin/env node
/**
 * pi-peer-agent —— 进程外入口（纯 node，无 TS strip loader；PLAN §2.2）。
 *
 *   pi-peer-agent --cwd DIR --kickoff TEXT | --kickoff-file PATH [--goal G] [--model PROVIDER/ID]
 *                    [--source tool|cli|mailbox|auto|handoff] [--reuse-live] [--allow]
 *                    [--depth N] [--parent-goal G] [--parent-session ID] [--from ID]
 *                    [--notify-on-done [--notify-session ID]]
 *                    [--dry-run] [--json]
 *   pi-peer-agent --capability [--cwd DIR] [--json]
 *   pi-peer-agent --list [--json]
 *   pi-peer-agent --peers [--cwd DIR] [--parent-session ID] [--json]
 *
 * 为什么必须是纯 node：仓外调用方（`handoff-watch` 是 python、`mailbox-send` 是纯 Node bin、systemd）
 * 不该 import 本包的 TS；`node_modules` 里的 `.ts` 也不能被 Node 直接加载。
 *
 * `--json` 时 stdout **只有一行** `JSON.stringify(result)`，日志全部进 stderr。
 * 退出码沿用 `mailbox-send` 的分层：0 成功 / 2 用法 / 3 前置不满足（白名单、配额、深度）/
 * 4 环境不可用（hub 不可达、hub 太老、写不进 state）。
 *
 * v1 使用 hub 0.87.0+ 会话 API（`POST /v1/sessions` → prompt）：`--name/--boot/--role/--labels/--work-scope`
 * 在 v1 不支持，给了就是用法错，不是「静默忽略」。
 * 幂等归 hub，所以**没有** `--dedupe-key` / `--accept-dedupe`。
 */
import fs from "node:fs";
import path from "node:path";

import { exitCodeForReason, SOURCES, V1_UNSUPPORTED_MESSAGE, V1_UNSUPPORTED_INPUTS } from "../src/policy.mjs";
import { capability, listSpawned, spawn } from "../src/spawn-api.mjs";
import { formatPeers } from "../src/peer-preview.mjs";
import { isDescendantProcess, listLivePresence, peerSessionsInCwd } from "../src/state.mjs";

const EXIT = { ok: 0, usage: 2, precondition: 3, environment: 4 };

const VALUE_FLAGS = new Set([
	"cwd",
	"kickoff",
	"kickoff-file",
	"goal",
	"model",
	"source",
	"depth",
	"parent-goal",
	"parent-session",
	"from",
	"notify-session",
]);
const BOOLEAN_FLAGS = new Set(["reuse-live", "allow", "dry-run", "json", "capability", "list", "peers", "notify-on-done"]);
/** v1 兑现不了的 flag：认出来给一条明确用法错，而不是含混的 `unknown option`。 */
const UNSUPPORTED_FLAGS = new Set(
	V1_UNSUPPORTED_INPUTS.flatMap((entry) => [entry.flag.replace(/^--/, ""), entry.key]),
);

/**
 * 解析 argv：未知选项 / 缺值 / 值给错都返回 `error`（调用方按 2 退出）。
 * @param {string[]} argv
 * @returns {{flags:Record<string, string|true>, error?:string}}
 */
function parse(argv) {
	/** @type {Record<string, string|true>} */
	const flags = {};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") return { flags, error: "__help__" };
		if (!arg.startsWith("--")) return { flags, error: `unexpected argument: ${arg}` };
		const eq = arg.indexOf("=");
		const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
		if (UNSUPPORTED_FLAGS.has(name)) {
			return { flags, error: `--${name} ${V1_UNSUPPORTED_MESSAGE}` };
		}
		if (name === "model" && Object.hasOwn(flags, name)) return { flags, error: "duplicate --model" };
		if (VALUE_FLAGS.has(name)) {
			if (eq >= 0) {
				flags[name] = arg.slice(eq + 1);
				continue;
			}
			const value = argv[i + 1];
			if (value === undefined || value.startsWith("--")) return { flags, error: `--${name} requires a value` };
			flags[name] = value;
			i += 1;
			continue;
		}
		if (BOOLEAN_FLAGS.has(name)) {
			if (eq >= 0) return { flags, error: `--${name} is a boolean flag` };
			flags[name] = true;
			continue;
		}
		return { flags, error: `unknown option: --${name}` };
	}
	return { flags };
}

/**
 * 值可能经过 `~` 展开的路径（cwd / kickoff-file）。相对路径按进程 cwd 解析。
 * @param {string} p
 * @returns {string}
 */
function expandPath(p) {
	if (p === "~") return process.env.HOME || p;
	if (p.startsWith("~/")) return path.join(process.env.HOME || "", p.slice(2));
	return path.isAbsolute(p) ? p : path.resolve(p);
}

/**
 * `--depth` 的调用链当前深度（PLAN §2.2 provenance）：非负整数；坏值当用法错，
 * 不静默变 0（那会把递归闸变成没有）。
 * @param {string|true|undefined} raw
 * @returns {{depth?:number}|{error:string}}
 */
function parseDepth(raw) {
	if (raw === undefined) return {};
	if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return { error: "--depth must be a non-negative integer" };
	return { depth: Number(raw.trim()) };
}

/**
 * @param {Record<string, string|true>} flags
 * @returns {{input: Record<string, any>}|{error:string}}
 */
function buildSpawnInput(flags) {
	const cwd = flags.cwd;
	if (typeof cwd !== "string" || !cwd.trim()) return { error: "--cwd is required" };
	const hasKickoff = typeof flags.kickoff === "string";
	const hasFile = typeof flags["kickoff-file"] === "string";
	if (hasKickoff && hasFile) return { error: "--kickoff and --kickoff-file are mutually exclusive" };
	if (!hasKickoff && !hasFile) return { error: "one of --kickoff / --kickoff-file is required" };
	/** @type {string} */
	let kickoff = hasKickoff ? String(flags.kickoff) : "";
	if (hasFile) {
		const file = expandPath(String(flags["kickoff-file"]));
		try {
			kickoff = fs.readFileSync(file, "utf8");
		} catch (error) {
			return { error: `cannot read --kickoff-file: ${String(error)}` };
		}
	}
	const source = typeof flags.source === "string" ? flags.source.trim() : "cli";
	if (!SOURCES.includes(source)) return { error: `--source must be one of ${SOURCES.join("|")}` };
	const depth = parseDepth(flags.depth);
	if ("error" in depth) return { error: depth.error };
	const str = (name) => (typeof flags[name] === "string" ? String(flags[name]) : undefined);
	return {
		input: {
			cwd: expandPath(String(cwd)),
			kickoff,
			source,
			goal: str("goal"),
			model: str("model"),
			reuseLive: flags["reuse-live"] === true,
			allow: flags.allow === true,
			dryRun: flags["dry-run"] === true,
			...(depth.depth !== undefined ? { depth: depth.depth } : {}),
			parentGoal: str("parent-goal"),
			parentSessionId: str("parent-session"),
			callerSessionId: process.env.PI_SESSION_ID,
			// Under Pi, the CLI may already have cd'd into the task. Resolve its parent by ID, not $PWD.
			parentCwd: str("parent-session") || process.env.PI_SESSION_ID ? undefined : process.cwd(),
			from: str("from"),
			notifyOnDone: flags["notify-on-done"] === true,
			notifySession: str("notify-session"),
		},
	};
}

const HELP = `pi-peer-agent —— 在一个项目里拉起一个平级 pi 会话（需 pi-hub 0.87.0+：POST /v1/sessions → prompt）。

用法：
  pi-peer-agent --cwd DIR --kickoff TEXT | --kickoff-file PATH [--goal G] [--model PROVIDER/ID]
                   [--source tool|cli|mailbox|auto|handoff] [--reuse-live] [--allow]
                   [--depth N] [--parent-goal G] [--parent-session ID] [--from ID]
                   [--notify-on-done [--notify-session ID]]
                   [--dry-run] [--json]
  pi-peer-agent --capability [--cwd DIR] [--json]
  pi-peer-agent --list [--json]
  pi-peer-agent --peers [--cwd DIR] [--parent-session ID] [--json]
查询：--peers 只读同目录活 peer 的最近任务（最多 64 字符）；用 tools.last_report({session: sessionId}) 查看上次正式汇报。
      --list 是历史 spawn 账本，不等于当前同目录的 peer。
退出码：0 成功 / 2 用法 / 3 前置不满足（白名单·配额·深度·令牌权限）/ 4 环境不可用（hub 不可达·hub 太老·internal）
注：--notify-on-done 发单行收尾通知（目标缺省用 --parent-session；离线先排队，新版 mailbox-send 再尝试经本机 Hub 恢复原会话）；
    brief 全文归档成文件，新会话首轮只收到文件指针（远端 hub 退回全文）；brief 至少 40 字符；
    --model 只用于新建，不可配 --reuse-live；Hub 未确认精确模型时不发 kickoff。
    幂等归 hub（创建 60 s，同会话消息 10 min）；v1 不支持 --name/--boot/--role/--labels/--work-scope，
    见 PLAN §10 P2；停止/清理会话不归本命令。`;

/**
 * @param {Record<string, any>} result
 * @param {boolean} json
 * @returns {void}
 */
function emitSpawn(result, json) {
	if (json) {
		process.stdout.write(`${JSON.stringify(result)}\n`);
		return;
	}
	if (result.ok) {
		const parts = [
			result.dryRun ? "dry-run" : result.reused ? "reused" : "spawned",
			result.sessionId || "(none)",
			`transport=${result.transport}`,
			`kickoff=${result.kickoff ?? result.plan ?? "-"}`,
			`depth=${result.depth}`,
		];
		if (result.model) parts.push(`model=${result.model}`);
		if (result.dedupe) parts.push("dedupe=true");
		process.stdout.write(`${parts.join(" ")}\n`);
		return;
	}
	process.stderr.write(`spawn rejected (${result.reason}): ${result.message}\n`);
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
async function main(argv) {
	const parsed = parse(argv);
	if (parsed.error === "__help__") {
		process.stdout.write(`${HELP}\n`);
		return EXIT.ok;
	}
	if (parsed.error) {
		process.stderr.write(`${parsed.error}\n\n${HELP}\n`);
		return EXIT.usage;
	}
	const flags = parsed.flags;
	const json = flags.json === true;
	if (flags.peers === true) {
		const invalid = Object.keys(flags).find((name) => !["peers", "cwd", "parent-session", "json"].includes(name));
		if (invalid || (typeof flags.cwd === "string" && !flags.cwd.trim())) {
			process.stderr.write("usage: pi-peer-agent --peers [--cwd DIR] [--parent-session ID] [--json]\n");
			return EXIT.usage;
		}
		const cwd = typeof flags.cwd === "string" ? expandPath(flags.cwd) : process.cwd();
		const presence = listLivePresence();
		// CLI 在 bash 工具的子进程里，不能把 CLI 自己的 pid 当成发问的 pi。
		const caller = presence.find((entry) => isDescendantProcess(process.pid, Number(entry.pid)));
		const rows = peerSessionsInCwd({
			cwd,
			presence,
			selfPid: Number(caller?.pid),
			selfSessionId: caller?.sessionId ?? flags["parent-session"],
		});
		process.stdout.write(`${json ? JSON.stringify(rows) : formatPeers(cwd, rows)}\n`);
		return EXIT.ok;
	}

	if (flags.capability === true && flags.list === true) {
		process.stderr.write("--capability and --list are mutually exclusive\n");
		return EXIT.usage;
	}

	if (flags.capability === true) {
		const result = await capability(
			typeof flags.cwd === "string" ? { cwd: expandPath(String(flags.cwd)) } : {},
		);
		if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
		else {
			const hub = result.transports.find((transport) => transport.id === "hub");
			process.stdout.write(
				`available=${result.available} transport=${result.transport} hub=${hub?.available ? "up" : hub?.reason ?? "down"} ` +
					`envInjection=${result.envInjection} cwdPeers=${result.live.cwdPeers} limits=${JSON.stringify(result.limits)}\n`,
			);
		}
		return EXIT.ok;
	}

	if (flags.list === true) {
		const rows = await listSpawned();
		if (json) process.stdout.write(`${JSON.stringify(rows)}\n`);
		else if (rows.length === 0) process.stdout.write("(no sessions spawned by this service)\n");
		else {
			for (const row of rows) {
				process.stdout.write(
					`${row.sessionId}  ${row.live ? "live" : "gone"}  ${row.at}  ${row.source ?? "-"}  ${row.cwd}\n`,
				);
			}
		}
		return EXIT.ok;
	}

	const built = buildSpawnInput(flags);
	if ("error" in built) {
		process.stderr.write(`${built.error}\n\n${HELP}\n`);
		return EXIT.usage;
	}
	const result = await spawn(built.input);
	emitSpawn(result, json);
	if (result.ok === true) return EXIT.ok;
	return exitCodeForReason(String(result.reason));
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	// 未预期异常：按「环境不可用」退出，并把原因写 stderr（`--json` 时 stdout 仍保持空/单行）。
	process.stderr.write(`pi-peer-agent: internal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
	process.exitCode = EXIT.environment;
}
