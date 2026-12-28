/**
 * api-contract.mjs —— provider 注册/解析与能力契约（capability）。
 */
import { expandHome } from "pi-plugin-kit";

import { thresholds } from "./env.mjs";
import { listLivePresence, peerSessionPresence, peersInCwd, canonPath } from "./state.mjs";
import { HUB_MIN_BRIEF_CHARS } from "./transports/hub.mjs";
import { localTransport } from "./transports/local.mjs";
import { spawn, transports } from "./spawn.mjs";

/** provider 的全局注册键（与 `pi.handoff.provider` 同形，PLAN §2.1）。 */
export const SPAWN_PROVIDER_KEY = Symbol.for("pi.session.spawn.provider");

/**
 * provider 契约版本（规范名，2026-12-14 统一口径 `<面>_API_VERSION`）。
 * 改了它就要改 PLAN §2 + 用例；失配时 `resolveSpawnProvider()` 报 `version-mismatch:<got>:<want>`。
 */
export const SPAWN_API_VERSION = 1;

/** 旧名 alias（兼容窗：一个 minor）。值必须与 `SPAWN_API_VERSION` 相同（用例兜底）。 */
export const SPAWN_PROVIDER_VERSION = 1;
/**
 * 能力查询（PLAN §2.1）：**不产生副作用** —— 不 spawn、不写盘；只允许探 hub（`GET /v1/sessions?live=1`；旧 hub 回退 `GET /v1/handoff`）。
 *
 * `envInjection:false` 是 v1 的实话：hub 拉起的子进程不接受调用方 env，我们无法给它
 * `PI_SESSION_SPAWN_*` / `PI_MAILBOX_LABELS`（PLAN §2.4/§10 P2）。别把它写成 true 骗消费方。
 *
 * @param {{cwd?:string, source?:string}} [input]
 * @param {{env?:Record<string,string|undefined>, fetchImpl?:Function, now?:number,
 *   transport?:{id:string, probe:Function}, presence?:Array<Record<string,any>>}} [deps]
 * @returns {Promise<Record<string, any>>}
 */
export async function capability(input = {}, deps = {}) {
	const env = deps.env ?? process.env;
	const now = typeof deps.now === "number" ? deps.now : Date.now();
	const limits = thresholds(env);
	const transport = deps.transport ?? transports().hub;
	const probe = await transport.probe({ env, fetchImpl: deps.fetchImpl });
	const presence = deps.presence ?? listLivePresence({ env, now });
	const explicitCwd = typeof input.cwd === "string" && input.cwd.trim() ? expandHome(input.cwd, env) : "";
	const cwdReal = typeof explicitCwd === "string" && explicitCwd ? canonPath(explicitCwd) : "";
	// hub 只起 rpc 会话（桌面也可能是 rpc），所以按 presence 的 mode 计数，不看 boot 位（复核 P2-2）。
	const hubSessions = presence.filter((entry) => entry.mode === "rpc").length;
	const localProbe = localTransport.probe();
	return {
		available: probe?.available === true,
		transport: "hub",
		envInjection: false,
		transports: [
			{
				id: "hub",
				available: probe?.available === true,
				...(probe?.reason ? { reason: probe.reason } : {}),
			},
			{ id: "local", available: localProbe.available === true, reason: localProbe.reason },
		],
		reasons: probe?.available === true ? [] : [typeof probe?.reason === "string" ? probe.reason : "no-transport"],
		limits: {
			maxDepth: limits.maxDepth,
			maxPeersPerCwd: limits.maxPeersPerCwd,
			maxPerHour: limits.maxPerHour,
			maxKickoffBytes: limits.maxKickoffBytes,
			minBriefChars: HUB_MIN_BRIEF_CHARS,
		},
		live: {
			cwdPeers: cwdReal ? peersInCwd(peerSessionPresence(presence, { selfPid: process.pid }), cwdReal).length : 0,
			hubsessions: hubSessions,
		},
	};
}
/**
 * 进程内 provider（PLAN §2.1）：挂到 `globalThis[Symbol.for("pi.session.spawn.provider")]`。
 * 与 `pi.handoff.provider` 同形：`version` + `capability` + `spawn`，调用方不需要硬依赖本包。
 *
 * @param {{env?:Record<string,string|undefined>, fetchImpl?:Function, now?:()=>number,
 *   transport?:{id:string, probe:Function, spawn:Function}, allowFile?:string,
 *   presence?:Array<Record<string,any>>}} [deps]
 * @returns {{version:1, capability:Function, spawn:Function}}
 */
export function createSpawnProvider(deps = {}) {
	const now = typeof deps.now === "function" ? deps.now : () => Date.now();
	return {
		version: SPAWN_API_VERSION,
		/**
		 * @param {{cwd?:string, source?:string}} [input]
		 */
		capability(input) {
			return capability(input ?? {}, { ...deps, now: now() });
		},
		/**
		 * @param {Record<string, any>} input
		 */
		spawn(input) {
			return spawn(input, { ...deps, now: now() });
		},
	};
}

/**
 * 注册/摘除 provider（入口调用；测试可传自定义 registry）。
 * @param {ReturnType<typeof createSpawnProvider>|undefined} provider
 * @param {Record<symbol, unknown>} [target]
 * @returns {void}
 */
export function registerSpawnProvider(provider, target = globalThis) {
	if (provider) target[SPAWN_PROVIDER_KEY] = provider;
	else delete target[SPAWN_PROVIDER_KEY];
}

/**
 * 解析 provider，把「没装」与「装了但版本不认」分开（2026-12-14）：
 * 旧实现两种都返回 `undefined`，调用方只能报「没有这个能力」——版本失配被说成没装，诊断方向是错的。
 *
 * @param {Record<symbol, unknown>} [target]
 * @returns {{ok:true, provider:ReturnType<typeof createSpawnProvider>}
 *   | {ok:false, reason:string, message:string}}
 *   `reason`: `no-provider`（没装/已注销）或 `version-mismatch:<got>:<want>`（装了但不是本包认的版本）。
 */
export function resolveSpawnProvider(target = globalThis) {
	const found = /** @type {any} */ (target[SPAWN_PROVIDER_KEY]);
	if (!found) {
		return { ok: false, reason: "no-provider", message: "没有 pi-peer-agent provider（本包没装或已注销）" };
	}
	if (found.version !== SPAWN_API_VERSION) {
		return {
			ok: false,
			reason: `version-mismatch:${String(found.version)}:${SPAWN_API_VERSION}`,
			message: `pi-peer-agent provider 版本不认识（provider v${String(found.version)}，本包只认 v${SPAWN_API_VERSION}）：升级两侧其一`,
		};
	}
	return { ok: true, provider: found };
}

/**
 * 兼容封装：只返回 provider（没装/版本不认都是 `undefined`，调用方退化成自己的路径）。
 * 需要区分原因用 `resolveSpawnProvider()`。
 * @param {Record<symbol, unknown>} [target]
 * @returns {ReturnType<typeof createSpawnProvider>|undefined}
 */
export function lookupSpawnProvider(target = globalThis) {
	const found = resolveSpawnProvider(target);
	return found.ok ? found.provider : undefined;
}
