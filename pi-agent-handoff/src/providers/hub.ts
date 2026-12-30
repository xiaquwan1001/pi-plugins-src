/**
 * hub provider：`pi-hub` 的通用会话 API 作为交接实现的**第二个来源**。
 *
 * 位置：本文件是包内**唯一**读 hub HTTP 契约的地方
 * （能力探活 / 提交 / 错误码映射都在这），`src/provider.ts` 只留「用哪个来源」的选择逻辑。端点解析
 * （`resolveHubEndpoint` / `isLocalEndpoint` / `hubManaged` / 鉴权头）与 HTTP 机械搬运
 * （`hubFetchJson` / `hubErrorOf` / `HUB_PATHS`）已委托 L1 `pi-hub-client`；失败语义/词表/字段校验
 * 仍留本文件（handoff 与 peer-agent 失败语义不同，不在库层合并）。
 *
 * 为什么需要：hub 固定 `pi --mode rpc`（`pi-hub/src/pi-args.mjs`），rpc 会话里没有 TUI 换会话，
 * 所以「开机/手机拉起的会话」以前根本没有交棒通道（2026-12-10 早上那次静默失败就是这个）。
 *
 * 当前主契约（hub 0.87.0+ 通用会话面，窄令牌可调用）：
 * - 探活 `GET /v1/sessions?limit=1` → 200 JSON（无 handoff 元数据时按冻结默认 minBriefChars=40/maxBriefBytes=32768）
 * - 交棒 `POST /v1/sessions {cwd, clientRequestId, model?}` → 201 `{session:{id,...}}`
 *   → `POST /v1/sessions/:id/prompt {text, clientMessageId}`（kickoff 文本由本包按旧语义拼好）
 *   → `stopOld` 时 `POST /v1/sessions/:from/abort`
 *   错误码：400 `cwd_missing`、401 `unauthorized`、409 `session_locked|prompt_rejected`
 *
 * 旧 hub 兼容（**仅旧 hub**）：hub 0.87.0 已删除 `/v1/handoff` 路由；只有旧 hub 没有通用
 * `/v1/sessions` 路由（404/405）或旧版窄令牌还只放行古早 handoff 路由（403）时，才回退
 * `GET/POST /v1/handoff`（`hub-handoff-r1` 冻结形状，见 `capabilityBody` / `legacyHubSubmit`）。
 * 当前 hub 主路径不经过 `/v1/handoff`，错误提示也不把已删除的 `/v1/handoff` 当当前可用面。
 *
 * 鉴权：会话窄令牌 `PI_HUB_TOKEN`（hub spawn 时注入，当前 hub 已放行 GET/POST `/v1/sessions`、
 * prompt/abort/lease）。兜底读 `~/.config/pi-hub/token`（主令牌）——同一 uid 下本来就能读，
 * 窄令牌只是把误用面收窄。
 * base URL：`PI_HUB_URL` 优先；否则读 `~/.config/pi-hub/listen.json`（`0.0.0.0` 按 127.0.0.1 算）。
 *
 * 失败口径：端点不存在（无通用面且无旧 fallback）、连不上、401、坏 JSON ⇒ **当没有这个 provider**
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

import { canonPath, kickoffOperationKey } from "pi-plugin-kit";

import { matchesHandoffModel } from "../model.ts";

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

/** `relation` 词表（与 hub 旧 `handoff.mjs` 同形，仅旧 hub legacy 回退携带）：`handoff` 写 `handedOffTo` 并强制旧会话 inactive。 */
export type HubRelation = "handoff" | "spawn" | "relay" | "fork";

export interface HubSubmitInput {
	from: string;
	cwd: string;
	brief: string;
	goal?: string;
	model?: string;
	kind?: "renew" | "auto" | "tool" | "relay";
	/** 默认 true：交接就是「旧会话该收工了」，让 hub abort 它（只 abort 不 kill，落 idle）。 */
	stopOld?: boolean;
	/**
	 * `explicit`（调用方指定模型）要求 hub 确认；`inherited`（沿用父会话模型）在 hub 不支持/未生效时
	 * 不静默假装成功，而是继续投递并把 `modelFallback` 明确带给审计与回执。
	 */
	modelSource?: "explicit" | "inherited";
	/** Q2：关系分流；仅旧 hub legacy /v1/handoff 回退路径透传。 */
	relation?: HubRelation;
	/** W1：create 已成功但 prompt 失败后的重试目标；给出时只重投 prompt，不再建会话。 */
	existingSessionId?: string;
}

