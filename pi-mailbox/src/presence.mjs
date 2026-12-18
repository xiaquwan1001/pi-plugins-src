/**
 * 名册（presence）只读面：实现已收敛到 `pi-session-registry/lib`（2026-12-18）。
 *
 * `<root>/presence/<pid>.json` 的读与 liveness 判据唯一真源是 `pi-session-registry/src/registry.mjs`
 * （仅依赖零依赖 pi-plugin-kit 的库）；本文件只保留旧出口名（`PRESENCE_REQUIRED` / `readPresence` / `listPresence` / `pidAlive`），
 * 供 `addressing.mjs`、`contract.mjs`、契约门与既有测试继续按原 import 路径使用。
 *
 * 写名册归 `pi-session-registry` writer 扩展；本包不再提供任何 presence 写方或名册清扫实现。
 * 本文件是发布面（纯 `.mjs`），类型声明在 `presence.d.mts`。
 */
export { pidAlive, PRESENCE_REQUIRED, listPresence, readPresence } from "pi-session-registry/lib";
