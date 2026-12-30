/**
 * pi-auto-bg —— 独立 L2 插件包：`auto_bg` 工具（后台长命令，完成/超时叫醒本会话）。
 *
 * 状态根 `<agentDir>/state/auto/bg/**`（本包是唯一写方；`PI_AUTO_AGENT_STATE` 可覆盖根）。
 * 共享运行时来自 `pi-auto-core`；消息注入走 `pi-session-inject`。
 *
 * 与 `pi-auto` 的关系：同一宿主进程里两者各自是独立扩展；本包把编译好的 bg 单元注册到 core 的
 * 进程内 waiting port，`pi-auto` 的 `auto_switch off/on`、底栏计数与 lease 心跳通过它查询/清场/刷新。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { injectUserMessage } from "pi-session-inject";
import { attachWaitingUnit } from "pi-auto-core";

import { createBgUnit } from "../src/index.ts";

export default function (pi: ExtensionAPI) {
	const bg = attachWaitingUnit({
		kind: "bg",
		send: (text, options) => injectUserMessage(pi, text, options),
		createUnit: (...args) => createBgUnit(pi, ...args),
	});
	pi.on("session_start", bg.start);
	pi.on("session_shutdown", bg.shutdown);
}
