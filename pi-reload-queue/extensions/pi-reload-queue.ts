/**
 * pi-reload-queue —— 把「忙时想 /reload」的意图排队，本轮结束后自动热更新。
 *
 * 为什么不接管内置 `/reload`：interactive-mode.js 的 submit handler 在
 * `isExtensionCommand(text)` 检查**之前**硬编码了 `if (text === "/reload")`（1.8.0: 2836 行，
 * 检查在 2885 行），所以扩展的 `input` 事件看不到它、注册同名命令也抢不到。本包改用
 * 自己的命令名，忙时只登记请求，settled 后由 pi 的命令管道派发回来再走 `ctx.reload()`。
 *
 * 本文件只做装配：请求/去重/兑现的判据全在 `../src/queue.ts`（纯函数，可单测）。
 */
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { agentDir, claimSettleDispatch, rotateLogUnique } from "pi-plugin-kit";
import fs from "node:fs";
import path from "node:path";

import {
	enqueue,
	IDLE,
	isPending,
	QUEUED_NOTICE,
	RELOAD_COMMAND,
	SHORTCUT,
	STATUS_KEY,
	STATUS_TEXT,
	takeOnSettle,
	type QueueState,
} from "../src/queue.ts";

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * 运行事件审计落盘（`<agent dir>/state/reload-queue/audit.log`，一行一条 JSON，`kind` 固定字符串）。
 *
 * 为什么写盘：正常路径也要可统计（工具调用、排队、settled 派发、空闲立即 reload），异常路径
 * （丢弃 / 派发失败 / 仲裁让位）同样要有据可查；事后问「我排的 reload 怎么没发生」时只能靠它。
 * `agentDir()` 与 `rotateLogUnique()` 都来自 `pi-plugin-kit`（与 pi-auto 的 audit.log 同一套 agent
 * 目录解析与轮转口径），本包只管追加。写不进去只放弃这一条，绝不阻断事件。
 *
 * 为什么不是单代轮转（`.1`）：这份 `audit.log` 落在**所有会话共用**的 `<agent dir>/state/reload-queue/`，
 * 两个 pi 进程同时写时，单代 rename 会让后轮转的那个把前一个刚搬出的 `.1` 直接覆盖（丢掉一半现场）。
 * 唯一名（`<file>.<pid>`）+ 清旧 `.1` + 按保留期 prune 才是能同时活下来的口径（= `pi-mailbox/src/log.mjs`）。
 */
function appendAudit(event: Record<string, unknown>): void {
	const dir = path.join(agentDir(), "state", "reload-queue");
	const file = path.join(dir, "audit.log");
	try {
		fs.mkdirSync(dir, { recursive: true });
		rotateLogUnique(file);
		fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
	} catch {}
}

/**
 * 审计里的 `kind`（固定字符串，插件评审按它统计事件分布）：
 * - `tool`：`reload_runtime` 工具被调用
 * - `queued`：忙时 / reload 抛错后降级，登记排队
 * - `dispatched`：settled 后成功派发 `/reload-later`
 * - `immediate`：空闲时直接 reload 成功
 * - `pending-dropped`：排期被新实例丢掉
 * - `dispatch-failed`：settled 派发同步抛错
 * - `dispatch-deferred`：同一 settle 周期仲裁让位（排期保留到下一周期）
 */
const TOOL_KIND = "tool";
const QUEUED_KIND = "queued";
const DISPATCHED_KIND = "dispatched";
const IMMEDIATE_KIND = "immediate";
const DROPPED_KIND = "pending-dropped";
const DISPATCH_FAILED_KIND = "dispatch-failed";
const DISPATCH_DEFERRED_KIND = "dispatch-deferred";

