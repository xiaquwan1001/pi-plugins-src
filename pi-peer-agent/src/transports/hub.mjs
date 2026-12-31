/**
 * transports/hub.mjs —— v1 主传输面：`pi-hub` 的通用会话 API（`GET/POST /v1/sessions` +
 * `POST /v1/sessions/:id/prompt`）。
 *
 * Hub 0.87.0+：只走通用会话面，探活、创建与 prompt 失败均不改投其他路由。
 *
 * 端点解析（`PI_HUB_URL` > `~/.config/pi-hub/listen.json`（`0.0.0.0` 按回环算）；token
 * `PI_HUB_TOKEN` > `~/.config/pi-hub/token`）与 HTTP 机械搬运（`hubFetchJson` / `hubErrorOf` /
 * `HUB_PATHS`）委托 L1 `pi-hub-client`；超时和错误映射由本包决定。
 *
 * 幂等：**完全交给 hub**（create `clientRequestId` / prompt `clientMessageId`，创建 60 s、同会话消息 10 min）；
 * 本包不建第二张表（PLAN §2.4/§8）。
 *
 * 失败口径（hub owner 给的词表）：连不上 / 401 / 坏 JSON ⇒ `hub_unreachable`（可重试）；
 * 403 ⇒ `session_token_forbidden`（不重试）；通用端点不存在（404/405）⇒ `hub_too_old`；`429 too_many_live` ⇒ `too_many_live`
 * （可重试）；`409 session_locked` ⇒ `session_locked`（**不重试**，「别抢」）；`409 old_busy|prompt_rejected`
 * ⇒ 原码保留（都属「对端暂时不可用」，可重试）；`400 brief_too_short|brief_too_large` ⇒ `invalid_input`、
 * `400 cwd_missing` ⇒ `cwd_missing`。
 * 绝不在 hub 掉线时假装拉起成功（PLAN §1）。
 */
import {
	hubErrorOf,
	hubFetchJson,
	HUB_PATHS,
	resolveHubEndpoint as resolveHubEndpointInClient,
} from "pi-hub-client";
import { canonPath, kickoffOperationKey, matchesKickoffModel, parseKickoffModel } from "pi-plugin-kit";

/**
 * @typedef {{
 *   ok: boolean, status: number,
 *   json: () => Promise<any>,
 * }} FetchResponse
 * @typedef {(url: string, init?: Record<string, unknown>) => Promise<FetchResponse>} FetchLike
 */

/**
 * @typedef {{url:string, token:string, tokenSource:"PI_HUB_TOKEN"|"config-file"|"none"}} HubEndpoint
 */

/** hub 请求超时（tools 路径没有外层 timeout，必须自己兜）。 */
export const HUB_TIMEOUT_MS = 60_000;

/** 本包的 brief 下限（字符）；出发前先校验（PLAN §2.4）。 */
export const HUB_MIN_BRIEF_CHARS = 40;

/**
 * 冻结前缀 `【pi:handoff:kickoff】 # goal`。
 */
export function composeHubKickoff({ from = null, cwd, goal = null, brief }) {
	const tag = `【pi:handoff:kickoff】 # ${goal ?? "（未指定目标）"}`;
	const head = `[交接] 来自会话 ${from ?? "unattached"}（cwd: ${cwd}）`;
	const lines = [tag, head];
	if (goal) lines.push(`目标：${goal}`);
	return `${lines.join("\n")}\n\n${brief}`;
}

/**
 * 稳定操作键（W1 协议决策）：`sha256(version + from + canonicalCwd + goal + brief [+ model])`。
 * 同一操作重试复用同一个 create `clientRequestId` 与 prompt `clientMessageId`；
 * 目标目录、goal 或 brief 任一改变都必须得到新键（不能只用 from+brief）。
 */
function genericOperationKey({ from, cwd, goal, brief, model }) {
	return kickoffOperationKey({ from, cwd, goal, brief, extra: { model } });
}

export const resolveHubEndpoint = (env = process.env) => {
	const endpoint = resolveHubEndpointInClient(env);
	return endpoint ? { url: endpoint.url, token: endpoint.token, tokenSource: endpoint.tokenSource } : undefined;
};

/**
 * hub code → 本包的 SpawnReason 词表（冻结；调用方不按字符串分支）。
 * `old_busy` 不在冻结词表里，但它是 hub 的原始码：原码保留比编一个假词更诚实
 * （平级 spawn 不停止旧会话）。
 */
