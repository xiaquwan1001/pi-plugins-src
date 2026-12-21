/**
 * stdio MCP server（子命令 `pi-wechat-gateway mcp`）：把网关的两条文件通道暴露成 MCP 工具。
 *
 * 骨架（换行分帧 / JSON-RPC 错误码表 / `initialize`·`ping`·`tools/list`·`tools/call` 分发）在内部包
 * `mcp-stdio-server`；本文件只留网关自己的东西：工具表（`MCP_TOOLS`）、`callTool` 派发、serverInfo，
 * 以及协议版本常量。
 *
 * 协议版本常量为什么仍在本文件：它是 MCP 客户端（`@earendil-works/pi-mcp@1.8.0`）的事实 —— 握手回的版本
 * 必须是客户端 `SUPPORTED_PROTOCOL_VERSIONS` 里的一员（`dist/protocol/types.js`），而
 * `tests/contracts/contract-check.mjs` 的 C18 用正则读本文件的 `export const SUPPORTED_PROTOCOL_VERSIONS`
 * 与已装 pi-mcp 逐字对拍。**不要改名/改序**；也不要搬进共享骨架（骨架零宿主依赖，standalone bin 里宿主
 * 包不可假定存在 —— 版本是调用方传进去的参数）。
 *
 * 与 daemon 的协作**只通过文件**：发送 = 往 `<stateDir>/outbox` 落一个 JSON（daemon 是唯一发送者）；
 * 拉取 = 把 `<stateDir>/inbox-queue/<slug>/*.json` 原子 rename 进 `inbox-queue-read/`。
 * 本文件不 import 网关的运行时状态（无长轮询、无内存态），两个进程可以各自重启。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { textResult } from "mcp-stdio-server";

import { gwPaths, loadConfig, type GatewayConfig } from "./config.ts";
import { claimQueuedInbound, listQueuedInbound } from "./deliver.ts";
import { listPresence } from "./presence.ts";
import { writeOutbox } from "./queue.ts";
import { formatInbound, priorityOf } from "./router.ts";
import { slugFor } from "./slug.ts";
import { buildStatus } from "./status.ts";

/**
 * 客户端（`@earendil-works/pi-mcp`）`SUPPORTED_PROTOCOL_VERSIONS` 的原样副本：答一个它不认的版本会让
 * 握手直接失败。**由 `tests/contracts/contract-check.mjs` 对拍 pi-mcp**（常量名与值逐字比较，pi 升级协议
 * 版本时会红），所以这里保持可 import、值与本包行为不变，不要就地改名/改序。
 */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const SERVER_NAME = "pi-wechat-gateway";
const SERVER_INSTRUCTIONS =
	"微信网关：wechat_send 把文本或本地文件附件（file）发到用户微信，wechat_pull 拉取入站队列（拉走即标记已读），wechat_status 看服务/队列/凭据状态。";

export type McpRequest = { jsonrpc?: "2.0"; id?: string | number | null; method?: string; params?: Record<string, unknown> };
export type McpContext = { cfg: GatewayConfig; now: () => Date };

/** 共享骨架（`mcp-stdio-server`）的配置形状：类型从本包自己的 index.mjs JSDoc 推出来，不手抄。 */
type StdioServerOptions = Parameters<typeof import("mcp-stdio-server").createRequestHandler>[0];

const pkgVersion = (): string => {
	try {
		return String((JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }).version ?? "0.0.0");
	} catch {
		return "0.0.0";
	}
};

const SLUG = /^[A-Za-z0-9_.@-]{1,64}$/;

