/**
 * pi-bash-timeout —— 阶段 1 主防线薄扩展：给未设/非法 timeout 的 bash 调用注入硬上限。
 *
 * 挂接点（不覆写 bash、不做 idle 看门狗——那是阶段 2）：
 *   - `tool_call`（`isToolCallEventType("bash")`，含 codemode 内嵌 `tools.bash()`，阶段 0 实测触发）：
 *     按 policy 改 `event.input.timeout`；按 `sessionId + toolCallId` 记 pending（并行/乱序/嵌套安全）。
 *   - `tool_result`：仅对匹配 pending 的 bash 结果，在 `content` 追加模型可见提示（保留 details /
 *     structuredContent）；超时落 `bash-timeout-timeout` 审计。
 *   - `user_bash`：返回包 `createLocalBashOperations({ shellPath })` 的 operations（shellPath 取
 *     `pi.getSettings().shellPath`），给用户 `!`/`!!` 命令补 timeout
 *     （原生 timeout → killProcessTree；不改 turn、不调 ctx.abort）。
 *   - `session_start` / `session_shutdown`：清本会话 pending；启动时配置非法经 `ctx.ui.notify` 提醒
 *     一次并审计 `bash-timeout-invalid`。
 */
import { createLocalBashOperations, isBashToolResult, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { audit } from "pi-auto-core";
import { sessionIdOf } from "pi-plugin-kit";

import { ConfigCache } from "../src/config.ts";
import type { BashTimeoutConfig, ConfigIssue, ResolvedConfig } from "../src/config.ts";
import { formatTimeoutNote, formatVerdictNote, resolvePolicy, shortCommand } from "../src/policy.ts";
import type { PolicyVerdict } from "../src/policy.ts";
import { createUserBashOperations, resolveShellPath } from "../src/userbash.ts";

interface PendingCall {
	sessionId: string;
	toolCallId: string;
	command: string;
	verdict: PolicyVerdict;
	config: BashTimeoutConfig;
	startedAt: number;
}

const PENDING_MAX = 1000;
const PENDING_PRUNE_TO = 500;
const TIMEOUT_STATUS_RE = /Command timed out after \d+(?:\.\d+)? seconds/;

function pendingKey(sessionId: string, toolCallId: string): string {
	return `${sessionId}\u0000${toolCallId}`;
}

function sessionIdFrom(ctx: ExtensionContext | undefined): string {
	return sessionIdOf(ctx) || "unknown";
}

/** 取生效的 settings.shellPath（pi.getSettings() 已合并全局/项目设置）；任何异常/旧宿主无此 API → undefined。 */
function shellPathOf(pi: ExtensionAPI): string | undefined {
	try {
		return resolveShellPath(pi.getSettings?.());
	} catch {
		return undefined;
	}
}

function textOfContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n");
}

function issueSummary(issues: ConfigIssue[]): string {
	return issues.map((issue) => `${issue.field}: ${issue.message}`).join("；");
}

