/**
 * transports/hub.mjs —— v1 唯一的传输面：`pi-hub` 的 `POST /v1/handoff`（PLAN §4）。
 *
 * hub owner 已定稿（PLAN §2.4/§4/§8）：**不新开 `/v1/spawn`**；`POST /v1/handoff` 本身就是
 * 「建平级会话 + 投 kickoff + 10 min 幂等 + 可选停旧会话」，且已在 hub 的窄令牌路由表里。
 * 所以这里只有一次调用，没有两步回退、没有回滚 `DELETE`。
 *
 * 端点口径与 `pi-agent-handoff/src/providers/hub.ts` **同式但独立实现**（PLAN §10：两包独立发布，
 * 不做合并）：`PI_HUB_URL` > `~/.config/pi-hub/listen.json`（`0.0.0.0` 按回环算）；
 * token `PI_HUB_TOKEN` > `~/.config/pi-hub/token`。hub 契约要变时改动面就是本文件。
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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJson } from "pi-plugin-kit";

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
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
function configDir(env = process.env) {
	const explicit = env.PI_HUB_CONFIG_DIR?.trim();
	if (explicit) return explicit;
	const home = typeof env.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : os.homedir();
	return path.join(home, ".config", "pi-hub");
}

/**
 * @param {string | undefined} host
 * @returns {string}
 */
function normalizeHost(host) {
	const text = String(host ?? "").trim();
	// `0.0.0.0` / `::` 是监听地址，不是可连地址；本机会话一律走回环。
	if (!text || text === "0.0.0.0" || text === "::") return "127.0.0.1";
	if (text.includes(":") && !text.startsWith("[")) return `[${text}]`;
	return text;
}

/**
 * 端点解析：`PI_HUB_URL` > `listen.json`（默认端口 6768）> 回环默认。没有 token 也返回
 * （`tokenSource:"none"`），让调用方按 401 明确失败，而不是猜「没装 hub」。
 * @param {Record<string, string | undefined>} [env]
 * @returns {HubEndpoint|undefined}
 */
export function resolveHubEndpoint(env = process.env) {
	const dir = configDir(env);
	const explicit = env.PI_HUB_URL?.trim();
	let url = explicit ? explicit.replace(/\/+$/, "") : "";
	if (!url) {
		const listen = readJson(path.join(dir, "listen.json"));
		const port = Number(listen?.port ?? 6768);
		if (!Number.isFinite(port) || port <= 0) return undefined;
		const host = normalizeHost(typeof listen?.host === "string" ? listen.host : undefined);
		url = `http://${host}:${port}`;
	}
	const narrow = env.PI_HUB_TOKEN?.trim();
	if (narrow) return { url, token: narrow, tokenSource: "PI_HUB_TOKEN" };
	let token = "";
	try {
		token = fs.readFileSync(path.join(dir, "token"), "utf8").trim();
	} catch {
		token = "";
	}
	return { url, token, tokenSource: token ? "config-file" : "none" };
}

/**
 * @param {HubEndpoint} endpoint
 * @returns {Record<string,string>}
 */
function authHeaders(endpoint) {
	return endpoint.token ? { authorization: `Bearer ${endpoint.token}` } : {};
}

/**
 * 读 JSON 体：解析失败时如实报 `parsed:false`（调用方据此判 `hub_unreachable`；
 * 旧实现把坏 JSON 吞成 `{}`，会让「网关返回登录页」看起来像成功）。
 * @param {FetchResponse} res
 * @returns {Promise<{parsed:boolean, body:Record<string, any>}>}
 */
async function readBody(res) {
	try {
		const body = await res.json();
		if (!body || typeof body !== "object" || Array.isArray(body)) return { parsed: false, body: {} };
		return { parsed: true, body };
	} catch {
		return { parsed: false, body: {} };
	}
}

/**
 * hub 的错误体是嵌套信封 `{error:{message,code}}`（`pi-hub/src/server.mjs` 统一出口）；
 * 早期契约/测试夹具用过扁平 `{code,message}`，两种都认。
 * @param {Record<string, any>} body
 * @param {number} status
 * @returns {{code:string, message:string}}
 */
function errorOf(body, status) {
	const envelope = body.error && typeof body.error === "object" ? body.error : body;
	const code = typeof envelope.code === "string" ? envelope.code : "";
	const message = typeof envelope.message === "string" ? envelope.message : `hub returned ${status}`;
	return { code, message };
}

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
 * 探活（无副作用）：`GET /v1/handoff` 200 ⇒ hub 可达。端点不存在 ⇒ `hub_too_old`。
 * @param {HubEndpoint} endpoint
 * @param {FetchLike} [fetchImpl]
 * @returns {Promise<{available:boolean, reason?:string, message?:string}>}
 */
export async function hubProbe(endpoint, fetchImpl = /** @type {FetchLike} */ (fetch)) {
	let res;
	try {
		res = await fetchImpl(`${endpoint.url}/v1/handoff`, { method: "GET", headers: authHeaders(endpoint), signal: AbortSignal.timeout(HUB_TIMEOUT_MS) });
	} catch (error) {
		return { available: false, reason: "hub_unreachable", message: unreachableMessage(error, endpoint) };
	}
	if (res.ok) return { available: true };
	if (res.status === 404 || res.status === 405) {
		return { available: false, reason: "hub_too_old", message: `GET /v1/handoff returned ${res.status}` };
	}
	return { available: false, reason: "hub_unreachable", message: `GET /v1/handoff returned ${res.status}` };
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
 * `brief` 就是调用方给的 **原文**（PLAN §2.4：头 `【pi:handoff:kickoff】 # <goal>` 由 hub 自己拼）。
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
export async function hubSpawn(endpoint, input) {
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
	const headers = { ...authHeaders(endpoint), "content-type": "application/json" };
	const kind = typeof input.kind === "string" && input.kind ? input.kind : kindForSource(String(input.source ?? ""));

	let from = typeof input.from === "string" ? input.from : "";
	/** 去掉 `from` 重试过一次时记下原因，成功结果里显式带出来（不静默丢血缘）。 */
	let droppedFrom = "";
	// 两条「去掉 `from` 再试一次」：`from_not_found`（hub 用 `unattached` 当键）与
	// `old_busy`（hub 的 `from` 同时是「旧会话」，而调用方自己正在这一轮里）。
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const payload = JSON.stringify({
			cwd: input.cwd,
			brief,
			...(input.goal ? { goal: input.goal } : {}),
			kind,
			stopOld: false,
			...(from ? { from } : {}),
		});
		let res;
		try {
			res = await fetchImpl(`${endpoint.url}/v1/handoff`, { method: "POST", headers, body: payload, signal: AbortSignal.timeout(HUB_TIMEOUT_MS) });
		} catch (error) {
			return { ok: false, reason: "hub_unreachable", message: unreachableMessage(error, endpoint), retryable: true };
		}
		const { parsed, body: envelope } = await readBody(res);
		const { code, message } = errorOf(envelope, res.status);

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