/**
 * Q8c（DECISIONS-R2）：`relation` 推导 —— **显式 relation 永远优先**（不被 kind 覆盖）；
 * 未传 relation 时 `kind === "relay"` ⇒ `relay`，其余（含未知 kind）⇒ `handoff`。
 * 防御性 additive：当前无 `kind:"relay"` 调用方，普通交棒行为与旧版 `?? "handoff"` 完全一致。
 */
export function relationFor(input: { kind?: string; relation?: HubRelation }): HubRelation {
	return input.relation ?? (input.kind === "relay" ? "relay" : "handoff");
}

export type HubOldStop = "stopped" | "abort-failed" | "abort-error" | "not-requested";

export type HubSubmitResult =
	| {
			ok: true;
			dedupe: boolean;
			createDedupe?: boolean;
			promptDedupe?: boolean;
			operationKey?: string;
			id: string;
			/** Legacy `/v1/handoff` persisted lineage; generic `/v1/sessions` has none ⇒ null (never fake from). */
			parentId?: string | null;
			briefHash?: string;
			stoppedOld?: boolean;
			oldStop?: HubOldStop;
			oldStopError?: string;
			/** Actual model confirmed/returned by the hub session when known. */
			model?: string;
			/** Inherited parent model could not be applied; delivery continued with the reported default. */
			modelFallback?: { requested: string; actual: string | null };
			reusedSession?: boolean;
	  }
	| {
			ok: false;
			reason: string;
			message: string;
			retryable: boolean;
			status?: number;
			retryAfterMs?: number;
			beforeKickoff?: true;
			sessionId?: string;
			sessionCreated?: boolean;
			promptFailed?: boolean;
			operationKey?: string;
			createDedupe?: boolean;
			reusedSession?: boolean;
	  };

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

/** 旧 hub 的 cap 常量（与 hub legacy capability 一致；通用端点没有该元数据时回退它）。 */
const DEFAULT_MIN_BRIEF_CHARS = 40;
const DEFAULT_MAX_BRIEF_BYTES = 32768;

/** 与 hub 旧 handoff `kickoffText` 同形：通用传输路径在插件侧拼同一条 kickoff 文本。 */
export function composeHubKickoff(input: { from?: string | null; cwd: string; goal?: string | null; brief: string }): string {
	const tag = `【pi:handoff:kickoff】 # ${input.goal ?? "（未指定目标）"}`;
	const head = `[交接] 来自会话 ${input.from ?? "unattached"}（cwd: ${input.cwd}）`;
	const lines = [tag, head];
	if (input.goal) lines.push(`目标：${input.goal}`);
	return `${lines.join("\n")}\n\n${input.brief}`;
}

/**
 * 稳定操作键（W1 协议决策，与 pi-peer-agent 共用 `piPluginKit.kickoffOperationKey`）：
 * `sha256(version + from + canonicalCwd + goal + brief [+ relation/stopOld/model])`。
 * 同一操作重试（含 create 成功、prompt 失败后的重试）复用同一键；cwd/goal/brief 或目标模型改变必须换键。
 */
function operationKeyFor(input: HubSubmitInput, canonicalCwd: string): string {
	return kickoffOperationKey({
		from: input.from,
		cwd: canonicalCwd,
		goal: input.goal ?? "",
		brief: input.brief,
		extra: {
			relation: relationFor(input),
			stopOld: input.stopOld !== false,
			...(input.model ? { model: input.model } : {}),
		},
	});
}

