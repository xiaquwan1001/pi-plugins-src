/**
 * `src/addressing.mjs` 的类型声明（2026-12-12 职责收敛）：
 * 实现是纯 JS（发布面要被 `node_modules` 里的纯 Node 直接 import），所以手写这一份。
 * 形状与 `src/addressing.mjs` / `src/paths.mjs` / `src/presence.mjs` 的 JSDoc 一一对应；改签名三处一起改。
 *
 * 读方面：只有根/子目录与名册读，没有任何写函数（写方走 `pi-mailbox/contract`）。
 */

export { expandHomeTilde, inboxRoot, logsDir, mailboxRoot, presenceDir } from "./paths.mjs";
export { pidAlive, PRESENCE_REQUIRED, readPresence } from "./presence.mjs";
export type { PresenceEntry } from "./presence.mjs";

/** 列在线名册：`pid`+`cwd` 齐、心跳未过期（默认 90s）的条目；坏件与缺字段一律跳过。 */
export function listPresence(
	dir: string,
	opts?: { staleMs?: number; now?: number },
): import("./presence.mjs").PresenceEntry[];
