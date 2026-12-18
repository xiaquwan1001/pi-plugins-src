/**
 * pi-hub-client —— hub 客户端端点解析的唯一实现面（L1 库）。
 *
 * 本文件是纯 JS（`.mjs`）+ 手写 `index.d.mts`：发布出口 `pi-hub-client` 要从 node_modules
 * 被纯 Node 直接 import，所以只依赖零 runtime 依赖的 `pi-plugin-kit`、不 import 宿主 pi，也不 import 其他
 * workspace 包。类型真源是 `index.d.mts`，改签名两侧一起改。
 *
 * 边界：本库负责「端点在哪、带什么 token、鉴权头长什么样、是不是本机、是否 hub 代管会话」，
 * 以及 2026-12-18 lane H 收敛的**可选 HTTP 传输面**（`hubFetchJson` / `hubErrorOf` / `HUB_PATHS`）：
 * 只做同形搬运（URL 拼接、鉴权头、fetch 注入、调用方显式超时、text→JSON 解析、错误信封解包），
 * **不含业务语义**——超时值、重试谓词、401/404/405 reason 词表、响应字段校验、非 JSON 判定
 * 仍由各消费方（`hubCapability` / `hubSubmit` / `hubProbe` / `hubSpawn` / `hubRequest`）自己决定。
 * `pi-auto/src/units/lease` 的严格门槛（`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN`，不读 listen.json）
 * 仍是独立安全阀，不并入。
 *
 * 行为基线（迁移时逐一对齐，contract-check C33 对拍 12 组夹具）：
 *   - `PI_HUB_CONFIG_DIR` > `env.HOME || os.homedir()` 下 `.config/pi-hub`；
 *   - `PI_HUB_URL` > `<configDir>/listen.json` > 回环默认 6768；
 *   - token `PI_HUB_TOKEN`（trim 后非空）> `<configDir>/token`（trim 后非空）> none；
 *   - `0.0.0.0` / `::` 归一回环 `127.0.0.1`，IPv6 主机加括号；
 *   - `opts.port` 为 taskboard 的端口覆盖能力（传数字覆盖端口，传 null/undefined/"" 按原行为），
 *     返回的 `port` 给 taskboard 提示文案用。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJson } from "pi-plugin-kit";

/** 本库对外接口版本（破坏性变更必须抬这个常量）。 */
export const HUB_CLIENT_API_VERSION = 1;

/** hub 默认端口（与 hub 的 listen.json 缺省值、三个消费方旧实现口径一致）。 */
export const DEFAULT_HUB_PORT = 6768;

/**
 * hub 配置目录：`PI_HUB_CONFIG_DIR`（trim 后非空）> `env.HOME || os.homedir()` 下 `.config/pi-hub`。
 * 传 env 的语义：`HOME` 只认传入的 env，不混用进程真实 HOME（peer/taskboard 旧口径；handoff 旧实现只用
 * `os.homedir()`，迁移后统一读 `env.HOME`——正常进程两者相同，自定义 env 时属已记录的行为变化）。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function hubConfigDir(env = process.env) {
	const explicit = env?.PI_HUB_CONFIG_DIR?.trim();
	if (explicit) return explicit;
	const home = (typeof env?.HOME === "string" && env.HOME.trim()) || os.homedir();
	return path.join(home, ".config", "pi-hub");
}

/**
 * 把 listen.json 的监听地址归一成可连地址：`0.0.0.0` / `::` / 空 ⇒ `127.0.0.1`，
 * 含 `:` 且未加括号的 IPv6 ⇒ `[addr]`。
 * @param {string | undefined} host
 * @returns {string}
 */
export function normalizeHubHost(host) {
	const text = String(host ?? "").trim();
	// `0.0.0.0` / `::` 是监听地址，不是可连地址；本机会话一律走回环。
	if (!text || text === "0.0.0.0" || text === "::") return "127.0.0.1";
	if (text.includes(":") && !text.startsWith("[")) return `[${text}]`;
	return text;
}

/**
 * `opts.port` 归一：只有有限正数才生效；null/undefined/""/非法值都当「没传」。
 * @param {unknown} port
 * @returns {number | null}
 */
function resolvePortOverride(port) {
	if (port === null || port === undefined || port === "") return null;
	const value = Number(port);
	return Number.isFinite(value) && value > 0 ? value : null;
}

/** 从显式 `PI_HUB_URL` 算 `port` 字段（taskboard 提示文案用；不改 URL 串本身）。 */
function portFromUrl(raw) {
	try {
		const u = new URL(raw);
		const p = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
		return Number.isFinite(p) ? p : DEFAULT_HUB_PORT;
	} catch {
		return DEFAULT_HUB_PORT;
	}
}

