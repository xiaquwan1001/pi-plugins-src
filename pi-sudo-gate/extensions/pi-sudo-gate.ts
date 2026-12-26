/**
 * pi-sudo-gate —— 薄宿主扩展：只注册 sudo_exec 工具并把审批/执行委托给纯 Node 核心。
 *
 * 审批走 pi 通用扩展 UI（ctx.ui.confirm 两步审批准入 + ctx.ui.input 取密码），不建 Unix socket；
 * 传输门/超时/拒绝/取消一律 fail-closed；密码不写日志/审计/事件 payload。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { runSudo, SudoGateError, scrubSecret } from "../index.mjs";

function result(text: string, details: Record<string, unknown>, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		details,
		...(isError ? { isError: true } : {}),
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "sudo_exec",
		label: "sudo (UI gate)",
		exposure: "deferred",
		annotations: {
			readOnlyHint: false,
			destructiveHint: true,
			openWorldHint: true,
		},
		description:
			"Execute a command via sudo after two-step interactive approval (ctx.ui.confirm then ctx.ui.input password). " +
			"Fails closed on deny/cancel/timeout/insecure transport; password only goes to sudo stdin and is never logged.",
		parameters: {
			type: "object",
			properties: {
				command: { type: "string", description: "Command to run with sudo (no shell parsing)" },
				args: {
					type: "array",
					items: { type: "string" },
					description: "Optional argv arguments passed before the command",
				},
				reason: { type: "string", description: "Short reason shown in the confirm dialog" },
			},
			required: ["command"],
			additionalProperties: false,
		},
		async execute(_toolCallId: string, params: any, _signal: unknown, _onUpdate: unknown, ctx: any) {
			const p = (params ?? {}) as Record<string, unknown>;
			const command = typeof p.command === "string" ? p.command : "";
			const args = Array.isArray(p.args) ? p.args.map((a) => String(a)) : [];
			const reason = typeof p.reason === "string" ? p.reason : "";
			// 传输门由核心按 env.PI_HUB_URL 判定（TLS/本机直连放行，其余 403 fail-closed）。
			try {
				const out = await runSudo({
					ui: ctx?.ui,
					command,
					args,
					reason,
					transport: { env: process.env },
				});
				const head = `sudo exit=${out.code ?? "signal"}${out.stderr ? `\n${out.stderr}` : ""}${out.stdout ? `\n${out.stdout}` : ""}`;
				return result(head, {
					ok: true,
					executed: true,
					code: out.code,
					signal: out.signal,
					steps: out.steps,
				});
			} catch (error) {
				const code = error instanceof SudoGateError ? error.code : "sudo_gate_error";
				const message = error instanceof Error ? error.message : String(error);
				return result(`sudo_exec error: ${code} — ${message}`, { ok: false, reason: code, executed: false }, true);
			}
		},
	});
}
