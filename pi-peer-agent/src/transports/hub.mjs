/**
 * transports/hub.mjs —— v1 主传输面：`pi-hub` 的通用会话 API（`GET/POST /v1/sessions` +
 * `POST /v1/sessions/:id/prompt`）。
 *
 * hub owner 已定稿（PLAN §2.4/§4/§8）：**不新开 `/v1/spawn`**；当前 hub（0.87.0+）已删除
 * `/v1/handoff` 路由，窄令牌可调用通用会话面（`GET /v1/sessions` 探活、`POST /v1/sessions` 创建、
 * prompt/abort/lease）。所以主路径是「探活通用列表 → 建会话 → 投 kickoff prompt」，幂等键由本包
 * 生成（create `clientRequestId` / prompt `clientMessageId`）交给 hub 短窗幂等表。
 *
 * 旧 hub 兼容（**仅旧 hub**）：只有旧 hub 没有通用 `/v1/sessions` 路由（404/405）或旧版窄令牌
 * 还只放行古早 handoff 路由（403）时，才回退旧 `GET/POST /v1/handoff`（`hub-handoff-r1` 冻结形状，
 * 保留既有失败词表与掉 `from` 重试）。当前 hub 主路径不依赖已删除的 `/v1/handoff`。
 *
 * 端点解析（`PI_HUB_URL` > `~/.config/pi-hub/listen.json`（`0.0.0.0` 按回环算）；token
 * `PI_HUB_TOKEN` > `~/.config/pi-hub/token`）与 HTTP 机械搬运（`hubFetchJson` / `hubErrorOf` /
 * `HUB_PATHS`）委托 L1 `pi-hub-client`；本包保留自己的失败语义（`HUB_TIMEOUT_MS` / 掉 `from`
 * 重试 / 401·404·405 词表与 handoff 不同，不在库层合并）。
 *
 * 幂等：**完全交给 hub**（create `clientRequestId` / prompt `clientMessageId`，10 min 进程内表）；
 * 本包不建第二张表（PLAN §2.4/§8）。
 *
 * 失败口径（hub owner 给的词表）：连不上 / 401 / 坏 JSON ⇒ `hub_unreachable`（可重试）；
 * 通用端点与旧 fallback 都不存在（404/405）⇒ `hub_too_old`；`429 too_many_live` ⇒ `too_many_live`
 * （可重试）；`409 session_locked` ⇒ `session_locked`（**不重试**，「别抢」）；`409 old_busy|prompt_rejected`
 * ⇒ 原码保留（都属「对端暂时不可用」，可重试）；`400 brief_too_short|brief_too_large` ⇒ `invalid_input`、
 * `400 cwd_missing` ⇒ `cwd_missing`；旧 hub fallback 的 `404 from_not_found` ⇒ 不带 `from` 重试一次。
 * 绝不在 hub 掉线时假装拉起成功（PLAN §1）。
 */
import {
	hubErrorOf,
	hubFetchJson,
	HUB_PATHS,
	resolveHubEndpoint as resolveHubEndpointInClient,
} from "pi-hub-client";
import { canonPath, kickoffOperationKey } from "pi-plugin-kit";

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

/** hub 契约的 brief 下限（字符；与当前 hub 校验/旧 handoff 同值）：短于它直接 400，所以本包在出发前先拒（PLAN §2.4）。 */
export const HUB_MIN_BRIEF_CHARS = 40;

/**
 * `source` → hub 的 `kind`（PLAN §4）：无值守交接来源走 `auto`，其余都是 `tool`。
 * @param {string} source
 * @returns {"auto"|"tool"}
 */
export function kindForSource(source) {
	return source === "auto" || source === "handoff" ? "auto" : "tool";
}

/**
 * 端点解析：委托 L1 `pi-hub-client`。本文件保留导出名与既有返回形状 `{url, token, tokenSource}`
 * （不把库里的 `port` 字段泄漏给调用方/契约对拍）。
 * @param {Record<string, string | undefined>} [env]
 * @returns {HubEndpoint|undefined}
 */
/**
 * 通用 API 路径（与 hub `/v1/sessions` + `/v1/sessions/:id/prompt` 对齐）：旧 hub `/v1/handoff` 只作回退。
 * 与 hub handoff `kickoffText` 同形（冻结前缀 `【pi:handoff:kickoff】 # goal`），保证新/旧传输结果一致。
 */
