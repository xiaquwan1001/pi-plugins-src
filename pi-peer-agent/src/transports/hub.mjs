/**
 * transports/hub.mjs —— v1 唯一的传输面：`pi-hub` 的 `POST /v1/handoff`（PLAN §4）。
 *
 * hub owner 已定稿（PLAN §2.4/§4/§8）：**不新开 `/v1/spawn`**；`POST /v1/handoff` 本身就是
 * 「建平级会话 + 投 kickoff + 10 min 幂等 + 可选停旧会话」，且已在 hub 的窄令牌路由表里。
 * 所以这里只有一次调用，没有两步回退、没有回滚 `DELETE`。
 *
 * 端点解析（`PI_HUB_URL` > `~/.config/pi-hub/listen.json`（`0.0.0.0` 按回环算）；token
 * `PI_HUB_TOKEN` > `~/.config/pi-hub/token`）与 HTTP 机械搬运（`hubFetchJson` / `hubErrorOf` /
 * `HUB_PATHS`）委托 L1 `pi-hub-client`；本包保留自己的失败语义（`HUB_TIMEOUT_MS` / 掉 `from`
 * 重试 / 401·404·405 词表与 handoff 不同，不在库层合并）。
 *
 * 幂等：**完全交给 hub**（`(from, sha256(brief))` 10 min，进程内表）。`200` 表示命中 hub 幂等，
 * 回同一个 `id`；本包不建第二张表（PLAN §2.4/§8）。
 *
 * 失败口径（hub owner 给的词表）：连不上 / 401 / 坏 JSON ⇒ `hub_unreachable`（可重试）；
 * `/v1/handoff` 不存在（404/405）⇒ `hub_too_old`；`429 too_many_live` ⇒ `too_many_live`（可重试）；
 * `409 session_locked` ⇒ `session_locked`（**不重试**，「别抢」）；`409 old_busy|prompt_rejected` ⇒ 原码保留
 * （都属「对端暂时不可用」，可重试）；`400 brief_too_short|brief_too_large` ⇒ `invalid_input`、
 * `400 cwd_missing` ⇒ `cwd_missing`；`404 from_not_found` ⇒ 不带 `from` 重试一次。
 * `409 old_busy` 且带了 `from` ⇒ 不带 `from` 再试一次（`old_busy` 说的那个「旧会话」就是调用方自己：
 * 工具是在本会话的这一轮里调的，hub 认为它在忙。平级 spawn 不换手，所以这里丢掉 `from`，
 * 代价是 `handoffs.json` 少一条 `parentId` 血缘 —— 用 `lineage:"dropped:old_busy"` 显式报出来）。
 * 绝不在 hub 掉线时假装拉起成功（PLAN §1）。
 */
import { createHash } from "node:crypto";

import {
	hubErrorOf,
	hubFetchJson,
	HUB_PATHS,
	resolveHubEndpoint as resolveHubEndpointInClient,
} from "pi-hub-client";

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

/** hub handoff 的 brief 下限（字符）：短于它 hub 直接 400，所以本包在出发前先拒（PLAN §2.4）。 */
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

/** 幂等键（create clientRequestId / prompt clientMessageId）：同 (from, brief) 在短窗内重放同一个会话/消息。 */
function genericIdempotencyKey(from, brief) {
	return createHash("sha256").update(`${from ?? ""}\n${brief}`, "utf8").digest("hex");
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
 * 探活（无副作用）：优先通用 `GET /v1/sessions?live=1`（新传输路径）；旧 hub / 窄令牌 403/404/405
 * 回退 `GET /v1/handoff`（兼容老 hub）。两者都不可用才报错（hub_unreachable / hub_too_old）。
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
	// 403（窄会话令牌当前不放行 GET /v1/sessions）/404/405 ⇒ 回退旧 handoff 探活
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
		return { available: false, reason: "hub_too_old", message: `GET /v1/handoff returned ${legacy.status}` };
	}
	return { available: false, reason: "hub_unreachable", message: `GET /v1/handoff returned ${legacy.status}` };
}

/**
 * @typedef {{
 *   ok: true, sessionId: string, kickoff: "posted", dedupe: boolean, pid?: number, url?: string
 * } | {ok: false, reason: string, message: string, retryable?: boolean}} HubSpawnResult
 */