function capabilityBody(body: Record<string, unknown>, defaults = false): HubCapability {
	return {
		available: true,
		provider: typeof body.provider === "string" ? body.provider : "hub",
		mode: typeof body.mode === "string" ? body.mode : "rpc",
		minBriefChars: Number(body.minBriefChars) > 0 ? Number(body.minBriefChars) : defaults ? DEFAULT_MIN_BRIEF_CHARS : undefined,
		maxBriefBytes: Number(body.maxBriefBytes) > 0 ? Number(body.maxBriefBytes) : defaults ? DEFAULT_MAX_BRIEF_BYTES : undefined,
	};
}

/** 旧 hub 通用端点不可用 ⇒ 是否值得回退 legacy `/v1/handoff`（仅旧 hub / 旧版窄令牌）。 */
function shouldFallbackToLegacy(status: number): boolean {
	return status === 403 || status === 404 || status === 405;
}

/** 网络/解析类失败一律当「没有这个能力」（返回 `undefined`），让调用方退回明确的 not-tui。 */
export async function hubCapability(
	endpoint: HubEndpoint,
	fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<HubCapability | undefined> {
	// 1) 通用 `/v1/sessions`（当前 hub 主传输，窄令牌放行）：200 JSON 即可判能力（元数据缺失按冻结默认 40/32768）。
	let generic: Awaited<ReturnType<typeof hubFetchJson>>;
	try {
		generic = await hubFetchJson(endpoint, { method: "GET", apiPath: `${HUB_PATHS.sessions}?limit=1`, fetchImpl });
	} catch {
		return undefined;
	}
	if (generic.ok && generic.parsed) {
		const body = generic.body && typeof generic.body === "object" ? (generic.body as Record<string, unknown>) : {};
		// 兼容旧夹具：若响应恰好是 available:true 形状也认它的字段。
		return capabilityBody(body, true);
	}
	if (generic.ok && !generic.parsed) {
		// 坏 JSON：按旧口径继续试 legacy，最终仍解析不了返回 undefined。
	} else if (generic.status === 401) {
		return undefined;
	} else if (!shouldFallbackToLegacy(generic.status)) {
		return undefined;
	}
	// 2) 仅旧 hub 兼容：回退旧 `GET /v1/handoff`（当前 hub 已删除该路由，主路径不依赖它）。
	try {
		const res = await hubFetchJson(endpoint, { method: "GET", apiPath: HUB_PATHS.handoff, fetchImpl });
		if (!res.ok || !res.parsed) return undefined;
		const body = res.body as Record<string, unknown> | null;
		if (!body || typeof body !== "object" || body.available !== true) return undefined;
		return capabilityBody(body);
	} catch {
		return undefined;
	}
}

/**
 * 只读读取 hub 会话血缘（交接记录）：`GET /v1/sessions/:id` 的 `lineage` 嵌套与平铺
 * `parentId` / `handedOffTo` 字段。**只读**：`handoffs.json` 仍是 hub 自有状态，本包不写它；
 * 失败/老 hub 无字段如实返回 undefined/null，不伪造血缘。
 */
export async function hubReadLineage(
	endpoint: HubEndpoint,
	sessionId: string,
	fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<{
	ok: boolean;
	sessionId: string;
	parentId: string | null;
	handedOffTo: string | null;
	lineage: Record<string, unknown> | null;
	reason?: string;
}> {
	const empty = { ok: false as const, sessionId, parentId: null, handedOffTo: null, lineage: null };
	if (!sessionId) return { ...empty, reason: "missing-session-id" };
	let res: Awaited<ReturnType<typeof hubFetchJson>>;
	try {
		res = await hubFetchJson(endpoint, {
			method: "GET",
			apiPath: `${HUB_PATHS.sessions}/${encodeURIComponent(sessionId)}`,
			fetchImpl,
		});
	} catch {
		return { ...empty, ok: false, reason: "hub-unreachable" };
	}
	if (!res.ok || !res.parsed) return { ...empty, reason: res.status === 404 ? "session-not-found" : "hub-bad-response" };
	const body = res.body && typeof res.body === "object" ? (res.body as Record<string, unknown>) : {};
	const lineage = body.lineage && typeof body.lineage === "object" ? (body.lineage as Record<string, unknown>) : null;
	const parentId =
		typeof body.parentId === "string" ? body.parentId : lineage && typeof lineage.parentId === "string" ? lineage.parentId : null;
	const handedOffTo =
		typeof body.handedOffTo === "string"
			? body.handedOffTo
			: lineage && typeof lineage.handedOffTo === "string"
				? lineage.handedOffTo
				: null;
	return { ok: true, sessionId, parentId, handedOffTo, lineage };
}

/** hub 的错误码 → 本包的 reason 词表（审计里两种口径都能对上）。 */
const HUB_REASON: Record<string, string> = {
	brief_too_short: "brief-too-short",
	brief_too_large: "brief-too-large",
	cwd_missing: "cwd-missing",
	from_not_found: "from-not-found",
	invalid_model: "invalid-model",
	old_busy: "old-busy",
	prompt_rejected: "prompt-rejected",
	same_session: "same-session",
	unauthorized: "unauthorized",
};

function errorResultOf(
	res: Awaited<ReturnType<typeof hubFetchJson>>,
	body: Record<string, unknown>,
): Extract<HubSubmitResult, { ok: false }> {
	const { code: rawCode, message } = hubErrorOf(body, res.status);
	const code = rawCode || `http-${res.status}`;
	// Q8：优先读 hub additive 的 `retryable` / `retryAfterMs`（顶层或 error 信封内均可），缺失按旧判据兜底。
	const errorEnvelope = body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : {};
	const explicitRetryable =
		typeof body.retryable === "boolean"
			? body.retryable
			: typeof errorEnvelope.retryable === "boolean"
				? errorEnvelope.retryable
				: undefined;
	const rawRetryAfter = body.retryAfterMs ?? errorEnvelope.retryAfterMs;
	const retryAfterMs =
		typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter) && rawRetryAfter >= 0 ? rawRetryAfter : undefined;
	return {
		ok: false,
		reason: HUB_REASON[code] ?? code,
		message,
		retryable: explicitRetryable ?? (code === "old_busy" || res.status >= 500),
		status: res.status,
		...(retryAfterMs === undefined ? {} : { retryAfterMs }),
	};
}

/**
 * 旧 hub 回退提交：`POST /v1/handoff`（仅旧 hub，保留既有错误词表与行为）。
 * 当前 hub 已删除该路由，主路径不调用它。
 */
async function legacyHubSubmit(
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
			...(body.stoppedOld === true ? { oldStop: "stopped" as const } : {}),
		};
	}
	// 真实 hub 的错误体是嵌套信封 `{error:{message,code}}`（`pi-hub/src/server.mjs` 统一出口）；
	// 早期契约/测试夹具用过扁平 `{code,message}`，两种都认，否则错误码永远映射不到词表（只剩 `http-4xx`）。
	return errorResultOf(res, body);
}

