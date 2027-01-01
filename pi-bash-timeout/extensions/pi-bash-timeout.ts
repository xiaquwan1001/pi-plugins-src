/**
 * pi-bash-timeout 主扩展：阶段 1 硬超时兜底 + 阶段 2 无输出静默看门狗。
 *
 * 挂接点：
 *   - `session_start`：读配置/报配置问题；当 `idleTimeoutSec > 0` 且未显式 `PI_BASH_TIMEOUT_OFF=1` 时，
 *     用 `createBashToolDefinition(cwd, { operations: 包了 idle 看门狗的 local operations })` +
 *     `pi.registerTool(...)` **覆写 `bash` 恰好一次**。覆写前用 `pi.getAllTools()` 预检 bash 来源，
 *     覆写后再核对来源；若已被别的扩展占用、注册失败或无法确认 ⇒ `ctx.ui.notify(..., "warning")` +
 *     审计 `bash-idle-conflict`，不覆盖他人工具、不假装生效。
 *     `idleTimeoutSec=0` 或 `PI_BASH_TIMEOUT_OFF=1` 时不覆写 bash。
 *   - `tool_call`（`isToolCallEventType("bash")`，含 codemode 内嵌 `tools.bash()`）：
 *     按 policy 改 `event.input.timeout`；按 `sessionId + toolCallId` 记 pending（并行/乱序/嵌套安全）。
 *   - `tool_result`：仅对匹配 pending 的 bash 结果，在 `content` 追加模型可见提示（保留 details /
 *     structuredContent）；`IDLE_KILL_RE` 走 `formatIdleRecoveryNote`（不落入 `TIMEOUT_STATUS_RE`
 *     墙钟超时分类）；墙钟超时落 `bash-timeout-timeout` 审计。
 *   - `user_bash`：返回包 `createLocalBashOperations({ shellPath })` 的 operations（shellPath 取
 *     `pi.getSettings().shellPath`），同一 handler 内补 timeout **并叠加 idle 看门狗**（单 handler，
 *     不新增独立 user_bash 监听，避免宿主取第一个非 undefined 结果时被短路）。
 *   - `session_shutdown`：清本会话 pending。
 */
