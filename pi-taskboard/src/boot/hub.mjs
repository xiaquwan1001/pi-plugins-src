// boot/hub.mjs —— hub 薄 HTTP 客户端（端点解析、请求形状、maxLive 读数）。
import path from "node:path";

import { readJson } from "pi-plugin-kit";
import {
	hubConfigDir,
	hubFetchJson,
	resolveHubEndpoint as resolveHubEndpointInClient,
} from "pi-hub-client";

/**
 * 端点解析与传输面委托 L1 `pi-hub-client`；本文件保留既有调用形状（options 对象 + 返回 `port`）
 * 与 `{ok,status,data}` 形状、`hub_unreachable` 抛错口径、未解析端点守卫。
 */
export const resolveHubEndpoint = ({ env = process.env, port = null, configDir = null } = {}) =>
	resolveHubEndpointInClient(env, { port, configDir });

export async function hubRequest({
	endpoint,
	fetchImpl = fetch,
	method = "GET",
	apiPath,
	body,
	timeoutMs = 5000,
} = {}) {
	const target = { url: endpoint?.url ?? "<unresolved>", token: endpoint?.token ?? "" };
	let res;
	try {
		res = await hubFetchJson(target, { method, apiPath, body, timeoutMs, fetchImpl });
	} catch (error) {
		const err = new Error(`hub unreachable at ${target.url}${apiPath}: ${error?.message ?? error}`);
		err.code = "hub_unreachable";
		err.cause = error;
		throw err;
	}
	// 本包口径：非 JSON 非空响应交 {raw:text}；空响应/空 JSON 交 null；合法 JSON 交解析值。
	const data = res.parsed ? res.body : res.rawText ? { raw: res.rawText } : null;
	return { ok: res.ok === true, status: res.status, data };
}

export function resolveMaxLive({ env = process.env, configDir = null } = {}) {
	const dir = configDir || hubConfigDir(env);
	const settings = readJson(path.join(dir, "settings.json"));
	const normalize = (value) => {
		if (typeof value === "string" && /^\d+$/.test(value.trim())) value = Number(value.trim());
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1_000_000) return null;
		return value;
	};
	const fromSettings = settings && typeof settings === "object" && !Array.isArray(settings) ? normalize(settings.maxLive) : null;
	if (fromSettings !== null) return fromSettings;
	const fromEnv = normalize(env?.PI_HUB_MAX_LIVE);
	if (fromEnv !== null) return fromEnv;
	return 0;
}