export function composeHubKickoff({ from = null, cwd, goal = null, brief }) {
	const tag = `【pi:handoff:kickoff】 # ${goal ?? "（未指定目标）"}`;
	const head = `[交接] 来自会话 ${from ?? "unattached"}（cwd: ${cwd}）`;
	const lines = [tag, head];
	if (goal) lines.push(`目标：${goal}`);
	return `${lines.join("\n")}\n\n${brief}`;
}

/**
 * 稳定操作键（W1 协议决策）：`sha256(version + from + canonicalCwd + goal + brief)`。
 * 同一操作重试复用同一个 create `clientRequestId` 与 prompt `clientMessageId`；
 * 目标目录、goal 或 brief 任一改变都必须得到新键（不能只用 from+brief）。
 */
function genericOperationKey({ from, cwd, goal, brief }) {
	return kickoffOperationKey({ from: from ?? "", cwd: cwd ?? "", goal: goal ?? "", brief: brief ?? "" });
}

export const resolveHubEndpoint = (env = process.env) => {
	const endpoint = resolveHubEndpointInClient(env);
	return endpoint ? { url: endpoint.url, token: endpoint.token, tokenSource: endpoint.tokenSource } : undefined;
};

/**
 * hub code → 本包的 SpawnReason 词表（冻结；调用方不按字符串分支）。
 * `old_busy` 不在冻结词表里，但它是 hub 的原始码：原码保留比编一个假词更诚实
 * （`stopOld` 恒 false，实际不会出现）。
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
 * **仅旧 hub 兼容**：旧 hub 没有通用路由（404/405）或旧版窄令牌只放行古早 handoff 路由（403）时，
 * 才回退旧 `GET /v1/handoff`。两者都不可用才报错，且错误提示以主端点状态为准（不把已删除的
 * `/v1/handoff` 说成当前可用面）。
 * @param {HubEndpoint} endpoint
 * @param {FetchLike} [fetchImpl]
 * @returns {Promise<{available:boolean, reason?:string, message?:string, transport?:string, legacy?:boolean}>}
 */
export async function hubProbe(endpoint, fetchImpl = /** @type {FetchLike} */ (fetch)) {
	// 1) 通用 `/v1/sessions`（主传输）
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
	if (res.status === 401) {
		return { available: false, reason: "hub_unreachable", message: `GET /v1/sessions returned 401` };
	}
	// 仅旧 hub 兼容：旧 hub 无通用路由（404/405）或旧版窄令牌只放行古早 handoff 路由（403）
	if (res.status !== 403 && res.status !== 404 && res.status !== 405) {
		return { available: false, reason: "hub_unreachable", message: `GET /v1/sessions returned ${res.status}` };
	}
	let legacy;
	try {
		legacy = await hubFetchJson(endpoint, {
			method: "GET",
			apiPath: HUB_PATHS.handoff,
			timeoutMs: HUB_TIMEOUT_MS,
			fetchImpl,
		});
	} catch (error) {
		return { available: false, reason: "hub_unreachable", message: unreachableMessage(error, endpoint) };
	}
	if (legacy.ok) return { available: true, transport: "handoff", legacy: true };
	if (legacy.status === 404 || legacy.status === 405) {
		// 当前 hub 已删除 /v1/handoff：主端点 403 是权限拒绝，不能被 legacy 缺失掩盖成 hub_too_old。
		if (res.status === 403) {
			return {
				available: false,
				reason: "hub_unreachable",
				message: `GET /v1/sessions returned 403 (legacy fallback /v1/handoff is gone: ${legacy.status})`,
			};
		}
		return {
			available: false,
			reason: "hub_too_old",
			message: `GET /v1/sessions returned ${res.status} (legacy fallback /v1/handoff returned ${legacy.status})`,
		};
	}
	return {
		available: false,
		reason: "hub_unreachable",
		message: `GET /v1/sessions returned ${res.status}; legacy fallback /v1/handoff returned ${legacy.status}`,
	};
}

/**
 * @typedef {{
 *   ok: true, sessionId: string, kickoff: "posted", dedupe: boolean, createDedupe?: boolean, promptDedupe?: boolean,
 *   operationKey?: string, pid?: number, url?: string
 * } | {ok: false, reason: string, message: string, retryable?: boolean, sessionId?: string,
 *   sessionCreated?: boolean, promptFailed?: boolean, operationKey?: string, createDedupe?: boolean}} HubSpawnResult
 */

