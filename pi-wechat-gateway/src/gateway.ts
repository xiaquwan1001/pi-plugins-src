/**
 * 网关主循环：**唯一**持有 iLink 长轮询的进程。
 *
 *   微信 → 路由（引用/前缀/最近提问/hub）→ 入站队列（见 src/deliver.ts）
 *   会话 → outbox 文件 → 网关发送（节流、免打扰、失败重试）
 *
 * 协议原语来自腾讯官方 `@tencent-weixin/openclaw-weixin@2.4.10`（MIT）的纯协议模块，已 vendor 到
 * `src/vendor/openclaw-weixin/`（14 文件闭包 + 本地 shim，见该目录 SOURCE.md）；不复用它的 OpenClaw
 * channel/monitor 层（那层绑宿主 dispatch）。
 */
import fs from "node:fs";
import path from "node:path";

import { appendAuditLine } from "pi-plugin-kit";

import type { GatewayConfig } from "./config.ts";
import { gwPaths, legacyPluginDir } from "./config.ts";
import { deliverInbound } from "./deliver.ts";
import { ensureDirs, listOutbox, claim, finish, readItem, type OutboxItem } from "./queue.ts";
import { cursorBelongsToBot, importContextTokens, importCursor, type LegacyCursor, type LegacyTokens } from "./migrate.ts";
import { formatOutbound, mergeDigest, priorityOf, routeInbound, shouldSend, trustedSentAt, type Priority } from "./router.ts";
import { writeStateJson } from "./state-file.ts";