function modelStringOf(model: unknown): string | undefined {
	if (typeof model === "string" && model.trim()) return model;
	if (model && typeof model === "object" && "provider" in model && "id" in model) {
		const provider = (model as { provider?: unknown }).provider;
		const id = (model as { id?: unknown }).id;
		if (typeof provider === "string" && provider && typeof id === "string" && id) return `${provider}/${id}`;
	}
	return undefined;
}

function abortErrorOf(res: Awaited<ReturnType<typeof hubFetchJson>>): string {
	const body: Record<string, unknown> = res.parsed && res.body && typeof res.body === "object" ? (res.body as Record<string, unknown>) : {};
	const { code, message } = hubErrorOf(body, res.status);
	return `HTTP ${res.status}${code ? ` ${code}` : ""}: ${message}`;
}

/**
 * 提交一次交接：**主传输走当前 hub 的通用会话 API**（`POST /v1/sessions` →
 * `POST /v1/sessions/:id/prompt`，stopOld 时 `POST /v1/sessions/:from/abort`）。
 * 只有未指定/继承模型且旧 hub 的通用端点返回 403/404/405 才回退 legacy `POST /v1/handoff`；
 * 当前 hub 的窄令牌已放行通用面，主路径不依赖已删除的 `/v1/handoff`。
 * `handoffs.json` 仍是 hub 自有状态；本包只读取/报告，不直接改写它。通用 API 没有持久化血缘，
 * `parentId` 如实返回 null（legacy 路径才回显响应的 parentId）；需要时用 `hubReadLineage` 只读查询。
 * 旧会话终止状态（`oldStop`）与 kickoff 投递结果分开返回，abort 5xx/异常不把已投递说成失败。
 */
