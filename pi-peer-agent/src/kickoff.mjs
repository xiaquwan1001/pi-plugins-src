/**
 * kickoff 准备：把调用方给的 brief 全文落盘，并生成「只含文件路径」的首轮正文。
 *
 * 与 `pi-agent-handoff` 共用 `pi-plugin-kit` 的 `prepareKickoff` / `kickoffPointerBody`，
 * 两边口径一致：新会话第一轮拿到的是文件索引，不再把 brief 正文预注入进去吃首轮 token。
 * hub 端点不在本机时（同一路径对方读不到）退回全文，与 handoff 的 pointer 退化口径相同；
 * 落盘失败也退回全文（读不到的指针比啰嗦更糟）。
 */
import { isLocalEndpoint } from "pi-hub-client";
import { prepareKickoff, removeKickoffBrief } from "pi-plugin-kit";

import { briefsDir } from "./state.mjs";
import { resolveHubEndpoint } from "./transports/hub.mjs";

export { removeKickoffBrief };

/**
 * @param {{
 *   brief: string,
 *   goal?: string,
 *   cwd: string,
 *   owner?: string,
 *   source?: string,
 *   env?: Record<string, string | undefined>,
 *   now?: number,
 *   hub?: boolean,
 * }} input
 * @returns {{mode:"pointer"|"full", body:string, briefFile?:string, briefBytes:number, created:boolean}}
 */
export function prepareSpawnKickoff(input) {
	const env = input.env ?? process.env;
	const endpoint = resolveHubEndpoint(env);
	// `hub:false`（复用投递）是投给本机已有会话，文件路径必然可读；hub 建会话则要端点在本机。
	const local = input.hub === false ? true : !endpoint || isLocalEndpoint(endpoint.url);
	return prepareKickoff({
		mode: local ? "pointer" : "full",
		brief: input.brief,
		briefDir: briefsDir(env),
		meta: {
			sessionId: input.owner || "peer",
			cwd: input.cwd,
			goal: input.goal,
			source: input.source,
		},
		now: new Date(typeof input.now === "number" ? input.now : Date.now()),
	});
}
