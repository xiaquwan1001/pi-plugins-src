/**
 * pi-last-report —— 薄宿主适配：只注册一个 deferred 只读工具 `last_report`，业务全在 `../src/last-report.mjs`。
 * 只读「别的」会话：当前会话自身（ctx.sessionId / ctx.sessionFile / 头部 id）永不返回，无放行开关。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sessionIdentity } from "pi-plugin-kit";
import { readLastReport } from "../src/service.mjs";

function toolResult(text: string, details: Record<string, unknown>, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		details,
		...(isError ? { isError: true } : {}),
	};
}

function failure(reason: string, message: string, details: Record<string, unknown> = {}) {
	return toolResult(`pi-last-report error: ${reason} — ${message}`, { ok: false, reason, ...details }, true);
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "last_report",
		label: "Last Report",
		exposure: "deferred",
		namespace: {
			name: "last_report",
			description: "读取其他 pi 会话的最后一条正式汇报正文（只读，禁止读当前会话自身）",
		},
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		description:
			"Read-only: extract the last formal assistant report (active branch, stopReason=stop or length, non-empty text blocks) from ANOTHER pi session JSONL (transparent .jsonl.gz). " +
			"The current session itself is never returned (self_session error); use it to inspect peer/parent sessions, handoff source sessions, or subagent transcripts. " +
			"Default target when session is omitted: latest non-self session in cwd (or ctx cwd). " +
			"Warnings (stopReason=length, staleAfterCompaction, skippedTail, degraded, badLines, truncation) are appended to the text and present in details. " +
			"If the target session tail looks obviously incomplete (aborted tail, partial JSONL line, fork/rollback/dangling branch), a short hint is appended telling you the latest info may not be in this report.",
		parameters: {
			type: "object",
			properties: {
				session: {
					type: "string",
					description: "Other session: uuid prefix or path to .jsonl / .jsonl.gz (must NOT be the current session)",
				},
				cwd: {
					type: "string",
					description: "Directory whose latest OTHER session to read (default: this session's cwd)",
				},
				pick: {
					type: "integer",
					minimum: 1,
					description: "Take the Nth qualified report from the end (default 1)",
				},
				maxBytes: {
					type: "integer",
					minimum: 0,
					description: "Max UTF-8 bytes of report text (default 65536; 0 = unlimited)",
				},
				truncate: {
					type: "string",
					enum: ["head", "tail"],
					description: "Which side to keep when truncating (default head)",
				},
				strict: {
					type: "boolean",
					description: "Reject stale-after-compaction reports and stopReason=length (default false)",
				},
				allowDegraded: {
					type: "boolean",
					description: "Allow degraded reports (toolUse/aborted/error with text) when no stop report exists",
				},
			},
			additionalProperties: false,
		},
		async execute(_toolCallId: string, params: any, _signal: unknown, _onUpdate: unknown, ctx: any) {
			const p = (params ?? {}) as Record<string, unknown>;
			const identity: any = sessionIdentity(ctx);
			const result = readLastReport({
				...p,
				cwd: typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : identity?.cwd ?? ctx?.cwd ?? process.cwd(),
				env: process.env,
				ownSessionId: identity?.sessionId,
				ownSessionFile: identity?.sessionFile,
			});
			if (!result.ok) {
				const details: Record<string, unknown> = { ...result };
				delete details.message;
				return failure(result.reason, result.message ?? "无合格汇报", details);
			}
			return toolResult(result.text, { ...result, text: result.reportText });
		},
	});
}
