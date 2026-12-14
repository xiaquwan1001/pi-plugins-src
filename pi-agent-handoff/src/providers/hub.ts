/**
 * hub provider：`pi-hub` 的交接服务（`GET/POST /v1/handoff`）作为交接实现的**第二个来源**。
 *
 * 位置（2026-12-12 职责收敛）：本文件是包内**唯一**读 hub HTTP 契约的地方（endpoint 解析 / 窄令牌 /
 * 错误码映射都在这），`src/provider.ts` 只留「用哪个来源」的选择逻辑。hub 契约要变时改动面就是这一个
 * 文件；想换 transport（socket/unix）也只在这换。不是独立包：拆出去后主包仍必须装它，安装面只增不减。
 *
 * 为什么需要：hub 固定 `pi --mode rpc`（`pi-hub/src/pi-args.mjs`），rpc 会话里没有 TUI 换会话，
 * 所以「开机/手机拉起的会话」以前根本没有交棒通道（2026-12-10 早上那次静默失败就是这个）。
 * hub 侧的等价服务已经按本包 `capability`/`submit` 的语义定稿（`pi-hub/src/handoff.mjs`），
 * 这里只做客户端：**能力问 GET，交棒发 POST**，其余（pending/换手确认）不需要——POST 本身就是原子的。
 *
 * 契约（hub-handoff-r1，字段名冻结，形状以本文件头部的 GET/POST 说明为准）：
 * - `GET /v1/handoff` → `{available:true, provider:"hub", mode:"rpc", minBriefChars, maxBriefBytes}`
 * - `POST /v1/handoff {from, cwd, brief, goal?, kind?, stopOld?}` →
 *   201 `{ok:true, dedupe:false, id, parentId, briefHash, kickoff:"posted", stoppedOld, kind, session}`
 *   200 `{ok:true, dedupe:true, id, …}`（同 `(from, sha256(brief))` 10 min 内重放）
 *   错误码：400 `brief_too_short|brief_too_large|cwd_missing`、404 `from_not_found`、
 *   409 `old_busy|prompt_rejected|same_session`
 *
 * 鉴权：会话窄令牌 `PI_HUB_TOKEN`（hub spawn 时注入，只够 /v1/handoff*、prompt/abort/lease）。
 * 兜底读 `~/.config/pi-hub/token`（主令牌）——同一 uid 下本来就能读，窄令牌只是把误用面收窄。
 * base URL：`PI_HUB_URL` 优先；否则读 `~/.config/pi-hub/listen.json`（`0.0.0.0` 按 127.0.0.1 算）。
 *
 * 失败口径：端点不存在（老 hub / 未 tag）、连不上、401、坏 JSON ⇒ **当没有这个 provider**
 * （调用方退回 `not-tui` 的明确失败），绝不假装交棒成功。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJson } from "pi-plugin-kit";

/** 交接端点的解析结果。`url` 不带尾斜杠。 */
export interface HubEndpoint {
	url: string;
	token: string;
	/** token 来源（审计里写清楚用的是窄令牌还是主令牌）。 */
	tokenSource: "PI_HUB_TOKEN" | "config-file" | "none";
}

export interface HubCapability {
	available: boolean;
	provider?: string;
	mode?: string;
	minBriefChars?: number;
	maxBriefBytes?: number;
}

export interface HubSubmitInput {
	from: string;
	cwd: string;
	brief: string;
	goal?: string;
	kind?: "renew" | "auto" | "tool";
	/** 默认 true：交接就是「旧会话该收工了」，让 hub abort 它（只 abort 不 kill，落 idle）。 */
	stopOld?: boolean;
}

export type HubSubmitResult =
	| { ok: true; dedupe: boolean; id: string; parentId?: string | null; briefHash?: string; stoppedOld?: boolean }
	| { ok: false; reason: string; message: string; retryable: boolean };

type FetchLike = (url: string, init?: Record<string, unknown>) => Promise<{
	ok: boolean;
	status: number;
	json: () => Promise<unknown>;
	text?: () => Promise<string>;
}>;

function configDir(env: NodeJS.ProcessEnv): string {
	return env.PI_HUB_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "pi-hub");
}

function normalizeHost(host: string | undefined): string {
	const text = String(host ?? "").trim();
	// `0.0.0.0` / `::` 是监听地址，不是可连地址；本机会话一律走回环。
	if (!text || text === "0.0.0.0" || text === "::") return "127.0.0.1";
	if (text.includes(":") && !text.startsWith("[")) return `[${text}]`;
	return text;
}

/**
 * 端点解析：`PI_HUB_URL` > `listen.json`（host/port）> 回环默认端口。
 * 没有 token 也返回（`tokenSource:"none"`）：让调用方按 401 处理，而不是猜「没装 hub」。
 */
