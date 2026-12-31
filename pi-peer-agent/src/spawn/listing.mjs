/**
 * spawn/listing.mjs —— `--list`：本服务拉起过且记录在 ledger 的会话。
 */
import { readNotifyRecord } from "../completion.mjs";
import { listLivePresence, readLedger } from "../state.mjs";

// This is a delivery observation, never proof that anyone reviewed a result.
// Do not export mailbox errors, file paths, raw receipts or kickoff bodies.
function delivery(record, env) {
	if (!record.notify?.enabled) return null;
	const state = readNotifyRecord(record.sessionId, env);
	const notification = state?.sessionId === record.sessionId ? state : null;
	const unscheduled = ["watcher_spawn_failed", "state_write_failed"].includes(record.notify.reason);
	return {
		targetSession: notification ? notification.targetSession : record.notify.targetSession ?? null,
		...(notification?.originalTargetSession ? { originalTargetSession: notification.originalTargetSession } : {}),
		status: notification?.delivery?.queued ? "queued"
			: unscheduled && (!notification || notification.status === "pending") ? "failed"
			: notification?.status ?? "unknown",
		endReason: notification?.completion?.endReason ?? null,
		updatedAt: Number(notification?.updatedAt) || null,
	};
}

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
		.filter((record) => Number.isFinite(new Date(Number(record.at)).getTime()))
		.map((record) => ({
			sessionId: String(record.sessionId),
			parentSession: record.parentSession ?? record.callerSession ?? null,
			parentCwd: record.parentCwd ?? null,
			notify: delivery(record, env),
			cwd: record.cwd,
			at: new Date(Number(record.at ?? 0)).toISOString(),
			source: record.source,
			goal: record.goal ?? null,
			...(record.model ? { model: record.model } : {}),
			depth: record.depth,
			transport: record.transport,
			kickoff: record.kickoff,
			reused: record.reused === true,
			live: liveIds.has(String(record.sessionId)),
		}));
}
