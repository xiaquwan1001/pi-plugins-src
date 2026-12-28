/**
 * 名册（presence）只读面：实现已收敛到零依赖的 `pi-presence-contract`（2026-12-27 公共层边界裁定第 1 项）。
 *
 * `<root>/presence/<pid>.json` 的读与 liveness 判据唯一真源是 `pi-presence-contract`；
 * 本文件只保留旧出口名（`PRESENCE_REQUIRED` / `readPresence` / `listPresence` / `pidAlive`），
 * 供 `addressing.mjs`、`contract.mjs`、契约门与既有测试继续按原 import 路径使用。
 *
 * 写名册归 `pi-session-registry` writer 扩展；本包不提供任何 presence 写方或名册清扫实现。
 * 本文件是发布面（纯 `.mjs`），类型声明在 `presence.d.mts`。
 */
export { pidAlive, PRESENCE_REQUIRED, listPresence, readPresence } from "pi-presence-contract";