// 普通发送失败默认不限制重试次数（0 = 无限）；`PI_WECHAT_MAX_ATTEMPTS` 设正数才把消息移进 failed/。
function maxAttempts(): number {
	const n = Number(process.env.PI_WECHAT_MAX_ATTEMPTS ?? "");
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
// context-stale 是会话级 token 过期，盲重试只会每轮刷 send-failed；默认有界（3 次）后落 failed/，
// `PI_WECHAT_MAX_ATTEMPTS` 设正数时同样覆盖这个上限。
const DEFAULT_CONTEXT_STALE_ATTEMPTS = 3;
function contextStaleMaxAttempts(): number {
	const configured = maxAttempts();
	return configured > 0 ? configured : DEFAULT_CONTEXT_STALE_ATTEMPTS;
}

export type WeixinMsg = {
	from_user_id?: string;
	item_list?: Array<Record<string, unknown>>;
	context_token?: string;
	create_time_ms?: number;
	message_id?: string;
};

export type GatewayState = {
	syncBuf: string;
	contextTokens: Record<string, string>;
	pending?: { slug: string; at: number };
	/** 最近一次本人入站消息的时刻（ms）；出站默认静音按本地日历日看它。 */
	lastInboundAt?: number;
	/** 最近一次拿到新 context_token 的时刻（ms）；status 的 token 年龄看它，不用会被每轮刷新的文件 mtime。 */
	contextTokenAt?: number;
};

export type GatewayDeps = {
	getUpdates: (p: { baseUrl: string; token: string; get_updates_buf: string; timeoutMs: number; abortSignal?: AbortSignal }) => Promise<{ msgs?: WeixinMsg[]; get_updates_buf?: string; ret?: number; errmsg?: string }>;
	/** 上线/下线握手：iLink 要求 bot 先 announce，否则 sendmessage 会回 `ret=-2 prepare failed`。 */
	notifyStart?: () => Promise<unknown>;
	notifyStop?: () => Promise<unknown>;
	sendText: (p: { to: string; text: string; opts: { baseUrl: string; token: string; contextToken: string; timeoutMs: number } }) => Promise<unknown>;
	/** 发图片/视频/文件附件：先上传 CDN，再发 TEXT caption（若有）与媒体 item（上游 sendWeixinMediaFile）。 */
	sendMedia?: (p: {
		to: string;
		filePath: string;
		text: string;
		opts: { baseUrl: string; token: string; contextToken: string; timeoutMs: number };
		cdnBaseUrl: string;
	}) => Promise<unknown>;
	sleep: (ms: number) => Promise<void>;
	now: () => Date;
	log: (kind: string, fields?: Record<string, unknown>) => void;
};

// ---------------------------------------------------------------- 纯解析

function itemText(item: Record<string, unknown>): string {
	const t = item.type;
	const textItem = item.text_item as { text?: unknown } | undefined;
	if (t === 1 && textItem?.text != null) return String(textItem.text);
	const voice = item.voice_item as { text?: unknown } | undefined;
	if (t === 3 && voice?.text) return String(voice.text);
	if (t === 2) return "[图片]";
	if (t === 5) return "[视频]";
	if (t === 4) return "[文件]";
	return "";
}

export function bodyOf(msg: WeixinMsg): string {
	for (const item of msg.item_list ?? []) {
		const text = itemText(item);
		if (text) return text;
	}
	return "";
}

/**
 * 消息的真实发送时刻（ms）：消息级 `create_time_ms` 缺失时用 item 级的。
 * 两个都没有/都不可信就返回 null，调用方退回「收到时刻」。
 */
export function sentAtOf(msg: WeixinMsg, now: Date): number | null {
	const top = trustedSentAt(msg.create_time_ms, now);
	if (top !== null) return top;
	for (const item of msg.item_list ?? []) {
		const t = trustedSentAt(item.create_time_ms, now);
		if (t !== null) return t;
	}
	return null;
}

/** 引用回复的原文：优先 ref_msg.title，其次 ref_msg.message_item 的文本。 */
export function quoteOf(msg: WeixinMsg): string | null {
	for (const item of msg.item_list ?? []) {
		const ref = item.ref_msg as { title?: unknown; message_item?: Record<string, unknown> } | undefined;
		if (!ref) continue;
		if (ref.title && String(ref.title).trim()) return String(ref.title);
		if (ref.message_item) return itemText(ref.message_item) || null;
	}
	return null;
}

// ---------------------------------------------------------------- 状态持久化

/** 首次启动（网关自己的 state 为空）时，从旧插件平移游标与 context token，避免重放/首条发不出去。 */
function loadLegacyState(): { syncBuf: string; contextTokens: Record<string, string> } {
	const legacyDir = legacyPluginDir();
	const read = <T>(name: string): T | null => {
		try {
			return JSON.parse(fs.readFileSync(path.join(legacyDir, name), "utf8")) as T;
		} catch {
			return null;
		}
	};
	return {
		syncBuf: importCursor(read<LegacyCursor>("cursor.json")),
		contextTokens: importContextTokens(read<LegacyTokens>("context-tokens.json")),
	};
}

/**
 * 读游标/上下文，并把「属于别的 bot 的游标」丢掉。
 * 换绑后复用旧游标 = ret=0、零消息、游标不动（静默瘫痪），必须靠 buf 里的 accountId 认出来。
 */
export function resolveState(
	p: ReturnType<typeof gwPaths>,
	accountId?: string | null,
	legacyOverride?: { syncBuf: string; contextTokens: Record<string, string> } | null,
): { state: GatewayState; dropped: string[] } {
	const read = <T>(file: string): T | null => {
		try {
			return JSON.parse(fs.readFileSync(file, "utf8")) as T;
		} catch {
			return null;
		}
	};
	const sync = read<{ buf?: string; lastInboundAt?: number; contextTokenAt?: number }>(p.sync);
	const ctx = read<Record<string, string>>(p.context);
	const pending = read<{ slug?: string; at?: number }>(path.join(path.dirname(p.sync), "pending-reply.json"));
	const dropped: string[] = [];

	let syncBuf = sync?.buf ?? "";
	let lastInboundAt =
		typeof sync?.lastInboundAt === "number" && Number.isFinite(sync.lastInboundAt) ? sync.lastInboundAt : undefined;
	let contextTokenAt =
		typeof sync?.contextTokenAt === "number" && Number.isFinite(sync.contextTokenAt) ? sync.contextTokenAt : undefined;
	if (syncBuf && !cursorBelongsToBot(syncBuf, accountId)) {
		dropped.push("sync-cursor");
		syncBuf = "";
		lastInboundAt = undefined;
		contextTokenAt = undefined;
	}
	let contextTokens = ctx ?? null;
	if (sync === null && ctx === null) {
		const legacy = legacyOverride ?? loadLegacyState();
		if (legacy.syncBuf && !cursorBelongsToBot(legacy.syncBuf, accountId)) {
			// 旧插件的游标属于旧 bot；旧 context token 同理不可用（会话级密钥）
			dropped.push("legacy-cursor", "legacy-context");
		} else {
			syncBuf = legacy.syncBuf;
			contextTokens = legacy.contextTokens;
		}
	}
	return {
		state: {
			syncBuf,
			contextTokens: contextTokens ?? {},
			pending: pending?.slug && typeof pending.at === "number" ? { slug: pending.slug, at: pending.at } : undefined,
			...(lastInboundAt !== undefined ? { lastInboundAt } : {}),
			...(contextTokenAt !== undefined ? { contextTokenAt } : {}),
		},
		dropped,
	};
}

function saveJson(file: string, value: unknown): void {
	try {
		writeStateJson(file, value);
	} catch {
		/* ignore */
	}
}

export function saveState(p: ReturnType<typeof gwPaths>, state: GatewayState): void {
	saveJson(p.sync, {
		buf: state.syncBuf,
		...(typeof state.lastInboundAt === "number" ? { lastInboundAt: state.lastInboundAt } : {}),
		...(typeof state.contextTokenAt === "number" ? { contextTokenAt: state.contextTokenAt } : {}),
	});
	saveJson(p.context, state.contextTokens);
	saveJson(path.join(path.dirname(p.sync), "pending-reply.json"), state.pending ?? {});
}

// ---------------------------------------------------------------- 发送失败的归因

export type SendFailureReason = "context-stale" | "rate-limited" | "send-failed";

/** 入站刷新 context_token 后，超过这个年龄的 ret=-2 才归因为 token 过期（实测成功最久 1.04h、失败最短 6.8h）。 */
export const CONTEXT_FRESH_WINDOW_MS = 2 * 60 * 60_000;
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30 * 60_000;

/**
 * iLink 的 `ret=-2 prepare failed` **不是账号凭据失效**（长轮询一直 ok 就说明 token 活着），但也不是只有一种原因：
 *   - 会话级 `context_token` 过期：静默太久（实测 6.8h–6 天）没有入站，之后每条出站都被拒，直到新入站刷新它；
 *   - 频控/会话回复配额：入站刚刷新过 token（2026-12-21 实测 18s 前）时连发 10 条，第 11 条起同样回 `ret=-2`。
 * 两者靠「距上次入站是否新鲜」区分；分开归因避免把频控说成凭据问题、也避免把 token 过期只归成网络失败。
 */
export function classifySendError(
	error: unknown,
	ctx?: { lastInboundAt?: number; now?: number },
): { reason: SendFailureReason; hint?: string } {
	const text = String((error as Error)?.message ?? error);
	if (/ret=-2\b/.test(text) || /prepare failed/i.test(text)) {
		const now = ctx?.now ?? Date.now();
		const fresh =
			typeof ctx?.lastInboundAt === "number" &&
			Number.isFinite(ctx.lastInboundAt) &&
			now - ctx.lastInboundAt <= CONTEXT_FRESH_WINDOW_MS;
		if (fresh) {
			return {
				reason: "rate-limited",
				hint: "发送频控或会话回复配额（不是凭据失效，也不是 context_token 过期）：本轮停发，等冷却或给 bot 发一条微信刷新会话",
			};
		}
		return {
			reason: "context-stale",
			hint: "context_token 过期（不是凭据失效）：给 bot 发一条微信刷新，或等下一次入站后自动重试",
		};
	}
	return { reason: "send-failed" };
}

/** context_token 年龄（秒）：优先用 sync.json 里记录的最近入站刷新时刻，旧状态才退回文件 mtime。 */
export function contextTokenAgeSec(p: ReturnType<typeof gwPaths>, now = Date.now()): number | null {
	try {
		const sync = JSON.parse(fs.readFileSync(p.sync, "utf8")) as { contextTokenAt?: unknown };
		if (typeof sync.contextTokenAt === "number" && Number.isFinite(sync.contextTokenAt)) {
			return Math.max(0, Math.round((now - sync.contextTokenAt) / 1000));
		}
	} catch {
		/* 没有 sync.json 或读不到：退回 mtime */
	}
	try {
		return Math.max(0, Math.round((now - fs.statSync(p.context).mtimeMs) / 1000));
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------- 入站

export function handleInbound(cfg: GatewayConfig, msg: WeixinMsg, state: GatewayState, deps: GatewayDeps): { slug: string; file: string } | null {
	const text = bodyOf(msg).trim();
	if (!text) return null;
	const from = String(msg.from_user_id ?? "");
	if (from && from !== cfg.userId) {
		// 换绑/多账号时最常见的「发了没反应」：消息来自另一个 bot 会话。留痕，别让它静默消失。
		const mask = (v: string) => (v.length > 12 ? `${v.slice(0, 6)}…${v.slice(-4)}` : v);
		deps.log("inbound-dropped", { reason: "from-mismatch", from: mask(from), expect: mask(cfg.userId) });
		return null;
	}
	const now = deps.now();
	if (from !== "" && from === cfg.userId) state.lastInboundAt = now.getTime();
	if (msg.context_token) {
		state.contextTokens[from || "default"] = msg.context_token;
		state.contextTokenAt = now.getTime();
	}

	const pendingFresh = state.pending && now.getTime() - state.pending.at < cfg.requireReplyTtlMs ? state.pending.slug : null;
	const route = routeInbound({ text, quotedText: quoteOf(msg), from }, { pendingSlug: pendingFresh, hubSlug: cfg.hubSlug });
	if (!route.slug) return null;
	// 发送时刻优先用消息自带的 create_time_ms（网关停机后补回的历史消息靠它认年龄），不可信才用收到时刻
	const sentAtMs = sentAtOf(msg, now);
	const sentAt = new Date(sentAtMs ?? now.getTime());
	const delivered = deliverInbound(cfg, { slug: route.slug, text: route.body, now, sentAt });
	// 定向回复（引用/前缀）消费掉「最近提问」；落到 hub 则保持
	if (route.reason === "quote" || route.reason === "prefix") state.pending = undefined;
	deps.log("inbound", {
		slug: route.slug,
		reason: route.reason,
		via: delivered.via,
		chars: route.body.length,
		ageMs: Math.max(0, now.getTime() - sentAt.getTime()),
	});
	return { slug: route.slug, file: delivered.file };
}

// ---------------------------------------------------------------- 出站

function minuteOf(now: Date): number {
	return now.getHours() * 60 + now.getMinutes();
}

/** 两个时刻是否落在同一个本地日历日（出站默认静音按这个判）。 */
export function isSameLocalDay(a: number, b: Date): boolean {
	const left = new Date(a);
	return (
		Number.isFinite(left.getTime()) &&
		left.getFullYear() === b.getFullYear() &&
		left.getMonth() === b.getMonth() &&
		left.getDate() === b.getDate()
	);
}

/** 当天（本地日历日）收到过本人入站消息才允许出站；否则静音保留队列。 */
export function canSendToday(state: GatewayState, now: Date): boolean {
	return typeof state.lastInboundAt === "number" && isSameLocalDay(state.lastInboundAt, now);
}

/** 命中频控后：新入站刷新了会话就不再挡；否则在冷却窗口内暂停整批出站。 */
export function rateLimitBlocked(cfg: GatewayConfig, p: ReturnType<typeof gwPaths>, state: GatewayState, now: Date): boolean {
	try {
		const marker = JSON.parse(fs.readFileSync(p.rateLimited, "utf8")) as { at?: string };
		const at = Date.parse(String(marker?.at ?? ""));
		if (!Number.isFinite(at)) return false;
		const cooldown = cfg.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
		if (now.getTime() - at >= cooldown) return false;
		if (typeof state.lastInboundAt === "number" && state.lastInboundAt > at) return false;
		return true;
	} catch {
		return false;
	}
}

export async function drainOutbox(cfg: GatewayConfig, state: GatewayState, deps: GatewayDeps): Promise<number> {
	const now = deps.now();
	if (!canSendToday(state, now)) return 0;
	const p = gwPaths(cfg.stateDir);
	if (rateLimitBlocked(cfg, p, state, now)) return 0;
	ensureDirs({ outbox: p.outbox, working: p.working, sent: p.sent, failed: p.failed, pending: p.pending });
	const quiet = { from: cfg.quietFrom, to: cfg.quietTo };
	let sent = 0;
	const digests: Array<{ item: OutboxItem; working: string }> = [];

	for (const file of listOutbox(p.outbox)) {
		const peek = readItem(file);
		if (!peek) {
			fs.renameSync(file, `${file}.bad`);
			continue;
		}
		const priority: Priority = priorityOf(peek.priority);
		if (!shouldSend(priority, minuteOf(deps.now()), quiet)) continue;
		const claimed = claim(file, p.working);
		if (!claimed) continue;
		// 带附件的 digest 不参与文本合并：附件各自发（caption 仍带 [slug]），纯文本才合并成一条
		if (priority === "digest" && !peek.file) {
			digests.push(claimed);
			continue;
		}
		const outcome = await sendOne(cfg, state, deps, claimed.item, claimed.working);
		if (outcome === "sent") sent += 1;
		if (outcome === "context-stale" || outcome === "rate-limited") {
			// token 过期或频控时整批发送都会撞同一堵墙：本轮不再继续试后面的件（更不刷日志），
			// 已认领的 digest 原样放回 outbox，静默保留队列。
			for (const d of digests) restoreToOutbox(p, d.working);
			return sent;
		}
	}

	if (digests.length > 0) {
		const text = mergeDigest(digests.map((d) => formatOutbound(d.item.slug, d.item.text)));
		try {
			await deps.sendText({ to: cfg.userId, text, opts: { baseUrl: cfg.baseUrl, token: cfg.token, contextToken: state.contextTokens[cfg.userId] ?? "", timeoutMs: 30_000 } });
			for (const d of digests) {
				finish(d.working, p.sent, { sentAt: new Date().toISOString(), merged: digests.length });
				if (d.item.requiresReply) state.pending = { slug: d.item.slug, at: deps.now().getTime() };
			}
			clearContextStale(p);
			sent += 1;
			deps.log("sent", { merged: digests.length });
		} catch (error) {
			const cls = classifySendError(error, { lastInboundAt: state.lastInboundAt, now: deps.now().getTime() });
			for (const d of digests) requeueOrFail(p, d.working, error, cls.reason);
			logSendFailure(deps, p, null, error, cls);
		}
	}
	return sent;
}

/** 把已认领但本轮决定不发的件原样放回 outbox（不记 attempts、不落 failed）。 */
function restoreToOutbox(p: ReturnType<typeof gwPaths>, working: string): void {
	try {
		fs.renameSync(working, path.join(p.outbox, path.basename(working)));
	} catch {
		/* ignore */
	}
}

function requeueOrFail(
	p: ReturnType<typeof gwPaths>,
	working: string,
	error: unknown,
	reason: SendFailureReason,
): void {
	const item = readItem(working);
	if (reason === "rate-limited") {
		// 频控是暂时的：不累计 attempts、不进 failed，等冷却或新入站后继续发
		try {
			writeStateJson(working, { ...(item ?? {}), lastError: String(error), lastReason: reason, rateLimitedAt: new Date().toISOString() });
			fs.renameSync(working, path.join(p.outbox, path.basename(working)));
		} catch {
			/* ignore */
		}
		return;
	}
	const attempts = Number((item as unknown as { attempts?: number })?.attempts ?? 0) + 1;
	const cap = reason === "context-stale" ? contextStaleMaxAttempts() : maxAttempts();
	if (cap > 0 && attempts >= cap) {
		finish(working, p.failed, { error: String(error), attempts, reason });
		return;
	}
	// 放回 outbox，下次再试（保留文件名，避免乱序）
	try {
		writeStateJson(working, { ...(item ?? {}), attempts, lastError: String(error) });
		fs.renameSync(working, path.join(p.outbox, path.basename(working)));
	} catch {
		/* ignore */
	}
}

async function sendOne(
	cfg: GatewayConfig,
	state: GatewayState,
	deps: GatewayDeps,
	item: OutboxItem,
	working: string,
): Promise<"sent" | SendFailureReason> {
	const p = gwPaths(cfg.stateDir);
	const text = item.text.trim()
		? formatOutbound(item.slug, item.text)
		: item.file
			? `[${item.slug}] ${path.basename(item.file)}`
			: formatOutbound(item.slug, item.text);
	const opts = { baseUrl: cfg.baseUrl, token: cfg.token, contextToken: state.contextTokens[cfg.userId] ?? "", timeoutMs: 30_000 };
	try {
		if (item.file) {
			const stat = fs.statSync(item.file);
			if (!stat.isFile()) throw new Error(`附件不是普通文件：${item.file}`);
			if (!deps.sendMedia) throw new Error("网关未配置媒体发送能力（deps.sendMedia）");
			await deps.sendMedia({ to: cfg.userId, filePath: item.file, text, opts, cdnBaseUrl: cfg.cdnBaseUrl });
		} else {
			await deps.sendText({ to: cfg.userId, text, opts });
		}
		finish(working, p.sent, { sentAt: new Date().toISOString(), ...(item.file ? { file: item.file } : {}) });
		if (item.requiresReply) state.pending = { slug: item.slug, at: deps.now().getTime() };
		clearContextStale(p);
		deps.log("sent", { slug: item.slug, priority: priorityOf(item.priority), chars: text.length, ...(item.file ? { file: item.file } : {}) });
		await deps.sleep(cfg.throttleMs);
		return "sent";
	} catch (error) {
		const cls = classifySendError(error, { lastInboundAt: state.lastInboundAt, now: deps.now().getTime() });
		requeueOrFail(p, working, error, cls.reason);
		logSendFailure(deps, p, item.slug, error, cls);
		return cls.reason;
	}
}

/** 发送失败：归因 + 落盘「context 过期」标记（供 `status` 读）+ 带 hint 的审计日志。 */
function logSendFailure(
	deps: GatewayDeps,
	p: ReturnType<typeof gwPaths>,
	slug: string | null,
	error: unknown,
	cls: { reason: SendFailureReason; hint?: string } = classifySendError(error),
): void {
	const at = deps.now().toISOString();
	if (cls.reason === "context-stale") {
		saveJson(p.contextStale, { at, slug, error: String(error), hint: cls.hint });
		try {
			fs.rmSync(p.rateLimited, { force: true });
		} catch {
			/* ignore */
		}
	} else if (cls.reason === "rate-limited") {
		saveJson(p.rateLimited, { at, slug, error: String(error), hint: cls.hint });
		try {
			fs.rmSync(p.contextStale, { force: true });
		} catch {
			/* ignore */
		}
	} else {
		// 其它失败不拿旧标记骗人：这次不是 context/频控问题，状态以本次为准
		try {
			fs.rmSync(p.contextStale, { force: true });
			fs.rmSync(p.rateLimited, { force: true });
		} catch {
			/* ignore */
		}
	}
	deps.log("send-failed", { ...(slug ? { slug } : {}), reason: cls.reason, error: String(error), ...(cls.hint ? { hint: cls.hint } : {}) });
}

function clearContextStale(p: ReturnType<typeof gwPaths>): void {
	try {
		fs.rmSync(p.contextStale, { force: true });
		fs.rmSync(p.rateLimited, { force: true });
	} catch {
		/* ignore */
	}
}

// ---------------------------------------------------------------- 主循环

/**
 * 上游 `sendMessageWeixin` 的成功契约：`{ messageId: string, serverMessageId?: string }`，失败直接 throw。
 * 我们深引的是 `dist/**`（无 exports 保证），返回体一旦改名不能当成功——把它变成响亮的 send-failed。
 */
export function assertSendResult(result: unknown): void {
	if (!result || typeof result !== "object" || typeof (result as { messageId?: unknown }).messageId !== "string") {
		throw new Error(`sendMessageWeixin 返回体不符合预期（缺 messageId）：${JSON.stringify(result)?.slice(0, 200)}`);
	}
}

export function realDeps(logFile: string, cfg?: GatewayConfig): GatewayDeps {
	const cfgBaseUrl = () => cfg?.baseUrl ?? "";
	const cfgToken = () => cfg?.token ?? "";
	// 审计落盘走 kit 的 appendAuditLine（建目录 + 追加 JSONL + 失败返回 false 不抛）；
	// maxBytes 取安全整数上界，明确保持现状「不轮转」行为，字段序仍为 { ts, kind, ...fields }。
	const log = (kind: string, fields: Record<string, unknown> = {}): void => {
		appendAuditLine(logFile, { kind, ...fields }, { maxBytes: Number.MAX_SAFE_INTEGER });
	};
	return {
		async notifyStart() {
			const mod = await import("./vendor/openclaw-weixin/dist/src/api/api.js");
			return mod.notifyStart({ baseUrl: cfgBaseUrl(), token: cfgToken() });
		},
		async notifyStop() {
			const mod = await import("./vendor/openclaw-weixin/dist/src/api/api.js");
			return mod.notifyStop({ baseUrl: cfgBaseUrl(), token: cfgToken() });
		},
		async getUpdates(params) {
			const mod = await import("./vendor/openclaw-weixin/dist/src/api/api.js");
			return mod.getUpdates(params) as never;
		},
		async sendText(params) {
			const mod = await import("./vendor/openclaw-weixin/dist/src/messaging/send.js");
			const result: unknown = await mod.sendMessageWeixin(params as never);
			assertSendResult(result);
			return result;
		},
		async sendMedia(params) {
			const mod = await import("./vendor/openclaw-weixin/dist/src/messaging/send-media.js");
			const result: unknown = await mod.sendWeixinMediaFile({
				filePath: params.filePath,
				to: params.to,
				text: params.text,
				opts: params.opts as never,
				cdnBaseUrl: params.cdnBaseUrl ?? cfg?.cdnBaseUrl ?? "https://novac2c.cdn.weixin.qq.com/c2c",
			});
			assertSendResult(result);
			return result;
		},
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		now: () => new Date(),
		log,
	};
}

/**
 * 启动阶段的 poll 重试（审计 A3-P2-3）：开机时网络还没通，iLink 的 `/updates` 会连吃几条
 * `TypeError: fetch failed`（实测 Dec 06/07/08 每天启动各 3 条，之后自愈）。所以「还没成功轮询过」
 * 时的失败按 1s/2s/4s 退避并单独记 `poll-retry`；3 次之后交回通用退避（行为不变，只是可观测）。
 */
// 默认不限制（0 = 无限）：还没成功轮询过时一直用启动退避（设 `PI_WECHAT_STARTUP_POLL_RETRIES` 才封顶）。
function startupPollRetries(): number {
	const n = Number(process.env.PI_WECHAT_STARTUP_POLL_RETRIES ?? "");
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
const STARTUP_POLL_BASE_MS = 1000;

export async function runGateway(cfg: GatewayConfig, deps: GatewayDeps, signal?: AbortSignal): Promise<void> {
	const p = gwPaths(cfg.stateDir);
	ensureDirs({ outbox: p.outbox, working: p.working, sent: p.sent, failed: p.failed, pending: p.pending });
	const { state, dropped } = resolveState(p, cfg.accountId);
	if (dropped.length) deps.log("state-reset", { dropped, accountId: cfg.accountId });
	let backoff = 1000;
	let lastPollOk = 0;
	/** 连续 poll 失败次数（成功一次归零）；本地也给 `heartbeat.json` 与 `poll-retry` 读。 */
	let pollFailStreak = 0;

	// 上线握手：失败不阻断（离线模式仍可收消息），但一定要记录下来
	try {
		await deps.notifyStart?.();
		deps.log("notify-start", {});
	} catch (error) {
		deps.log("notify-start-failed", { error: String(error) });
	}

	while (!signal?.aborted) {
		try {
			const resp = await deps.getUpdates({ baseUrl: cfg.baseUrl, token: cfg.token, get_updates_buf: state.syncBuf, timeoutMs: cfg.pollTimeoutMs, abortSignal: signal });
			if (typeof resp.ret === "number" && resp.ret !== 0) {
				deps.log("poll-rejected", { ret: resp.ret, errmsg: resp.errmsg });
				await deps.sleep(Math.min(backoff, 10_000));
				backoff = Math.min(backoff * 2, 60_000);
				continue;
			}
			if (typeof resp.get_updates_buf === "string" && resp.get_updates_buf) state.syncBuf = resp.get_updates_buf;
			lastPollOk = Date.now();
			backoff = 1000;
			pollFailStreak = 0;
			if ((resp.msgs ?? []).length > 0) deps.log("poll-msgs", { n: resp.msgs!.length });
			for (const msg of resp.msgs ?? []) handleInbound(cfg, msg, state, deps);
			saveState(p, state);
		} catch (error) {
			const message = String(error);
			pollFailStreak += 1;
			deps.log("poll-failed", { error: message, pollFailStreak });
			if (/SESSION_EXPIRED|-14\b/.test(message)) {
				// 凭据失效：不要空转（同官方语义：先暂停，等人工重扫码）
				deps.log("session-expired", { hint: "重新扫码/更新 credentials.json 后重启网关" });
				saveJson(p.heartbeat, { at: new Date().toISOString(), state: "session-expired" });
				return;
			}
			const startupCap = startupPollRetries();
			const startupRetry = lastPollOk === 0 && (startupCap <= 0 || pollFailStreak <= startupCap);
			const waitMs = startupRetry ? STARTUP_POLL_BASE_MS * 2 ** (pollFailStreak - 1) : backoff;
			if (startupRetry) deps.log("poll-retry", { attempt: pollFailStreak, backoffMs: waitMs });
			if (lastPollOk) {
				// 已经成功轮询过 ⇒ 留一份「正在失败」的心跳。`pollOkAt` 仍是上一次成功的时刻，
				// 所以 `heartbeatFresh` 会随失败累计变旧，不会被这份心跳骗绿（还没成功过一次时不写心跳）。
				saveJson(p.heartbeat, {
					at: new Date().toISOString(),
					pid: process.pid,
					state: "poll-failing",
					pollOkAt: new Date(lastPollOk).toISOString(),
					pollFailStreak,
				});
			}
			await deps.sleep(waitMs);
			backoff = Math.min(backoff * 2, 30_000);
			continue;
		}

		const sent = await drainOutbox(cfg, state, deps);
		saveState(p, state);
		saveJson(p.heartbeat, {
			at: new Date().toISOString(),
			pid: process.pid,
			pollOkAt: lastPollOk ? new Date(lastPollOk).toISOString() : null,
			pollFailStreak,
			sent,
			pendingOutbox: listOutbox(p.outbox).length,
			pendingReply: state.pending ?? null,
			contextStale: fs.existsSync(p.contextStale),
			rateLimited: fs.existsSync(p.rateLimited),
		});
		await deps.sleep(300);
	}
	try {
		await deps.notifyStop?.();
	} catch {
		/* 下线握手失败不影响退出 */
	}
	deps.log("stopped", {});
}
