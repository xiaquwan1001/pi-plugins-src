/**
 * pi-agent-handoff — the agent decides when to hand the work to a fresh session.
 *
 * Why: a long loop accumulates context until reasoning degrades, while `/compact` keeps the same
 * session (and the same polluted history). The clean move is `/new` + a self-contained brief. But
 * `/new` is a human slash command: tools get `ExtensionToolContext`, which has no `newSession`, and
 * Pi refuses to replace a session while the agent is running. Pi's own
 * `examples/extensions/handoff.ts` generates a brief but stops in the editor for a human to submit.
 *
 * Mechanism (the only safe path documented by Pi):
 *   1. Tool `session_handoff(brief, goal?)` — persists the brief, records `pending`, returns
 *      `terminate: true` (this run ends here).
 *   2. On `agent_settled` (agent idle) the extension posts `/handoff-new` to itself with
 *      `pi.sendUserMessage(text, { expandPromptTemplates: true })`, so it dispatches as a command.
 *   3. The command has `ExtensionCommandContext`, so it can `ctx.newSession({ parentSession,
 *      withSession })`; inside `withSession` it calls `sendUserMessage(brief)` on the *replacement*
 *      context, which starts one turn in the new session with the brief as its first message.
 *   4. Lineage is recorded in the new session header (`parentSession`), so `--resume` can walk back.
 *
 * Boundaries:
 *   - Session replacement only happens in `ctx.mode === "tui"`; print/RPC modes get a clear error.
 *   - Subagent child processes do not register the tool (a child must never replace the parent).
 *   - One handoff per run, 15 s debounce, brief between `minBriefChars` and 32 KiB — on both the tool and
 *     the `/handoff-new` command channel (pi-auto dispatches the command itself).
 *   - A session that already handed off is not asked to hand off again inside `SAME_SESSION_WINDOW_MS`
 *     (30 min): the second dispatch can only swap the session it just created, which fixes nothing. A
 *     *different* sessionId (the replacement session, or another project) is unaffected.
 *   - A session swap drops foreground commands and subagent bindings; disk-backed `pi-auto` timers and
 *     background commands live in the same process (same pid) and keep waking the replacement session.
 *     Background async subagents follow the work if `pi-subagents` lets them (see below).
 *
 * `pi-subagents` bridge (read-only): its session switch guard pops a TUI select ("Stay here / Switch and
 * take the work / Switch and leave the work here") whenever background subagent work exists, and TUI has
 * no timeout, so an unattended handoff would block forever. That policy is pi-subagents' own now
 * (`sessionSwitch.policy` / `promptTimeoutMs` / `timeoutAnswer`, upstream #3383). This extension no longer
 * patches anyone's install and no longer writes switch env vars: `extensions/pi-subagents-support.ts`
 * looks at the installed copy and, at session start, prints what to configure (or that the release the
 * option ships in is still pending).
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { agentDirFromEnv, detectSubagentsSupport, type SubagentsSupport } from "./pi-subagents-support.ts";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || agentDirFromEnv();
const STATE_DIR = path.join(AGENT_DIR, "state", "agent-handoff");
const BRIEF_DIR = path.join(STATE_DIR, "briefs");
const CONFIG_FILE = process.env.PI_AGENT_HANDOFF_CONFIG?.trim() || path.join(AGENT_DIR, "agent-handoff.json");
const LAST_HANDOFF_FILE = path.join(STATE_DIR, "last-handoff.json");
const BRIDGE_LOG = path.join(STATE_DIR, "pi-subagents-bridge.log");

const MAX_BRIEF_BYTES = 32 * 1024;
const DEFAULT_MIN_BRIEF = 40;
const DEBOUNCE_MS = 15_000;
/**
 * 「同一会话已经交接过」的判定窗口：默认 30 分钟，`PI_AGENT_HANDOFF_SAME_SESSION_MS` 可覆盖。
 *
 * 15 s 去抖只拦「刚换完会话马上又来一次」；同一会话里隔几分钟再派一次（pi-auto renew、模型自己
 * 再调一次 tool）不会被它挡住，而那次派发只会把刚建好的会话再换掉一次 —— 交接乒乓。磁盘记的
 * `sessionId` 是判据：同一个 sessionId 既有记录、记录又在窗口内 ⇒ 换会话不解决任何问题。
 */