export default function (pi: ExtensionAPI) {
	const configCache = new ConfigCache();
	const pending = new Map<string, PendingCall>();
	let reportedIssueSignature = "";

	const clearSession = (sessionId: string): void => {
		const prefix = `${sessionId}\u0000`;
		for (const key of [...pending.keys()]) {
			if (key.startsWith(prefix)) pending.delete(key);
		}
	};

	const prunePending = (): void => {
		if (pending.size <= PENDING_MAX) return;
		for (const key of [...pending.keys()]) {
			if (pending.size <= PENDING_PRUNE_TO) break;
			pending.delete(key);
		}
	};

	const reportConfigIssues = (ctx: ExtensionContext | undefined, resolved: ResolvedConfig): void => {
		const issues = resolved.issues;
		if (issues.length === 0) {
			reportedIssueSignature = "";
			return;
		}
		const signature = JSON.stringify(issues.map((issue) => [issue.source, issue.field, issue.value, issue.message]));
		if (signature === reportedIssueSignature) return;
		reportedIssueSignature = signature;
		try {
			ctx?.ui?.notify(
				`bash-timeout：配置有 ${issues.length} 处非法/被拒项（已回落安全值）：${issueSummary(issues)}`,
				"warning",
			);
		} catch {
			/* 无 UI（print/headless）时只留审计 */
		}
		audit({
			kind: "bash-timeout-invalid",
			source: "config",
			cwd: ctx?.cwd,
			sessionId: sessionIdFrom(ctx),
			issues: issues.map((issue) => ({
				source: issue.source,
				field: issue.field,
				value: issue.value,
				fallback: issue.fallback,
				message: issue.message,
			})),
		});
	};

	pi.on("session_start", async (_event, ctx) => {
		const sessionId = sessionIdFrom(ctx);
		clearSession(sessionId);
		configCache.invalidate();
		const resolved = configCache.get(ctx?.cwd ?? process.cwd());
		reportConfigIssues(ctx, resolved);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		clearSession(sessionIdFrom(ctx));
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;
		const input = event.input as { command?: unknown; timeout?: unknown } & Record<string, unknown>;
		if (typeof input.command !== "string") return;

		const cwd = ctx?.cwd ?? process.cwd();
		const resolved = configCache.get(cwd);
		reportConfigIssues(ctx, resolved);
		const verdict = resolvePolicy({
			command: input.command,
			timeout: input.timeout,
			env: process.env,
			config: resolved.config,
		});

		if (verdict.effectiveTimeoutSec !== undefined) {
			if (input.timeout !== verdict.effectiveTimeoutSec) input.timeout = verdict.effectiveTimeoutSec;
		} else if (input.timeout !== undefined) {
			// 显式 off + 非法 timeout：删掉坏值，避免宿主 resolveTimeoutMs 抛 Invalid timeout。
			delete input.timeout;
		}

		const sessionId = sessionIdFrom(ctx);
		if (typeof event.toolCallId === "string" && event.toolCallId) {
			pending.set(pendingKey(sessionId, event.toolCallId), {
				sessionId,
				toolCallId: event.toolCallId,
				command: input.command,
				verdict,
				config: resolved.config,
				startedAt: Date.now(),
			});
			prunePending();
		}
		for (const auditEvent of verdict.auditEvents) {
			audit({
				...auditEvent,
				via: "tool_call",
				sessionId,
				cwd,
				toolCallId: event.toolCallId,
				command: auditEvent.command ?? shortCommand(input.command),
			});
		}
	});

	pi.on("tool_result", async (event, ctx) => {
		if (!isBashToolResult(event)) return;
		if (typeof event.toolCallId !== "string" || event.toolCallId.length === 0) return;
		const sessionId = sessionIdFrom(ctx);
		const key = pendingKey(sessionId, event.toolCallId);
		const record = pending.get(key);
		if (!record) return;
		pending.delete(key);

		const notes: string[] = [];
		const verdictNote = formatVerdictNote(record.verdict, record.config);
		if (verdictNote) notes.push(verdictNote);

		const effective = record.verdict.effectiveTimeoutSec;
		const timedOut =
			event.isError && effective !== undefined && TIMEOUT_STATUS_RE.test(textOfContent(event.content));
		if (timedOut) {
			notes.push(formatTimeoutNote({ effectiveTimeoutSec: effective, config: record.config, source: "tool" }));
			audit({
				kind: "bash-timeout-timeout",
				via: "tool_call",
				sessionId,
				cwd: ctx?.cwd,
				toolCallId: event.toolCallId,
				parentToolCallId: event.parentToolCallId,
				action: record.verdict.action,
				effective,
				requested: record.verdict.requestedTimeoutSec ?? null,
				command: shortCommand(record.command),
			});
			try {
				ctx?.ui?.notify(`bash-timeout：bash 调用超过 ${effective}s 上限已被终止（进程组已清理）`, "warning");
			} catch {
				/* 无 UI 时只留审计 + content 提示 */
			}
		}

		if (notes.length === 0) return;
		const text = notes.join("\n");
		const content = Array.isArray(event.content)
			? [...event.content, { type: "text" as const, text }]
			: [{ type: "text" as const, text }];
		return { content, details: event.details, structuredContent: event.structuredContent };
	});

	pi.on("user_bash", async (event, ctx) => {
		const cwd = ctx?.cwd ?? event.cwd ?? process.cwd();
		const resolved = configCache.get(cwd);
		reportConfigIssues(ctx, resolved);
		const sessionId = sessionIdFrom(ctx);
		const shellPath = shellPathOf(pi);
		const base = createLocalBashOperations(shellPath ? { shellPath } : undefined);
		const operations = createUserBashOperations({
			base,
			env: process.env,
			resolveConfig: () => {
				const latest = configCache.get(cwd);
				reportConfigIssues(ctx, latest);
				return latest.config;
			},
			onAudit: (auditEvent) => {
				audit({ ...auditEvent, sessionId, cwd });
			},
		});
		return { operations };
	});
}
