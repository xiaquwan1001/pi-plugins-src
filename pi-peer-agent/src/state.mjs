/**
 * state.mjs —— 本服务的落账面：ledger / audit / 配额读数 / presence 只读与 mailbox 投递。
 *
 * 边界（PLAN §4/§6）：`<agentDir>/state/session-spawn/**` 的唯一写者就是本包。
 * ledger 的用途只有两个：`--list`（本服务拉起过谁）与配额读数（本小时建过几个）。
 * **它不参与幂等判定**：v1 的幂等完全归 hub（PLAN §2.4/§4），本地命中不能当成功凭证。
 * 失败口径跟 pi-plugin-kit 一致：读不到 = 没有（不抛）；写失败只影响这一次落账，不掩盖原始结果。
 *
 * 名册读判据（2026-12-27 起）直接来自零依赖 `pi-presence-contract`（`registryRoot` / `listLivePresence` /
 * `DEFAULT_STALE_MS`）；pi 会话语义的 peer 判据（`canonPath` / `peersInCwd` / `peerSessionPresence` /
 * `isSubagentRunSessionFile` / `isDescendantProcess` / `pickReusablePeer`）来自 `pi-session-registry/lib`。
 * 本文件不自带第二份实现，只 import + re-export；本地保留 ledger 合并（`peerSessionsInCwd`）与 mailbox 投递。
 */
import fs from "node:fs";
import path from "node:path";

import { buildReuseDeliveryEvent, dispatchMailboxNotification, planReuseDelivery } from "pi-notify-core";
import { DEFAULT_LOG_MAX_BYTES, agentDir, appendAuditLine, countSpawnsThisHour, readJson, sha256Hex, writeJsonAtomic } from "pi-plugin-kit";
import { DEFAULT_STALE_MS, listLivePresence, registryRoot } from "pi-presence-contract";
import {
	canonPath,
	isDescendantProcess,
	isSubagentRunSessionFile,
	peerSessionPresence,
	peersInCwd,
	pickReusablePeer,
} from "pi-session-registry/lib";

import { peerTask, shortText } from "./peer-preview.mjs";

export {
	canonPath,
	isDescendantProcess,
	isSubagentRunSessionFile,
	listLivePresence,
	peerSessionPresence,
	peersInCwd,
	pickReusablePeer,
};
export { registryRoot as mailboxRoot };

/** 审计/日志轮转阈值（与 pi-auto / pi-agent-handoff 的旁路日志同值）。 */
export const LOG_MAX_BYTES = DEFAULT_LOG_MAX_BYTES;

/** presence 心跳过期窗口（与 `mailbox-send --stale` 默认 90 s 同值；真源是 registry 的 `DEFAULT_STALE_MS`）。 */
export const PRESENCE_STALE_MS = DEFAULT_STALE_MS;

/**
 * 本包状态根：`<agentDir>/state/session-spawn`。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function stateRoot(env = process.env) {
	return path.join(agentDir(env), "state", "session-spawn");
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function ledgerDir(env = process.env) {
	return path.join(stateRoot(env), "spawns");
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function auditFile(env = process.env) {
	return path.join(stateRoot(env), "audit.log");
}

/**
 * kickoff brief 归档目录：`<stateRoot>/briefs/`（内容寻址；首轮 prompt 只发该文件的指针）。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function briefsDir(env = process.env) {
	return path.join(stateRoot(env), "briefs");
}

/**
 * 读 ledger（`spawns/<sessionId>.json`）。坏文件跳过；返回按 `at` 升序。
 * @param {Record<string, string | undefined>} [env]
 * @returns {Array<Record<string, any>>}
 */
export function readLedger(env = process.env) {
	const dir = ledgerDir(env);
	let names;
	try {
		names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names) {
		const record = readJson(path.join(dir, name));
		if (record && typeof record === "object" && !Array.isArray(record) && record.sessionId) out.push(record);
	}
	out.sort((a, b) => Number(a.at ?? 0) - Number(b.at ?? 0));
	return out;
}

