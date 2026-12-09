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
 *   - A session that already handed off is not asked to hand off again inside the same-session window
 *     (30 min, `src/last-handoff.ts`): the second dispatch can only swap the session it just created,
 *     which fixes nothing. A *different* sessionId (the replacement session, or another project) is
 *     unaffected.
 *   - A session swap drops foreground commands and subagent bindings; disk-backed `pi-auto` timers and
 *     background commands live in the same process (same pid) and keep waking the replacement session.
 *     Background async subagents follow the work if `pi-subagents` lets them (see below).
 *
 * `pi-subagents` bridge (read-only): its session switch guard pops a TUI select ("Stay here / Switch and
 * take the work / Switch and leave the work here") whenever background subagent work exists, and TUI has
 * no timeout, so an unattended handoff would block forever. That answer is pi-subagents' own now
 * (`sessionSwitch.promptTimeoutMs` / `timeoutAnswer`, upstream #3383 — `policy` was dropped before the merge
 * and is rejected). This extension no longer
 * patches anyone's install and no longer writes switch env vars: `extensions/pi-subagents-support.ts`
 * looks at the installed copy and, at session start, prints what to configure.
 *
 * This file is the assembly + the words: `src/config.ts` (agent-handoff.json + env: child / unattended),
 * `src/last-handoff.ts` (the 15 s debounce and 30 min same-session window over `last-handoff.json`, atomic
 * write + rollback snapshot), `src/brief.ts` (brief size ceiling, archive, kickoff message).
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { appendHandoffAudit } from "../src/audit-log.ts";
import type { HandoffAuditEvent } from "../src/audit-log.ts";
import { MAX_BRIEF_BYTES, buildKickoff, saveBrief as saveBriefTo } from "../src/brief.ts";
import {
	inChildProcess,
	isBootSession,
	readConfig as readConfigFile,
	unattended,
	type HandoffConfig,
} from "../src/config.ts";
import { DEBOUNCE_MS, createLastHandoffStore, type LastHandoffSnapshot } from "../src/last-handoff.ts";
import { agentDirFromEnv, detectSubagentsSupport, type SubagentsSupport } from "./pi-subagents-support.ts";

export { buildKickoff } from "../src/brief.ts";
export { isBootSession } from "../src/config.ts";
export type { HandoffConfig } from "../src/config.ts";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || agentDirFromEnv();
const STATE_DIR = path.join(AGENT_DIR, "state", "agent-handoff");
const BRIEF_DIR = path.join(STATE_DIR, "briefs");
const CONFIG_FILE = process.env.PI_AGENT_HANDOFF_CONFIG?.trim() || path.join(AGENT_DIR, "agent-handoff.json");
const LAST_HANDOFF_FILE = path.join(STATE_DIR, "last-handoff.json");
const BRIDGE_LOG = path.join(STATE_DIR, "pi-subagents-bridge.log");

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
/**
 * 去抖与同会话窗口的所有状态都在这一份 store 里（磁盘 `last-handoff.json` + 本实例的内存基线）。
 *
 * 为什么不能只靠内存：换会话（`/new`、交接本身、`/reload`）会重新实例化扩展，新实例从 0 起算，15 s
 * 去抖对「刚换完会话马上再交接」等于不存在（交接 ping-pong）。记录形状/`cwd` 判据见 `src/last-handoff.ts`。
 */
const lastHandoff = createLastHandoffStore(LAST_HANDOFF_FILE);

/** 同一会话交接过就拒绝：换一次会话只会把刚建好的会话再换掉一次。 */
const SAME_SESSION_REFUSAL =
	"本会话已经交接过（sessionId 相同），换会话不解决任何问题；确实要再交一次就 /reload 或开新会话";

/** Reads `agent-handoff.json` (defaults for unknown/invalid fields, see `src/config.ts`). */
export function readConfig(): HandoffConfig {
	return readConfigFile(CONFIG_FILE);
}

/** 归档到本进程的 `<state>/agent-handoff/briefs/`（导出面与拆分前一致）。 */
export function saveBrief(
	brief: string,
	meta: { sessionId: string; sessionFile?: string; cwd: string; goal?: string },
	now: Date = new Date(),
): string | undefined {
	return saveBriefTo(BRIEF_DIR, brief, meta, now);
}

/**
 * The hint shown when this session is unattended (or was created by a handoff) and the installed
 * pi-subagents cannot answer its own switch prompt by itself.
 *
 * Three states, and only one of them speaks: the copy Pi loads answers the select (`promptTimeoutMs` > 0)
 * ⇒ `undefined`, nothing is printed on every `session_start`; the copy supports the option but its config
 * does not answer ⇒ the snippet to paste; the copy predates #3383 ⇒ where to get a build that has it.
 * Everything is advice — a handoff is never blocked on it, because blocking on a file this package does
 * not own is exactly the coupling the patcher used to create.
 */
export function switchBridgeHint(support: SubagentsSupport, config: HandoffConfig = readConfig()): string | undefined {
	if (!support.found) {
		return (
			"pi-subagents is not installed, so nothing bounds its session-switch prompt. If you switch sessions unattended " +
			"with background subagents running, install it (`pi install npm:pi-subagents`) and set `sessionSwitch` " +
			"(`promptTimeoutMs` + `timeoutAnswer`) in its config."
		);
	}
	if (!support.supportsSessionSwitch) {
		return (
			`The installed pi-subagents ${support.version ?? "(unknown version)"} predates the \`sessionSwitch\` config option ` +
			"(nicobailon/pi-subagents#3383, shipped upstream in 7db673d4). That copy always shows the switch select and the " +
			"select has no timeout, so an unattended handoff with background subagents waits until someone answers it. Fix: " +
			"pin a checkout of 7db673d4 or newer in `settings.json` `packages` instead of `npm:pi-subagents` (on this machine " +
			"the source worktree is `~/work/pi-subagents-7db673d4`, installed with `npm install --omit=dev`), then set " +
			"`promptTimeoutMs` in its config. pi-agent-handoff no longer patches that install."
		);
	}
	if (support.configuredPolicy && support.configuredPolicy !== "ask") return undefined;
	// Upstream 7db673d4 validates `sessionSwitch` key by key and rejects anything but these two: writing the
	// `policy` key from #3383's first revision makes pi-subagents refuse the whole config file, not just that key.
	const snippet = JSON.stringify(
		{
			sessionSwitch: {
				promptTimeoutMs: config.switchPromptTimeoutMs,
				timeoutAnswer: config.switchTimeoutAnswer,
			},
		},
		null,
		2,
	);
	return (
		`pi-subagents ${support.version ?? ""} supports \`sessionSwitch\`, but ${support.configPath} does not answer the ` +
		"select yet, so an unattended handoff waits on it until someone replies. Merge this into that file:\n" +
		`${snippet}\n` +
		`After \`promptTimeoutMs\` a prompt nobody answers is answered \`timeoutAnswer\`: "take" carries the running ` +
		'subagents into the replacement session, "leave" keeps them in this one, "stay" cancels the switch. Only these two ' +
		"keys are supported — `policy` was dropped before #3383 merged and is rejected, so do not add it."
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
	if (!unattended() && lastHandoff.at(ctx.cwd) === 0) return undefined;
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
			if (Date.now() - lastHandoff.clock(ctx.cwd) < DEBOUNCE_MS) {
				return fail(`Less than ${DEBOUNCE_MS / 1000}s since the last handoff; refusing.`);
			}
			// 15 s 去抖之后还有第二道：同一会话已经交接过（窗口内）⇒ 再派一次只是换掉这个会话自己。
			const sessionId = ctx.sessionManager.getSessionId();
			if (lastHandoff.sameSessionAt(ctx.cwd, sessionId) !== undefined) return fail(SAME_SESSION_REFUSAL);

			const debounceBefore = lastHandoff.snapshot(ctx.cwd);
			usedThisRun = true;
			lastHandoff.stamp(Date.now(), sessionId, ctx.cwd);
			const briefFile = saveBriefTo(BRIEF_DIR, brief, {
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
			// 每一条出口都落一条审计：事后要能回答「谁派发的、被哪条判据挡下的」，而不是只有 TUI 里一闪而过的 notify。
			const sessionId = ctx.sessionManager.getSessionId();
			const log = (event: Omit<HandoffAuditEvent, "via">) =>
				appendHandoffAudit(STATE_DIR, { via: "command", cwd: ctx.cwd, sessionId, replay, ...event });
			const refuse = (reason: string, message: string, extra: { briefBytes?: number } = {}) => {
				log({ event: "refuse", reason, briefBytes: extra.briefBytes });
				ctx.ui.notify(message, "error");
			};
			if (!text) {
				refuse(
					"no-brief",
					"No brief available: call the session_handoff tool first, or pass /handoff-new <brief text>",
				);
				return;
			}
			const briefBytes = Buffer.byteLength(text, "utf8");
			log({ event: "dispatch", briefBytes });
			if (briefBytes > MAX_BRIEF_BYTES) {
				refuse(
					"brief-too-large",
					`Brief is too large (> ${MAX_BRIEF_BYTES / 1024} KiB); refusing. Write the long part to a file and reference its path.`,
					{ briefBytes },
				);
				return;
			}
			if (!replay && Date.now() - lastHandoff.clock(ctx.cwd) < DEBOUNCE_MS) {
				refuse("debounce", `Less than ${DEBOUNCE_MS / 1000}s since the last handoff; refusing.`, { briefBytes });
				return;
			}
			// 同一会话已经交接过 ⇒ 换会话不解决任何问题。`replay` 是 tool 自己派发的裸 `/handoff-new`：
			// 那一次派发就是 tool 刚记下 brief 的那次交接，不受这条（也不受去抖）限制。
			if (!replay && lastHandoff.sameSessionAt(ctx.cwd, sessionId) !== undefined) {
				refuse("same-session", SAME_SESSION_REFUSAL, { briefBytes });
				return;
			}
			if (ctx.mode !== "tui") {
				refuse("not-tui", `Session replacement is TUI-only (current mode=${ctx.mode})`, { briefBytes });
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
			const previousHandoff = attempt?.debounceBefore ?? lastHandoff.snapshot(ctx.cwd);
			pending = undefined;
			lastHandoff.stamp(Date.now(), ctx.sessionManager.getSessionId(), ctx.cwd);
			const kickoff = buildKickoff(text, goal);
			const rollback = () => {
				pending = attempt;
				usedThisRun = false;
				// 回滚也要落到磁盘上：否则新实例（或下次读回）看见的还是「刚换过会话」，重试要白等 15 s。
				// `sessionId` 一起还原：只还原 `at` 会把**本会话**写成「已经交接过」，撞上同一会话窗。
				lastHandoff.stamp(previousHandoff.at, previousHandoff.sessionId, ctx.cwd);
			};

			let replacementSessionId: string | null = null;
			try {
				const result = await ctx.newSession({
					parentSession,
					withSession: async (replacementCtx) => {
						// 只用于审计：宿主不提供 sessionManager（测试夹/旧版）时留 null，绝不因此挡住换手。
						replacementSessionId = replacementCtx.sessionManager?.getSessionId?.() ?? null;
						replacementCtx.ui.notify("Handoff done: the new session is starting", "info");
						await replacementCtx.sendUserMessage(kickoff, { deliverAs: "steer" });
					},
				});
				if (result.cancelled) {
					rollback();
					// 被 `session_before_switch` 挡下（pi-subagents 的换会话守卫、pi-session-integrity 的冲突闸都能挡）：
					// 无人值守时这条 notify 没人看，审计里必须留下痕迹，否则「交棒没生效」只能靠猜。
					refuse(
						"switch-cancelled",
						"Handoff cancelled by a session_before_switch handler; the brief, this run's handoff budget and the 15 s debounce clock are all restored, so it can be retried right away (run /handoff-new again)",
						{ briefBytes },
					);
				} else {
					log({ event: "swapped", briefBytes, replacementSessionId });
				}
			} catch (error) {
				rollback();
				log({ event: "refuse", reason: "error", briefBytes, error: String(error) });
				ctx.ui.notify(
					`Handoff failed (${error instanceof Error ? error.message : String(error)}); the brief, this run's handoff budget and the 15 s debounce clock are restored, so it can be retried right away (run /handoff-new again)`,
					"error",
				);
				throw error;
			}
		},
	});

	// The tool cannot replace a session while the agent runs; do it once the run has settled.
	// 这一次派发会被 `/handoff-new` 以 `replay=true` 记进审计（`via: "command"`），这里不重复记录。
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
		lastHandoff.adopt(ctx.cwd);
		// Read-only: pi-subagents owns its switch policy; we only say what is missing (once per process).
		notifySwitchBridge(ctx);
	});
}