/**
 * 一次 `POST /v1/handoff`（建会话 + 投 kickoff；幂等归 hub）。
 *
 * 请求体是 hub 冻结面：`{cwd, brief, goal?, kind, stopOld:false, from?}`。
 * `brief` 是**要投给新会话的 kickoff 正文**（默认是文件指针；远端 hub 退化时是全文）。
 * 头 `【pi:handoff:kickoff】 # <goal>` 仍由 hub 自己拼。
 * `from` 只在调用方显式给时带（hub 用它当幂等键的一部分；桌面 TUI 会话没在 hub 注册，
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
					message: "POST /v1/handoff returned a non-JSON body",
					retryable: true,
				};
			}
			const sessionId =
				typeof envelope.id === "string" ? envelope.id : typeof envelope.sessionId === "string" ? envelope.sessionId : "";
			if (!sessionId) return { ok: false, reason: "internal", message: "POST /v1/handoff returned no session id" };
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
				return { ok: false, reason: "hub_too_old", message: `POST /v1/handoff returned ${res.status}` };
			}
			return {
				ok: false,
				reason: "hub_unreachable",
				message: `POST /v1/handoff returned ${res.status} with a non-JSON body`,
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
			return { ok: false, reason: "hub_too_old", message: message || `POST /v1/handoff returned ${res.status}` };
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
	return { ok: false, reason: "internal", message: "POST /v1/handoff retry exhausted" };
}


/**
 * 一次建会话 + 投 kickoff：**主传输走通用 API**（`POST /v1/sessions` → `POST /v1/sessions/:id/prompt`），
 * 通用端点不可用（403/404/405，旧 hub 或窄令牌）才回退旧 `POST /v1/handoff`（保留既有行为与错误词表）。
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
	const cwd = typeof input.cwd === "string" ? input.cwd : "";
	const goal = typeof input.goal === "string" && input.goal ? input.goal : undefined;
	const from = typeof input.from === "string" && input.from ? input.from : "";
	const idemKey = genericIdempotencyKey(from, brief);
	// 1) POST /v1/sessions（建会话）
	let created;
	try {
		created = await hubFetchJson(endpoint, {
			method: "POST",
			apiPath: HUB_PATHS.sessions,
			body: { cwd, clientRequestId: idemKey },
			timeoutMs: HUB_TIMEOUT_MS,
			fetchImpl,
		});
	} catch (error) {
		return { ok: false, reason: "hub_unreachable", message: unreachableMessage(error, endpoint), retryable: true };
	}
	// 通用端点不可用 ⇒ 回退旧 /v1/handoff（旧 hub / 窄令牌 403）
	if (created.status === 403 || created.status === 404 || created.status === 405) {
		const legacy = await hubSpawnLegacy(endpoint, input);
		return legacy.ok ? { ...legacy, transport: "handoff-legacy" } : legacy;
	}
	const parsedCreate = Boolean(created.parsed && created.body && typeof created.body === "object" && !Array.isArray(created.body));
	const createEnv = parsedCreate ? created.body : {};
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
	const sessionObj = createEnv.session && typeof createEnv.session === "object" ? createEnv.session : {};
	const sessionId =
		typeof sessionObj.id === "string"
			? sessionObj.id
			: typeof createEnv.id === "string"
				? createEnv.id
				: typeof createEnv.sessionId === "string"
					? createEnv.sessionId
					: "";
	if (!sessionId) return { ok: false, reason: "internal", message: "POST /v1/sessions returned no session id" };

	// 2) POST /v1/sessions/:id/prompt（投 kickoff；与旧 hub 同形文本）
	const promptText = composeHubKickoff({ from: from || null, cwd, goal, brief });
	let prompted;
	try {
		prompted = await hubFetchJson(endpoint, {
			method: "POST",
			apiPath: `${HUB_PATHS.sessions}/${encodeURIComponent(sessionId)}/prompt`,
			body: { text: promptText, clientMessageId: idemKey },
			timeoutMs: HUB_TIMEOUT_MS,
			fetchImpl,
		});
	} catch (error) {
		return { ok: false, reason: "hub_unreachable", message: unreachableMessage(error, endpoint), retryable: true };
	}
	if (!prompted.ok) {
		const parsedPrompt = Boolean(prompted.parsed && prompted.body && typeof prompted.body === "object" && !Array.isArray(prompted.body));
		const promptEnv = parsedPrompt ? prompted.body : {};
		const { code, message } = hubErrorOf(promptEnv, prompted.status);
		if (prompted.status === 401) {
			return { ok: false, reason: "hub_unreachable", message: message || "hub rejected the token", retryable: true };
		}
		if (!parsedPrompt) {
			if (prompted.status === 404 || prompted.status === 405) {
				return { ok: false, reason: "hub_too_old", message: `POST /v1/sessions/:id/prompt returned ${prompted.status}` };
			}
			return {
				ok: false,
				reason: "hub_unreachable",
				message: `POST /v1/sessions/:id/prompt returned ${prompted.status} with a non-JSON body`,
				retryable: true,
			};
		}
		if (prompted.status === 400) {
			if (code === "cwd_missing") return { ok: false, reason: "cwd_missing", message, retryable: false };
			return { ok: false, reason: "invalid_input", message, retryable: false };
		}
		if (prompted.status === 404 || prompted.status === 405) {
			return { ok: false, reason: "hub_too_old", message: message || `POST /v1/sessions/:id/prompt returned ${prompted.status}` };
		}
		if (prompted.status === 429) {
			return { ok: false, reason: code === "too_many_live" ? "too_many_live" : reasonOf(code), message, retryable: true };
		}
		if (prompted.status === 409) {
			if (code === "session_locked") return { ok: false, reason: "session_locked", message, retryable: false };
			return { ok: false, reason: reasonOf(code), message, retryable: true };
		}
		return { ok: false, reason: reasonOf(code), message, retryable: prompted.status >= 500 };
	}
	const pidRaw = sessionObj.pid ?? createEnv.pid;
	return {
		ok: true,
		sessionId,
		kickoff: "posted",
		dedupe: createEnv.dedupe === true,
		...(Number.isInteger(pidRaw) ? { pid: pidRaw } : {}),
		...(typeof sessionObj.url === "string" ? { url: sessionObj.url } : {}),
		transport: "sessions",
	};
}
