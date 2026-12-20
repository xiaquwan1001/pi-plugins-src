/**
 * spawn/listing.mjs —— `--list`：本服务拉起过且记录在 ledger 的会话。
 */
import { listLivePresence, readLedger } from "../state.mjs";

/**
 * `--list`：本服务拉起过且记录在 ledger 的会话（含 ledger 里 hub id 是否还活）。
 * 存活判据是 presence（`sessionId` 命中且心跳未过期），不额外发请求。
 *
 * @param {{env?:Record<string,string|undefined>, now?:number, presence?:Array<Record<string,any>>}} [deps]
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function listSpawned(deps = {}) {
	const env = deps.env ?? process.env;
	const now = typeof deps.now === "number" ? deps.now : Date.now();
	const presence = deps.presence ?? listLivePresence({ env, now });
	const liveIds = new Set(presence.map((entry) => String(entry.sessionId ?? "")));
	return readLedger(env)
		.slice()
		.sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))
		.map((record) => ({
			sessionId: String(record.sessionId),
			cwd: record.cwd,
			at: new Date(Number(record.at ?? 0)).toISOString(),
			source: record.source,
			goal: record.goal ?? null,
			depth: record.depth,
			transport: record.transport,
			kickoff: record.kickoff,
			reused: record.reused === true,
			live: liveIds.has(String(record.sessionId)),
		}));
}
