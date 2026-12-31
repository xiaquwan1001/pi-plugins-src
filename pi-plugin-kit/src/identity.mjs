// ---------------------------------------------------------------- 进程身份 / 「被拉起 / 被托管」口径

/**
 * 本进程是不是子进程（pi-subagents 的 async runner 一类）：子进程不注册工具/命令、也不算「有人在看」。
 *
 * 六个 marker 与 `pi-agent-handoff/src/config.ts:inChildProcess` **逐条一致**（此前两份手抄：
 * `pi-auto/src/kit/paths.ts` + `pi-agent-handoff/src/config.ts`；`config.ts:64` 注释声称的
 * 「`gate.sh` 做两处名单文本对拍」并不存在，所以只能靠这里单点）。
 *
 * 判据细节（照抄现状，不改语义）：
 * - `PI_SUBAGENT_CHILD` / `PI_ASYNC_NATIVE_RUNNER` 只认字面 `"1"`（`"true"` 不算）；
 * - `PI_SUBAGENT_DEPTH` / `PI_FABRIC_DEPTH` 只要 `Number(v) >= 1`（`"0"` / 非数字都不算）；
 * - `PI_FABRIC_AGENT_NAME` / `PI_SUBAGENT_PARENT_SESSION` **非空即真**（不 trim：空白串也算，与源实现一致）。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {boolean}
 */
export function inChildProcess(env = process.env) {
	const depthAtLeastOne = (value) => Number(value ?? "") >= 1;
	const markers = [
		["PI_SUBAGENT_CHILD", (value) => value === "1"],
		["PI_SUBAGENT_DEPTH", depthAtLeastOne],
		["PI_FABRIC_DEPTH", depthAtLeastOne],
		["PI_FABRIC_AGENT_NAME", (value) => Boolean(value)],
		["PI_SUBAGENT_PARENT_SESSION", (value) => Boolean(value)],
		["PI_ASYNC_NATIVE_RUNNER", (value) => value === "1"],
	];
	return markers.some(([name, isChild]) => isChild(env?.[name]));
}

/** 「被自动化拉起」的读侧白名单：`PI_BOOT` 是通用开关位（`PI_HUB_BOOT` 是已弃用的兼容别名），只认 `"1"`；
 *  其余名字（显式会话 id / 历史路径标记）trim 后**非空即真**。与 `pi-agent-handoff/src/config.ts` 的
 *  `BOOT_ENV` 同名同序（唯一实现；`pi-mailbox/index.ts` 直接调本函数，2026-12-11 起不再手抄）。 */
const BOOT_SWITCH_ENV = ["PI_BOOT", "PI_HUB_BOOT"];
const BOOT_ENV = [
	...BOOT_SWITCH_ENV,
	"PI_AUTO_SESSION_ID",
	"PI_BOOT_SESSION",
	"PI_BOOT_SESSION_ID",
	"PI_RUN_DIR",
	"PI_GUARD_DIR",
];

/** 只设了开关位、没给显式 id 时的固定会话名（保留旧名兼容既有名册记录）。 */
const HUB_BOOT_SESSION = "hub-boot";

/**
 * 开关位是否开启（只认字面量 `"1"`，trim 后比较）：`PI_BOOT` 为通用名，`PI_HUB_BOOT` 为兼容别名。
 * 开机简报 / 干完播报等「只在开机拉起时生效」的闸用它，不要认历史 id 类标记（那些只算 boot）。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {boolean}
 */
export function bootFlagEnabled(env = process.env) {
	const isOn = (name) => {
		const value = env?.[name];
		return typeof value === "string" && value.trim() === "1";
	};
	return BOOT_SWITCH_ENV.some(isOn);
}

/**
 * 「这个会话是自动化拉起的吗、叫什么名字」—— 两份字段都要，因为消费方口径不同：
 * `boot` 是**要不要跳过它**（发送方默认不打扰自动化会话），`bootSession` 是**它叫什么**。
 *
 * - `boot`：`BOOT_ENV` 任一命中（`PI_BOOT` / `PI_HUB_BOOT` 只认 `"1"`，其余 trim 后非空即真）。
 * - `bootSession`：`PI_BOOT_SESSION`（通用名）或 `PI_BOOT_SESSION_ID`（兼容别名）trim 后非空优先；
 *   只有开关位开启时用固定名 `"hub-boot"`；都没有 = `null`（不认识的名字不编名字 ——
 *   `PI_AUTO_SESSION_ID` 等只判 boot）。空串/空白串当没写：否则会出现「`boot:false` 却有
 *   bootSession」的自相矛盾记录。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {{ boot: boolean, bootSession: string | null }}
 */
