/** `/handoff-new` 命令注册面（手敲 brief 与 `agent_settled` 自动重放共用）。 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { injectUserMessage } from "pi-session-inject";

import { appendHandoffAudit, clampGoal, readConfigVerdict, readSwapConfirmation } from "../../src/audit-log.ts";
import type { HandoffAuditEvent } from "../../src/audit-log.ts";
import { MAX_BRIEF_BYTES, assertBriefLength, kickoffFor, saveBrief as saveBriefTo } from "../../src/brief.ts";
import { DEBOUNCE_MS } from "../../src/last-handoff.ts";
import { classifyTargetApply, evaluateTargetGate, parseHandoffCommandArgs, revalidateStoredTarget, targetFacts } from "../../src/target-config.ts";
import type { HandoffTargetConfig } from "../../src/target-config.ts";
import { WaitTimeoutError, waitTimeoutMs, withTimeout } from "../../src/wait.ts";
import { SAME_SESSION_REFUSAL, type HandoffRuntime } from "./runtime.ts";

export function registerHandoffCommand(pi: ExtensionAPI, runtime: HandoffRuntime): void {
	pi.registerCommand("handoff-new", {
		description:
			"Hand the work to a fresh session: /handoff-new [--model <provider/id>] [--thinking <level>] [--] [brief text] (no flags/argument = the brief the model just wrote)",
		handler: async (args, ctx) => {
			const typed = args.trim();
			// ticket 05 / spec §5.2：严格 flag 文法只在 typed 路径上解析。auto replay（`agent_settled` 注入的
			// 裸 `/handoff-new`，`typed` 必为空）永不经过 flag 解析 —— 它携带 pending 捕获的目标，不是新 flags。
			// 文法拒收（`bad-args`）先于一切副作用（也先于 brief 闸）评估：零状态 —— 不 take pending、不盖去抖
			// 时钟、不落 brief、不落 dispatch 审计。
			const parsed = typed === "" ? { ok: true as const, flags: { brief: "" } } : parseHandoffCommandArgs(typed);
			// The tool stamps the debounce clock when it records the brief and then dispatches this command itself:
			// that dispatch *is* the recorded attempt, so it must not be refused by its own stamp. A brief that
			// arrives any other way (a model typing /handoff-new, pi-auto dispatching its own text) is a second
			// handoff request and has to clear the window — otherwise two dispatchers swap the session twice.
			const attempt = runtime.provider.pending();
			const replay = Boolean(attempt) && !typed;
			// `replay` 只可能是 `agent_settled` 那次自动派发（它发的就是裸 `/handoff-new`）：`via` 因此三分。
			const via = replay ? "auto" : "command";
			const text = (parsed.ok ? parsed.flags.brief : "") || attempt?.brief || "";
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
				appendHandoffAudit(runtime.stateDir, { via, cwd, sessionId, replay, ...event });
			// `goal` 的落库口径与 hub 侧 `links[<id>].goal` 一致（trim 后 ≤200 字符）：混合链下客户端两边都能取到。
			const goalOfAttempt = clampGoal(attempt?.goal);
			const refuse = (reason: string, message: string, extra: { briefBytes?: number } = {}) => {
				log({ event: "refuse", reason, briefBytes: extra.briefBytes, goal: goalOfAttempt });
				ui.notify(message, "error");
			};
			if (!parsed.ok) {
				refuse(parsed.reason, parsed.message);
				return;
			}
			if (!text) {
				refuse(
					"no-brief",
					"No brief available: call the session_handoff tool first, or pass /handoff-new <brief text>",
				);
				return;
			}
			const briefBytes = Buffer.byteLength(text, "utf8");
			// 命令通道也得看 `minBriefChars`：否则手敲 `/handoff-new fix it` 就是一条「没 brief 的换手」。
			const tooShort = assertBriefLength(text, runtime.readConfig());
			if (tooShort) {
				refuse("brief-too-short", tooShort, { briefBytes });
				return;
			}
			// spec §6.1 固定门序：三个 brief 门（no-brief → brief-too-short → brief-too-large）**全部**
			// 先于 target 门说话。拒收零状态：这条 return 排在 dispatch 审计之前 —— 不落 dispatch 审计、
			// 不 take pending、不 stamp、不落 brief（与下面目标门拒收同形）。
			if (briefBytes > MAX_BRIEF_BYTES) {
				refuse(
					"brief-too-large",
					`Brief is too large (> ${MAX_BRIEF_BYTES / 1024} KiB); refusing. Write the long part to a file and reference its path.`,
					{ briefBytes },
				);
				return;
			}
			// ticket 05 / spec §6.1+§6.3：显式 flags 跑与 tool 路径**同一道**目标门（次序：brief 门之后、
			// 结构门之前；固定门序 config-unavailable → thinking-invalid → model-unknown → model-no-auth），
			// 且 explicit 压过继承捕获**与** pending 携带的存储目标（下游一律 `flagTarget ?? attempt?.target`）。
			// 捕获取本会话（ctx.model + pi.getThinkingLevel()，与 tools.ts 同口径）；注册表事实由 ctx 组装
			// （targetFacts）。拒收零状态：不落 dispatch 审计、pending 原样、不 stamp、不落 brief —— 与 tool
			// 路径的拒收同形。无 flags（含 replay）⇒ 无 flag 目标，行为不变。
			let flagTarget: HandoffTargetConfig | undefined;
			if (parsed.flags.model !== undefined || parsed.flags.thinking !== undefined) {
				const gate = evaluateTargetGate({
					capture: {
						model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
						thinkingLevel: pi.getThinkingLevel(),
					},
					...targetFacts(ctx),
					model: parsed.flags.model,
					thinking: parsed.flags.thinking,
				});
				if (!gate.ok) {
					refuse(gate.reason, gate.message, { briefBytes });
					return;
				}
				flagTarget = gate.target;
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
			if (!replay && Date.now() - runtime.lastHandoff.clock(cwd) < DEBOUNCE_MS) {
				refuse("debounce", `Less than ${DEBOUNCE_MS / 1000}s since the last handoff; refusing.`, { briefBytes });
				return;
			}
			// 同一会话已经交接过 ⇒ 换会话不解决任何问题。`replay` 是 tool 自己派发的裸 `/handoff-new`：
			// 那一次派发就是 tool 刚记下 brief 的那次交接，不受这条（也不受去抖）限制。
			if (!replay && runtime.lastHandoff.sameSessionAt(cwd, sessionId) !== undefined) {
				refuse("same-session", SAME_SESSION_REFUSAL, { briefBytes });
				return;
			}
			if (mode !== "tui") {
				refuse("not-tui", `Session replacement is TUI-only (current mode=${mode})`, { briefBytes });
				return;
			}
			// 目标复验（ticket 04 / spec §6.1：提交与落定之间吊销不得漏过）：`take()`/stamp 之前对
			// pending 携带的存储目标重跑目标门的注册表事实（find + scoped + hasAuth，次序与提交门一致）。
			// 拒收零状态：pending 原样留下（不 take、不回滚、不 stamp、不发 newSession），brief 还在
			// pending 里 —— 调用方修好凭证/注册后可直接重放。手敲 /handoff-new（无 pending）无存储目标
			// ⇒ 无可复验，行为不变。typed flags 在场 ⇒ 本次换手携带的是 flag 目标（已在上面过门），
			// 存储目标不再被携带 ⇒ 无需复验（ticket 05：explicit 压过 stored）。
			if (flagTarget === undefined && attempt?.target !== undefined) {
				const revalidated = revalidateStoredTarget(attempt.target, targetFacts(ctx));
				if (!revalidated.ok) {
					refuse(revalidated.reason, revalidated.message, { briefBytes });
					return;
				}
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
				runtime.provider.rollback(attempt);
				runtime.usedThisRun = false;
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
			runtime.provider.take();
			// 目标配置盖进 last-handoff.json（附加可选键）：替换侧 session_start 读出并应用+验证。
			// submit 时捕获（`attempt.target`），绝不到派发再读。typed flags 在场 ⇒ 盖 flag 目标
			// （explicit 压过存储目标，ticket 05）；无 flags 的裸手敲（无 pending）不带目标。
			runtime.lastHandoff.stamp(Date.now(), sessionId, cwd, flagTarget ?? attempt?.target);
			/**
			 * kickoff 的形态在 provider 置 pending 时已经算好（`attempt.kickoff`）——重放（`replay`）就直接用它，
			 * 指针模式与全文模式在这里不再各判一次。
			 *
			 * 手敲 `/handoff-new <text>`（`replay=false`）没有 pending：按同一份 `kickoffMode` 现场合成，
			 * 指针模式要先把这段 text 落盘（写不进去 ⇒ `kickoffFor` 自己退回全文）。
			 */
			const typedBriefFile = replay
				? attempt?.briefFile
				: saveBriefTo(runtime.briefDir, text, { sessionId, sessionFile: parentSession, cwd, goal });
			const planned =
				replay && attempt?.kickoff
					? { text: attempt.kickoff, mode: attempt.kickoffMode ?? ("full" as const) }
					: kickoffFor({ mode: runtime.readConfig().kickoffMode, brief: text, goal, briefFile: typedBriefFile });
			const kickoff = planned.text;
			const kickoffBytes = Buffer.byteLength(kickoff, "utf8");

			let replacementSessionId: string | null = null;
			/** `withSession` 是否真的跑过：这是「换会话已经发生」的唯一局部证据（不依赖宿主提供 sessionManager）。 */
			let withSessionRan = false;
			/**
			 * 配置终态 latch（ticket 03 / spec §6.2.1，单向）：`pending`（有继承目标、尚未达终态）→
			 * `verified`（应用并读回通过）| `failed`（任一侧宣告应用失败 / 上界到点未达终态）。两个出口都是
			 * 终态：`failed` 永不回到 `verified`（迟到的成功 resolve 不许复活）。kickoff 注入只在 `verified`
			 * 放行 —— `pending`/`failed` 绝不入队。无继承目标（手敲 /handoff-new）没有配置要应用 ⇒ 空真 `verified`。
			 */
			let configOutcome: "pending" | "verified" | "failed" = (flagTarget ?? attempt?.target) !== undefined ? "pending" : "verified";
			let result: { cancelled?: boolean };
			try {
				result = await withTimeout(ctx.newSession({
					parentSession,
					withSession: async (replacementCtx) => {
						withSessionRan = true;
						// 只用于审计：宿主不提供 sessionManager（测试夹/旧版）时留 null，绝不因此挡住换手。
						replacementSessionId = replacementCtx.sessionManager?.getSessionId?.() ?? null;
						// configOutcome 单向态：旧侧上界到点已宣告 `failed`（apply-timeout 竞态）⇒ 迟到的
						// withSession 也不注入（`failed` 终态，永不复活、永不 `failed → verified`）。
						if (configOutcome === "failed") return;
						// 二次实况检查（spec §6.3 验证矩阵落在旧侧）：替换会话的全部 session_start handler 已
						// 跑完（宿主顺序保证），`replacementCtx.model`/`.thinkingLevel` 是替换实例的**实时**读
						// （runner.js 的 lazy getter），反映 apply 后状态。验证是同步读（无 await）⇒ 从验证通过
						// 到 kickoff 注入之间没有 await 点（notes §5 不变量 2）。继承目标没被精确应用 ⇒ 扣下
						// kickoff（**绝不入队**，替换会话不带 kickoff 启动）。手敲 /handoff-new（无 pending
						// target 且无 flags）不验配置，照旧注入。
						const expected = flagTarget ?? attempt?.target;
						const actual = {
							model: replacementCtx.model ? { provider: replacementCtx.model.provider, id: replacementCtx.model.id } : undefined,
							thinking: replacementCtx.thinkingLevel,
						};
						if (expected !== undefined && classifyTargetApply(expected, actual) === "mismatch") {
							// 扣下编排（spec §7 / ticket 03）：configOutcome 落 `failed`（终态）+ 审计
							// config-apply-failed（readback-mismatch，target-vs-actual）+ 替换侧 UI 一条 error
							// notify（target-vs-actual + brief 落盘路径 + 就地恢复程序）。不回滚、不 throw；
							// consumed/去抖状态保持盖印（换手真发生了，`swapped` 由正常出口补记）。替换侧若已
							// 宣告自己的失败（verdict 在场）就不重复落审计 —— failed 是终态，`failed → verified`
							// 永不发生。
							configOutcome = "failed";
							if (readConfigVerdict(runtime.stateDir, cwd, sessionId) === undefined) {
								log({ event: "config-apply-failed", reason: "readback-mismatch", fromSessionId: sessionId, target: expected, actual });
							}
							try {
								replacementCtx.ui.notify(
									`Inherited config did not apply — the new session starts without a kickoff. ` +
										`Target ${expected.model.provider}/${expected.model.id} @ ${expected.thinking}, ` +
										`actual ${actual.model ? `${actual.model.provider}/${actual.model.id}` : "unknown"} @ ${actual.thinking ?? "unknown"}. ` +
										`The brief is preserved at ${typedBriefFile}; recover in place with /model and/or /thinking, then read the brief and continue — there is no need to hand off again.`,
									"error",
								);
							} catch {
								/* 新会话的 UI 也可能不可用：不影响扣下本身 */
							}
							return;
						}
						if (expected !== undefined) configOutcome = "verified";
						// kickoff 门：只有 configOutcome === "verified" 才注入（pending/failed 绝不入队）。
						if (configOutcome !== "verified") return;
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
					// apply-timeout 竞态（ticket 03 / spec §6.2.1）：`withSession` 还没跑（替换侧 `session_start`
					// 的应用还挂在不可取消的 `setModel` 上），但替换侧的 `session_start` 已经消费了
					// last-handoff.json 并落了带 `fromSessionId` 的 `swapped` —— 换手已落地、应用未达终态。
					// 审计 verdict 通道就是跨实例证据：`readSwapConfirmation` 认出这个形状 ⇒ configOutcome 落
					// `failed`（终态，迟到的 withSession 也不注入）+ 记 swapped(lateConfirm) + 落
					// config-apply-failed(apply-timeout)，**不回滚、不 throw、不踢起**（替换会话永久不带
					// kickoff；就地重试，spec §7）。迟到的 setModel resolve 由替换侧的 await 后 verdict 重读
					// 丢弃（`failed` 终态，不许复活）。
					if (readSwapConfirmation(runtime.stateDir, cwd, sessionId)) {
						configOutcome = "failed";
						log({ event: "swapped", briefBytes, replacementSessionId, goal: clampGoal(goal), lateConfirm: true });
						log({ event: "config-apply-failed", reason: "apply-timeout", fromSessionId: sessionId, target: flagTarget ?? attempt?.target });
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
}
