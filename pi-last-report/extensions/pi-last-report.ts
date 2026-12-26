/**
 * pi-last-report —— 薄宿主适配：只注册一个 deferred 只读工具 `last_report`，业务全在 `../src/last-report.mjs`。
 * 只读「别的」会话：当前会话自身（ctx.sessionId / ctx.sessionFile / 头部 id）永不返回，无放行开关。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sessionIdentity } from "pi-plugin-kit";

import * as coreRaw from "../src/last-report.mjs";

const core: any = coreRaw;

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
			const pick = p.pick ?? 1;
			const maxBytes = p.maxBytes ?? 65536;
			const truncate = p.truncate ?? "head";
			if (!Number.isInteger(pick) || (pick as number) < 1) {
				return failure("invalid_params", "pick 需要正整数");
			}
			if (!Number.isInteger(maxBytes) || (maxBytes as number) < 0) {
				return failure("invalid_params", "maxBytes 需要非负整数");
			}
			if (truncate !== "head" && truncate !== "tail") {
				return failure("invalid_params", "truncate 只支持 head|tail");
			}
			if (p.session !== undefined && typeof p.session !== "string") {
				return failure("invalid_params", "session 需要字符串（id 前缀或路径）");
			}
			if (p.cwd !== undefined && typeof p.cwd !== "string") {
				return failure("invalid_params", "cwd 需要字符串");
			}

			const identity: any = sessionIdentity(ctx);
			const ownId = typeof identity?.sessionId === "string" && identity.sessionId ? identity.sessionId : null;
			const ownFile = typeof identity?.sessionFile === "string" && identity.sessionFile ? identity.sessionFile : null;
			const ctxCwd = typeof identity?.cwd === "string" && identity.cwd ? identity.cwd : ctx?.cwd ?? process.cwd();
			const cwdExplicit = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : null;
			const targetCwd = cwdExplicit ?? ctxCwd;

			const resolved = core.resolveSession({
				session: typeof p.session === "string" && p.session.trim() ? p.session.trim() : undefined,
				cwd: targetCwd,
				env: process.env,
				excludeSessionIds: ownId ? [ownId] : [],
				excludeFiles: ownFile ? [ownFile] : [],
			});
			if (!resolved.ok) {
				if (resolved.reason === "self_session") {
					return failure("self_session", "拒绝读取当前会话自身；只读别的会话（请给其他 session 或 cwd）");
				}
				if (resolved.reason === "session_ambiguous") {
					return failure("session_ambiguous", `会话前缀命中 ${resolved.candidates.length} 个`, {
						candidates: resolved.candidates,
					});
				}
				return failure("session_not_found", "找不到会话（给定 session 或 cwd）");
			}

			let parsed;
			try {
				parsed = core.readSessionEntries(resolved.file);
			} catch (error) {
				return failure("io_error", `读取/解析会话失败：${error instanceof Error ? error.message : String(error)}`, {
					sessionId: resolved.sessionId,
					sessionFile: resolved.file,
				});
			}

			// 文件名/路径之外的兜底自检：会话头 id 若等于当前会话，同样拒绝（防改名/软链绕过）。
			const headerId = parsed.entries[0]?.id;
			if (ownId && typeof headerId === "string" && headerId === ownId) {
				return failure("self_session", "会话头 id 等于当前会话；拒绝读取自身", {
					sessionId: resolved.sessionId,
					sessionFile: resolved.file,
				});
			}

			const result = core.selectLastReport(parsed.entries, {
				pick,
				strict: p.strict === true,
				allowDegraded: p.allowDegraded === true,
			});
			const warnings: string[] = [...(result.warnings ?? [])];
			if (parsed.badLines > 0) warnings.push(`badLines=${parsed.badLines}`);
			const tailSignals: string[] = [...(result.tailSignals ?? [])];
			if (parsed.incompleteTail && !tailSignals.includes("incompleteTail")) {
				tailSignals.push("incompleteTail");
			}
			const tailMayBeIncomplete = tailSignals.length > 0;

			if (!result.ok) {
				const details: Record<string, unknown> = {
					sessionId: resolved.sessionId,
					sessionFile: resolved.file,
					badLines: parsed.badLines,
					tailMayBeIncomplete,
					tailSignals,
					warnings,
				};
				if (typeof result.candidates === "number") details.candidates = result.candidates;
				if (result.compactionAt !== undefined) details.compactionAt = result.compactionAt;
				if (result.staleAfterCompaction !== undefined) details.staleAfterCompaction = result.staleAfterCompaction;
				if (result.skippedTail !== undefined) details.skippedTail = result.skippedTail;
				const warnText = warnings.length > 0 ? `（warnings: ${warnings.join(", ")}）` : "";
				return failure(result.reason, `无合格汇报${warnText}`, details);
			}

			const cut = core.truncateUtf8(result.text, maxBytes, truncate);
			if (cut.truncated) warnings.push(`truncatedBytes=${cut.dropped}`);
			let text = cut.text;
			if (warnings.length > 0) text += `\n\n(pi-last-report warnings: ${warnings.join(", ")})`;
			if (tailMayBeIncomplete) {
				text +=
					`\n\n(pi-last-report hint: 目标会话末尾可能被截断/不完整（${tailSignals.join(", ")}）；` +
					"最新信息可能不在这条汇报里，可尝试 pick 更早的汇报或直接查看会话。)";
			}
			return toolResult(text, {
				ok: true,
				text: cut.text,
				sessionId: resolved.sessionId,
				sessionFile: resolved.file,
				entryId: result.entryId,
				timestamp: result.timestamp,
				model: result.model,
				provider: result.provider,
				stopReason: result.stopReason,
				turnIndex: result.turnIndex,
				textBytes: result.textBytes,
				truncated: cut.truncated,
				truncatedBytes: cut.dropped,
				truncatedStop: result.truncatedStop,
				staleAfterCompaction: result.staleAfterCompaction,
				compactionAt: result.compactionAt,
				skippedTail: result.skippedTail,
				degraded: result.degraded,
				tailMayBeIncomplete,
				tailSignals,
				warnings,
				badLines: parsed.badLines,
			});
		},
	});
}