const SAME_SESSION_WINDOW_MS = 30 * 60_000;

function sameSessionWindowMs(): number {
	const raw = Number(process.env.PI_AGENT_HANDOFF_SAME_SESSION_MS ?? "");
	return Number.isFinite(raw) && raw > 0 ? raw : SAME_SESSION_WINDOW_MS;
}
const SWITCH_ANSWERS = ["take", "leave", "stay"] as const;
const SWITCH_POLICIES = ["ask", "take", "leave", "stay"] as const;

const LOOP_HINT =
	"\n\n---\n(This session was created by a handoff from the previous session; the brief above is the task. " +
	"If you need more autonomous rounds, keep the auto switch on yourself (`auto_switch`). Disk-backed timers " +
	"and background commands (pi-auto `auto_timer` / `auto_bg`) live in the process under the same pid, so they " +
	"survive the swap and can still wake you; foreground commands and subagent bindings ended with the previous " +
	"session.)";

/**
 * `agent-handoff.json`. The three `switch*` fields no longer drive anything (pi-subagents reads its own
 * config now); they are kept as the *suggested* values echoed in the session-start hint, and marked
 * deprecated so nobody expects them to take effect.
 */
export type HandoffConfig = {
	/** @deprecated suggestion only: the policy to put in pi-subagents' `sessionSwitch.policy`. */
	switchPolicy: (typeof SWITCH_POLICIES)[number];
	/** @deprecated suggestion only: `sessionSwitch.promptTimeoutMs`. */
	switchPromptTimeoutMs: number;
	/** @deprecated suggestion only: `sessionSwitch.timeoutAnswer`. */
	switchTimeoutAnswer: (typeof SWITCH_ANSWERS)[number];
	minBriefChars: number;
};

const DEFAULTS: HandoffConfig = {
	switchPolicy: "ask",
	switchPromptTimeoutMs: 180_000,
	switchTimeoutAnswer: "take",
	minBriefChars: DEFAULT_MIN_BRIEF,
};

type Pending = {
	brief: string;
	goal?: string;
	from: string;
	briefFile?: string;
	/**
	 * The `last-handoff.json` state as it was before this attempt stamped the debounce clock. Recording the
	 * brief starts the window, so a swap that is cancelled or fails must roll back to this snapshot (not to
	 * the value it finds at swap time) or the documented "it can be retried" is a lie for 15 s.
	 * `sessionId` is part of it: rolling back `at` alone would record *this* session as the one that handed
	 * off 15 s/30 min ago and block the retry it just promised.
	 */
	debounceBefore: LastHandoffSnapshot;
};

let pending: Pending | undefined;
let usedThisRun = false;
let lastHandoffAt = 0;

/**
 * 上次真正开始换会话的时刻（去抖时钟）。
 *
 * 模块级 `lastHandoffAt` 只在**同一个扩展实例**里有效，而换会话（`/new`、交接本身、`/reload`）会重新
 * 实例化扩展 ⇒ 新实例从 0 起算，15 s 去抖对「刚换完会话马上再交接」等于不存在（交接 ping-pong）。
 * 所以把这一刻同时落盘到 `<agentDir>/state/agent-handoff/last-handoff.json`：
 * `{ at: ISO, fromPid, sessionId, cwd }`。读写失败一律当没有（写失败不影响交接，读失败就是 0）。
 *
 * `cwd` 是判据的一部分：一个 agentDir 会被多个项目共用，换到另一个项目后 15 s 内的**首次**交接不该被
 * 上一个项目的记录挡住。所以读回时只采纳 `cwd` 与当前 `ctx.cwd` 相同的记录（没有 `cwd` 的旧记录仍算
 * 全局约束）；别的项目的记录留在文件里不删 —— 那个项目下次启动还要用它去抖自己。
 */
type LastHandoffRecord = { at?: unknown; cwd?: unknown; sessionId?: unknown };