/**
 * 端点解析：`PI_HUB_URL` > `<configDir>/listen.json` > 回环默认端口。
 * 没有 token 也返回（`tokenSource:"none"`）：让调用方按 401 处理，而不是猜「没装 hub」。
 *
 * `opts`：
 *   - `port`：taskboard 的 `--port` 覆盖（数字/数字串有效正数才生效；null/undefined/"" 按原行为）；
 *     覆盖时保留 URL 其余部分（带 `PI_HUB_URL` 时按 WHATWG URL 重写端口，沿用 taskboard 旧行为）。
 *   - `configDir`：覆盖配置目录（taskboard 用；否则 `hubConfigDir(env)`）。
 *
 * 返回对象含 `port`（解析出的端口；taskboard 提示文案用）。handoff/peer 的薄包装会只取
 * `{url, token, tokenSource}` 保持各自既有返回形状（C33 对拍精确字段）。
 * @param {Record<string, string | undefined>} [env]
 * @param {{port?: number | string | null, configDir?: string | null}} [opts]
 * @returns {{url: string, token: string, tokenSource: "PI_HUB_TOKEN" | "config-file" | "none", port: number} | undefined}
 */
export function resolveHubEndpoint(env = process.env, opts = {}) {
	const dir = opts?.configDir || hubConfigDir(env);
	const explicit = env?.PI_HUB_URL?.trim();
	const override = resolvePortOverride(opts?.port);
	let url = "";
	let resolvedPort = DEFAULT_HUB_PORT;
	if (explicit) {
		if (override !== null) {
			// taskboard 旧行为：显式 URL + 端口覆盖走 URL 解析并保留 path，端口写回 host。
			try {
				const u = new URL(explicit);
				u.port = String(override);
				const p = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
				resolvedPort = Number.isFinite(p) ? p : DEFAULT_HUB_PORT;
				const pathPart = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "") : "";
				url = `${u.protocol}//${u.host}${pathPart}`;
			} catch {
				url = explicit.replace(/\/+$/, "");
				resolvedPort = override;
			}
		} else {
			// handoff/peer 旧行为：只去尾斜杠，不改写 URL 其余部分。
			url = explicit.replace(/\/+$/, "");
			resolvedPort = portFromUrl(explicit);
		}
	} else {
		const listen = readJson(path.join(dir, "listen.json"));
		if (override !== null) {
			resolvedPort = override;
		} else {
			const listenPort = Number(listen?.port ?? DEFAULT_HUB_PORT);
			if (!Number.isFinite(listenPort) || listenPort <= 0) return undefined;
			resolvedPort = listenPort;
		}
		const host = normalizeHubHost(typeof listen?.host === "string" ? listen.host : undefined);
		url = `http://${host}:${resolvedPort}`;
	}
	const narrow = env?.PI_HUB_TOKEN?.trim();
	if (narrow) return { url, token: narrow, tokenSource: "PI_HUB_TOKEN", port: resolvedPort };
	// 主令牌是纯文本文件（`pi-hub` 的约定）；读不到就退回「没有 token」，由 401 走明确失败。
	let token = "";
	try {
		token = fs.readFileSync(path.join(dir, "token"), "utf8").trim();
	} catch {
		token = "";
	}
	return { url, token, tokenSource: token ? "config-file" : "none", port: resolvedPort };
}

/**
 * 鉴权头：token 非空 ⇒ `{ authorization: "Bearer <token>" }`，否则 `{}`。
 * 三个消费方现有调用点都用小写 `authorization`（Node fetch 头名大小写不敏感，测试也按小写断言），
 * 所以这里对齐成小写，迁移不改实际请求形状。
 * @param {{token?: string} | undefined} endpoint
 * @returns {Record<string, string>}
 */
export function authHeaders(endpoint) {
	const token = typeof endpoint?.token === "string" ? endpoint.token : "";
	return token ? { authorization: `Bearer ${token}` } : {};
}

/**
 * 端点是否在**本机**：指针式 kickoff（`kickoffMode:"pointer"`）只给一个本地文件路径，
 * 而新会话是 hub 那台机器上的 pi 进程 —— 端点不在回环/本机地址时那个文件它读不到，
 * 调用方必须退回全文 kickoff（原 `pi-agent-handoff/src/providers/hub.ts` 判据）。
 * @param {string} url
 * @returns {boolean}
 */