export const MCP_TOOLS = [
	{
		name: "wechat_send",
		description: "把文本或本机文件附件发到用户微信（经网关 outbox，网关负责节流/免打扰/重试）。给 slug 或 pid 之一，再给 text 或 file（至少一个）。",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string", description: "会话 slug（如 proj-a）；与 pid 二选一" },
				pid: { type: "integer", description: "在线会话的进程号（查 pi-mailbox 名册换成 slug）；与 slug 二选一" },
				text: { type: "string", description: "消息正文 / 附件 caption；出站会加 [slug] 前缀（引用回复靠它路由）" },
				file: { type: "string", description: "本机文件路径（绝对路径或 ~/…）：图片/视频/文件附件，网关上传 CDN 后发送" },
				priority: { type: "string", enum: ["digest", "now", "urgent"], description: "默认 digest：免打扰窗口内排队，urgent 永远发（附件不参与 digest 合并）" },
				reply: { type: "boolean", description: "true = 把该会话记为「最近提问」，用户不带前缀直接回也回到它" },
			},
			allOf: [{ anyOf: [{ required: ["slug"] }, { required: ["pid"] }] }, { anyOf: [{ required: ["text"] }, { required: ["file"] }] }],
		},
	},
	{
		name: "wechat_status",
		description: "网关状态：systemd 单元/心跳/凭据/入站队列深度/outbox/在线会话（JSON）。",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "wechat_pull",
		description: "拉取入站队列（网关唯一的入站落点）。拉走的条目移进 inbox-queue-read/，不会重复投递。",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string", description: "只拉这个 slug 的消息" },
				limit: { type: "integer", description: "最多拉几条，默认 20" },
			},
		},
	},
] as const;

function resolveSlug(args: Record<string, unknown>, cfg: GatewayConfig): string {
	const slug = typeof args.slug === "string" ? args.slug.trim() : "";
	if (slug) {
		if (!SLUG.test(slug)) throw new Error(`slug 不合法：${slug}（只允许 [A-Za-z0-9_.@-]，≤64）`);
		return slug;
	}
	const pid = Number(args.pid);
	if (!Number.isInteger(pid) || pid <= 0) throw new Error("需要 slug 或 pid（正整数）之一");
	// pid → slug 靠 pi-mailbox 写的 presence 名册；名册里没有就直说，不猜
	const hit = listPresence(cfg.presenceDir).find((p) => p.pid === pid);
	if (!hit) throw new Error(`没有 pid=${pid} 的在线会话（presence 由 pi-mailbox 写；不确定就直接用 slug）`);
	return slugFor(hit.cwd);
}

function expandFile(value: unknown): string | null {
	if (typeof value !== "string" || !value.trim()) return null;
	const raw = value.trim();
	return raw === "~" || raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(1)) : raw;
}

function toolSend(ctx: McpContext, args: Record<string, unknown>): Record<string, unknown> {
	const text = typeof args.text === "string" ? args.text.trim() : "";
	const filePath = expandFile(args.file);
	if (!text && !filePath) throw new Error("text 与 file 至少给一个");
	if (filePath) {
		if (!path.isAbsolute(filePath)) throw new Error(`file 必须是绝对路径（或 ~/…）：${filePath}`);
		let stat: fs.Stats;
		try {
			stat = fs.statSync(filePath);
		} catch {
			throw new Error(`附件不存在或读不到：${filePath}`);
		}
		if (!stat.isFile()) throw new Error(`附件不是普通文件：${filePath}`);
	}
	const slug = resolveSlug(args, ctx.cfg);
	const priority = priorityOf(args.priority);
	const item = {
		id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
		slug,
		text,
		...(filePath ? { file: filePath } : {}),
		priority,
		requiresReply: args.reply === true || priority === "urgent",
		createdAt: ctx.now().toISOString(),
	};
	const file = writeOutbox(gwPaths(ctx.cfg.stateDir).outbox, item);
	return textResult(
		`已入队（slug=${slug}, priority=${priority}${filePath ? `, file=${filePath}` : ""}）：${file}`,
		{ file, slug, priority, ...(filePath ? { attachment: filePath } : {}) },
	);
}