const HUB_REASON = {
	too_many_live: "too_many_live",
	session_locked: "session_locked",
	prompt_rejected: "prompt_rejected",
	old_busy: "old_busy",
	cwd_missing: "cwd_missing",
	quota: "quota",
	too_many_peer: "too_many_peer",
	depth_exceeded: "depth_exceeded",
	hub_too_old: "hub_too_old",
};

/**
 * @param {string} code
 * @returns {string}
 */
function reasonOf(code) {
	return HUB_REASON[code] ?? "internal";
}

/**
 * 把 fetch 抛出来的底层错误收敛成一句人话（`TypeError: fetch failed` 对排障没有信息量）。
 * @param {unknown} error
 * @param {HubEndpoint} endpoint
 * @returns {string}
 */
function unreachableMessage(error, endpoint) {
	const any = /** @type {any} */ (error);
	const cause = any?.cause?.code || any?.cause?.message || any?.code || "";
	const detail = cause ? `: ${String(cause).slice(0, 160)}` : "";
	if (any?.name === "TimeoutError" || any?.name === "AbortError") {
		return `hub did not answer within ${HUB_TIMEOUT_MS}ms (${endpoint.url})`;
	}
	return `hub unreachable at ${endpoint.url}${detail || ` (${any?.name ?? "error"})`}`;
}

/**
 * 探活（无副作用）：当前 hub 主路径 `GET /v1/sessions?live=1`（0.87.0+ 窄令牌已放行）。
 * @param {HubEndpoint} endpoint
 * @param {FetchLike} [fetchImpl]
 * @returns {Promise<{available:boolean, reason?:string, message?:string, transport?:string}>}
 */
export async function hubProbe(endpoint, fetchImpl = /** @type {FetchLike} */ (fetch)) {
	let res;
	try {
		res = await hubFetchJson(endpoint, {
			method: "GET",
			apiPath: `${HUB_PATHS.sessions}?live=1`,
			timeoutMs: HUB_TIMEOUT_MS,
			fetchImpl,
		});
	} catch (error) {
		return { available: false, reason: "hub_unreachable", message: unreachableMessage(error, endpoint) };
	}
	if (res.ok) return { available: true, transport: "sessions" };
	return {
		available: false,
		reason: res.status === 403 ? "session_token_forbidden" : res.status === 404 || res.status === 405 ? "hub_too_old" : "hub_unreachable",
		message: endpointError("GET /v1/sessions", res),
	};
}

function endpointError(route, res) {
	const { code, message } = hubErrorOf(res.body ?? {}, res.status);
	return `${route} returned ${res.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`;
}

/**
 * @typedef {{
 *   ok: true, sessionId: string, kickoff: "posted", dedupe: boolean, createDedupe?: boolean, promptDedupe?: boolean,
 *   operationKey?: string, pid?: number, url?: string, model?: string
 * } | {ok: false, reason: string, message: string, retryable?: boolean, sessionId?: string,
 *   sessionCreated?: boolean, promptFailed?: boolean, operationKey?: string, createDedupe?: boolean}} HubSpawnResult
 */

/**
 * 一次建会话 + 投 kickoff：**当前 hub 主传输走通用会话 API**（`POST /v1/sessions` →
 * `POST /v1/sessions/:id/prompt`，0.87.0+ 窄令牌已放行）。
 *
 * @param {HubEndpoint} endpoint
 * @param {{cwd:string, brief:string, goal?:string, from?:string, model?:string, existingSessionId?:string,
 *   fetchImpl?:FetchLike}} input
 * @returns {Promise<HubSpawnResult>}
 */