/**
 * 本小时全局 spawn 次数（ledger 里 `at` 落在 `[now - 1h, now]` 且 `reused !== true` 的记录条数）。
 * 判据唯一实现在 pi-plugin-kit 的 `countSpawnsThisHour`；这里保持既有导出名。
 */
export { countSpawnsThisHour };

/**
 * 落一条 ledger（`<sessionId>.json`，原子写）。写失败返回 false（不抛、不掩盖原始结果）。
 * @param {Record<string, unknown>} record
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function recordSpawn(record, env = process.env) {
	const sessionId = typeof record.sessionId === "string" ? record.sessionId : "";
	if (!sessionId) return false;
	return writeJsonAtomic(path.join(ledgerDir(env), `${sessionId}.json`), record, { mode: 0o644 });
}

/**
 * 追加一行审计（JSONL，`ts` 在前；字段表见 PLAN §3-7）。目录不存在就建；失败返回 false。
 * @param {Record<string, unknown>} event
 * @param {{env?:Record<string,string|undefined>, now?:number}} [opts]
 * @returns {boolean}
 */
export function appendAudit(event, opts = {}) {
	const env = opts.env ?? process.env;
	const now = typeof opts.now === "number" ? opts.now : Date.now();
	return appendAuditLine(auditFile(env), event, { maxBytes: LOG_MAX_BYTES, now });
}

/**
 * `--peers` 与 `/peers` 的只读数据面：同 cwd 活平级会话 + 最近任务短预览，
 * 并附 spawn ledger 里同 sessionId 的记录（`spawned`：at / source / goal 摘要）。
 *
 * 纯文件只读（不写盘、不装定时器、不消费点名件）：名册走 `listLivePresence`，过滤口径与 spawn
 * 共用 `peerSessionPresence` + `peersInCwd`，ledger 走 `readLedger`。
 *
 * @param {{cwd?:string, env?:Record<string,string|undefined>, now?:number, selfPid?:number, selfSessionId?:string|null,
 *   presence?:Array<Record<string,any>>, ledger?:Array<Record<string,any>>}} [input]
 * @returns {Array<{pid:number, sessionId:string|null, busy:boolean, cwd:string, startedAt:string|null,
 *   taskPreview:string|null, taskSource:string|null, spawned?:{at:string, source:string|null, goal:string|null}}>}
 */
export function peerSessionsInCwd(input = {}) {
	const env = input.env ?? process.env;
	const now = typeof input.now === "number" ? input.now : Date.now();
	const selfPid = Number.isInteger(input.selfPid) && input.selfPid > 0 ? input.selfPid : process.pid;
	const cwdReal = typeof input.cwd === "string" && input.cwd.trim() ? canonPath(input.cwd) : "";
	if (!cwdReal) return [];
	const presence = Array.isArray(input.presence) ? input.presence : listLivePresence({ env, now });
	const ledger = Array.isArray(input.ledger) ? input.ledger : readLedger(env);
	/** @type {Map<string, Record<string, any>>} */
	const bySession = new Map();
	for (const record of ledger) {
		const id = typeof record?.sessionId === "string" ? record.sessionId : "";
		if (id) bySession.set(id, record);
	}
	const peers = peersInCwd(peerSessionPresence(presence, { selfPid }), cwdReal)
		.filter((entry) => !input.selfSessionId || entry.sessionId !== input.selfSessionId);
	const dir = briefsDir(env);
	return peers.map((entry) => {
		const sessionId = typeof entry.sessionId === "string" && entry.sessionId.trim() ? entry.sessionId.trim() : null;
		const startedAt =
			[entry.startedAt, entry.heartbeatAt].find((raw) => typeof raw === "string" && Number.isFinite(Date.parse(raw))) ?? null;
		const record = sessionId ? bySession.get(sessionId) : undefined;
		const spawnedAt = new Date(Number(record?.at ?? 0));
		return {
			pid: Number(entry.pid),
			sessionId,
			busy: entry.busy === true,
			cwd: entry.cwd,
			startedAt,
			...peerTask(entry.sessionFile, sessionId, record, dir),
			...(record && Number.isFinite(spawnedAt.getTime())
				? {
						spawned: {
							at: spawnedAt.toISOString(),
							source: shortText(record.source),
							goal: shortText(record.goal),
						},
					}
				: {}),
		};
	});
}