/** `{at, sessionId}`：两半必须一起还原（见 `Pending.debounceBefore`）。 */
type LastHandoffSnapshot = { at: number; sessionId?: string };

function readLastHandoffRecord(): LastHandoffRecord | undefined {
	try {
		return JSON.parse(fs.readFileSync(LAST_HANDOFF_FILE, "utf8")) as LastHandoffRecord;
	} catch {
		return undefined;
	}
}

function readLastHandoffAt(cwd: string): number {
	const raw = readLastHandoffRecord();
	if (!raw) return 0;
	if (typeof raw.cwd === "string" && raw.cwd && raw.cwd !== cwd) return 0;
	const at = Date.parse(String(raw.at ?? ""));
	return Number.isFinite(at) ? at : 0;
}

/**
 * 同时落内存与磁盘（`at === 0` = 本 cwd 回滚到无记录：只删本 cwd 那条，别的项目的记录留着）。
 * `sessionId` 缺省（只可能是回滚到一条盘上已不存在的记录）时写 `null`：这条记录不参与「同一会话」判据。
 */
function stampLastHandoff(at: number, sessionId: string | undefined, cwd: string): void {
	lastHandoffAt = at;
	try {
		if (!at) {
			const raw = readLastHandoffRecord();
			const foreign = typeof raw?.cwd === "string" && raw.cwd !== "" && raw.cwd !== cwd;
			if (!foreign) fs.rmSync(LAST_HANDOFF_FILE, { force: true });
			return;
		}
		fs.mkdirSync(STATE_DIR, { recursive: true });
		fs.writeFileSync(
			LAST_HANDOFF_FILE,
			`${JSON.stringify({ at: new Date(at).toISOString(), fromPid: process.pid, sessionId: sessionId ?? null, cwd }, null, 2)}\n`,
		);
	} catch {
		/* 写不进去就少一层跨会话去抖，不阻断交接 */
	}
}

/** 去抖基线：内存值与磁盘值里的**最新者**（换过会话的实例也要认上一次交接；只认同 cwd 的记录）。 */
function lastHandoffClock(cwd: string): number {
	return Math.max(lastHandoffAt, readLastHandoffAt(cwd));
}

/**
 * 当前 cwd 的「上一次交接」快照（回滚用）。`sessionId` 只在盘上那条记录**就是**这个 `at` 的时候才取：
 * 否则 `at` 来自本实例内存（那就是本会话自己刚盖的章），没有 sessionId 可还原。
 */
function snapshotLastHandoff(cwd: string): LastHandoffSnapshot {
	const at = lastHandoffClock(cwd);
	if (!at) return { at: 0 };
	const raw = readLastHandoffRecord();
	const sameProject = !(typeof raw?.cwd === "string" && raw.cwd !== "" && raw.cwd !== cwd);
	const diskAt = Date.parse(String(raw?.at ?? ""));
	const sessionId = sameProject && diskAt === at && typeof raw?.sessionId === "string" ? raw.sessionId : undefined;
	return { at, sessionId };
}

/**
 * 本会话已经交接过 ⇒ 返回那一刻（毫秒），否则 `undefined`。
 *
 * 判据三件：盘上记录属于这个 cwd、`sessionId` 与当前会话相同、`at` 在 `SAME_SESSION_WINDOW_MS` 内。
 * 换了会话（新 sessionId）或换了项目都不受影响 —— 那正是交接该做的事。
 */
function sameSessionHandoffAt(cwd: string, sessionId: string): number | undefined {
	if (!sessionId) return undefined;
	const raw = readLastHandoffRecord();
	if (!raw) return undefined;
	if (typeof raw.cwd === "string" && raw.cwd !== "" && raw.cwd !== cwd) return undefined;
	if (String(raw.sessionId ?? "") !== sessionId) return undefined;
	const at = Date.parse(String(raw.at ?? ""));
	if (!Number.isFinite(at) || Date.now() - at >= sameSessionWindowMs()) return undefined;
	return at;
}

/** 同一会话交接过就拒绝：换一次会话只会把刚建好的会话再换掉一次。 */
const SAME_SESSION_REFUSAL =
	"本会话已经交接过（sessionId 相同），换会话不解决任何问题；确实要再交一次就 /reload 或开新会话";

