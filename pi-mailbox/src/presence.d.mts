/**
 * `src/presence.mjs` 的类型声明（2026-12-07 审计 L0 追加待办）：
 * 实现是纯 JS，发布面要被 TS 消费（`index.ts` 与 `src/gc.ts`），所以手写这一份。
 * 形状与 `src/presence.mjs` 的 JSDoc 一一对应；改签名时两侧一起改。
 */

/** 名册里读方真正依赖的必填字段（与 `contract.md` 的 presence 表一致）。 */
export const PRESENCE_REQUIRED: readonly ["pid", "cwd", "heartbeatAt"];

/** 名册条目（契约字段 + 写方自定义字段；未知字段一律忽略）。 */
export type PresenceEntry = {
	pid?: number;
	cwd?: string;
	heartbeatAt?: string;
	sessionId?: string | null;
	sessionFile?: string | null;
	busy?: boolean;
	boot?: boolean;
	contractVersion?: number;
	/** 可寻址名字（`<ns>:<value>`，≤4 条；2026-12-11 L1）：`mailbox-send --to` 按它选人。缺 = 只能按 pid/sessionId/cwd 找。 */
	labels?: string[] | null;
	/** 标签来源（排障用）：`env` / `file` / `none`；缺 = 未知。 */
	labelSource?: "env" | "file" | "none";
	/** 进程 starttime（`/proc/<pid>/stat` 第 22 字段，与 `pi-plugin-kit.procStart()` 同口径）：给 L4 的 pid 复用判据用。 */
	procStart?: string;
	[key: string]: unknown;
};

/** 读 `<root>/presence/<pid>.json`；没有/坏掉返回 null（读方一律 fail-open）。 */
export function readPresence(pid: number, root?: string): PresenceEntry | null;

/** pid 还活着吗？EPERM 也算活着（别人的进程）。 */
export function pidAlive(pid: number): boolean;
