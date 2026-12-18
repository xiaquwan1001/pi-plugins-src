/**
 * `src/presence.mjs` 的类型声明：实现已收敛到 `pi-session-registry/lib`（2026-12-18），
 * 这里转出库的类型与函数声明，保持旧 import 路径可用。
 */
export { pidAlive, PRESENCE_REQUIRED, listPresence, readPresence } from "pi-session-registry/lib";
export type { PresenceEntry } from "pi-session-registry/lib";
