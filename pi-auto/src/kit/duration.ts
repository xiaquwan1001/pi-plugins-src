/**
 * 「多久之后」相对时长解析（`auto_timer` 与 `PI_AUTO_IDLE_NUDGE` 共用一份口径）。
 *
 * 只吃相对时长；绝对时点请用 systemd timer + `mailbox-send`（不要在会话里挂一个跨进程的钟）。
 */

// 实现在 `pi-plugin-kit`（`parseAfter`，跨包唯一一份）；这里只保留原有 import 路径给本包调用点。
export { parseAfter } from "pi-plugin-kit";
