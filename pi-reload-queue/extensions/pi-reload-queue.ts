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

import {
	enqueue,
	IDLE,
	isPending,
	QUEUED_NOTICE,
	RELOAD_COMMAND,
	STATUS_KEY,
	STATUS_TEXT,
	takeOnSettle,
	type QueueState,
} from "../src/queue.ts";

const SHORTCUT = "ctrl+shift+r";

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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
		if (ctx.isIdle()) {
			try {
				await ctx.reload();
				return;
			} catch {
				// reload 与新一轮撞车（settled 后又被别的 settled handler 唤醒 / 正在压缩）⇒ 降级为排队
			}
		}
		const next = enqueue(state);
		state = next.state;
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
	 */
	pi.registerTool({
		name: "reload_runtime",
		label: "Reload Runtime",
		description:
			"Request a runtime reload: extensions, skills, prompts, themes, and context files. Pi reloads after this response finishes; nothing is dropped if the session is busy.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx: ExtensionToolContext) {
			state = enqueue(state).state;
			paint(ctx, state);
			return {
				content: [{ type: "text" as const, text: "Reload requested. Pi reloads after this response." }],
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
	 */
	pi.on("agent_settled", async (_event, ctx) => {
		const next = takeOnSettle(state);
		if (next.outcome === "none") return;
		state = next.state;
		paint(ctx, state);
		try {
			pi.sendUserMessage(RELOAD_COMMAND, { expandPromptTemplates: true });
		} catch (e) {
			notify(ctx, `reload-queue：派发 ${RELOAD_COMMAND} 失败（${errText(e)}）`, "warning");
		}
	});

	// 快捷键的 ctx 没有命令上下文能力（没有 reload），所以委托命令管道，与手敲 /reload-later 同一条路径。
	let shortcutError: string | undefined;
	try {
		pi.registerShortcut(SHORTCUT as never, {
			description: "Queue a runtime reload for when the current response finishes",
			handler: async () => {
				pi.sendUserMessage(RELOAD_COMMAND, { expandPromptTemplates: true });
			},
		});
	} catch (e) {
		shortcutError = errText(e);
	}

	/** reload / 换会话都会换扩展实例：pending 与底栏状态一律归零，别把旧状态带进新实例。 */
	const reset = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		state = IDLE;
		paint(ctx, state);
		if (shortcutError) {
			notify(ctx, `pi-reload-queue：快捷键 ${SHORTCUT} 注册失败（${shortcutError}）；/reload-later 仍可用。`, "warning");
			shortcutError = undefined;
		}
	};
	pi.on("session_start", reset);
	pi.on("session_shutdown", reset);
}
