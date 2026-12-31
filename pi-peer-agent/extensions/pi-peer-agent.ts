/**
 * pi-peer-agent — 「在一个项目里拉起一个平级会话」的共享调用点（PLAN §2）。
 *
 * 本文件只是**薄宿主适配**：判定链、传输、落账全在 `src/*.mjs`（纯 Node、零宿主 import），
 * 装配面只有三件事：
 *   1. 注册进程内 provider `globalThis[Symbol.for("pi.session.spawn.provider")]`（version 1）；
 *   2. 注册 tool `spawn_peer_session`（agent 面）与命令 `/spawn`（人/编排面）；
 *   3. 把宿主 ctx 的 sessionId/cwd 带进 `SpawnInput`（depth 由服务自己按 env 继承 + 参数取大者，命令行不可伪造）。
 *
 * 边界：
 *   - 只做「拉」，不做调度/投递/名单：白名单是 handoff-watch 的 `takeover/allow.json`（只读），
 *     v1 使用 hub 0.87.0+ 会话 API（`POST /v1/sessions` → prompt），不复活 tmux/自养 rpc supervisor；
 *   - v1 不接受 `name`/`boot`/`role`/`labels`/`workScope`（PLAN §10 P2），
 *     tool 参数里干脆不出现，别让模型误以为它们生效；
 *   - `from` 只在**本会话由 hub 代管时**（`PI_HUB=1`）给，用于标识来源；
 *   - 不挂 `agent_settled` / `tool_call`：本包不参与 settle 派发，也不改别的会话；
 *   - 子进程（subagent）里**仍注册 provider**（别的会话可能需要本进程里的这个实例），
 *     但**不注册 tool**（与 pi-agent-handoff 一致：子 agent 不该再拉起平级会话）。
 */
import fs from "node:fs";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inChildProcess, sessionIdentity, tokenizeCommandArgs } from "pi-plugin-kit";
import { Type } from "typebox";

import { createPeerWatcher, peerNoticeEnabled } from "../src/peer-notice.mjs";
import { V1_UNSUPPORTED_INPUTS, V1_UNSUPPORTED_MESSAGE } from "../src/policy.mjs";
import { peerSessionsInCwd } from "../src/state.mjs";
import { formatPeers } from "../src/peer-preview.mjs";
import {
	createSpawnProvider,
	lookupSpawnProvider,
	registerSpawnProvider,
	spawn as spawnSession,
} from "../src/spawn-api.mjs";

/** hub 侧 brief 下限（与 `src/transports/hub.mjs` 的 `HUB_MIN_BRIEF_CHARS` 同值；文案用）。 */
const MIN_BRIEF_CHARS = 40;

/** 一条结果的人类可读摘要（tool / 命令共用；JSON 面在 CLI）。 */
function summarize(result: Record<string, any>): string {
	if (result.ok === true) {
		const selected = result.model ? ` model=${result.model}` : "";
		if (result.dryRun === true) {
			const target = result.sessionId ? ` -> ${result.sessionId}` : "";
			return `spawn_peer_session dry-run: plan=${result.plan}${target} depth=${result.depth}${selected} (nothing was spawned)`;
		}
		if (result.reused === true) {
			return `reused the live peer session ${result.sessionId} in this cwd (kickoff delivered, pid ${result.pid ?? "?"})`;
		}
		return (
			`spawned peer session ${result.sessionId} via hub (kickoff=${result.kickoff}` +
			`${result.dedupe ? ", hub dedupe replay" : ""}, depth=${result.depth}${selected})`
		);
	}
	return `spawn rejected (${result.reason}): ${result.message}`;
}

/** 效果：成功/失败都回一条 `content`；失败标记 `isError`，让模型能看见原因而不是静默。 */
function toolResult(result: Record<string, any>) {
	const text = summarize(result);
	return {
		content: [{ type: "text" as const, text }],
		details: result,
		...(result.ok === true ? {} : { isError: true }),
	};
}

/**
 * v1 兑现不了的输入：tool 参数与命令 flag 共用同一份（与 `policy.mjs` 的 `V1_UNSUPPORTED_INPUTS` 同源）。
 * 给了就以用法错回一条明确文案，**不静默忽略**。
 */