/**
 * 旧 hub 回退（仅旧 hub）：一次 `POST /v1/handoff`（建会话 + 投 kickoff；幂等归 hub）。
 * 当前 hub 已删除该路由，主路径不调用它。
 *
 * 请求体是 hub 旧冻结面：`{cwd, brief, goal?, kind, stopOld:false, from?}`。
 * `brief` 是**要投给新会话的 kickoff 正文**（默认是文件指针；远端 hub 退化时是全文）。
 * 头 `【pi:handoff:kickoff】 # <goal>` 由旧 hub 自己拼。
 * `from` 只在调用方显式给时带（旧 hub 用它当幂等键的一部分；桌面 TUI 会话没在 hub 注册，
 * 给了只会 `404 from_not_found`）。
 *
 * **不做**：不 abort 别的会话（`stopOld` 恒 false）、不改 hub 设置、不读 boot-state、不广播。
 *
 * @param {HubEndpoint} endpoint
 * @param {{cwd:string, brief:string, goal?:string, source?:string, kind?:string, from?:string,
 *   fetchImpl?:FetchLike}} input
 * @returns {Promise<HubSpawnResult>}
 */
async function hubSpawnLegacy(endpoint, input) {
	const fetchImpl = input.fetchImpl ?? /** @type {FetchLike} */ (fetch);
	const brief = typeof input.brief === "string" ? input.brief : "";
	// hub 契约下限：短于 40 字符直接 400。先在最靠近契约的一层拒，错误文案指回契约本身。
	if (brief.trim().length < HUB_MIN_BRIEF_CHARS) {
		return {
			ok: false,
			reason: "invalid_input",
			message:
				`brief is shorter than the hub handoff contract minimum (${brief.trim().length} < ${HUB_MIN_BRIEF_CHARS} chars); ` +
				"write the brief long enough — see PLAN §2.4",
			retryable: false,
		};
	}
	const kind = typeof input.kind === "string" && input.kind ? input.kind : kindForSource(String(input.source ?? ""));

	let from = typeof input.from === "string" ? input.from : "";
	/** 去掉 `from` 重试过一次时记下原因，成功结果里显式带出来（不静默丢血缘）。 */
	let droppedFrom = "";
	// 两条「去掉 `from` 再试一次」：`from_not_found`（hub 用 `unattached` 当键）与
	// `old_busy`（hub 的 `from` 同时是「旧会话」，而调用方自己正在这一轮里）。
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const payload = {
			cwd: input.cwd,
			brief,
			...(input.goal ? { goal: input.goal } : {}),
			kind,
			stopOld: false,
			// Q2：平级 spawn 不写 handedOffTo / 不强制父会话 inactive。
			relation: "spawn",
			...(from ? { from } : {}),
		};
		let res;
		try {
			res = await hubFetchJson(endpoint, {
				method: "POST",
				apiPath: HUB_PATHS.handoff,
				body: payload,
				timeoutMs: HUB_TIMEOUT_MS,
				fetchImpl,
			});
		} catch (error) {
			return { ok: false, reason: "hub_unreachable", message: unreachableMessage(error, endpoint), retryable: true };
		}
		const parsed = Boolean(res.parsed && res.body && typeof res.body === "object" && !Array.isArray(res.body));
		const envelope = parsed ? res.body : {};
		const { code, message } = hubErrorOf(envelope, res.status);

		if (res.ok) {
			if (!parsed) {
				return {
					ok: false,
					reason: "hub_unreachable",
					message: "legacy POST /v1/handoff returned a non-JSON body",
					retryable: true,
				};
			}
			const sessionId =
				typeof envelope.id === "string" ? envelope.id : typeof envelope.sessionId === "string" ? envelope.sessionId : "";
			if (!sessionId) return { ok: false, reason: "internal", message: "legacy POST /v1/handoff returned no session id" };
			return {
				ok: true,
				sessionId,
				kickoff: "posted",
				...(droppedFrom ? { lineage: `dropped:${droppedFrom}` } : {}),
				// 201 = 新建；200 = hub 幂等命中（回同一个 id）。
				dedupe: res.status === 200 || envelope.dedupe === true,
				...(Number.isInteger(envelope.pid) ? { pid: envelope.pid } : {}),
				...(typeof envelope.url === "string" ? { url: envelope.url } : {}),
			};
		}

		if (res.status === 401) {
			return { ok: false, reason: "hub_unreachable", message: message || "hub rejected the token", retryable: true };
		}
		if (!parsed) {
			if (res.status === 404 || res.status === 405) {
				return { ok: false, reason: "hub_too_old", message: `legacy POST /v1/handoff returned ${res.status}` };
			}
			return {
				ok: false,
				reason: "hub_unreachable",
				message: `legacy POST /v1/handoff returned ${res.status} with a non-JSON body`,
				retryable: true,
			};
		}
		if (res.status === 404 && code === "from_not_found" && from) {
			from = "";
			droppedFrom = "from_not_found";
			continue;
		}
		if (res.status === 409 && code === "old_busy" && from) {
			// 「旧会话忙」= 调用方自己正在这一轮里：平级 spawn 不换手，去掉 `from` 重新投一次。
			from = "";
			droppedFrom = "old_busy";
			continue;
		}
		if (res.status === 404 || res.status === 405) {
			return { ok: false, reason: "hub_too_old", message: message || `legacy POST /v1/handoff returned ${res.status}` };
		}
		if (res.status === 400) {
			// hub 的 brief/cwd 参数校验：映射到本包的入参词表，不把 400 当成「环境不可用」。
			if (code === "cwd_missing") return { ok: false, reason: "cwd_missing", message, retryable: false };
			if (code === "brief_too_short" || code === "brief_too_large") {
				return { ok: false, reason: "invalid_input", message, retryable: false };
			}
			return { ok: false, reason: "invalid_input", message, retryable: false };
		}
		if (res.status === 429) {
			// hub 满额（MAX_LIVE，缺省 3）：等一会儿可能就空出一个位子。
			return { ok: false, reason: code === "too_many_live" ? "too_many_live" : reasonOf(code), message, retryable: true };
		}
		if (res.status === 409) {
			// `session_locked` = 「别抢」（不重试）；`old_busy`/`prompt_rejected` = 对端暂时忙（可重试）。
			if (code === "session_locked") return { ok: false, reason: "session_locked", message, retryable: false };
			return { ok: false, reason: reasonOf(code), message, retryable: true };
		}
		return { ok: false, reason: reasonOf(code), message, retryable: res.status >= 500 };
	}
	// 只有「去掉 `from` 重试」那两条会走到这里：再试一次仍然一样时兜底当内部错误。
	return { ok: false, reason: "internal", message: "legacy POST /v1/handoff retry exhausted" };
}