export function isLocalEndpoint(url) {
	let host;
	try {
		host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
	} catch {
		return false;
	}
	return (
		host === "localhost" ||
		host === "127.0.0.1" ||
		host === "::1" ||
		host === "0.0.0.0" ||
		host === "::" ||
		host.endsWith(".localhost")
	);
}

/**
 * 是否处于 hub 代管会话（`PI_HUB=1` 由 hub spawn 时注入）。
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function hubManaged(env = process.env) {
	return env?.PI_HUB?.trim() === "1";
}

/**
 * hub API 路径常量（三消费方实际用到的端点；query 串由调用方拼）。
 * 只给路径字面量，不封装业务参数。
 */
export const HUB_PATHS = Object.freeze({
	handoff: "/v1/handoff",
	health: "/v1/health",
	sessions: "/v1/sessions",
	workspaces: "/v1/workspaces",
	usage: "/v1/usage",
});

/**
 * 通用 hub HTTP 传输面（零业务语义）：
 *   - URL = `endpoint.url + apiPath`（端点已去尾斜杠，apiPath 保留 query）；
 *   - 复用 `authHeaders(endpoint)`（小写 `authorization`，token 空则不加）；`body !== undefined`
 *     时加 `content-type: application/json` 并把 body 序列化成 JSON；`headers` 是调用方追加/覆盖头；
 *   - 只在调用方显式传 `timeoutMs` 时挂 `AbortSignal.timeout(timeoutMs)`（不设默认超时、不内置重试）；
 *   - fetch 抛错原样抛出（不做业务分类，由调用方按自身词表映射）；
 *   - 一次 `res.text()` 后解析：空串/非法 JSON 不吞错，用 `parsed:false` + `body:null` + `rawText`
 *     如实交出；合法 JSON（含 `null`）`parsed:true` + `body` 为解析值；`rawText` 恒为原文。
 *     Response-like 只有 `json()` 没有 `text()` 时回退 `res.json()`（兼容单测假响应）。
 * 返回：`{ ok, status, parsed, body, rawText }`。
 * @param {{url?: string, token?: string} | undefined} endpoint
 * @param {{method?: string, apiPath?: string, body?: unknown, timeoutMs?: number | null,
 *   headers?: Record<string, string>, fetchImpl?: Function}} [options]
 * @returns {Promise<{ok: boolean, status: number, parsed: boolean, body: unknown, rawText: string}>}
 */
export async function hubFetchJson(endpoint, options = {}) {
	const { method = "GET", apiPath = "", body, timeoutMs, headers, fetchImpl = fetch } = options ?? {};
	const url = `${endpoint?.url ?? ""}${apiPath}`;
	const finalHeaders = { ...authHeaders(endpoint) };
	if (body !== undefined) finalHeaders["content-type"] = "application/json";
	if (headers && typeof headers === "object") Object.assign(finalHeaders, headers);
	const init = { method, headers: finalHeaders };
	if (body !== undefined) init.body = JSON.stringify(body);
	if (timeoutMs !== undefined && timeoutMs !== null) init.signal = AbortSignal.timeout(timeoutMs);
	const res = await fetchImpl(url, init);
	let rawText = "";
	let parsed = false;
	let value = null;
	if (typeof res?.text === "function") {
		try {
			const text = await res.text();
			rawText = typeof text === "string" ? text : String(text ?? "");
		} catch {
			rawText = "";
		}
		if (rawText.trim() !== "") {
			try {
				value = JSON.parse(rawText);
				parsed = true;
			} catch {
				parsed = false;
				value = null;
			}
		}
	} else if (typeof res?.json === "function") {
		try {
			value = await res.json();
			parsed = true;
		} catch {
			parsed = false;
			value = null;
		}
	}
	return { ok: res?.ok === true, status: res?.status, parsed, body: parsed ? value : null, rawText };
}

/**
 * 通用错误信封解包：同时认嵌套 `{error:{code,message}}`（`pi-hub/src/server.mjs` 统一出口）
 * 与旧扁平 `{code,message}`。缺 `code` 给 `""`、缺 `message` 给 `hub returned <status>`，
 * 不改写/不分类错误码（词表映射留调用方）。
 * @param {unknown} body
 * @param {number} status
 * @returns {{code: string, message: string}}
 */
export function hubErrorOf(body, status) {
	const record = body && typeof body === "object" ? body : null;
	const envelope = record && record.error && typeof record.error === "object" ? record.error : (record ?? {});
	const code = typeof envelope.code === "string" ? envelope.code : "";
	const message = typeof envelope.message === "string" ? envelope.message : `hub returned ${status}`;
	return { code, message };
}
