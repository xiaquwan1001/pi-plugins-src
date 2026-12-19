/**
 * project-rules —— pi 可选写前拦截层（薄装配）。
 *
 * 核心判据/状态机在 ../src/engine.mjs + ../src/gate.mjs（CLI 与扩展共用同一实现）。
 * 只在 pi 原生项目信任成立时生效；无 UI / 超时 / 断连一律 fail-closed；不新增长驻服务、不改 hub 协议。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGuard } from "../src/gate.mjs";

const guard = createGuard();

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
		guard.init(ctx);
	});
	pi.on("session_tree", async (_event: unknown, ctx: ExtensionContext) => {
		guard.onSessionTree();
	});
	pi.on("session_compact", async (_event: unknown, ctx: ExtensionContext) => {
		guard.onSessionCompact();
	});
	pi.on("tool_call", async (event: any, ctx: ExtensionContext) => {
		return await guard.onToolCall(event, ctx);
	});
	pi.on("tool_result", async (event: any, _ctx: ExtensionContext) => {
		guard.onToolResult(event);
	});
}
