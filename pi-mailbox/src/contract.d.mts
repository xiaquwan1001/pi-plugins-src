/**
 * `src/contract.mjs` 的类型声明（2026-12-07 审计 L0 追加待办）：
 * 实现是纯 JS（发布面要从 `node_modules` 被纯 Node import，Node 不剥离那儿的 `.ts`），
 * 类型面手写在这里，供 `index.ts` 与邻居包（`pi-session-lock` / `pi-session-follow`）消费。
 * 形状与 `src/contract.mjs` 的 JSDoc、`contract.md` 的字段表一一对应；改签名时两侧一起改。
 */
export { ensureDirs, expandHomeTilde, inboxRoot, logsDir, mailboxRoot, pendingDir, presenceDir } from "./paths.mjs";
export { rotateLog, LOG_MAX_BYTES } from "./log.mjs";
export { pidAlive, readPresence, PRESENCE_REQUIRED } from "./presence.mjs";
export type { PresenceEntry } from "./presence.mjs";

/** 契约版本（规范名，2026-12-14 统一口径 `<面>_API_VERSION`；真源是 `contract.md`）。 */
export const MAILBOX_API_VERSION: number;

/** 旧名 alias（兼容窗一个 minor）：与 `MAILBOX_API_VERSION` 同值。 */
export const CONTRACT_VERSION: number;

/** 原子写一份 JSON：`<file>.tmp.<pid>.<rand>` → `rename` → fsync 目录。 */
export function atomicWriteJson(file: string, value: unknown, options?: { mode?: number }): void;

/** 投递件幂等键 `id` 的长度上限（读方按同一口径判）。 */
export const MESSAGE_ID_MAX: number;

/** 写本进程/别人的名册条目；返回落盘路径。 */
export function writePresenceFile(pid: number, payload: Record<string, unknown>, root?: string): string;

/** 一条投递件的字段（`contract.md` §3）。 */
export type OutboxMessage = {
	/** 目标会话 pid（收件箱目录名）。 */
	pid: number;
	text: string;
	/** 发送方标识，写进日志与 `delivered.log`。 */
	from?: string;
	/** 投递时机；不给就不写字段（读方默认 `steer`）。 */
	deliverAs?: "steer" | "followUp" | null;
	/** 发送方限定有效期（ISO-8601）；不给就不写字段（读方视为不过期）。 */
	expiresAt?: string | null;
	/**
	 * 可选幂等键（≤128 字符）：读方把已投过的 `id` 记进 `<root>/state/delivered-ids.json`（24h / 环形 1000 条），
	 * 再见到同 `id` 的件直接扣下并记 `logs/dropped.log`（`reason: "duplicate-id"`）。
	 * 不给就不生成、也不去重（老写方零回归）；超过 128/非字符串当没写。
	 */
	id?: string | null;
	/** 附件路径引用（`contract.md` §2）：只写路径，不传二进制；不给/空数组就不写字段。 */
	attachments?: Array<{ path: string; mimeType?: string | null; name?: string | null }> | null;
	/**
	 * 收件实例指纹（`contract.md` §2，2026-12-11 L1；全部可选）：写方发件时刻解析出的目标。
	 * 读方按 `toPid` → `toSessionId` → `toLabel` 的判序校验，不属于本实例的件改名 `.wrong-recipient`。
	 * 缺字段 = 老写方形，读方 fail-open 照投。
	 */
	toPid?: number | null;
	toSessionId?: string | null;
	toLabel?: string | null;
	/** 时间基准（毫秒），默认 now；文件名前缀与 `ts` 都用它。 */
	now?: number;
	/** 信箱根，默认现取 `mailboxRoot()`。 */
	root?: string;
};

/** 写一条投递件到 `<root>/inbox/<pid>/<ms>-<rand>.json`；返回落盘路径。 */
export function writeMessage(message: OutboxMessage): string;

/**
 * 自检结果两条通道：`problems` = 真失败（调用方 notify 一次），
 * `notes` = 非失败提示（版本漂移/兼容期旧写方，只记日志，不计入 `ok`）。
 */
export type SelfCheckResult = { ok: boolean; problems: string[]; notes: string[] };

/** 契约自检（`session_start` 跑一次）：目录可创建 + presence 可解析 + 版本一致；不抛。 */
export function selfCheckMailbox(
	root?: string,
	version?: number,
	isAlive?: (pid: number) => boolean,
): SelfCheckResult;