function inChildProcess(): boolean {
	const depth = (v: string | undefined) => Number(v ?? "") >= 1;
	return (
		process.env.PI_SUBAGENT_CHILD === "1" ||
		depth(process.env.PI_SUBAGENT_DEPTH) ||
		depth(process.env.PI_FABRIC_DEPTH) ||
		Boolean(process.env.PI_FABRIC_AGENT_NAME)
	);
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	const text = typeof value === "string" ? value.trim().toLowerCase() : "";
	return (allowed as readonly string[]).includes(text) ? (text as T) : fallback;
}

/** Reads `agent-handoff.json`; unknown/invalid fields fall back to defaults (never throws). */
export function readConfig(): HandoffConfig {
	let raw: Record<string, unknown> = {};
	try {
		raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as Record<string, unknown>;
	} catch {
		/* missing or broken config: defaults */
	}
	const timeout = Number(raw.switchPromptTimeoutMs ?? DEFAULTS.switchPromptTimeoutMs);
	const minBrief = Number(raw.minBriefChars ?? DEFAULTS.minBriefChars);
	return {
		switchPolicy: pick(raw.switchPolicy, SWITCH_POLICIES, DEFAULTS.switchPolicy),
		switchPromptTimeoutMs: Number.isFinite(timeout) && timeout >= 0 ? timeout : DEFAULTS.switchPromptTimeoutMs,
		switchTimeoutAnswer: pick(raw.switchTimeoutAnswer, SWITCH_ANSWERS, DEFAULTS.switchTimeoutAnswer),
		minBriefChars: Number.isFinite(minBrief) && minBrief > 0 ? minBrief : DEFAULTS.minBriefChars,
	};
}

/**
 * The hint shown when this session is unattended (or was created by a handoff) and the installed
 * pi-subagents cannot yet answer its own switch prompt.
 *
 * Returns `undefined` when there is nothing to say: pi-subagents is new enough *and* its own config
 * already answers the select. Everything is advice — a handoff is never blocked on it, because blocking
 * on a file this package does not own is exactly the coupling the patcher used to create.
 */
export function switchBridgeHint(support: SubagentsSupport, config: HandoffConfig = readConfig()): string | undefined {
	if (!support.found) {
		return (
			"pi-subagents is not installed, so its session-switch policy is unknown. If you switch sessions unattended " +
			"with background subagents running, install a release that ships `sessionSwitch` (`pi install npm:pi-subagents`)."
		);
	}
	if (!support.supportsSessionSwitch) {
		return (
			`The installed pi-subagents ${support.version ?? "(unknown version)"} predates the \`sessionSwitch\` config option ` +
			"(nicobailon/pi-subagents#3383, merged upstream 2026-11-27 but not released yet). With background subagents " +
			"running, do not hand off unattended: the switch guard's TUI select has no timeout and the replacement session " +
			"never starts. Wait for the release, or keep a human at the TUI for the swap. pi-agent-handoff no longer patches " +
			"that install."
		);
	}
	if (support.configuredPolicy && support.configuredPolicy !== "ask") return undefined;
	const snippet = JSON.stringify(
		{
			sessionSwitch: {
				policy: config.switchPolicy === "ask" ? "take" : config.switchPolicy,
				promptTimeoutMs: config.switchPromptTimeoutMs,
				timeoutAnswer: config.switchTimeoutAnswer,
			},
		},
		null,
		2,
	);
	return (
		`pi-subagents ${support.version ?? ""} supports \`sessionSwitch\`, but ${support.configPath} still answers "ask", so an ` +
		"unattended handoff waits on the switch select forever. Add (or merge) this into that file:\n" +
		`${snippet}\n` +
		"`policy: \"take\"` carries the work into the replacement session, `\"leave\"` stops it here. `agent-handoff.json` `switchPolicy` `" +
		"is only the suggestion used for this snippet now (deprecated: pi-subagents reads its own config)."
	);
}