/**
 * 复用目标：判据唯一实现在 `pi-session-registry/lib#pickReusablePeer`（与 taskboard 共用）；
 * 这里只薄转出，保留既有导出名。
 */

/**
 * 复用投递的幂等键（`mailbox-send --id`）：同一目标 + 同一正文 ⇒ 同一个 id，重试/双投只投一次；
 * 正文或目标变了就是新 id。目标写进 id 是因为读方台账按 id 去重，不给不同收件人共用一把键。
 * @param {{sessionId?:string, pid?:number, text:string}} input
 * @returns {string}
 */
export function reuseDeliveryId(input) {
	const target = input.sessionId ? `sid:${input.sessionId}` : `pid:${Number(input.pid)}`;
	const digest = sha256Hex(String(input.text ?? "")).slice(0, 16);
	return `peer-agent:reuse:${target}:${digest}`;
}

/**
 * 把一个 cwd 的 kickoff 投给已有活会话：**统一经 `pi-notify-core` 出口**（PLAN §3-4）。
 *
 * 为什么不在本包直接写 `inbox/<pid>/` 或自己拼 `mailbox-send` argv：mailbox 根的唯一写者是 `pi-mailbox`，
 * 参数拼装/幂等键/实例指纹（`--pin`）/失败词表由 L1 `pi-notify-core` 收口（`buildReuseDeliveryEvent`
 * → `planReuseDelivery` → `dispatchMailboxNotification`）。复用投递固定 deliver、不排队
 * （绝不输出 `--queue-if-offline`），带 `--id` 幂等键；失败一律 fail-soft：返回 `mailbox_missing` /
 * `mailbox_failed` / `timeout`，让调用方自己决定（本包不会因此改走「新建一个会话」，那是两件不同的事）。
 *
 * @param {{text:string, pid:number, sessionId?:string, env?:Record<string,string|undefined>, timeoutMs?:number}} input
 * @returns {{ok:true} | {ok:false, reason:"mailbox_missing"|"mailbox_failed"|"timeout", message:string}}
 */
export function deliverViaMailboxSend(input) {
	const env = input.env ?? process.env;
	const pid = Number(input.pid);
	const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
	if (!sessionId && (!Number.isInteger(pid) || pid <= 0)) {
		return { ok: false, reason: "mailbox_failed", message: "no target pid" };
	}
	const bin = (env.PI_SESSION_SPAWN_MAILBOX_BIN ?? "").trim() || "mailbox-send";
	const timeout = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : 20_000;
	// mailbox-send 的身份选择器互斥（`--pid` / `--session-id` / `--to` 三选一）：有 sessionId 时用
	// `--session-id` 钉实例（跨 /new 不认错人），否则回退 `--pid`；`--id` 是同一次逻辑投递的幂等键。
	const built = buildReuseDeliveryEvent({
		text: input.text,
		pid,
		sessionId: sessionId || undefined,
		id: reuseDeliveryId({ sessionId: sessionId || undefined, pid, text: input.text }),
		from: "pi-peer-agent",
	});
	if (!built.ok) return { ok: false, reason: "mailbox_failed", message: built.error };
	const plan = planReuseDelivery(built.event);
	const result = dispatchMailboxNotification(built.event, {
		plan,
		env,
		bin,
		timeoutMs: timeout,
		killSignal: "SIGKILL",
	});
	if (result.ok) return { ok: true };
	const reason =
		result.reason === "mailbox_missing" || result.reason === "timeout" ? result.reason : "mailbox_failed";
	return {
		ok: false,
		reason,
		message: result.message ?? result.error ?? `mailbox-send failed (${result.reason ?? result.status ?? "error"})`,
	};
}