import { fileURLToPath } from "node:url";
import {
	createBashToolDefinition,
	createLocalBashOperations,
	isBashToolResult,
	isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import type { BashOperations, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { audit, sessionIdOf } from "pi-plugin-kit";

import { BashTimeoutConfigCache } from "../src/config.ts";
import type { BashTimeoutConfig, ConfigIssue, ResolvedConfig } from "../src/config.ts";
import {
	formatDefaultInjectNotice,
	formatTimeoutNote,
	formatVerdictNote,
	hasDeclaredTimeout,
	resolvePolicy,
	shortCommand,
} from "../src/policy.ts";
import type { PolicyVerdict } from "../src/policy.ts";
import {
	createWatchdogOperations,
	formatIdleRecoveryNote,
	IDLE_KILL_RE,
	idleLimitsFromConfig,
} from "../src/watchdog.ts";
import { createUserBashOperations, resolveShellPath } from "../src/userbash.ts";

interface PendingCall {
	sessionId: string;
	toolCallId: string;
	command: string;
	verdict: PolicyVerdict;
	config: BashTimeoutConfig;
	startedAt: number;
}

interface ToolInfoLike {
	name?: unknown;
	sourceInfo?: { path?: unknown };
}

type OverrideState = "none" | "active" | "conflict";

const PENDING_MAX = 1000;
const PENDING_PRUNE_TO = 500;
const TIMEOUT_STATUS_RE = /Command timed out after \d+(?:\.\d+)? seconds/;
const BASH_TOOL_NAME = "bash";
const BUILTIN_BASH_PATH = "builtin:bash";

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

/** 取生效的 settings.shellCommandPrefix（宿主内置 bash 同样前置到每条命令；覆写时必须继承）。 */
function commandPrefixOf(pi: ExtensionAPI): string | undefined {
	try {
		const value = pi.getSettings?.()?.shellCommandPrefix;
		return typeof value === "string" && value.length > 0 ? value : undefined;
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

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function normalizePath(path: string): string {
	return path.replace(/\\/g, "/");
}

/** 本扩展文件路径（用于覆写后确认 bash 来源确实是我们）；虚拟/bundle 环境拿不到则 undefined。 */
function selfExtensionPath(): string | undefined {
	try {
		if (!import.meta.url?.startsWith("file:")) return undefined;
		return fileURLToPath(import.meta.url);
	} catch {
		return undefined;
	}
}

function bashSourcePath(info: ToolInfoLike | undefined): string | undefined {
	const path = info?.sourceInfo?.path;
	return typeof path === "string" && path.length > 0 ? path : undefined;
}

function isBuiltinBashTool(info: ToolInfoLike | undefined): boolean {
	return bashSourcePath(info) === BUILTIN_BASH_PATH;
}

function isOwnBashTool(info: ToolInfoLike | undefined): boolean {
	const path = bashSourcePath(info);
	if (!path) return false;
	const normalized = normalizePath(path);
	const self = selfExtensionPath();
	if (self && normalized === normalizePath(self)) return true;
	if (normalized.endsWith("/extensions/pi-bash-timeout.ts")) return true;
	return normalized.includes("pi-bash-timeout");
}

type BashInspectResult = { ok: true; info: ToolInfoLike | undefined } | { ok: false; reason: string };

function inspectBashTool(pi: ExtensionAPI): BashInspectResult {
	try {
		if (typeof pi.getAllTools !== "function") {
			return { ok: false, reason: "宿主未提供 pi.getAllTools()，无法确认 bash 工具来源" };
		}
		const tools: unknown = pi.getAllTools();
		if (!Array.isArray(tools)) {
			return { ok: false, reason: "pi.getAllTools() 未返回数组，无法确认 bash 工具来源" };
		}
		const info = (tools as ToolInfoLike[]).find((tool) => tool?.name === BASH_TOOL_NAME);
		return { ok: true, info };
	} catch (error) {
		return { ok: false, reason: `pi.getAllTools() 异常：${errorText(error)}` };
	}
}

export default function (pi: ExtensionAPI) {
	const configCache = new BashTimeoutConfigCache();
	const pending = new Map<string, PendingCall>();
	let reportedIssueSignature = "";
	let reportedConflictSignature = "";
	let overrideState: OverrideState = "none";
	const injectNotifiedSessions = new Set<string>();
	const sessionIdByCwd = new Map<string, string>();
	const ctxByCwd = new Map<string, ExtensionContext>();

	const clearSession = (sessionId: string): void => {
		injectNotifiedSessions.delete(sessionId);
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

	const notify = (
		ctx: ExtensionContext | undefined,
		message: string,
		level: "info" | "warning" | "error",
	): void => {
		try {
			ctx?.ui?.notify(message, level);
		} catch {
			/* 无 UI（print/headless）时只留审计 */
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
		notify(
			ctx,
			`bash-timeout：配置有 ${issues.length} 处非法/被拒项（已回落安全值）：${issueSummary(issues)}`,
			"warning",
		);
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

	const reportConflict = (ctx: ExtensionContext | undefined, reason: string, bashPath?: string): void => {
		overrideState = "conflict";
		const signature = `${reason}|${bashPath ?? ""}`;
		if (signature === reportedConflictSignature) return;
		reportedConflictSignature = signature;
		notify(ctx, `bash-timeout：idle 看门狗未生效（${reason}）；不覆写 bash，仅保留阶段 1 timeout 兜底`, "warning");
		audit({
			kind: "bash-idle-conflict",
			source: "extension",
			reason,
			bashPath: bashPath ?? null,
			sessionId: sessionIdFrom(ctx),
			cwd: ctx?.cwd,
		});
	};

	const notifyIdleKill = (ctx: ExtensionContext | undefined, subject: string, event: { idleTimeoutSec: number }): void => {
		notify(
			ctx,
			`bash-timeout：${subject}因连续 ${event.idleTimeoutSec}s 无输出被 idle 看门狗终止（exit 137，进程组已清理）`,
			"warning",
		);
	};

	/**
	 * 按当前配置决定是否覆写 bash（整个扩展实例最多成功注册一次）。
	 * idle=0 或 OFF 时不注册；已注册后即使热改回 0/OFF 也不撤销注册（宿主无 unregister），
	 * 但 resolveIdle 返回 undefined，本次调用不启看门狗。
	 */
	const ensureBashOverride = (ctx: ExtensionContext | undefined, resolved: ResolvedConfig): void => {
		const cwd = ctx?.cwd ?? process.cwd();
		const config = resolved.config;
		const idleEnabled = !config.off && config.idleTimeoutSec > 0;

		if (!idleEnabled) return;
		if (overrideState === "active" || overrideState === "conflict") return;

		const pre = inspectBashTool(pi);
		if (!pre.ok) {
			reportConflict(ctx, pre.reason);
			return;
		}
		const prePath = bashSourcePath(pre.info);
		if (!pre.info) {
			reportConflict(ctx, "未发现内置 bash 工具，无法确认 bash 来源（--no-builtin-tools?）");
			return;
		}
		if (!isBuiltinBashTool(pre.info)) {
			reportConflict(ctx, `bash 工具已被其他扩展占用（来源 ${prePath ?? "未知"}），不覆盖他人工具`, prePath);
			return;
		}

		const shellPath = shellPathOf(pi);
		const commandPrefix = commandPrefixOf(pi);
		const base = createLocalBashOperations(shellPath ? { shellPath } : undefined);
		const wrapped: BashOperations = createWatchdogOperations({
			base,
			via: "tool",
			resolveIdle: ({ cwd: execCwd }) => {
				const latest = configCache.get(execCwd);
				reportConfigIssues(ctxByCwd.get(execCwd) ?? ctx, latest);
				return idleLimitsFromConfig(latest.config);
			},
			onAudit: (auditEvent) => {
				const execCwd = typeof auditEvent.cwd === "string" ? auditEvent.cwd : ctx?.cwd;
				audit({
					...auditEvent,
					sessionId: (execCwd && sessionIdByCwd.get(execCwd)) || sessionIdFrom(ctx),
					cwd: execCwd,
				});
			},
			onEvent: (event) => {
				if (event.kind !== "bash-idle-kill") return;
				notifyIdleKill(ctxByCwd.get(event.cwd) ?? ctx, "bash 调用", event);
			},
		});

		let definition: ReturnType<typeof createBashToolDefinition>;
		try {
			const shell = { shellPath, commandPrefix };
			const guarded = createBashToolDefinition(cwd, { ...shell, operations: wrapped });
			const wallOnly = createBashToolDefinition(cwd, { ...shell, operations: base });
			definition = {
				...guarded,
				execute(id, params, signal, onUpdate, execCtx) {
					// operations.exec 已看不到调用 ID，也无法区分显式和注入的相同秒数。
					const record = pending.get(pendingKey(sessionIdFrom(execCtx), id));
					const declared = record && hasDeclaredTimeout(record.verdict) &&
						params.timeout === record.verdict.effectiveTimeoutSec;
					const tool = declared ? wallOnly : guarded;
					return tool.execute(id, params, signal, onUpdate, execCtx);
				},
			};
		} catch (error) {
			reportConflict(ctx, `创建 bash 覆写定义失败：${errorText(error)}`);
			return;
		}
		try {
			if (typeof pi.registerTool !== "function") {
				reportConflict(ctx, "宿主未提供 pi.registerTool()，无法覆写 bash 启用 idle 看门狗");
				return;
			}
			pi.registerTool(definition);
		} catch (error) {
			reportConflict(ctx, `注册 bash 覆写失败：${errorText(error)}`);
			return;
		}

		const post = inspectBashTool(pi);
		if (!post.ok) {
			reportConflict(ctx, `覆写后无法确认 bash 来源：${post.reason}`);
			return;
		}
		const postPath = bashSourcePath(post.info);
		if (!post.info || !isOwnBashTool(post.info)) {
			reportConflict(ctx, `覆写后 bash 来源不是本扩展（${postPath ?? "缺失"}）`, postPath);
			return;
		}

		overrideState = "active";
	};

	pi.on("session_start", async (_event, ctx) => {
		const sessionId = sessionIdFrom(ctx);
		clearSession(sessionId);
		configCache.invalidate();
		const cwd = ctx?.cwd ?? process.cwd();
		sessionIdByCwd.set(cwd, sessionId);
		ctxByCwd.set(cwd, ctx);
		const resolved = configCache.get(cwd);
		reportConfigIssues(ctx, resolved);
		ensureBashOverride(ctx, resolved);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		clearSession(sessionIdFrom(ctx));
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;
		const input = event.input as { command?: unknown; timeout?: unknown } & Record<string, unknown>;
		if (typeof input.command !== "string") return;

		const cwd = ctx?.cwd ?? process.cwd();
		const sessionId = sessionIdFrom(ctx);
		sessionIdByCwd.set(cwd, sessionId);
		ctxByCwd.set(cwd, ctx);
		const resolved = configCache.get(cwd);
		reportConfigIssues(ctx, resolved);
		const verdict = resolvePolicy({
			command: input.command,
			timeout: input.timeout,
			env: process.env,
			config: resolved.config,
		});

		if (
			verdict.action === "inject" &&
			verdict.reason === "unset-default" &&
			!injectNotifiedSessions.has(sessionId)
		) {
			injectNotifiedSessions.add(sessionId);
			notify(ctx, formatDefaultInjectNotice(resolved.config), "info");
		}

		if (verdict.effectiveTimeoutSec !== undefined) {
			if (input.timeout !== verdict.effectiveTimeoutSec) input.timeout = verdict.effectiveTimeoutSec;
		} else if (input.timeout !== undefined) {
			// 显式 off + 非法 timeout：删掉坏值，避免宿主 resolveTimeoutMs 抛 Invalid timeout。
			delete input.timeout;
		}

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

		const contentText = textOfContent(event.content);
		const idleKilled = !hasDeclaredTimeout(record.verdict) && IDLE_KILL_RE.test(contentText);
		if (idleKilled) {
			// idle kill 独立分类：不落入 TIMEOUT_STATUS_RE 墙钟超时分支（watchdog 已审计 bash-idle-kill）。
			notes.push(formatIdleRecoveryNote());
		} else {
			const effective = record.verdict.effectiveTimeoutSec;
			const timedOut = event.isError && effective !== undefined && TIMEOUT_STATUS_RE.test(contentText);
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
				notify(ctx, `bash-timeout：bash 调用超过 ${effective}s 上限已被终止（进程组已清理）`, "warning");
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
		const sessionId = sessionIdFrom(ctx);
		sessionIdByCwd.set(cwd, sessionId);
		ctxByCwd.set(cwd, ctx);
		const resolved = configCache.get(cwd);
		reportConfigIssues(ctx, resolved);
		const shellPath = shellPathOf(pi);
		const base = createLocalBashOperations(shellPath ? { shellPath } : undefined);
		const operations = createUserBashOperations({
			base,
			originalCommand: event.command,
			env: process.env,
			resolveConfig: () => {
				const latest = configCache.get(cwd);
				reportConfigIssues(ctx, latest);
				return latest.config;
			},
			resolveIdle: () => {
				const latest = configCache.get(cwd);
				reportConfigIssues(ctx, latest);
				return idleLimitsFromConfig(latest.config);
			},
			onIdleEvent: (idleEvent) => {
				if (idleEvent.kind !== "bash-idle-kill") return;
				notifyIdleKill(ctx, "用户 ! 命令", idleEvent);
			},
			onAudit: (auditEvent) => {
				audit({ ...auditEvent, sessionId, cwd });
			},
		});
		return { operations };
	});
}