/**
 * One hint per process: a `/reload` re-instantiates the extension (new module state), which is fine — the
 * user asked for it. The line is also appended to `<state>/pi-subagents-bridge.log`, so the advice is still
 * recoverable after a TUI notification scrolls away.
 */
let bridgeHintShown = false;

export function notifySwitchBridge(
	// 只依赖这两项，但 `kind` 必须用 pi 的联合类型：ExtensionContext.ui.notify 是
	// `(message, type?: "warning" | "info" | "error") => void`，写成 `string` 会让真 ctx 不可赋值。
	ctx: { cwd: string; ui: { notify: (message: string, kind?: "warning" | "info" | "error") => void } },
	support: SubagentsSupport = detectSubagentsSupport({ agentDir: AGENT_DIR }),
	config: HandoffConfig = readConfig(),
): string | undefined {
	if (bridgeHintShown) return undefined;
	// Only worth saying where a handoff is actually unattended: pi-auto's auto mode, an orchestrator-launched
	// (boot-marked) session, or a project whose last-handoff.json says a handoff already happened.
	if (!unattended() && readLastHandoffAt(ctx.cwd) === 0) return undefined;
	const hint = switchBridgeHint(support, config);
	if (!hint) return undefined;
	bridgeHintShown = true;
	try {
		fs.mkdirSync(STATE_DIR, { recursive: true });
		fs.appendFileSync(BRIDGE_LOG, `${new Date().toISOString()} ${hint.replace(/\s+/g, " ")}\n`);
	} catch {
		/* logging is best-effort */
	}
	try {
		ctx.ui.notify(hint, "warning");
	} catch {
		/* no UI: the log line is all we can do */
	}
	return hint;
}

/** Writes the brief next to the state dir for audit/replay. Returns the path when it worked. */
export function saveBrief(
	brief: string,
	meta: { sessionId: string; sessionFile?: string; cwd: string; goal?: string },
	now: Date = new Date(),
): string | undefined {
	try {
		fs.mkdirSync(BRIEF_DIR, { recursive: true });
		const stamp = now.toISOString().replace(/[:.]/g, "-");
		const file = path.join(BRIEF_DIR, `${stamp}-${meta.sessionId.slice(0, 8)}.md`);
		const header = [
			`<!-- handoff ${now.toISOString()} -->`,
			`from-session: ${meta.sessionId}`,
			`from-file: ${meta.sessionFile ?? "-"}`,
			`cwd: ${meta.cwd}`,
			meta.goal ? `goal: ${meta.goal}` : "",
			"",
			"",
		].join("\n");
		fs.writeFileSync(file, header + brief + "\n");
		return file;
	} catch {
		return undefined;
	}
}

export function buildKickoff(brief: string, goal?: string): string {
	return (goal ? `# ${goal}\n\n${brief}` : brief) + LOOP_HINT;
}

/** `PI_AUTO_HANDOFF=auto` means no human is watching; mirrors pi-auto's `handoffMode()`. */
function inAutoMode(): boolean {
	return (process.env.PI_AUTO_HANDOFF ?? "").trim().toLowerCase() === "auto";
}

/**
 * The boot markers pi-auto's runner injects; same source as `pi-auto/src/contract/paths.ts:isBootSession`.
 * Any of them means an orchestrator launched this session, so nobody is at the TUI even when
 * `PI_AUTO_HANDOFF` was never set (`auto_switch handoff` does not set it).
 */
const BOOT_ENV = ["PI_AUTO_SESSION_ID", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"] as const;

export function isBootSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return BOOT_ENV.some((name) => Boolean(env[name]?.trim()));
}

/** Nobody is at the TUI: pi-auto's own handoff mode, or a boot-marked (orchestrator-launched) session. */
function unattended(): boolean {
	return inAutoMode() || isBootSession();
}


