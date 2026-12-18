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
 *   1. Tool `session_handoff(brief | done/todo/human, goal?)` — persists the brief (written, or
 *      composed from the batch facts), records `pending`, returns `terminate: true` (this run ends).
 *   2. On `agent_settled` (agent idle) the extension posts `/handoff-new` to itself via
 *      `injectCommand(pi, "/handoff-new", { deliverAs: "followUp" })`, so it dispatches as a command.
 *   3. The command has `ExtensionCommandContext`, so it can `ctx.newSession({ parentSession,
 *      withSession })`; inside `withSession` it injects the kickoff on the *replacement*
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
import { claimSettleDispatch } from "pi-plugin-kit";
import { injectCommand, injectUserMessage } from "pi-session-inject";
import { Type } from "typebox";

import { appendHandoffAudit, clampGoal } from "../src/audit-log.ts";
import type { HandoffAuditEvent } from "../src/audit-log.ts";
import { MAX_BRIEF_BYTES, assertBriefLength, kickoffFor, saveBrief as saveBriefTo } from "../src/brief.ts";
import {
	inChildProcess,
	readConfig as readConfigFile,
	unattended,
	type HandoffConfig,
} from "../src/config.ts";
import { recordSwapOnStart } from "../src/confirm.ts";
import { DEBOUNCE_MS, createLastHandoffStore, type LastHandoffSnapshot } from "../src/last-handoff.ts";
import { createHandoffProvider, lookupHandoffProvider, registerHandoffProvider } from "../src/provider.ts";
import type { HandoffProvider, PendingHandoff } from "../src/provider.ts";
import { notifySwitchBridge as notifyBridge } from "../src/switch-bridge.ts";
import { WaitTimeoutError, waitTimeoutMs, withTimeout } from "../src/wait.ts";
import { agentDirFromEnv, detectSubagentsSupport, type SubagentsSupport } from "./pi-subagents-support.ts";

// 判据只走 `agentDirFromEnv()`（env 变量 trim 后优先、`~` 走 kit 的 `expandHome`、否则 `<home>/.pi/agent`）：
// 这里再手抄一遍 trim 会让 `"~"` 在本文件里解析成字面量目录、在 `agentDirFromEnv` 里解析成家目录
// （同一次启动里 AGENT_DIR 与 detectSubagentsSupport 对着两个家目录）。
const AGENT_DIR = agentDirFromEnv();
const STATE_DIR = path.join(AGENT_DIR, "state", "agent-handoff");
const BRIEF_DIR = path.join(STATE_DIR, "briefs");
const CONFIG_FILE = process.env.PI_AGENT_HANDOFF_CONFIG?.trim() || path.join(AGENT_DIR, "agent-handoff.json");
const LAST_HANDOFF_FILE = path.join(STATE_DIR, "last-handoff.json");

type Pending = {
	brief: string;
	goal?: string;
	from: string;
	briefFile?: string;
	/**
	 * The `last-handoff.json` state as it was before this attempt stamped the debounce clock. Recording the
	 * brief starts the window, so a swap that is cancelled or fails must roll back to this snapshot (not to
	 * the value it finds at swap time) or the documented "it can be retried" is a lie for 15 s.
	 * `fromSessionId` is part of it: rolling back `at` alone would record *this* session as the one that handed
	 * off 15 s/30 min ago and block the retry it just promised.
	 */
	debounceBefore: LastHandoffSnapshot;
};

let usedThisRun = false;
/**
 * 去抖与同会话窗口的所有状态都在这一份 store 里（磁盘 `last-handoff.json` + 本实例的内存基线）。
 *
 * 为什么不能只靠内存：换会话（`/new`、交接本身、`/reload`）会重新实例化扩展，新实例从 0 起算，15 s
 * 去抖对「刚换完会话马上再交接」等于不存在（交接 ping-pong）。记录形状/`cwd` 判据见 `src/last-handoff.ts`。
 */
const lastHandoff = createLastHandoffStore(LAST_HANDOFF_FILE);

