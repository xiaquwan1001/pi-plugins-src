/**
 * pi-reload-queue 的排队状态机：纯函数、不 import pi SDK，便于单测。
 *
 * 核心规则：**待办只兑现一次** —— `takeOnSettle` 先清 pending 再返回 `fire`，
 * 否则 `agent_settled` 会把同一次请求反复 reload。空闲立即 reload 的分支不在这里：
 * 它由装配层直接调 `ctx.reload()` 并 return，不存在「排队」状态。
 */

/** 队列状态。当前只需要「有没有一次待兑现的 reload 请求」。 */
export interface QueueState {
	readonly pending: boolean;
}

export type SettleOutcome = "fire" | "none";

export const IDLE: QueueState = { pending: false };

/** 底栏状态段：`ctx.ui.setStatus(STATUS_KEY, ...)` 的 key 与文案。 */
export const STATUS_KEY = "reload-queue";
export const STATUS_TEXT = "reload queued";
/** 忙时排队后给用户的一次性提示（重复请求不再重复弹）。 */
export const QUEUED_NOTICE = "已排队：本轮结束后自动 reload";
/** 队列派发自己用的命令名：`agent_settled` 与快捷键都走这一条，保证只有一条执行路径。 */
export const RELOAD_COMMAND = "/reload-later";

/**
 * 快捷键字符串。宿主的 `registerShortcut(shortcut: KeyId, …)` 直接接字面量类型，而 `const` 声明的
 * 字符串字面量类型就在 `KeyId` 的模板字面量集合里（`${Modifier}+${Key}`）⇒ 不需要任何类型收窄。
 * 字符串只在这里定义一份，测试与通知文案都引用它。
 */
export const SHORTCUT = "ctrl+shift+r";

export function isPending(state: QueueState): boolean {
	return state.pending;
}

/** 忙时登记请求；已有待办就不再登记，调用方据此跳过重复提示。 */
export function enqueue(state: QueueState): { state: QueueState; outcome: "queued" | "already-queued" } {
	if (state.pending) return { state, outcome: "already-queued" };
	return { state: { pending: true }, outcome: "queued" };
}

/** settled 时取走待办：先清后返回，`fire` 每次请求最多出现一次。 */
export function takeOnSettle(state: QueueState): { state: QueueState; outcome: SettleOutcome } {
	if (!state.pending) return { state, outcome: "none" };
	return { state: IDLE, outcome: "fire" };
}
