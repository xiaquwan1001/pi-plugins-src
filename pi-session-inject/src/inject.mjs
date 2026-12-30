/**
 * pi-session-inject —— 向会话注入消息的唯一服务面（零依赖库）。
 *
 * 本文件是纯 JS（`.mjs`）+ 手写 `inject.d.mts`：发布出口 `pi-session-inject` 要从 node_modules
 * 被纯 Node 直接 import，所以不 import 任何 `@earendil-works/*`、不 import 其他 workspace 包，
 * 也不注册 tool / command / 事件、不写盘、无状态、无定时器。类型真源是 `inject.d.mts`，改签名两侧一起改。
 *
 * 边界：本库只管「怎么把一条消息交给宿主」——选项校验/裁剪、单/双参数调用形状、命令通道模板展开、
 * 同步抛错包装、stale ctx 判据。「何时注入、对谁注入、注入什么文本」的编排（排程/合批/仲裁/去重/重试、
 * 会话选择）归调用方或 L0 `pi-plugin-kit`。
 */

/** 注入库对外接口版本（破环性变更必须抬这个常量）。 */
export const INJECT_API_VERSION = 1;

/** 为 turn_end / agent_before_settle 构建扩展消息；不触发用户输入或自行派发。 */
export function continuationDraft(entries, customType, content) {
  if (!Array.isArray(entries) || typeof customType !== "string" || !customType.trim() || typeof content !== "string" || !content.trim()) {
    throw new TypeError("continuationDraft: expected entries, a custom type and non-empty text");
  }
  return {
    entries: [...entries, { type: "custom_message", customType, content, display: true }],
    continue: true,
  };
}

/** 插件主动唤醒：空闲起一轮；忙时用原生 custom steer，不经过用户输入钩子和用户队列。 */
export function injectPluginWake(target, customType, content, deliverAs = "steer") {
	if (typeof customType !== "string" || !customType.trim() || !DELIVER_MODES.includes(deliverAs)) {
		throw new TypeError("injectPluginWake: expected a custom type and steer or followUp");
	}
	return target.sendMessage({ customType, content, display: true }, { triggerTurn: true, deliverAs });
}

/** 宿主 `sendUserMessage` 接受的投递模式（锁定枚举）。 */
export const DELIVER_MODES = Object.freeze(["steer", "followUp"]);

/** 命令通道前缀；`injectCommand` 只放行以它开头的命令名。 */
export const COMMAND_PREFIX = "/";

/** 命令名判据：以 `/` 开头，后接至少一个单字命令名（`[\w-]+`）。 */
const COMMAND_NAME_RE = /^\/[\w-]+/;

/** stale ctx 判据（与 pi-mailbox/src/delivery.ts 现判据逐字同式）。 */
const STALE_CONTEXT_RE = /stale after session replacement or reload/i;

/**
 * 校验并裁剪注入选项，只认 `{ deliverAs?, expandPromptTemplates? }`。
 *
 * - `options` 为 `undefined` / `null` ⇒ 返回 `undefined`；
 * - `deliverAs` 给了就必须 ∈ `DELIVER_MODES`，否则抛 `TypeError`（不静默丢）；
 * - `expandPromptTemplates` 给了就必须是 boolean，否则抛 `TypeError`；
 * - 其余未知键忽略（兼容宿主未来字段）；
 * - 结果没有任何键时返回 `undefined`，否则返回**新对象**（不持有调用方引用）。
 */
export function normalizeInjectOptions(options) {
	if (options === undefined || options === null) return undefined;
	if (typeof options !== "object" || Array.isArray(options)) {
		throw new TypeError("normalizeInjectOptions: options must be a plain object, undefined or null");
	}
	const normalized = {};
	if (options.deliverAs !== undefined) {
		if (!DELIVER_MODES.includes(options.deliverAs)) {
			throw new TypeError(
				`normalizeInjectOptions: deliverAs must be one of ${DELIVER_MODES.join("|")}, got ${String(options.deliverAs)}`,
			);
		}
		normalized.deliverAs = options.deliverAs;
	}
	if (options.expandPromptTemplates !== undefined) {
		if (typeof options.expandPromptTemplates !== "boolean") {
			throw new TypeError(
				`normalizeInjectOptions: expandPromptTemplates must be a boolean, got ${typeof options.expandPromptTemplates}`,
			);
		}
		normalized.expandPromptTemplates = options.expandPromptTemplates;
	}
	return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/**
 * 往 target 注入一条用户消息（`sendUserMessage` 的唯一调用面）。
 *
 * - `target` 必须有函数 `sendUserMessage`，否则抛 `TypeError`（fail-fast，不静默 no-op）；
 * - `content` 原样透传（string 或宿主定义的结构对象，不改写/拼接/加标签）；
 * - 规范化选项为 `undefined` 时用**单参数**调 `target.sendUserMessage(content)`，否则双参数；
 * - 返回宿主原返回值（`undefined` / thenable 原样返回；本库不 await、不吞错）。
 */
export function injectUserMessage(target, content, options) {
	if (!target || typeof target.sendUserMessage !== "function") {
		throw new TypeError("injectUserMessage: target must provide a sendUserMessage() function");
	}
	const normalized = normalizeInjectOptions(options);
	return normalized === undefined
		? target.sendUserMessage(content)
		: target.sendUserMessage(content, normalized);
}

/**
 * `injectUserMessage` 的同步 try/catch 包装，返回 `{ ok: true, result }` 或 `{ ok: false, error }`。
 *
 * 诚实边界：**只接同步抛错**。宿主 `sendUserMessage` 返回 thenable 时原样放进 `result`（不 await、
 * 不探测 `.then`），是否接 reject 由调用方决定。
 */
export function tryInjectUserMessage(target, content, options) {
	try {
		return { ok: true, result: injectUserMessage(target, content, options) };
	} catch (error) {
		return { ok: false, error };
	}
}

/**
 * 通过命令通道注入一条命令。
 *
 * - `command` 必须匹配 `/^\/[\w-]+/`，否则抛 `TypeError`（防止普通文本误走命令通道）；
 * - `expandPromptTemplates` 缺省强制 `true`；显式传 `false` 也抛 `TypeError`（命令通道必须展开模板）；
 * - 其余同 `injectUserMessage`（`deliverAs` 校验、target fail-fast、返回宿主原返回值）。
 */
export function injectCommand(target, command, options) {
	if (typeof command !== "string" || !COMMAND_NAME_RE.test(command)) {
		throw new TypeError('injectCommand: command must be a string starting with "/" followed by a command name');
	}
	const normalized = normalizeInjectOptions(options);
	if (normalized?.expandPromptTemplates === false) {
		throw new TypeError("injectCommand: expandPromptTemplates must stay true on the command channel");
	}
	return injectUserMessage(target, command, {
		...(normalized ?? {}),
		expandPromptTemplates: true,
	});
}

/**
 * 判断错误文本是否命中宿主 stale ctx 判据
 * （`/stale after session replacement or reload/i`，与 pi-mailbox/src/delivery.ts 逐字同式）。
 */
export function isStaleContextError(error) {
	return STALE_CONTEXT_RE.test(String(error));
}