const UNSUPPORTED_KEYS = V1_UNSUPPORTED_INPUTS.map(entry => entry.key);
const UNSUPPORTED_FLAGS = new Set([
	...V1_UNSUPPORTED_INPUTS.map(entry => entry.flag.slice(2)),
	// 本地幂等闸已删（幂等归 hub）：这两个 flag 不再存在。
	"dedupe-key",
	"accept-dedupe",
]);

/**
 * `/spawn` 的参数解析：与 CLI 的主要形状一致（`--flag value` / `--flag=value` / 布尔 flag）。
 * 命令面只收一行的 notify 结果，详细字段留给 CLI `--json`。
 * @param {string} args
 * @returns {{flags: Record<string, string|boolean>, error?: string}}
 */
function parseCommandArgs(args: string): { flags: Record<string, string | boolean>; error?: string } {
	const tokens: string[] = tokenizeCommandArgs(args);
	const flags: Record<string, string | boolean> = {};
	const valueFlags = new Set(["cwd", "kickoff", "kickoff-file", "goal", "model", "source", "depth", "parent-goal", "parent-session", "from", "notify-session"]);
	const boolFlags = new Set(["reuse-live", "allow", "dry-run", "notify-on-done"]);
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]!;
		if (!token.startsWith("--")) continue;
		const eq = token.indexOf("=");
		const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
		if (UNSUPPORTED_FLAGS.has(name)) return { flags, error: `--${name} ${V1_UNSUPPORTED_MESSAGE}` };
		if (name === "model" && Object.hasOwn(flags, name)) return { flags, error: "duplicate --model" };
		if (valueFlags.has(name)) {
			if (eq >= 0) flags[name] = token.slice(eq + 1);
			else if (tokens[i + 1] !== undefined && !tokens[i + 1]!.startsWith("--")) {
				flags[name] = tokens[i + 1]!;
				i += 1;
			} else return { flags, error: `--${name} requires a value` };
			continue;
		}
		if (boolFlags.has(name)) flags[name] = true;
		else return { flags, error: `unknown option: --${name}` };
	}
	return { flags };
}

/**
 * `--depth` 边值：命令面同 CLI 口径（非负整数），坏值当用法错。
 * @param {string|boolean|undefined} raw
 * @returns {{depth?:number, error?:string}}
 */
function depthOf(raw: string | boolean | undefined): { depth?: number; error?: string } {
	if (raw === undefined) return {};
	if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return { error: "--depth must be a non-negative integer" };
	return { depth: Number(raw.trim()) };
}