export function bootMarker(env = process.env) {
	const textOf = (name) => {
		const value = env?.[name];
		return typeof value === "string" ? value.trim() : "";
	};
	const switchOn = bootFlagEnabled(env);
	const boot = switchOn || BOOT_ENV.some((name) => !BOOT_SWITCH_ENV.includes(name) && Boolean(textOf(name)));
	const bootSession = textOf("PI_BOOT_SESSION") || textOf("PI_BOOT_SESSION_ID") || (switchOn ? HUB_BOOT_SESSION : null);
	return { boot, bootSession };
}

/** 读一次可能抛异常的属性（旧 ctx 在会话被替换后**一碰就抛**，所以每处访问各包一次）。 */
function safeRead(fn) {
	try {
		return fn();
	} catch {
		return undefined;
	}
}

/** 取不到的字符串一律给 `null`（不给 `""` / `"unknown"` / `"__global__"` 这类包内自造的兜底）。 */
function textOrNull(value) {
	return typeof value === "string" && value ? value : null;
}

/**
 * 会话身份（跨包唯一取法）：`pid` / `sessionId` / `sessionFile` / `cwd` / `boot` / `bootSession`。
 *
 * 此前四种取法、三种空值兜底（`getSessionId()` 直写 / `?? ""` / `?? "__global__"` / 可选链），
 * `cwd` 又有 `sessionManager.getCwd() || ctx.cwd` 与 `ctx.cwd` 两套 —— 这里按 mailbox 的写实口径统一
 * （`getCwd()` 优先，空了退回 `ctx.cwd`），空值统一 `null`，跨包比较才有同一个口径。
 *
 * **任何一处属性访问都可能抛**（旧 ctx 失效）：逐个 `try/catch`，拿不到就是 `null`，本函数永不抛。
 *
 * @param {unknown} ctx pi 的 extension context（只按鸭子类型读，不 import 宿主类型）
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 只用于 `boot`/`bootSession`，默认 `process.env`
 * @returns {{ pid: number, sessionId: string | null, sessionFile: string | null, cwd: string | null,
 *   boot: boolean, bootSession: string | null }}
 */
export function sessionIdentity(ctx, env = process.env) {
	const marker = bootMarker(env);
	const sessionManager = safeRead(() => ctx?.sessionManager);
	return {
		pid: process.pid,
		sessionId: textOrNull(safeRead(() => sessionManager?.getSessionId?.())),
		sessionFile: textOrNull(safeRead(() => sessionManager?.getSessionFile?.())),
		cwd: textOrNull(safeRead(() => sessionManager?.getCwd?.())) ?? textOrNull(safeRead(() => ctx?.cwd)),
		boot: marker.boot,
		bootSession: marker.bootSession,
	};
}

/** 投递时机的合法写法（大小写/连字符/下划线都收；其余一律当没写）。 */
function normalizeDeliverAs(raw) {
	const value = String(raw ?? "")
		.trim()
		.toLowerCase();
	if (value === "steer") return "steer";
	if (value === "followup" || value === "follow-up" || value === "follow_up") return "followUp";
	return undefined;
}

/**
 * 这条消息什么时候进上下文（`"steer"` = 下一次 LLM 调用前插进去；`"followUp"` = 等本轮收尾）。
 *
 * 优先级：消息自带 `deliverAs` > `PI_MAILBOX_DELIVER` > `"steer"`（pi 的默认口径）。
 * 写错的值一律当没写、逐级回退，**绝不抛也不吞消息**（老写方没有这个字段，读方升级不能让它丢件）。
 * 与 `pi-mailbox/src/delivery.ts:resolveDeliverAs` **逐条一致**（此前两处兜底：wake 侧缺省 `steer`、
 * mailbox 侧读 env）。
 *
 * @param {{ deliverAs?: unknown } | null | undefined} message
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {"steer" | "followUp"}
 */
export function deliverAsOf(message, env = process.env) {
	const fromMessage = safeRead(() => normalizeDeliverAs(message?.deliverAs));
	return fromMessage ?? normalizeDeliverAs(env?.PI_MAILBOX_DELIVER) ?? "steer";
}