function toolPull(ctx: McpContext, args: Record<string, unknown>): Record<string, unknown> {
	const p = gwPaths(ctx.cfg.stateDir);
	const now = ctx.now();
	const rawLimit = Number(args.limit);
	const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 20;
	const only = typeof args.slug === "string" && args.slug.trim() ? args.slug.trim() : null;
	const queued = listQueuedInbound(p.inboxQueue).filter((e) => only === null || e.slug === only);
	const messages: Array<{ slug: string; text: string; sentAt: string; arrivedAt: string; file: string }> = [];
	for (const entry of queued.slice(0, limit)) {
		const claimed = claimQueuedInbound(entry, p.inboxQueueRead);
		if (!claimed) continue; // 另一个消费者先拉走了
		messages.push({
			slug: entry.slug,
			// 积压前缀在**拉取这一刻**算：网关停机/消费方没起来时，等待时长不会被藏掉
			text: formatInbound(entry.item.text, { now, sentAt: entry.item.sentAt, staleAfterMs: ctx.cfg.staleAfterMs }),
			sentAt: entry.item.sentAt,
			arrivedAt: entry.item.arrivedAt,
			file: claimed,
		});
	}
	const remaining = Math.max(0, queued.length - messages.length);

	const body = messages.length
		? `${messages.map((m) => `[${m.slug}] ${m.text}`).join("\n")}\n---\n拉了 ${messages.length} 条，剩 ${remaining} 条`
		: "0 条";
	return textResult(body, { pulled: messages.length, remaining, messages });
}

function toolStatus(ctx: McpContext): Record<string, unknown> {
	const status = buildStatus(ctx.cfg);
	return textResult(JSON.stringify(status, null, 2), status);
}

export function callTool(name: string, args: Record<string, unknown>, ctx: McpContext): Record<string, unknown> {
	try {
		if (name === "wechat_send") return toolSend(ctx, args);
		if (name === "wechat_pull") return toolPull(ctx, args);
		if (name === "wechat_status") return toolStatus(ctx);
		return textResult(`未知工具：${name}（有 ${MCP_TOOLS.map((t) => t.name).join(" / ")}）`, undefined, true);
	} catch (error) {
		// 工具层失败按 MCP 约定放在 isError 里，不走 JSON-RPC error（否则客户端会当协议故障重连）
		return textResult(String(error instanceof Error ? error.message : error), undefined, true);
	}
}

/** 默认诊断通路：stderr（stdout 归协议）。 */
const stderrLog = (message: string): void => {
	process.stderr.write(`${message}\n`);
};

/**
 * 本 server 交给共享骨架的配置（工具表 / callTool / serverInfo / 协议版本）。
 *
 * 值与行为都在本文件里，骨架只做分发；`ctx` 在闭包里绑定，所以每个 ctx 一份配置。
 */
const serverOptions = (ctx: McpContext, log: (message: string) => void = stderrLog): StdioServerOptions => ({
	serverInfo: { name: SERVER_NAME, version: pkgVersion() },
	protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
	tools: MCP_TOOLS,
	instructions: SERVER_INSTRUCTIONS,
	callTool: (name, args) => callTool(name, args, ctx),
	log,
});

/** 一条 JSON-RPC 消息 → 一条响应（通知返回 null）。测试直接调；stdio 循环走 `serveMcp`。 */
export async function handleRequest(msg: McpRequest, ctx: McpContext) {
	// 骨架是工作区内部包，用动态 import：CLI 的其余子命令（status/send/…）不该因为 MCP 这条通路的依赖
	// 缺席就整体崩（test/npm-install.test.mjs 走真实 tarball 安装，那里只有一个包）。
	const { createRequestHandler } = await import("mcp-stdio-server");
	return createRequestHandler(serverOptions(ctx))(msg);
}

/** stdio 主循环：骨架在 `mcp-stdio-server`（换行分帧、错误码、分发），这里只启动它并报一行状态。 */
export async function serveMcp(opts: { cfg?: GatewayConfig; input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {}): Promise<void> {
	const cfg = opts.cfg ?? loadConfig();
	const log = stderrLog;
	// 状态这一行是运维/排障唯一的「起没起来」证据（MCP 客户端看不到 stderr 以外的诊断）
	log(`pi-wechat-gateway mcp: state=${cfg.stateDir}`);
	const { serveStdio } = await import("mcp-stdio-server");
	await serveStdio({ ...serverOptions({ cfg, now: () => new Date() }, log), input: opts.input, output: opts.output });
}