/**
 * 交接的进程内服务（`src/provider.ts`）：能力查询 + 交棒提交 + pending 与兜底都在这里。
 *
 * 为什么放在入口装配：provider 需要本实例的 store（去抖/同会话窗）、配置与归档目录，而这三样都是
 * 本扩展的进程级状态。外部调用方（pi-auto）通过 `globalThis[Symbol.for("pi.handoff.provider")]` 拿到它，
 * 不需要 import 本包（没装本包时那次查找失败 = 没有交接能力，调用方退化成「写 brief + off」）。
 */
const provider: HandoffProvider = createHandoffProvider({
	store: lastHandoff,
	briefDir: BRIEF_DIR,
	stateDir: STATE_DIR,
	config: () => readConfig(),
	child: () => inChildProcess(),
});

/** 同一会话交接过就拒绝：换一次会话只会把刚建好的会话再换掉一次。 */
const SAME_SESSION_REFUSAL =
	"本会话已经交接过（sessionId 相同），换会话不解决任何问题；确实要再交一次就 /reload 或开新会话";

/** Reads `agent-handoff.json` (defaults for unknown/invalid fields, see `src/config.ts`). */
function readConfig(): HandoffConfig {
	return readConfigFile(CONFIG_FILE);
}

/**
 * Session-start advice: only for sessions where a handoff is actually unattended (pi-auto's auto mode,
 * a boot-marked orchestrator session, or a project whose `last-handoff.json` says one already happened),
 * and only when the installed pi-subagents cannot answer its own switch prompt. Never blocks anything.
 */
/** One hint per process: `/reload` re-instantiates this module, which is the user asking for it. */
let bridgeHintShown = false;

function notifySwitchBridge(
	ctx: { cwd: string; ui: { notify: (message: string, kind?: "warning" | "info" | "error") => void } },
	support: SubagentsSupport = detectSubagentsSupport({ agentDir: AGENT_DIR }),
	config: HandoffConfig = readConfig(),
): string | undefined {
	if (bridgeHintShown) return undefined;
	const hint = notifyBridge(ctx, {
		stateDir: STATE_DIR,
		support,
		config,
		// `speak: 没人在看交棒（或本项目刚交接过）`。用 `clock` 而不是 `at`：`last-handoff.json` 会被
		// `session_start` 的消费口删掉（交棒确认），而这个提示最该说话的就是「刚被交棒出来的会话」。
		speak: unattended() || lastHandoff.clock(ctx.cwd) !== 0,
	});
	if (hint) bridgeHintShown = true;
	return hint;
}

