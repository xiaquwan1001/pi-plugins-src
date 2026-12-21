/**
 * hub provider：`pi-hub` 的交接服务（`GET/POST /v1/handoff`）作为交接实现的**第二个来源**。
 *
 * 位置：本文件是包内**唯一**读 hub HTTP 契约的地方
 * （能力探活 / 提交 / 错误码映射都在这），`src/provider.ts` 只留「用哪个来源」的选择逻辑。端点解析
 * （`resolveHubEndpoint` / `isLocalEndpoint` / `hubManaged` / 鉴权头）与 HTTP 机械搬运
 * （`hubFetchJson` / `hubErrorOf` / `HUB_PATHS`）已委托 L1 `pi-hub-client`；失败语义/词表/字段校验
 * 仍留本文件（handoff 与 peer-agent 失败语义不同，不在库层合并）。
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
import {
	hubErrorOf,
	hubFetchJson,
	hubManaged,
	HUB_PATHS,
	isLocalEndpoint,
	resolveHubEndpoint as resolveHubEndpointInClient,
} from "pi-hub-client";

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
	/**
	 * `modelControl` 广告位（提案契约 `hub-handoff-r2`，spec §8 —— **只记录、未实现**）：
	 * `GET /v1/handoff` 响应上的 additive-optional 布尔位。r1 的 hub 永远不带它（⇒ `undefined`）；
	 * 能保持配置的 r2 hub 才置 `true`。严格解析：只有字面 `true` 翻转（缺失/false/非布尔 ⇒ `undefined`），
	 * 所以对外契约向后兼容，pi-auto 的 v1 镜像与「reason 当不透明字符串」的处理不受影响。
	 */
	modelControl?: boolean;
}

/** `relation` 词表（与 hub `handoff.mjs` 同形）：只有 `handoff` 写 `handedOffTo` 并强制旧会话 inactive。 */
export type HubRelation = "handoff" | "spawn" | "relay" | "fork";

export interface HubSubmitInput {
	from: string;
	cwd: string;
	brief: string;
	goal?: string;
	kind?: "renew" | "auto" | "tool" | "relay";
	/** 默认 true：交接就是「旧会话该收工了」，让 hub abort 它（只 abort 不 kill，落 idle）。 */
	stopOld?: boolean;
	/** Q2：关系分流；handoff = 真交棒（写 handedOffTo + 强制 inactive）。 */
	relation?: HubRelation;
}

/**
 * Q8c（DECISIONS-R2）：`relation` 推导 —— **显式 relation 永远优先**（不被 kind 覆盖）；
 * 未传 relation 时 `kind === "relay"` ⇒ `relay`，其余（含未知 kind）⇒ `handoff`。
 * 防御性 additive：当前无 `kind:"relay"` 调用方，普通交棒行为与旧版 `?? "handoff"` 完全一致。
 */
export function relationFor(input: { kind?: string; relation?: HubRelation }): HubRelation {
	return input.relation ?? (input.kind === "relay" ? "relay" : "handoff");
}

export type HubSubmitResult =
	| { ok: true; dedupe: boolean; id: string; parentId?: string | null; briefHash?: string; stoppedOld?: boolean }
	| { ok: false; reason: string; message: string; retryable: boolean; status?: number; retryAfterMs?: number }; 

type FetchLike = (url: string, init?: Record<string, unknown>) => Promise<{
	ok: boolean;
	status: number;
	json: () => Promise<unknown>;
	text?: () => Promise<string>;
}>;

/**
 * 端点解析：委托 L1 `pi-hub-client`（`PI_HUB_URL` > `listen.json` > 回环默认端口；token 窄令牌 > 文件）。
 * 本文件保留导出名与既有返回形状 `{url, token, tokenSource}`（不把库里的 `port` 字段泄漏给调用方/契约对拍）。
 */
export const resolveHubEndpoint = (env: NodeJS.ProcessEnv = process.env): HubEndpoint | undefined => {
	const endpoint = resolveHubEndpointInClient(env);
	return endpoint ? { url: endpoint.url, token: endpoint.token, tokenSource: endpoint.tokenSource } : undefined;
};

/** 是否处于 hub 代管会话（`PI_HUB=1` 由 hub spawn 时注入）—— 转出 `pi-hub-client`。 */
export { hubManaged, isLocalEndpoint };

