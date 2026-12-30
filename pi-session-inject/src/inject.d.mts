/**
 * `src/inject.mjs` 的类型声明（手写；改签名时与实现一起改）。
 * 出口 `pi-session-inject` 是纯 Node 面（零依赖），从 `node_modules` 里可被直接 import。
 */

/** 注入库对外接口版本。 */
export const INJECT_API_VERSION: number;

/** 追加可见的扩展消息并请求下一轮；保留之前的边界草稿。 */
export function continuationDraft<T>(entries: readonly T[], customType: string, content: string): {
	entries: (T | { type: "custom_message"; customType: string; content: string; display: true })[];
	continue: true;
};

/** 插件主动唤醒。返回宿主原值（同步 void 或 thenable），不回退到用户输入。 */
export function injectPluginWake<T, R>(target: {
	sendMessage(message: { customType: string; content: T; display: true },
		options: { triggerTurn: true; deliverAs: "steer" | "followUp" }): R;
}, customType: string, content: T, deliverAs?: "steer" | "followUp"): R;

/** 宿主 `sendUserMessage` 接受的投递模式。 */
export const DELIVER_MODES: readonly ["steer", "followUp"];

/** 命令通道前缀。 */
export const COMMAND_PREFIX: "/";

/** 规范化后的注入选项。 */
export type InjectOptions = {
	deliverAs?: "steer" | "followUp";
	expandPromptTemplates?: boolean;
};

/** 宿主最小接口：任何带 `sendUserMessage` 的对象（结构化，不绑定宿主类型）。 */
export type InjectTarget = {
	sendUserMessage(content: unknown, options?: InjectOptions): unknown;
};

/** `tryInjectUserMessage()` 的结果。 */
export type TryInjectResult =
	| { ok: true; result: unknown }
	| { ok: false; error: unknown };

/** 校验并裁剪注入选项，只认 `{ deliverAs?, expandPromptTemplates? }`；无有效键时返回 `undefined`。 */
export function normalizeInjectOptions(options?: unknown): InjectOptions | undefined;

/** 注入一条用户消息；返回宿主原返回值（可能是 `undefined` 或 thenable，本库不 await）。 */
export function injectUserMessage(target: InjectTarget, content: unknown, options?: unknown): unknown;

/** 同步 try/catch 包装；只接同步抛错，thenable 原样放进 `result`。 */
export function tryInjectUserMessage(target: InjectTarget, content: unknown, options?: unknown): TryInjectResult;

/** 命令通道注入：命令名必须以 `/` 开头；`expandPromptTemplates` 强制 `true`。 */
export function injectCommand(target: InjectTarget, command: string, options?: unknown): unknown;

/** stale ctx 判据：`/stale after session replacement or reload/i`。 */
export function isStaleContextError(error: unknown): boolean;
