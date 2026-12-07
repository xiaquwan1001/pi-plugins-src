/**
 * pi-auto 的**状态/契约层出口**（barrel）：纯函数 + 文件契约 + 对外工具的参数校验。
 *
 * 分层（2026-12-07 精简：去掉服务侧后按「会话 / 作业 / 共享」三分）：
 *   core/     paths 状态根/session-<pid>.json/audit、config 首装默认值、mailbox 信箱写方
 *   session/  switch 开关、idle 轻推、handoff 交接线、night 夜间提醒、text 判据与文案
 *   jobs/     timers 计时器契约、bg 后台命令契约
 *
 * 这一层不 import 宿主 pi API，也不发消息（唯一投递通道是 pi-mailbox 的文件信箱）。
 */
export * from "./core/paths.ts";
export * from "./core/config.ts";
export * from "./core/mailbox.ts";
export * from "./jobs/timers.ts";
export * from "./jobs/bg.ts";
export * from "./session/text.ts";
export * from "./session/night.ts";
