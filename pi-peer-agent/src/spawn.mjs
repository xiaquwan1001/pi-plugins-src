/**
 * spawn.mjs —— spawn 功能入口 barrel（显式逐名 re-export，无 `export *`）。
 *
 * 实现按功能拆在 `src/spawn/*.mjs`：
 *   - `spawn/allow.mjs`：allow.json 入口解析（只读，委托 L1）；
 *   - `spawn/transports.mjs`：传输面装配（v1 只有 hub；local 是 P2 占位）；
 *   - `spawn/facts.mjs`：输入归一 + 只读事实采集；
 *   - `spawn/orchestrate.mjs`：spawn 调用编排与落账（副作用只在最后一步）；
 *   - `spawn/notify.mjs`：后来者点名通报（fail-soft）；
 *   - `spawn/listing.mjs`：`--list` 查询。
 *
 * 判定顺序严格按 PLAN §3；**副作用只在最后一步**（成功建会话/复用投递之后才写 ledger 与 audit）。
 * 这一点是阴性控制（hub 不可达 ⇒ 零写盘）的实现方式，别把审计提前到判定链里。
 */
export { resolveAllowFile } from "./spawn/allow.mjs";
export { transports } from "./spawn/transports.mjs";
export { spawn } from "./spawn/orchestrate.mjs";
export { notifyPeers } from "./spawn/notify.mjs";
export { listSpawned } from "./spawn/listing.mjs";