export default function (pi: ExtensionAPI) {
	/**
	 * 进程内的排队状态。reload 会重建扩展实例，所以这里不落盘、也不指望跨实例存活：
	 * `session_start` / `session_shutdown` 都把它归零。
	 */
	let state: QueueState = IDLE;

	/** 底栏状态段。ctx 可能已经失效（reload / 会话切换后），一律吞掉异常。 */
	const paint = (ctx: ExtensionContext, next: QueueState): void => {
		try {
			ctx.ui.setStatus(STATUS_KEY, isPending(next) ? STATUS_TEXT : undefined);
		} catch {}
	};

	const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void => {
		try {
			ctx.ui.notify(message, level);
		} catch {}
	};

	/**
	 * 唯一执行路径：命令 `/reload-later`（以及经命令管道委托过来的快捷键）都落到这里。
	 *
	 * 空闲 ⇒ 立即 `ctx.reload()` 并 return（reload 重建扩展实例，旧 ctx/状态到此为止）。
	 * 忙、或 reload 撞上刚起的一轮而抛错 ⇒ 登记排队，handler 正常返回（不抛给 pi 报错）。
	 */
	const requestReloadNow = async (ctx: ExtensionCommandContext): Promise<void> => {
		let queuedReason: "busy" | "reload-failed" = "busy";
		if (ctx.isIdle()) {
			try {
				await ctx.reload();
				appendAudit({ kind: IMMEDIATE_KIND, command: RELOAD_COMMAND });
				return;
			} catch {
				// reload 与新一轮撞车（settled 后又被别的 settled handler 唤醒 / 正在压缩）⇒ 降级为排队
				queuedReason = "reload-failed";
			}
		}
		const next = enqueue(state);
		state = next.state;
		appendAudit({ kind: QUEUED_KIND, command: RELOAD_COMMAND, reason: queuedReason, outcome: next.outcome });
		if (next.outcome === "queued") {
			paint(ctx, state);
			notify(ctx, QUEUED_NOTICE, "info");
		}
	};

	// RegisteredCommand 没有 aliases 字段，所以两个名字指向同一个 handler。
	const commandHandler = async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
		await requestReloadNow(ctx);
	};
	pi.registerCommand("reload-later", {
		description: "Queue a runtime reload for when the current response finishes (like /reload, but never dropped)",
		handler: commandHandler,
	});
	pi.registerCommand("rl", {
		description: "Alias of /reload-later",
		handler: commandHandler,
	});

	/**
	 * LLM 也能请求热更新：工具拿不到 `ExtensionCommandContext`，而 pi 又不能在 run 中 reload，
	 * 所以只记录请求并终止本轮，真正的 reload 由下面的 `agent_settled` 派发命令完成
	 * （官方 examples/extensions/reload-runtime.ts 的用法）。
	 *
	 * `exposure: "deferred"`：平时不进 tools 段（省常驻 schema），靠宿主的 `tool_search` 搜索命中后激活；
	 * `session_start` 里兜底把 `tool_search` 加进 active（宿主默认不激活它，不能指望别的包）。
	 *
	 * 文案＋返回文本都要把「reload 之后没人自动叫醒」说清：`terminate: true` 意味着本轮回合到此结束、
	 * 不会再有 settle；重载后不会自动续轮，除非提前排了 `auto_timer` / `auto_bg`（idle 轻推已废弃）。
	 */
	pi.registerTool({
		name: "reload_runtime",
		label: "Reload Runtime",
		exposure: "deferred",
		description:
			"Request a runtime reload (extensions, skills, prompts, themes, context files). Ends the current turn — " +
			"Pi reloads right after it. Nothing wakes the session automatically after reload unless you scheduled it " +
			"(auto_timer/auto_bg) before calling.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx: ExtensionToolContext) {
			const next = enqueue(state);
			state = next.state;
			appendAudit({ kind: TOOL_KIND, tool: "reload_runtime", outcome: next.outcome });
			paint(ctx, state);
			return {
				content: [
					{
						type: "text" as const,
						text:
							"Reload requested. Pi reloads after this response." +
							"\n本轮到此结束（terminate）；重载后不会自动续轮，除非提前排了 auto_timer/auto_bg。",
					},
				],
				details: {},
				terminate: true,
			};
		},
	});

	/**
	 * settled 后兑现排队：先清 pending 再发命令（`takeOnSettle`），保证一次请求只 fire 一次。
	 * pi 在所有 settled handler 跑完后才派发这里发出的命令，此时会话已 idle；
	 * `expandPromptTemplates: true` 才会把它当扩展命令执行，而不是当模型输入。
	 *
	 * `event.aborted` 不影响口径：用户按 Esc 只是放弃这一轮回答，排队的 reload 与 abort 不冲突，
	 * 照旧执行（理由见 README「aborted 的口径」）。
	 *
	 * 派发这一步**没有失败可接**：宿主 `sendUserMessage` 返回 `void`，请求先入队、真正执行在
	 * `_deferredSettledActions` 里，异步失败由宿主自己记日志。下面这个 catch 只能接住**同步**抛错
	 * （`expandPromptTemplates` 解析当场炸这类），所以这里只落一行审计，不假装能报给人。
	 */
	pi.on("agent_settled", async (event, ctx) => {
		if (!isPending(state)) return;
		// 同一 settle 周期只许一个派发者（kit `claimSettleDispatch`）：pi-agent-handoff 也会在 settle 后派
		// `/handoff-new`，两个命令撞同一条 deferred 队列时谁也不比谁重要。拿不到仲裁就**不 take**、
		// 把排期原样留到下一个 settle 周期（然后由下一次重试或 session_start 按现有口径丢弃/兑现）。
		const claim = claimSettleDispatch(event, "reload-queue");
		if (!claim.ok) {
			appendAudit({ kind: DISPATCH_DEFERRED_KIND, command: RELOAD_COMMAND, winner: claim.winner });
			return;
		}
		const next = takeOnSettle(state);
		if (next.outcome === "none") return;
		state = next.state;
		paint(ctx, state);
		try {
			pi.sendUserMessage(RELOAD_COMMAND, { expandPromptTemplates: true });
			appendAudit({ kind: DISPATCHED_KIND, command: RELOAD_COMMAND, aborted: event.aborted === true });
		} catch (e) {
			appendAudit({ kind: DISPATCH_FAILED_KIND, command: RELOAD_COMMAND, error: errText(e) });
		}
	});

	// 快捷键的 ctx 没有命令上下文能力（没有 reload），所以委托命令管道，与手敲 /reload-later 同一条路径。
	// `SHORTCUT` 是字面量常量（`src/queue.ts`），其类型本身就是宿主要求的 `KeyId`，不需要收窄。
	let shortcutError: string | undefined;
	try {
		pi.registerShortcut(SHORTCUT, {
			description: "Queue a runtime reload for when the current response finishes",
			handler: async () => {
				pi.sendUserMessage(RELOAD_COMMAND, { expandPromptTemplates: true });
			},
		});
	} catch (e) {
		shortcutError = errText(e);
	}

	/**
	 * reload / 换会话都会换扩展实例：pending 与底栏状态一律归零，别把旧状态带进新实例。
	 * 但归零不能静默：真丢了排期就 `notify(warning)` + 审计一行（只有真丢了才提示）。
	 */
	const reset = async (eventName: "session_start" | "session_shutdown", event: unknown, ctx: ExtensionContext): Promise<void> => {
		const dropped = isPending(state);
		if (dropped) {
			const reason = typeof (event as { reason?: unknown } | undefined)?.reason === "string" ? (event as { reason: string }).reason : undefined;
			notify(
				ctx,
				`pi-reload-queue：上一个扩展实例的排期已丢弃（${eventName}${reason ? `：${reason}` : ""}），不会自动 reload；要热更新请重新 /reload-later。`,
				"warning",
			);
			appendAudit({ kind: DROPPED_KIND, event: eventName, reason: reason ?? null });
		}
		state = IDLE;
		paint(ctx, state);
		// `reload_runtime` 是 deferred：只有 `tool_search` 处于 active 才能被模型发现，而宿主内置的
		// `tool_search` 默认不激活。这里自己在 session_start 兜底：注册表里有它且不在 active 就加进去
		// （同 pi-subagents rare-tools 的判据）；没有 `tool_search`（如 `--no-extensions`）则什么都不做。
		if (eventName === "session_start") {
			try {
				const registered = pi.getAllTools?.();
				const active = pi.getActiveTools?.();
				if (
					Array.isArray(registered) &&
					Array.isArray(active) &&
					registered.some((tool) => tool.name === "tool_search") &&
					!active.includes("tool_search")
				) {
					pi.setActiveTools([...active, "tool_search"]);
				}
			} catch {}
		}
		if (shortcutError) {
			notify(ctx, `pi-reload-queue：快捷键 ${SHORTCUT} 注册失败（${shortcutError}）；/reload-later 仍可用。`, "warning");
			shortcutError = undefined;
		}
	};
	pi.on("session_start", (event, ctx) => reset("session_start", event, ctx));
	pi.on("session_shutdown", (event, ctx) => reset("session_shutdown", event, ctx));
}