/** 网络/解析类失败一律当「没有这个能力」（返回 `undefined`），让调用方退回明确的 not-tui。 */
export async function hubCapability(
	endpoint: HubEndpoint,
	fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<HubCapability | undefined> {
	try {
		const res = await hubFetchJson(endpoint, { method: "GET", apiPath: HUB_PATHS.handoff, fetchImpl });
		if (!res.ok || !res.parsed) return undefined;
		const body = res.body as Record<string, unknown> | null;
		if (!body || typeof body !== "object" || body.available !== true) return undefined;
		return {
			available: true,
			provider: typeof body.provider === "string" ? body.provider : "hub",
			mode: typeof body.mode === "string" ? body.mode : "rpc",
			minBriefChars: Number(body.minBriefChars) > 0 ? Number(body.minBriefChars) : undefined,
			maxBriefBytes: Number(body.maxBriefBytes) > 0 ? Number(body.maxBriefBytes) : undefined,
			modelControl: body.modelControl === true ? true : undefined,
		};
	} catch {
		return undefined;
	}
}

/**
 * hub 严格拒收门（spec §8；决策 R2-Q4/R3-Q1，选项 A —— 不做 settings 等价解析器）。
 *
 * 契约 `hub-handoff-r1` 不带 model/thinking 字段，也无法验证它能保持任何配置（hub spawn 行为在
 * 本仓库之外、不可观测）⇒ **任何** hub 交接在会话替换前被拒收 —— 含纯 inherit-only 调用，不只是
 * 显式 override；capability 报同一个 reason 的 not-available，让 pi-auto 桥这类调用方在 *capability*
 * 检查上就退化到文档化的「写 brief + off」出口，不浪费一次 submit 往返。拒收零状态变更：不发
 * POST、不落 brief、不盖去抖时钟、无 pending —— hub submit 保持原子（hub 失败 ⇒ 无本地 pending）。
 * 这是刻意的 breaking 行为变更（2026-12 起 hub 代管的 rpc 会话不能再交棒）：替代方案 —— 恰恰在
 * hub 存在的无人值守流上静默破坏继承保证 —— 更糟。
 *
 * **重新启用 hub 交接需要两个条件同时成立**（spec §8 修订，review item 4），任一单独都不解禁：
 *   (a) 能力协商 —— hub 在 `GET /v1/handoff` 里广告 `modelControl: true`（additive-optional 响应
 *       字段，`hubCapability` 已解析它；门是 probe-driven 的，r2 到来时**客户端无需改逻辑**）；且
 *   (b) 完整的配置管道真正在 hub 侧落地 —— `POST` 体里的配置传输 **加上** hub 侧首轮前应用 +
 *       与本包同样的验证语义。只有 (a) 会在「hub 其实保持不了配置」时重新开门（正是本门要移除的
 *       静默破坏情形）；只有 (b) 客户端观测不到。拒收解除的验收需要 (a)+(b) 同时有证据。
 *
 * 提案扩展 `hub-handoff-r2`（记录在案，未实现）：`GET /v1/handoff` 加 `modelControl: true`；
 * `POST /v1/handoff` 收可选 `model`/`thinking`（缺省时 hub 仍须保持捕获的继承目标，否则 hub 拒收），
 * hub 侧首轮前应用 + 同样验证语义。
 *
 * CHANGELOG 草稿（breaking 段，ticket 07 收口进发布条目 —— 本文件只留注释，不改 CHANGELOG.md）：
 *   **Breaking (hub sessions)**: `session_handoff` in hub-managed rpc sessions is refused until the
 *   hub contract preserves model/thinking config (`hub-model-unsupported`): the r1 contract carries
 *   no config fields and spawn behavior is unobservable, so inheritance could never be verified.
 *   Capability reports not-available with the same reason; automation callers degrade to their
 *   documented "write the brief + auto_switch({action:"off"})" exit. Re-enabling requires the hub
 *   to advertise `modelControl` *and* implement config transport + apply-before-first-turn +
 *   verification hub-side (`hub-handoff-r2`).
 */
export const HUB_MODEL_UNSUPPORTED_REASON = "hub-model-unsupported" as const;

export type HubModelGateVerdict = { ok: true } | { ok: false; reason: typeof HUB_MODEL_UNSUPPORTED_REASON; message: string };

/** 门只读广告位：`modelControl === true` ⇒ 放行；其余（含无探测结果）⇒ 拒收。 */
export function hubModelControlGate(cap: HubCapability | undefined): HubModelGateVerdict {
	if (cap && cap.modelControl === true) return { ok: true };
	return {
		ok: false,
		reason: HUB_MODEL_UNSUPPORTED_REASON,
		message:
			'Hub handoffs are disabled until the hub contract preserves model/thinking config (hub-handoff-r1 carries no config fields and cannot be verified). Fallback: write the brief into the project and end via auto_switch({action:"off"}), or hand off from a TUI session.',
	};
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
		relation: relationFor(input),
	};
	let res: Awaited<ReturnType<typeof hubFetchJson>>;
	try {
		res = await hubFetchJson(endpoint, { method: "POST", apiPath: HUB_PATHS.handoff, body: payload, fetchImpl });
	} catch (error) {
		return { ok: false, reason: "hub-unreachable", message: String(error), retryable: true };
	}
	const body: Record<string, unknown> =
		res.parsed && res.body && typeof res.body === "object" ? (res.body as Record<string, unknown>) : {};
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
	const { code: rawCode, message } = hubErrorOf(body, res.status);
	const code = rawCode || `http-${res.status}`;
	// Q8：优先读 hub additive 的 `retryable` / `retryAfterMs`（顶层或 error 信封内均可），缺失按旧判据兜底。
	const errorEnvelope = body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : {};
	const explicitRetryable = typeof body.retryable === "boolean" ? body.retryable : typeof errorEnvelope.retryable === "boolean" ? errorEnvelope.retryable : undefined;
	const rawRetryAfter = body.retryAfterMs ?? errorEnvelope.retryAfterMs;
	const retryAfterMs = typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter) && rawRetryAfter >= 0 ? rawRetryAfter : undefined;
	return {
		ok: false,
		reason: HUB_REASON[code] ?? code,
		message,
		retryable: explicitRetryable ?? (code === "old_busy" || res.status >= 500),
		status: res.status,
		...(retryAfterMs === undefined ? {} : { retryAfterMs }),
	};
}
