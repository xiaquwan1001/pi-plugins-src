/**
 * pi-auto 的**状态/契约层出口**（barrel）：文件契约 + 纯函数 + 对外工具的参数校验。
 *
 * 2026-12-06 按语义切到 `src/contract/` 的 8 个文件，本文件只做 `export *`，**导出面逐字不变**：
 * `extensions/pi-auto.ts` 的 `export * from "../src/state.ts"`、测试与外部调用方都不受影响。
 *
 *   paths        状态根/slug/session-<pid>.json/audit.log + 进程身份判定
 *   config       config.json 首装默认值、守护进程体检、错误轻推策略
 *   plan         plan.json v2（projects/today/schedules）、when 解析、今日补充
 *   retired      retired/<slug>.json（收工标记 + 工单指纹）
 *   timers       timers/<pid>.json 权威列表 + req 请求通道 + 时长解析
 *   bg           bg/<pid>.json 索引 + rc/out.log
 *   mailbox      pi-mailbox 文件信箱写方（enqueue/purge）
 *   handoff-text 交接线/idle/交棒 的判据与文案
 *
 * 这一层不 import 宿主 pi API，也不发消息（唯一投递通道是 pi-mailbox 的文件信箱）：
 * `extensions/pi-auto.ts` 只保留「什么时候做什么」的钩子与工具注册。
 */
export * from "./contract/paths.ts";
export * from "./contract/config.ts";
export * from "./contract/plan.ts";
export * from "./contract/retired.ts";
export * from "./contract/timers.ts";
export * from "./contract/bg.ts";
export * from "./contract/mailbox.ts";
export * from "./contract/handoff-text.ts";