/**
 * 一次建会话 + 投 kickoff：**当前 hub 主传输走通用会话 API**（`POST /v1/sessions` →
 * `POST /v1/sessions/:id/prompt`，0.87.0+ 窄令牌已放行）。**仅旧 hub**（通用端点 404/405，或旧版
 * 窄令牌只放行古早 handoff 路由而 403）才回退旧 `POST /v1/handoff`（保留既有行为与错误词表）。
 * 当前 hub 主路径不依赖已删除的 `/v1/handoff`。
 *
 * @param {HubEndpoint} endpoint
 * @param {{cwd:string, brief:string, goal?:string, source?:string, kind?:string, from?:string,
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
				`brief is shorter than the hub handoff contract minimum (${brief.trim().length} < ${HUB_MIN_BRIEF_CHARS} chars); ` +
				"write the brief long enough — see PLAN §2.4",
			retryable: false,
		};
	}
	const canonicalCwd = canonPath(typeof input.cwd === "string" ? input.cwd : "");
	const goal = typeof input.goal === "string" && input.goal ? input.goal : undefined;
	const from = typeof input.from === "string" && input.from ? input.from : "";
	const operationKey = genericOperationKey({ from, cwd: canonicalCwd, goal, brief });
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
				body: { cwd: canonicalCwd, clientRequestId: operationKey },
				timeoutMs: HUB_TIMEOUT_MS,
				fetchImpl,
			});
		} catch (error) {
			return { ok: false, reason: "hub_unreachable", message: unreachableMessage(error, endpoint), retryable: true };
		}
		// 仅旧 hub 兼容 ⇒ 回退 legacy /v1/handoff
		if (created.status === 403 || created.status === 404 || created.status === 405) {
			const legacy = await hubSpawnLegacy(endpoint, input);
			if (legacy.ok) return { ...legacy, transport: "handoff-legacy" };
			// 当前 hub 已删除 /v1/handoff：主端点 403 是权限拒绝，不让「legacy 路由不存在」把它说成 hub_too_old。
			if (created.status === 403 && legacy.reason === "hub_too_old") {
				return {
					ok: false,
					reason: "hub_unreachable",
					message: `POST /v1/sessions returned 403 (legacy fallback /v1/handoff is gone: ${legacy.message})`,
					retryable: true,
				};
			}
			return legacy;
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

	// 2) POST /v1/sessions/:id/prompt（投 kickoff；与旧 hub 同形文本）。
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