export async function hubSpawn(endpoint, input) {
	const fetchImpl = input.fetchImpl ?? /** @type {FetchLike} */ (fetch);
	const brief = typeof input.brief === "string" ? input.brief : "";
	if (brief.trim().length < HUB_MIN_BRIEF_CHARS) {
		return {
			ok: false,
			reason: "invalid_input",
			message:
				`brief is shorter than the minimum length for a peer kickoff (${brief.trim().length} < ${HUB_MIN_BRIEF_CHARS} chars); ` +
				"write the brief long enough — see PLAN §2.4",
			retryable: false,
		};
	}
	const canonicalCwd = canonPath(typeof input.cwd === "string" ? input.cwd : "");
	const goal = typeof input.goal === "string" && input.goal ? input.goal : undefined;
	const from = typeof input.from === "string" && input.from ? input.from : "";
	const model = input.model;
	if (model !== undefined && !parseKickoffModel(model)) {
		return { ok: false, reason: "invalid_input", message: "model must be an exact provider/model ID", retryable: false };
	}
	const operationKey = genericOperationKey({ from, cwd: canonicalCwd, goal, brief, model });
	const existingSessionId = typeof input.existingSessionId === "string" ? input.existingSessionId.trim() : "";
	let sessionId = existingSessionId;
	let sessionObj = {};
	let createEnv = {};
	let createDedupe = false;

	if (!existingSessionId) {
		// 1) POST /v1/sessions（建会话）——cwd 必须是 canonical 绝对目录。
		let created;
		try {
			created = await hubFetchJson(endpoint, {
				method: "POST",
				apiPath: HUB_PATHS.sessions,
				body: { cwd: canonicalCwd, clientRequestId: operationKey, ...(model ? { model } : {}) },
				timeoutMs: HUB_TIMEOUT_MS,
				fetchImpl,
			});
		} catch (error) {
			return { ok: false, reason: "hub_unreachable", message: unreachableMessage(error, endpoint), retryable: true };
		}
		if (created.status === 403) {
			return { ok: false, reason: "session_token_forbidden", message: endpointError("POST /v1/sessions", created), retryable: false };
		}
		if (created.status === 404 || created.status === 405) {
			return { ok: false, reason: "hub_too_old", message: endpointError("POST /v1/sessions", created) };
		}
		const parsedCreate = Boolean(created.parsed && created.body && typeof created.body === "object" && !Array.isArray(created.body));
		createEnv = parsedCreate ? created.body : {};
		const createErr = hubErrorOf(createEnv, created.status);
		if (!created.ok) {
			if (created.status === 401) {
				return { ok: false, reason: "hub_unreachable", message: createErr.message || "hub rejected the token", retryable: true };
			}
			if (!parsedCreate) {
				return {
					ok: false,
					reason: "hub_unreachable",
					message: `POST /v1/sessions returned ${created.status} with a non-JSON body`,
					retryable: true,
				};
			}
			if (created.status === 400) {
				if (createErr.code === "cwd_missing") return { ok: false, reason: "cwd_missing", message: createErr.message, retryable: false };
				return { ok: false, reason: "invalid_input", message: createErr.message, retryable: false };
			}
			if (created.status === 429) {
				return {
					ok: false,
					reason: createErr.code === "too_many_live" ? "too_many_live" : reasonOf(createErr.code),
					message: createErr.message,
					retryable: true,
				};
			}
			if (created.status === 409) {
				if (createErr.code === "session_locked") return { ok: false, reason: "session_locked", message: createErr.message, retryable: false };
				return { ok: false, reason: reasonOf(createErr.code), message: createErr.message, retryable: true };
			}
			return { ok: false, reason: reasonOf(createErr.code), message: createErr.message, retryable: created.status >= 500 };
		}
		if (!parsedCreate) {
			return { ok: false, reason: "hub_unreachable", message: "POST /v1/sessions returned a non-JSON body", retryable: true };
		}
		// 服务端新增的显式重放反馈：只有 `dedupe === true` 才算命中；旧端缺字段按 false（不猜）。
		createDedupe = createEnv.dedupe === true;
		sessionObj = createEnv.session && typeof createEnv.session === "object" ? createEnv.session : {};
		sessionId =
			typeof sessionObj.id === "string"
				? sessionObj.id
				: typeof createEnv.id === "string"
					? createEnv.id
					: typeof createEnv.sessionId === "string"
						? createEnv.sessionId
						: "";
		if (!sessionId) return { ok: false, reason: "internal", message: "POST /v1/sessions returned no session id" };
	}

	if (model) {
		// A deduped create replays the ORIGINAL snapshot. A prompt-only retry has no snapshot.
		// In either case require fresh evidence from the live session in this workspace.
		let confirmed = !existingSessionId && matchesKickoffModel(sessionObj.model, model);
		if (existingSessionId || (createDedupe && confirmed)) {
			try {
				const live = await hubFetchJson(endpoint, {
					method: "GET", apiPath: `${HUB_PATHS.sessions}?live=1`, timeoutMs: HUB_TIMEOUT_MS, fetchImpl,
				});
				confirmed = live.ok && Array.isArray(live.body?.sessions) && live.body.sessions.some(row =>
					row?.id === sessionId && row.live === true && row.cwd === canonicalCwd && matchesKickoffModel(row.model, model));
			} catch {
				confirmed = false;
			}
		}
		if (!confirmed) {
			return { ok: false, reason: "model_not_applied", retryable: false, sessionId, operationKey,
				sessionCreated: !existingSessionId, createDedupe,
				message: "Hub session " + sessionId + " did not confirm " + model + "; kickoff not sent" };
		}
	}

	// 2) POST /v1/sessions/:id/prompt（投 kickoff）。
	// 已建会话（创建成功但 prompt 失败后的重试）只重投 prompt，复用同一 clientMessageId，绝不再次建会话。
	const promptText = composeHubKickoff({ from: from || null, cwd: canonicalCwd, goal, brief });
	const promptFailureBase = {
		sessionId,
		sessionCreated: true,
		promptFailed: true,
		createDedupe,
		operationKey,
		...(existingSessionId ? { reusedSession: true } : {}),
	};
	let prompted;
	try {
		prompted = await hubFetchJson(endpoint, {
			method: "POST",
			apiPath: `${HUB_PATHS.sessions}/${encodeURIComponent(sessionId)}/prompt`,
			body: { text: promptText, clientMessageId: operationKey },
			timeoutMs: HUB_TIMEOUT_MS,
			fetchImpl,
		});
	} catch (error) {
		return {
			ok: false,
			reason: "hub_unreachable",
			message: unreachableMessage(error, endpoint),
			retryable: true,
			...promptFailureBase,
		};
	}
	if (!prompted.ok) {
		const parsedPrompt = Boolean(prompted.parsed && prompted.body && typeof prompted.body === "object" && !Array.isArray(prompted.body));
		const promptEnv = parsedPrompt ? prompted.body : {};
		const { code, message } = hubErrorOf(promptEnv, prompted.status);
		if (prompted.status === 403) {
			return { ok: false, reason: "session_token_forbidden", message: endpointError("POST /v1/sessions/:id/prompt", prompted), retryable: false, ...promptFailureBase };
		}
		if (prompted.status === 401) {
			return {
				ok: false,
				reason: "hub_unreachable",
				message: message || "hub rejected the token",
				retryable: true,
				...promptFailureBase,
			};
		}
		if (!parsedPrompt) {
			if (prompted.status === 404 || prompted.status === 405) {
				return { ok: false, reason: "hub_too_old", message: `POST /v1/sessions/:id/prompt returned ${prompted.status}`, ...promptFailureBase };
			}
			return {
				ok: false,
				reason: "hub_unreachable",
				message: `POST /v1/sessions/:id/prompt returned ${prompted.status} with a non-JSON body`,
				retryable: true,
				...promptFailureBase,
			};
		}
		if (prompted.status === 400) {
			if (code === "cwd_missing") return { ok: false, reason: "cwd_missing", message, retryable: false, ...promptFailureBase };
			return { ok: false, reason: "invalid_input", message, retryable: false, ...promptFailureBase };
		}
		if (prompted.status === 404 || prompted.status === 405) {
			return { ok: false, reason: "hub_too_old", message: message || `POST /v1/sessions/:id/prompt returned ${prompted.status}`, ...promptFailureBase };
		}
		if (prompted.status === 429) {
			return { ok: false, reason: code === "too_many_live" ? "too_many_live" : reasonOf(code), message, retryable: true, ...promptFailureBase };
		}
		if (prompted.status === 409) {
			if (code === "session_locked") return { ok: false, reason: "session_locked", message, retryable: false, ...promptFailureBase };
			return { ok: false, reason: reasonOf(code), message, retryable: true, ...promptFailureBase };
		}
		return { ok: false, reason: reasonOf(code), message, retryable: prompted.status >= 500, ...promptFailureBase };
	}
	const parsedPromptOk = Boolean(prompted.parsed && prompted.body && typeof prompted.body === "object" && !Array.isArray(prompted.body));
	const promptEnvOk = parsedPromptOk ? prompted.body : {};
	// 服务端 200 本身不等于「创建/投递重放」；只认显式 dedupe===true。
	const promptDedupe = promptEnvOk.dedupe === true;
	const pidRaw = sessionObj.pid ?? createEnv.pid;
	return {
		ok: true,
		sessionId,
		kickoff: "posted",
		...(model ? { model } : {}),
		// 整个操作只有两阶段都明确命中才算重放（旧端缺字段一律 false）。
		dedupe: createDedupe && promptDedupe,
		createDedupe,
		promptDedupe,
		operationKey,
		...(existingSessionId ? { reusedSession: true } : {}),
		...(Number.isInteger(pidRaw) ? { pid: pidRaw } : {}),
		...(typeof sessionObj.url === "string" ? { url: sessionObj.url } : {}),
		transport: "sessions",
	};
}