export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;

	pi.registerTool({
		name: "session_handoff",
		label: "Session Handoff",
		description:
			"Hand the work to a brand-new session: pass a self-contained brief, this run ends, a /new-equivalent " +
			"session starts, and the brief is sent there as its first message so work continues without a human. " +
			"Use when the context is nearly full or the remaining work is scattered enough to want a clean context " +
			"(e.g. to fan out subagents). Irreversible: the current session is not resumed automatically.",
		parameters: Type.Object({
			brief: Type.String({
				description:
					"Self-contained brief for the new session: background and decisions already made, absolute file/dir " +
					"paths, the to-do list, and how each item is verified. The new session does not see this conversation.",
			}),
			goal: Type.Optional(Type.String({ description: "One-line goal, stored in the brief header and shown as the kickoff title." })),
		}),
		promptSnippet: "Hand the work to a fresh session with a self-contained brief (context full / work scattered).",
		promptGuidelines: [
			"Use session_handoff when the context is nearly full or the remaining work is scattered enough that a clean context (and fresh subagent fan-out) beats continuing here; the brief must be self-contained (background, absolute paths, to-dos, acceptance checks) because the new session cannot see this conversation.",
			"session_handoff ends this run and drops process-local scheduled continuations and foreground subagent bindings; background async subagents follow the work when pi-subagents allows it. Do not use it for work that this run can finish.",
		],
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const config = readConfig();
			const brief = String(params.brief ?? "").trim();
			const goal = params.goal ? String(params.goal).trim() : undefined;
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

			if (brief.length < config.minBriefChars) {
				return fail(
					`Brief is too short (< ${config.minBriefChars} chars) to be self-contained. Include background, paths, to-dos and acceptance checks.`,
				);
			}
			if (Buffer.byteLength(brief, "utf8") > MAX_BRIEF_BYTES) {
				return fail(`Brief is too large (> ${MAX_BRIEF_BYTES / 1024} KiB). Write the long part to a file and reference its path.`);
			}
			if (ctx.mode !== "tui") {
				return fail(`session_handoff needs an interactive session (current mode=${ctx.mode}); session replacement is TUI-only.`);
			}
			if (usedThisRun) return fail("A handoff already happened in this run; refusing a second one (no session ping-pong).");
			if (Date.now() - lastHandoffClock(ctx.cwd) < DEBOUNCE_MS) {
				return fail(`Less than ${DEBOUNCE_MS / 1000}s since the last handoff; refusing.`);
			}
			// 15 s 去抖之后还有第二道：同一会话已经交接过（窗口内）⇒ 再派一次只是换掉这个会话自己。
			const sessionId = ctx.sessionManager.getSessionId();
			if (sameSessionHandoffAt(ctx.cwd, sessionId) !== undefined) return fail(SAME_SESSION_REFUSAL);

			const debounceBefore = snapshotLastHandoff(ctx.cwd);
			usedThisRun = true;
			stampLastHandoff(Date.now(), sessionId, ctx.cwd);
			const briefFile = saveBrief(brief, {
				sessionId,
				sessionFile: ctx.sessionManager.getSessionFile(),
				cwd: ctx.cwd,
				goal,
			});
			pending = { brief, goal, from: sessionId, briefFile, debounceBefore };
			return {
				content: [
					{
						type: "text" as const,
						text: `Brief recorded${briefFile ? ` (${briefFile})` : ""}. The new session starts as soon as this run ends.`,
					},
				],
				details: { briefFile, goal },
				terminate: true,
			};
		},
	});

	pi.registerCommand("handoff-new", {
		description: "Hand the work to a fresh session: /handoff-new [brief text] (no argument = the brief the model just wrote)",
		handler: async (args, ctx) => {
			const typed = args.trim();
			// The tool stamps the debounce clock when it records the brief and then dispatches this command itself:
			// that dispatch *is* the recorded attempt, so it must not be refused by its own stamp. A brief that
			// arrives any other way (a model typing /handoff-new, pi-auto dispatching its own text) is a second
			// handoff request and has to clear the window — otherwise two dispatchers swap the session twice.
			const attempt = pending;
			const replay = Boolean(attempt) && !typed;
			const text = typed || attempt?.brief || "";
			if (!text) {
				ctx.ui.notify("No brief available: call the session_handoff tool first, or pass /handoff-new <brief text>", "error");
				return;
			}
			if (Buffer.byteLength(text, "utf8") > MAX_BRIEF_BYTES) {
				ctx.ui.notify(
					`Brief is too large (> ${MAX_BRIEF_BYTES / 1024} KiB); refusing. Write the long part to a file and reference its path.`,
					"error",
				);
				return;
			}
			if (!replay && Date.now() - lastHandoffClock(ctx.cwd) < DEBOUNCE_MS) {
				ctx.ui.notify(`Less than ${DEBOUNCE_MS / 1000}s since the last handoff; refusing.`, "error");
				return;
			}
			// 同一会话已经交接过 ⇒ 换会话不解决任何问题。`replay` 是 tool 自己派发的裸 `/handoff-new`：
			// 那一次派发就是 tool 刚记下 brief 的那次交接，不受这条（也不受去抖）限制。
			if (!replay && sameSessionHandoffAt(ctx.cwd, ctx.sessionManager.getSessionId()) !== undefined) {
				ctx.ui.notify(SAME_SESSION_REFUSAL, "error");
				return;
			}
			if (ctx.mode !== "tui") {
				ctx.ui.notify(`Session replacement is TUI-only (current mode=${ctx.mode})`, "error");
				return;
			}
			await ctx.waitForIdle();

			const parentSession = ctx.sessionManager.getSessionFile();
			// Snapshot before clearing: a cancelled or failing swap must put the brief, this run's handoff
			// budget and the debounce clock back, otherwise the brief only sits on disk, the new session never
			// receives it, and the model can only get "already happened" (or "less than 15s") if it retries
			// (an unattended run stalls silently). The clock baseline comes from the attempt itself: the tool
			// stamped it when the brief was recorded, which is earlier than this point.
			const goal = attempt?.goal;
			const previousHandoff = attempt?.debounceBefore ?? snapshotLastHandoff(ctx.cwd);
			pending = undefined;
			stampLastHandoff(Date.now(), ctx.sessionManager.getSessionId(), ctx.cwd);
			const kickoff = buildKickoff(text, goal);
			const rollback = () => {
				pending = attempt;
				usedThisRun = false;
				// 回滚也要落到磁盘上：否则新实例（或下次读回）看见的还是「刚换过会话」，重试要白等 15 s。
				// `sessionId` 一起还原：只还原 `at` 会把**本会话**写成「已经交接过」，撞上同一会话窗。
				stampLastHandoff(previousHandoff.at, previousHandoff.sessionId, ctx.cwd);
			};

			try {
				const result = await ctx.newSession({
					parentSession,
					withSession: async (replacementCtx) => {
						replacementCtx.ui.notify("Handoff done: the new session is starting", "info");
						await replacementCtx.sendUserMessage(kickoff, { deliverAs: "steer" });
					},
				});
				if (result.cancelled) {
					rollback();
					ctx.ui.notify(
						"Handoff cancelled by a session_before_switch handler; the brief, this run's handoff budget and the 15 s debounce clock are all restored, so it can be retried right away (run /handoff-new again)",
						"error",
					);
				}
			} catch (error) {
				rollback();
				ctx.ui.notify(
					`Handoff failed (${error instanceof Error ? error.message : String(error)}); the brief, this run's handoff budget and the 15 s debounce clock are restored, so it can be retried right away (run /handoff-new again)`,
					"error",
				);
				throw error;
			}
		},
	});

	// The tool cannot replace a session while the agent runs; do it once the run has settled.
	pi.on("agent_settled", () => {
		if (!pending) return;
		// `expandPromptTemplates` makes this dispatch as a command instead of reaching the model.
		pi.sendUserMessage("/handoff-new", { deliverAs: "followUp", expandPromptTemplates: true });
	});

	// A new user turn re-arms the one-handoff-per-run budget.
	pi.on("before_agent_start", () => {
		usedThisRun = false;
	});

	pi.on("session_start", (_event, ctx) => {
		// 换会话会 reload 本扩展：去抖时钟的初值取自磁盘（上一次交接真正开始的时刻），不只是 0
		lastHandoffAt = lastHandoffClock(ctx.cwd);
		// Read-only: pi-subagents owns its switch policy; we only say what is missing (once per process).
		notifySwitchBridge(ctx);
	});
}