export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;
	// 子进程（子 agent / async runner）不注册 provider：它换的是别人（父会话）的会话。
	registerHandoffProvider(provider);

	pi.registerTool({
		name: "session_handoff",
		label: "Session Handoff",
		description:
			"Hand the work to a brand-new session: pass a self-contained brief (or the batch facts done/todo/human), " +
			"this run ends and a /new-equivalent session starts from it, so work continues without a human. The brief is " +
			"persisted in full; by default the new session's first message is a pointer to that file (plan first, read it " +
			"before acting), not the text itself. Use when the context is nearly full, the remaining work is scattered " +
			"enough to want a clean context (e.g. to fan out subagents), or a batch is finished and the next batch should " +
			"continue now in a fresh session. Do not just end the turn idle with non-human work left. " +
			"Irreversible: the current session is not resumed automatically.",
		parameters: Type.Object({
			brief: Type.Optional(
				Type.String({
					description:
						"Self-contained brief for the new session: background and decisions already made, absolute file/dir " +
						"paths, the to-do list, and how each item is verified. The new session does not see this conversation. " +
						"Wins over done/todo/human when both are given.",
				}),
			),
			goal: Type.Optional(Type.String({ description: "One-line goal, stored in the brief header and shown as the kickoff title." })),
			done: Type.Optional(
				Type.String({ description: "Batch facts instead of a written brief: what this session finished (1-3 lines, the new session's do-not-redo list)." }),
			),
			todo: Type.Optional(Type.String({ description: "Batch facts: the remaining non-human work (file/section pointers or one concrete task)." })),
			human: Type.Optional(Type.String({ description: "Batch facts: what is blocked on a human (the new session must not retry it)." })),
			acceptance: Type.Optional(
				Type.String({
					description:
						"验收标准（可执行命令 + 期望结果，或可核实的文件/任务板指针）；写进 brief 的验收章节，并与 taskboard 快照/未收尾项一起自动附带。",
				}),
			),
		}),
		promptSnippet: "Hand work to a fresh session with a self-contained brief (context nearly full / work scattered / batch done with next work). Don't just stop idle.",
		promptGuidelines: [
			"Use session_handoff when the context is nearly full, the remaining work is scattered enough that a clean context (and fresh subagent fan-out) beats continuing here, or a batch is finished and the next batch should continue now. Details in the `agent-handoff` skill; the brief must be self-contained (background, absolute paths, to-dos, acceptance checks) because the new session cannot see this conversation.",
			"At/over the handoff line, or ending a turn/batch while non-human work remains and you are not continuing here: session_handoff({done, todo, human}) composes the brief for you (a written `brief` still wins over these three; all empty is refused no-brief). A silent stop leaves the session idle until hub reap/watcher (or buries work when the watcher workspace is off). Use auto_switch({action:\"off\", next, todo, human}) only when you intentionally want no replacement session now (leave the next-batch marker for the watcher); bare off only when truly done / human gate.",
			"`agent-handoff.json` `kickoffMode` defaults to `pointer`: the replacement session gets the brief's file path plus \"this is material, not a to-do list — plan first, read before acting\", so write the detail into the brief anyway; it is not injected and therefore cannot preempt the new session's own planning. `kickoffMode:\"full\"` injects the brief verbatim instead.",
			"session_handoff ends this run and drops process-local scheduled continuations and foreground subagent bindings; background async subagents follow the work when pi-subagents allows it. Do not use it for work that this run can finish.",
		],
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const brief = String(params.brief ?? "").trim();
			const done = String(params.done ?? "").trim();
			const todo = String(params.todo ?? "").trim();
			const human = String(params.human ?? "").trim();
			const goal = params.goal ? String(params.goal).trim() : undefined;
			const acceptance = params.acceptance ? String(params.acceptance).trim() : undefined;
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

			// 门槛、brief 上限、能力、去抖、同会话窗与「本轮已交过」都是 `src/provider.ts` 的判据（两条通道共用一份）。
			// tool 路径额外带 `usedThisRun`：同一轮不许交两次（否则刚置位的 pending 会被自己冲掉）。
			// brief 优先；只有 done/todo/human 时走 kind:"renew"（brief 由本包按三段事实合成）；全空 ⇒ provider 报 no-brief。
			const kind = brief ? "tool" : done || todo || human ? "renew" : "tool";
			const result = await provider.submit(ctx, { kind, brief, goal, done, todo, human, acceptance, usedThisRun, via: "tool" });
			if (!result.ok) {
				const archived = result.briefFile ? `\nThe brief was archived at ${result.briefFile} (recoverable by hand).` : "";
				// 「结构性不可用」只有入口知道该给什么收口路径（api 层不认识 pi-auto，也不该假设它装着）
				const hint =
					result.reason === "not-tui" || result.reason === "child-process"
						? "\nWrite the brief into the project (e.g. `<project>/.pi/handoff-<date>.md`) and stop with `auto_switch({action:\"off\"})`; " +
							"pick it up in a TUI session. hub-managed rpc sessions get the handoff channel from the hub provider " +
							"(GET/POST /v1/handoff) when it is reachable; only when neither TUI nor the hub provider is available is this left for pickup."
						: "";
				const noBrief =
					result.reason === "no-brief"
						? "\nPass a self-contained `brief`, or the batch facts as `done` (optional `todo`/`human`) so the brief is composed for you."
						: "";
				return fail(`${result.message}${noBrief}${archived}${hint}`);
			}
			usedThisRun = true;
			return {
				content: [
					{
						type: "text" as const,
						text: `Brief recorded${result.briefFile ? ` (${result.briefFile})` : ""}. The new session starts as soon as this run ends.`,
					},
				],
				details: { briefFile: result.briefFile, goal, composedFromBatchFacts: kind === "renew" },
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
			const attempt = provider.pending();
			const replay = Boolean(attempt) && !typed;
			// `replay` 只可能是 `agent_settled` 那次自动派发（它发的就是裸 `/handoff-new`）：`via` 因此三分。
			const via = replay ? "auto" : "command";
			const text = typed || attempt?.brief || "";
			// 换手成功后宿主把这条 ctx 判死（`ExtensionRunner.assertActive`：再读 `cwd`/`sessionManager`/`ui` 就抛
			// "This extension ctx is stale after session replacement"，TUI 里显示成一条 command error）。而
			// `swapped`、`switch-cancelled`、`timeout` 这些出口全都排在 `ctx.newSession()` 之后 ⇒ 入口先快照成普通值，
			// 出口只碰快照（`ui` 也一起取好引用：换手后连 `ctx.ui` 这个属性都读不得）。
			const cwd = ctx.cwd;
			const sessionId = ctx.sessionManager.getSessionId();
			const mode = ctx.mode;
			const ui = ctx.ui;
			// 每一条出口都落一条审计：事后要能回答「谁派发的、被哪条判据挡下的」，而不是只有 TUI 里一闪而过的 notify。
			const log = (event: Omit<HandoffAuditEvent, "via">) =>
				appendHandoffAudit(STATE_DIR, { via, cwd, sessionId, replay, ...event });
			// `goal` 的落库口径与 hub 侧 `links[<id>].goal` 一致（trim 后 ≤200 字符）：混合链下客户端两边都能取到。
			const goalOfAttempt = clampGoal(attempt?.goal);
			const refuse = (reason: string, message: string, extra: { briefBytes?: number } = {}) => {
				log({ event: "refuse", reason, briefBytes: extra.briefBytes, goal: goalOfAttempt });
				ui.notify(message, "error");
			};
			if (!text) {
				refuse(
					"no-brief",
					"No brief available: call the session_handoff tool first, or pass /handoff-new <brief text>",
				);
				return;
			}
			const briefBytes = Buffer.byteLength(text, "utf8");
			// 命令通道也得看 `minBriefChars`：否则手敲 `/handoff-new fix it` 就是一条「没 brief 的换手」。
			const tooShort = assertBriefLength(text, readConfig());
			if (tooShort) {
				refuse("brief-too-short", tooShort, { briefBytes });
				return;
			}
			// `kickoffMode` 只有「brief 来自 pending」时此刻才已知（手敲的 brief 要等落盘后才知道形态），
			// 那一路由下面的 `swapped` 补全；两种入口最终都会在审计里留下同一个口径。
			log({
				event: "dispatch",
				briefBytes,
				goal: goalOfAttempt,
				briefFile: attempt?.briefFile,
				kickoffMode: attempt?.kickoffMode,
				kickoffBytes: attempt?.kickoff ? Buffer.byteLength(attempt.kickoff, "utf8") : undefined,
			});
			if (briefBytes > MAX_BRIEF_BYTES) {
				refuse(
					"brief-too-large",
					`Brief is too large (> ${MAX_BRIEF_BYTES / 1024} KiB); refusing. Write the long part to a file and reference its path.`,
					{ briefBytes },
				);
				return;
			}
			if (!replay && Date.now() - lastHandoff.clock(cwd) < DEBOUNCE_MS) {
				refuse("debounce", `Less than ${DEBOUNCE_MS / 1000}s since the last handoff; refusing.`, { briefBytes });
				return;
			}
			// 同一会话已经交接过 ⇒ 换会话不解决任何问题。`replay` 是 tool 自己派发的裸 `/handoff-new`：
			// 那一次派发就是 tool 刚记下 brief 的那次交接，不受这条（也不受去抖）限制。
			if (!replay && lastHandoff.sameSessionAt(cwd, sessionId) !== undefined) {
				refuse("same-session", SAME_SESSION_REFUSAL, { briefBytes });
				return;
			}
			if (mode !== "tui") {
				refuse("not-tui", `Session replacement is TUI-only (current mode=${mode})`, { briefBytes });
				return;
			}
			// Snapshot before clearing: a cancelled or failing swap must put the brief, this run's handoff
			// budget and the debounce clock back, otherwise the brief only sits on disk, the new session never
			// receives it, and the model can only get "already happened" (or "less than 15s") if it retries
			// (an unattended run stalls silently). The clock baseline comes from the attempt itself: the tool
			// stamped it when the brief was recorded, which is earlier than this point — and taking it *before*
			// the bounded wait below is what lets a timeout roll back to that same attempt.
			const goal = attempt?.goal;
			// 回滚由 provider 做（pending + 去抖时钟 + `fromSessionId` 一起还原），入口只负责恢复本轮预算。
			const rollback = () => {
				provider.rollback(attempt);
				usedThisRun = false;
			};

			/**
			 * 两处等待都上界（`src/wait.ts`，`PI_AGENT_HANDOFF_WAIT_MS` 默认 90 s）。超时按「可重试的取消」处理：
			 * 先 `rollback()` 再做 `refuse(reason="timeout")`（后者只落审计 + 一条 notify），然后正常 return —— 不 throw，
			 * 否则宿主会把同一次超时再报一遍错，变成两条 error notify。
			 */
			const waitMs = waitTimeoutMs();
			const refuseTimeout = (label: string) => {
				rollback();
				const message =
					`Handoff aborted: ${label} did not return within ${waitMs} ms (unbounded session switch or a stalled run). ` +
					"The brief, this run's handoff budget and the 15 s debounce clock are all restored, so it can be retried right away (run /handoff-new again)";
				refuse("timeout", message, { briefBytes });
			};

			try {
				await withTimeout(ctx.waitForIdle(), waitMs, "waitForIdle");
			} catch (error) {
				if (!(error instanceof WaitTimeoutError)) throw error;
				refuseTimeout(error.label);
				return;
			}

			const parentSession = ctx.sessionManager.getSessionFile();
			provider.take();
			lastHandoff.stamp(Date.now(), sessionId, cwd);
			/**
			 * kickoff 的形态在 provider 置 pending 时已经算好（`attempt.kickoff`）——重放（`replay`）就直接用它，
			 * 指针模式与全文模式在这里不再各判一次。
			 *
			 * 手敲 `/handoff-new <text>`（`replay=false`）没有 pending：按同一份 `kickoffMode` 现场合成，
			 * 指针模式要先把这段 text 落盘（写不进去 ⇒ `kickoffFor` 自己退回全文）。
			 */
			const typedBriefFile = replay ? attempt?.briefFile : saveBriefTo(BRIEF_DIR, text, { sessionId, sessionFile: parentSession, cwd, goal });
			const planned =
				replay && attempt?.kickoff
					? { text: attempt.kickoff, mode: attempt.kickoffMode ?? ("full" as const) }
					: kickoffFor({ mode: readConfig().kickoffMode, brief: text, goal, briefFile: typedBriefFile });
			const kickoff = planned.text;
			const kickoffBytes = Buffer.byteLength(kickoff, "utf8");

			let replacementSessionId: string | null = null;
			/** `withSession` 是否真的跑过：这是「换会话已经发生」的唯一局部证据（不依赖宿主提供 sessionManager）。 */
			let withSessionRan = false;
			let result: { cancelled?: boolean };
			try {
				result = await withTimeout(ctx.newSession({
					parentSession,
					withSession: async (replacementCtx) => {
						withSessionRan = true;
						// 只用于审计：宿主不提供 sessionManager（测试夹/旧版）时留 null，绝不因此挡住换手。
						replacementSessionId = replacementCtx.sessionManager?.getSessionId?.() ?? null;
						replacementCtx.ui.notify("Handoff done: the new session is starting", "info");
						// **不 await** `sendUserMessage`：它内部 `prompt()` → `_startRun()` 要等新会话把 kickoff
						// 这一轮**跑完**才返回，而 `ctx.newSession()` 又 await 整个 `withSession`（宿主
						// `finishSessionReplacement()`）。于是「换手已经成功」被拖成「newSession 一直不返回」，
						// 到 90 s 上界被判成超时并回滚（2026-12-10 y700-elden 现场：5 s 就 swapped，
						// 90 s 后还报 Handoff aborted，且回滚把去抖时钟改回旧值）。投递是同步入队的，
						// 失败在异步路径上报给自己，不阻塞换会话事务。
						void (injectUserMessage(replacementCtx, kickoff, { deliverAs: "steer" }) as Promise<void>).catch((error: unknown) => {
							try {
								replacementCtx.ui.notify(
									`Handoff kickoff was not delivered (${error instanceof Error ? error.message : String(error)}); the new session has the brief path on disk`,
									"error",
								);
							} catch {
								/* 新会话的 UI 也可能不可用：不影响换手本身 */
							}
						});
					},
				}), waitMs, "newSession");
			} catch (error) {
				if (error instanceof WaitTimeoutError) {
					// `newSession` 不返回但 `withSession` 已经跑过 ⇒ 换会话**真的发生了**（新会话已 session_start、
					// kickoff 已入队）。这时按超时回滚等于把「成功」改成「失败」：错误提示、去抖时钟被改回旧值、
					// 同一份 brief 还会在新会话里再交一次。只认事实：记 swapped，不回滚、不报错。
					if (withSessionRan) {
						log({ event: "swapped", briefBytes, replacementSessionId, goal: clampGoal(goal), lateConfirm: true });
						return;
					}
					refuseTimeout(error.label);
					return;
				}
				rollback();
				log({ event: "refuse", reason: "error", briefBytes, error: String(error) });
				ui.notify(
					`Handoff failed (${error instanceof Error ? error.message : String(error)}); the brief, this run's handoff budget and the 15 s debounce clock are restored, so it can be retried right away (run /handoff-new again)`,
					"error",
				);
				throw error;
			}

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
				log({
					event: "swapped",
					briefBytes,
					replacementSessionId,
					goal: clampGoal(goal),
					briefFile: typedBriefFile,
					kickoffMode: planned.mode,
					kickoffBytes,
				});
			}
		},
	});

	// The tool cannot replace a session while the agent runs; do it once the run has settled.
	// 这一次派发会被 `/handoff-new` 以 `via: "auto"` 记进审计（`replay=true`），这里不重复记录。
	// 同一 settle 周期只许一个派发者（kit `claimSettleDispatch`）：pi-reload-queue 也会在 settle 后
	// 派 `/reload-later`，两个命令撞一条 deferred 队列时谁也不比谁重要，以前靠扩展注册顺序分先后。
	// 拿不到仲裁**不清 pending、不发**：下一个 settle 周期会重试（pending 与 brief 都在盘上）。
	pi.on("agent_settled", (event, ctx) => {
		// 不清 pending：`/handoff-new` 的 replay 判定与回滚都要看它，由命令通道 `take()`。
		if (!provider.pending()) return;
		const claim = claimSettleDispatch(event, "handoff");
		if (!claim.ok) {
			// 这一周期派发权归别人（典型：pi-reload-queue 的 `/reload-later`）。不发、也不清 pending：
			// 下一个 settle 周期会重试（brief 与 pending 都在盘上）。落一条审计，否则「那次自动换手怎么晚了一轮」无从归因。
			appendHandoffAudit(STATE_DIR, {
				event: "deferred",
				via: "auto",
				reason: `settle-claimed:${claim.winner}`,
				cwd: ctx.cwd,
				sessionId: ctx.sessionManager.getSessionId(),
				replay: true,
			});
			return;
		}
		// `expandPromptTemplates` makes this dispatch as a command instead of reaching the model.
		injectCommand(pi, "/handoff-new", { deliverAs: "followUp" });
	});

	// A new user turn re-arms the one-handoff-per-run budget; a handoff queued in a previous run
	// (dispatch refused / host never settled) must not survive into it.
	pi.on("before_agent_start", (_event, ctx) => {
		usedThisRun = false;
		provider.clear("new-turn", ctx.cwd);
	});

	// 会话结束（含换会话、进程退出）：pending 与兜底计时器一起撤，并把全局 provider 摘掉，
	// 免得下一个实例（或测试）拿到指向死 store 的服务。
	pi.on("session_shutdown", () => {
		provider.clear("session-shutdown");
		if (lookupHandoffProvider() === provider) registerHandoffProvider(undefined);
	});

	pi.on("session_start", (_event, ctx) => {
		// 换会话会 reload 本扩展：去抖时钟的初值取自磁盘（上一次交接真正开始的时刻），不只是 0
		lastHandoff.adopt(ctx.cwd);
		recordSwapOnStart(STATE_DIR, lastHandoff, ctx.cwd, ctx.sessionManager.getSessionId() ?? "");
		// Read-only: pi-subagents owns its switch policy; we only say what is missing (once per process).
		notifySwitchBridge(ctx);
	});
}