export async function hubSubmit(
	endpoint: HubEndpoint,
	input: HubSubmitInput,
	fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<HubSubmitResult> {
	const canonicalCwd = canonPath(typeof input.cwd === "string" ? input.cwd : "");
	const idemKey = operationKeyFor(input, canonicalCwd);
	// Known pre-kickoff failures can safely restore the retry window.
	const beforeKickoff = input.model ? { beforeKickoff: true as const } : {};
	const existingSessionId = typeof input.existingSessionId === "string" ? input.existingSessionId.trim() : "";
	const inheritedModel = input.modelSource === "inherited";
	let id = existingSessionId;
	let createDedupe = false;
	let appliedModel = existingSessionId ? input.model : undefined;
	let modelFallback: { requested: string; actual: string | null } | undefined;
	if (!existingSessionId) {
		let created: Awaited<ReturnType<typeof hubFetchJson>>;
		try {
			created = await hubFetchJson(endpoint, {
				method: "POST",
				apiPath: HUB_PATHS.sessions,
				body: { cwd: canonicalCwd, clientRequestId: idemKey, ...(input.model ? { model: input.model } : {}) },
				fetchImpl,
			});
		} catch (error) {
			return { ok: false, reason: "hub-unreachable", message: String(error), retryable: true, ...beforeKickoff };
		}
		const createBody: Record<string, unknown> =
			created.parsed && created.body && typeof created.body === "object" ? (created.body as Record<string, unknown>) : {};
		// Legacy cannot honor an explicit model; never retry the handoff there without it.
		if (input.model && !inheritedModel && (created.status === 404 || created.status === 405)) {
			return {
				ok: false, reason: "model-unsupported", retryable: false, status: created.status, ...beforeKickoff,
				message: "This hub cannot create a handoff session with an explicit model. Upgrade the hub or omit the model argument.",
			};
		}
		// 未指定模型或继承父模型（可回退）时，旧 hub 通用端点不可用才回退 legacy。
		if ((!input.model || inheritedModel) && shouldFallbackToLegacy(created.status)) {
			const legacy = await legacyHubSubmit(endpoint, input, fetchImpl);
			// 当前 hub 已删除 /v1/handoff：若主端点 403 而 legacy 404/405，说明是主端点权限拒绝，
			// 不让「legacy 路由不存在」掩盖真正的 403（只回主端点错误，不把 /v1/handoff 当当前可用面）。
			if (!legacy.ok && created.status === 403 && (legacy.status === 404 || legacy.status === 405)) {
				return created.parsed ? errorResultOf(created, createBody) : {
					ok: false,
					reason: "unauthorized",
					message: `POST /v1/sessions returned ${created.status}`,
					retryable: false,
					status: created.status,
				};
			}
			if (legacy.ok && inheritedModel && input.model) {
				return { ...legacy, modelFallback: { requested: input.model, actual: null } };
			}
			return legacy;
		}
		if (!created.ok) {
			if (!created.parsed) {
				return {
					ok: false,
					reason: "hub-bad-response",
					message: `POST /v1/sessions returned ${created.status} with non-JSON body`,
					retryable: created.status >= 500,
					...beforeKickoff,
				};
			}
			return { ...errorResultOf(created, createBody), ...beforeKickoff };
		}
		const sessionObj = createBody.session && typeof createBody.session === "object" ? (createBody.session as Record<string, unknown>) : {};
		id =
			typeof sessionObj.id === "string"
				? sessionObj.id
				: typeof createBody.id === "string"
					? createBody.id
					: typeof createBody.sessionId === "string"
						? createBody.sessionId
						: "";
		if (!id) return { ok: false, reason: "hub-bad-response", message: "no session id in response", retryable: false, ...beforeKickoff };
		if (input.model && !matchesHandoffModel(sessionObj.model, input.model)) {
			if (!inheritedModel) {
				return {
					ok: false, reason: "model-not-applied", retryable: false, ...beforeKickoff,
					message: `Hub session ${id} did not confirm model ${input.model}; the kickoff was not sent and the old session was not stopped.`,
				};
			}
			// 继承模型未生效：不静默冒充成功，继续投递并显式记录/提示回退。
			modelFallback = { requested: input.model, actual: modelStringOf(sessionObj.model) ?? null };
			appliedModel = modelFallback.actual ?? undefined;
		} else {
			appliedModel = input.model ?? modelStringOf(sessionObj.model);
		}
		// 只认服务端显式 dedupe===true；旧端缺字段按 false（不猜命中）。
		createDedupe = createBody.dedupe === true;
	}
	const promptText = composeHubKickoff({ from: input.from, cwd: canonicalCwd, goal: input.goal ?? null, brief: input.brief });
	const promptFailureBase = {
		sessionId: id,
		sessionCreated: true,
		promptFailed: true,
		createDedupe,
		operationKey: idemKey,
		...(existingSessionId ? { reusedSession: true } : {}),
	};
	let prompted: Awaited<ReturnType<typeof hubFetchJson>>;
	try {
		prompted = await hubFetchJson(endpoint, {
			method: "POST",
			apiPath: `${HUB_PATHS.sessions}/${encodeURIComponent(id)}/prompt`,
			body: { text: promptText, clientMessageId: idemKey },
			fetchImpl,
		});
	} catch (error) {
		return { ok: false, reason: "hub-unreachable", message: String(error), retryable: true, ...promptFailureBase };
	}
	if (!prompted.ok) {
		const promptBody: Record<string, unknown> =
			prompted.parsed && prompted.body && typeof prompted.body === "object" ? (prompted.body as Record<string, unknown>) : {};
		if (!prompted.parsed) {
			return {
				ok: false,
				reason: "hub-bad-response",
				message: `POST /v1/sessions/:id/prompt returned ${prompted.status} with non-JSON body`,
				retryable: prompted.status >= 500,
				...promptFailureBase,
			};
		}
		return { ...errorResultOf(prompted, promptBody), ...promptFailureBase };
	}
	const promptBodyOk: Record<string, unknown> =
		prompted.parsed && prompted.body && typeof prompted.body === "object" ? (prompted.body as Record<string, unknown>) : {};
	const promptDedupe = promptBodyOk.dedupe === true;
	let oldStop: HubOldStop = "not-requested";
	let stoppedOld: boolean | undefined;
	let oldStopError: string | undefined;
	if (input.stopOld !== false && input.from) {
		try {
			const aborted = await hubFetchJson(endpoint, {
				method: "POST",
				apiPath: `${HUB_PATHS.sessions}/${encodeURIComponent(input.from)}/abort`,
				body: {},
				fetchImpl,
			});
			if (aborted.ok === true) {
				oldStop = "stopped";
				stoppedOld = true;
			} else {
				oldStop = "abort-failed";
				stoppedOld = false;
				oldStopError = abortErrorOf(aborted);
			}
		} catch (error) {
			oldStop = "abort-error";
			stoppedOld = false;
			oldStopError = String((error as { message?: unknown })?.message ?? error);
		}
	}
	return {
		ok: true,
		// 两阶段都明确命中才算整操作重放（旧端缺字段一律 false）。
		dedupe: createDedupe && promptDedupe,
		createDedupe,
		promptDedupe,
		operationKey: idemKey,
		id,
		// 通用 /v1/sessions 不写 hub 血缘表：不把客户端 from 伪造成 Hub 持久化 parentId。
		parentId: null,
		briefHash: idemKey,
		oldStop,
		...(stoppedOld === undefined ? {} : { stoppedOld }),
		...(oldStopError ? { oldStopError } : {}),
		...(appliedModel ? { model: appliedModel } : {}),
		...(modelFallback ? { modelFallback } : {}),
		...(existingSessionId ? { reusedSession: true } : {}),
	};
}