export default function (pi: ExtensionAPI) {
	// provider 在子进程里也注册：它只是「本进程能拉起会话」这个能力，不会动当前会话。
	const provider = createSpawnProvider();
	registerSpawnProvider(provider);

	// 子 agent 不再拉起平级会话（否则一手 `spawn_peer_session` 就能绕过 subagent 深度语义）。
	if (inChildProcess()) return;

	pi.registerTool({
		name: "spawn_peer_session",
		label: "Spawn Peer Session",
		description:
			"Pull one peer Pi session (a separate process, visible to `pi --resume` / hub attach) and kick it off with " +
			"a file pointer: the brief is archived to disk and the new session's first message carries only the path " +
			"(read it first, then plan) — not the brief text injected into its first-round tokens. Use it when a project " +
			"has no agent to receive a mailbox message, or the work should continue in its own session. Transport is the " +
			"sessions API of pi-hub 0.87.0 or newer; a missing route or denied token fails explicitly. " +
			`The brief is self-contained (${MIN_BRIEF_CHARS} chars min, ≤32 KiB); the new session cannot see this ` +
			"conversation. An explicit model must be confirmed before kickoff. No name, env or mailbox labels. " +
			"To inspect existing peers without spawning, run `pi-peer-agent --peers` for task previews, then use `tools.last_report({session: sessionId})` for a peer’s last formal report.",
		parameters: Type.Object({
			cwd: Type.Optional(
				Type.String({ description: "Pi workspace root (default: current). For subdirectory work keep this root and put the target path in kickoff." }),
			),
			kickoff: Type.String({
				description:
					"Self-contained brief for the new session: background, absolute paths, the concrete task, and how it is " +
					`verified (${MIN_BRIEF_CHARS} chars minimum, ≤32 KiB). It is archived to a file and the new session's first ` +
					"message is a pointer to that file (not the text itself).",
			}),
			goal: Type.Optional(Type.String({ description: "One-line goal (≤200 chars); the hub writes it into the kickoff header and we keep it in the audit." })),
			model: Type.Optional(Type.String({ description: "Exact provider/model ID for a new session. Omit for Hub default. Incompatible with reuseLive." })),
			source: Type.Optional(
				Type.String({ description: "Why it is being spawned: tool|cli|mailbox|auto|handoff (default tool; unattended sources need an allowlisted workspace)." }),
			),
			reuseLive: Type.Optional(
				Type.Boolean({ description: "When this cwd already has an idle live session, deliver the brief there instead of creating a new one." }),
			),
			notifyOnDone: Type.Optional(
				Type.Boolean({
					description:
						"Opt-in (default false): after this spawned peer session finishes (idle after work, error, or exit), send ONE mailbox notification via mailbox-send to notifySession (default: this session). Fail-soft; ignored for reuseLive.",
				}),
			),
			notifySession: Type.Optional(
				Type.String({ description: "Session id to notify when notifyOnDone is true (default: this session's id)" }),
			),
			dryRun: Type.Optional(Type.Boolean({ description: "Only evaluate the policy chain: report the plan, spawn nothing, write nothing." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const unsupported = UNSUPPORTED_KEYS.find((key) => (params as Record<string, unknown>)[key] !== undefined);
			if (unsupported) {
				return toolResult({
					ok: false,
					reason: "invalid_input",
					message: `${unsupported} ${V1_UNSUPPORTED_MESSAGE}`,
				});
			}
			const identity = sessionIdentity(ctx);
			const result = await spawnSession({
				cwd: typeof params.cwd === "string" && params.cwd.trim() ? params.cwd : (identity.cwd ?? ctx.cwd),
				kickoff: String(params.kickoff ?? ""),
				model: params.model,
				goal: typeof params.goal === "string" ? params.goal : undefined,
				source: typeof params.source === "string" && params.source.trim() ? params.source : "tool",
				reuseLive: params.reuseLive === true,
				dryRun: params.dryRun === true,
				notifyOnDone: params.notifyOnDone === true,
				notifySession:
					typeof params.notifySession === "string" && params.notifySession.trim()
						? params.notifySession
						: identity.sessionId ?? undefined,
				parentSessionId: identity.sessionId ?? undefined,
				parentCwd: identity.cwd ?? ctx.cwd,
				// 只有 hub 代管会话才给 `from`，在 kickoff 和审计中标明来源。
				from: process.env.PI_HUB === "1" ? identity.sessionId ?? undefined : undefined,
				parentPid: identity.pid,
			});
			return toolResult(result);
		},
	});

	pi.registerCommand("spawn", {
		description:
			"Pull a peer session in a project: /spawn --cwd DIR --kickoff TEXT [--goal G] [--model PROVIDER/ID] [--source S] [--reuse-live] [--notify-on-done] [--dry-run]",
		handler: async (args, ctx) => {
			const identity = sessionIdentity(ctx);
			const parsed = parseCommandArgs(args);
			if (parsed.error) {
				ctx.ui.notify(`/spawn: ${parsed.error}`, "error");
				return;
			}
			const flags = parsed.flags;
			const cwd = typeof flags.cwd === "string" && flags.cwd.trim() ? flags.cwd : (identity.cwd ?? ctx.cwd);
			let kickoff = typeof flags.kickoff === "string" ? flags.kickoff : "";
			if (!kickoff && typeof flags["kickoff-file"] === "string") {
				try {
					kickoff = fs.readFileSync(String(flags["kickoff-file"]), "utf8");
				} catch (error) {
					ctx.ui.notify(`/spawn: cannot read --kickoff-file (${String(error)})`, "error");
					return;
				}
			}
			if (!kickoff.trim()) {
				ctx.ui.notify("/spawn: --kickoff TEXT or --kickoff-file PATH is required", "error");
				return;
			}
			const parsedDepth = depthOf(flags.depth);
			if (parsedDepth.error) {
				ctx.ui.notify(`/spawn: ${parsedDepth.error}`, "error");
				return;
			}
			const result = await spawnSession({
				cwd,
				kickoff,
				model: typeof flags.model === "string" ? flags.model : undefined,
				goal: typeof flags.goal === "string" ? flags.goal : undefined,
				source: typeof flags.source === "string" ? flags.source : "cli",
				reuseLive: flags["reuse-live"] === true,
				allow: flags.allow === true,
				dryRun: flags["dry-run"] === true,
				notifyOnDone: flags["notify-on-done"] === true,
				notifySession:
					typeof flags["notify-session"] === "string" && String(flags["notify-session"]).trim()
						? String(flags["notify-session"])
						: identity.sessionId ?? undefined,
				depth: parsedDepth.depth,
				parentGoal: typeof flags["parent-goal"] === "string" ? flags["parent-goal"] : undefined,
				parentSessionId: typeof flags["parent-session"] === "string" ? flags["parent-session"] : identity.sessionId ?? undefined,
				parentCwd: identity.cwd ?? ctx.cwd,
				from:
					typeof flags.from === "string"
						? flags.from
						: process.env.PI_HUB === "1"
							? identity.sessionId ?? undefined
							: undefined,
				parentPid: identity.pid,
			});
			// 一条 notify；成功路径的审计由 `spawn-api` 落账（state/session-spawn/audit.log）。
			ctx.ui.notify(summarize(result), result.ok === true ? "info" : "error");
		},
	});

	// 查询只在显式调用时读取，和 CLI 用同一份数据与展示逻辑。
	pi.registerCommand("peers", {
		description: "List live peers in this cwd with short task previews and last_report pointers (read-only)",
		handler: async (_args, ctx) => {
			const identity = sessionIdentity(ctx);
			const cwd = identity.cwd ?? ctx.cwd;
			const rows = peerSessionsInCwd({ cwd, selfPid: identity.pid, selfSessionId: identity.sessionId });
			ctx.ui.notify(formatPeers(cwd, rows), "info");
		},
	});

	// 后来者通报（`src/peer-notice.mjs`，默认关闭，需显式 `PI_SESSION_SPAWN_PEER_NOTICE=on|1|true`）：
	// 同 cwd 又有平级会话起来时，**先起的那个**收到一条
	// `customType:"pi-peer-agent:peer"` 的自定义消息（只用加入时间 + pid）。走 `pi.sendMessage`
	// 而不是 `pi.sendUserMessage`：后者等同「用户敲了一句话」（会起一轮、会被 input 钩子看到），
	// 语义也变成「用户在要求我做事」。空闲时当场落进会话（不带 triggerTurn ⇒ 不自起一轮），
	// 忙时排到下一条真实用户输入。只给长命、有 UI 的会话装观察器（与 pi-mailbox 留名册同一类会话）。
	let watcher: ReturnType<typeof createPeerWatcher> | undefined;
	/** 最近一次 session_start 的 ctx：观察器每次交付现取忙闲，不缓存 `isIdle()` 的结果。 */
	let liveCtx: { isIdle?: () => boolean } | undefined;
	const stopWatcher = () => {
		watcher?.stop();
		watcher = undefined;
	};
	pi.on("session_start", (_event, ctx) => {
		stopWatcher();
		// 通报默认关闭（opt-in `PI_SESSION_SPAWN_PEER_NOTICE=on|1|true`）：不开就完全不装观察器、不起 timer。
		if (!peerNoticeEnabled()) return;
		if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
		const identity = sessionIdentity(ctx);
		liveCtx = ctx as unknown as { isIdle?: () => boolean };
		watcher = createPeerWatcher({
			isIdle: () => liveCtx?.isIdle?.() !== false,
			// 形状由 `src/peer-notice.mjs` 定（customType/content/display/details + 忙闲分档的 deliverAs），
			// 这里只做一次宿主类型收口，别在两边各写一份。
			sendMessage: (message, options) =>
				pi.sendMessage(
					message as Parameters<ExtensionAPI["sendMessage"]>[0],
					options as Parameters<ExtensionAPI["sendMessage"]>[1],
				),
			cwd: identity.cwd ?? ctx.cwd,
			pid: process.pid,
		});
		watcher.start();
	});

	// 会话结束：摘掉指向本实例 provider 的全局引用（下一个实例/测试不该拿到死实例），停掉观察器。
	pi.on("session_shutdown", () => {
		stopWatcher();
		if (lookupSpawnProvider() === provider) registerSpawnProvider(undefined);
	});
}