export function resolveHubEndpoint(env: NodeJS.ProcessEnv = process.env): HubEndpoint | undefined {
	const dir = configDir(env);
	const explicit = env.PI_HUB_URL?.trim();
	let url = explicit ? explicit.replace(/\/+$/, "") : "";
	if (!url) {
		const listen = readJson<Record<string, unknown>>(path.join(dir, "listen.json"));
		const port = Number(listen?.port ?? 6768);
		const host = normalizeHost(typeof listen?.host === "string" ? listen.host : undefined);
		if (!Number.isFinite(port) || port <= 0) return undefined;
		url = `http://${host}:${port}`;
	}
	const narrow = env.PI_HUB_TOKEN?.trim();
	if (narrow) return { url, token: narrow, tokenSource: "PI_HUB_TOKEN" };
	// 主令牌是纯文本文件（`pi-hub` 的约定）；读不到就退回「没有 token」，由 401 走明确失败。
	let token = "";
	try {
		token = fs.readFileSync(path.join(dir, "token"), "utf8").trim();
	} catch {
		token = "";
	}
	return { url, token, tokenSource: token ? "config-file" : "none" };
}

/**
 * 端点是否在**本机**：指针式 kickoff（`kickoffMode:"pointer"`）只给一个本地文件路径，
 * 而新会话是 hub 那台机器上的 pi 进程 —— 端点不在回环/本机地址时那个文件它读不到，
 * 调用方必须退回全文 kickoff（见 `src/provider.ts` 与 `src/brief.ts` 的 `kickoffFor`）。
 */
export function isLocalEndpoint(url: string): boolean {
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
	} catch {
		return false;
	}
	return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0" || host === "::" || host.endsWith(".localhost");
}

/** 是否处于 hub 代管会话（`PI_HUB=1` 由 hub spawn 时注入）。 */
export function hubManaged(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_HUB?.trim() === "1";
}

function authHeaders(endpoint: HubEndpoint): Record<string, string> {
	return endpoint.token ? { authorization: `Bearer ${endpoint.token}` } : {};
}

/** 网络/解析类失败一律当「没有这个能力」（返回 `undefined`），让调用方退回明确的 not-tui。 */
export async function hubCapability(
	endpoint: HubEndpoint,
	fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<HubCapability | undefined> {
	try {
		const res = await fetchImpl(`${endpoint.url}/v1/handoff`, { headers: authHeaders(endpoint), method: "GET" });
		if (!res.ok) return undefined;
		const body = (await res.json()) as Record<string, unknown>;
		if (!body || typeof body !== "object" || body.available !== true) return undefined;
		return {
			available: true,
			provider: typeof body.provider === "string" ? body.provider : "hub",
			mode: typeof body.mode === "string" ? body.mode : "rpc",
			minBriefChars: Number(body.minBriefChars) > 0 ? Number(body.minBriefChars) : undefined,
			maxBriefBytes: Number(body.maxBriefBytes) > 0 ? Number(body.maxBriefBytes) : undefined,
		};
	} catch {
		return undefined;
	}
}

/** hub 的错误码 → 本包的 reason 词表（审计里两种口径都能对上）。 */
const HUB_REASON: Record<string, string> = {
	brief_too_short: "brief-too-short",
	brief_too_large: "brief-too-large",
	cwd_missing: "cwd-missing",
	from_not_found: "from-not-found",
	old_busy: "old-busy",
	prompt_rejected: "prompt-rejected",
	same_session: "same-session",
	unauthorized: "unauthorized",
};

/**
 * 提交一次交接。`old_busy` 标记为可重试（hub 侧的 abort/建会话时序在流式时可能撞上），
 * 其余 4xx 不重试：重试只会再撞一次同样的判据。
 */
export async function hubSubmit(
	endpoint: HubEndpoint,
	input: HubSubmitInput,
	fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<HubSubmitResult> {
	const payload = {
		from: input.from,
		cwd: input.cwd,
		brief: input.brief,
		...(input.goal ? { goal: input.goal } : {}),
		...(input.kind ? { kind: input.kind } : {}),
		stopOld: input.stopOld !== false,
	};
	let res: Awaited<ReturnType<FetchLike>>;
	try {
		res = await fetchImpl(`${endpoint.url}/v1/handoff`, {
			method: "POST",
			headers: { ...authHeaders(endpoint), "content-type": "application/json" },
			body: JSON.stringify(payload),
		});
	} catch (error) {
		return { ok: false, reason: "hub-unreachable", message: String(error), retryable: true };
	}
	let body: Record<string, unknown> = {};
	try {
		body = (await res.json()) as Record<string, unknown>;
	} catch {
		body = {};
	}
	if (res.ok) {
		const id = typeof body.id === "string" ? body.id : "";
		if (!id) return { ok: false, reason: "hub-bad-response", message: "no session id in response", retryable: false };
		return {
			ok: true,
			dedupe: body.dedupe === true,
			id,
			parentId: typeof body.parentId === "string" ? body.parentId : null,
			briefHash: typeof body.briefHash === "string" ? body.briefHash : undefined,
			stoppedOld: body.stoppedOld === true,
		};
	}
	// 真实 hub 的错误体是嵌套信封 `{error:{message,code}}`（`pi-hub/src/server.mjs` 统一出口）；
	// 早期契约/测试夹具用过扁平 `{code,message}`，两种都认，否则错误码永远映射不到词表（只剩 `http-4xx`）。
	const envelope = body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : body;
	const code = typeof envelope.code === "string" ? envelope.code : `http-${res.status}`;
	const message = typeof envelope.message === "string" ? envelope.message : `hub returned ${res.status}`;
	return {
		ok: false,
		reason: HUB_REASON[code] ?? code,
		message,
		retryable: code === "old_busy" || res.status >= 500,
	};
}
