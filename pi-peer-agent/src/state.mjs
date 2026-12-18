/**
 * state.mjs —— 本服务的落账面：ledger / audit / 配额读数 / presence 只读与 mailbox 投递。
 *
 * 边界（PLAN §4/§6 lane D）：`<agentDir>/state/session-spawn/**` 的唯一写者就是本包。
 * ledger 的用途只有两个：`--list`（本服务拉起过谁）与配额读数（本小时建过几个）。
 * **它不参与幂等判定**：v1 的幂等完全归 hub（PLAN §2.4/§4），本地命中不能当成功凭证。
 * 失败口径跟 pi-plugin-kit 一致：读不到 = 没有（不抛）；写失败只影响这一次落账，不掩盖原始结果。
 *
 * 名册读写判据（2026-12-18 起）统一来自 `pi-session-registry/lib`：本文件不再自带
 * `listLivePresence` / `pidAlive` / `canonPath` / `peersInCwd` / `peerSessionPresence` /
 * `isSubagentRunSessionFile` / `isDescendantProcess` / `mailboxRoot` 的第二份实现，只 import + re-export；
 * 本地保留 ledger 合并（`peerSessionsInCwd`）、复用判据与 mailbox 投递。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { agentDir, appendAuditLine, readJson, writeJsonAtomic } from "pi-plugin-kit";
import {
	DEFAULT_STALE_MS,
	canonPath,
	isDescendantProcess,
	isSubagentRunSessionFile,
	listLivePresence,
	peerSessionPresence,
	peersInCwd,
	registryRoot,
} from "pi-session-registry/lib";

export {
	canonPath,
	isDescendantProcess,
	isSubagentRunSessionFile,
	listLivePresence,
	peerSessionPresence,
	peersInCwd,
};
export { registryRoot as mailboxRoot };

/** 审计/日志轮转阈值（与 pi-auto / pi-agent-handoff 的旁路日志同值）。 */
export const LOG_MAX_BYTES = 2 * 1024 * 1024;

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
 * 本小时全局 spawn 次数（ledger 里 `at` 落在 `[now - 1h, now]` 的记录条数）。
 * 只数**真建过会话**的记录：复用/幂等命中不算新 spawn，与配额语义一致。
 * @param {Array<Record<string, any>>} records
 * @param {number} now
 * @returns {number}
 */
export function countSpawnsThisHour(records, now) {
	const from = now - 60 * 60 * 1000;
	return records.filter((record) => {
		if (record.reused === true) return false;
		const at = Number(record.at ?? 0);
		return at >= from && at <= now;
	}).length;
}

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
 * `/peers` 的只读数据面：同一 cwd 里活着的平级会话（pid / sessionId / busy / cwd / startedAt），
 * 并附 spawn ledger 里同 sessionId 的记录（`spawned`：at / source / goal）。
 *
 * 纯文件只读（不写盘、不装定时器、不消费点名件）：名册走 `listLivePresence`，过滤口径与 spawn
 * 共用 `peerSessionPresence` + `peersInCwd`，ledger 走 `readLedger`。
 *
 * @param {{cwd?:string, env?:Record<string,string|undefined>, now?:number, selfPid?:number,
 *   presence?:Array<Record<string,any>>, ledger?:Array<Record<string,any>>}} [input]
 * @returns {Array<{pid:number, sessionId:string|null, busy:boolean, cwd:string, startedAt:string|null,
 *   spawned?:{at:string, source:string|null, goal:string|null}}>}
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
	return peersInCwd(peerSessionPresence(presence, { selfPid }), cwdReal).map((entry) => {
		const sessionId = typeof entry.sessionId === "string" && entry.sessionId.trim() ? entry.sessionId.trim() : null;
		const startedAt =
			[entry.startedAt, entry.heartbeatAt].find((raw) => typeof raw === "string" && Number.isFinite(Date.parse(raw))) ?? null;
		const record = sessionId ? bySession.get(sessionId) : undefined;
		return {
			pid: Number(entry.pid),
			sessionId,
			busy: entry.busy === true,
			cwd: entry.cwd,
			startedAt,
			...(record
				? {
						spawned: {
							at: new Date(Number(record.at ?? 0)).toISOString(),
							source: typeof record.source === "string" ? record.source : null,
							goal: typeof record.goal === "string" ? record.goal : null,
						},
					}
				: {}),
		};
	});
}

/**
 * 复用目标：与 `pi-taskboard/src/mailbox.mjs:reusableSessionFor` 同一判据 ——
 * `busy === false` 严格空闲（缺失/`undefined` 不算）+ 排除子代理 run 归档 + 排除自动化托管会话
 * （`boot === true` / `bootSession` 非空；值班/调度启动器不是 worker 复用目标）+ 同 cwd realpath
 * （给了 `opts.cwd` 才比，没给则由调用方先筛好）。
 * @param {Array<Record<string, any>>} peers
 * @param {{cwd?:string, excludeSessionIds?:Set<string>}} [opts]
 * @returns {Record<string, any>|null}
 */
export function pickReusablePeer(peers, opts = {}) {
	const cwdReal = typeof opts.cwd === "string" && opts.cwd ? canonPath(opts.cwd) : "";
	const exclude = opts.excludeSessionIds instanceof Set ? opts.excludeSessionIds : new Set();
	for (const peer of Array.isArray(peers) ? peers : []) {
		if (!peer || typeof peer !== "object" || Array.isArray(peer)) continue;
		if (peer.self === true) continue;
		if (peer.busy !== false) continue;
		if (peer.boot === true) continue;
		if (typeof peer.bootSession === "string" && peer.bootSession.trim() !== "") continue;
		const pid = Number(peer.pid);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		if (isSubagentRunSessionFile(peer.sessionFile)) continue;
		const sessionId = typeof peer.sessionId === "string" ? peer.sessionId.trim() : "";
		if (sessionId && exclude.has(sessionId)) continue;
		if (cwdReal && canonPath(peer.cwd) !== cwdReal) continue;
		return peer;
	}
	return null;
}

/**
 * 复用投递的幂等键（`mailbox-send --id`）：同一目标 + 同一正文 ⇒ 同一个 id，重试/双投只投一次；
 * 正文或目标变了就是新 id。目标写进 id 是因为读方台账按 id 去重，不给不同收件人共用一把键。
 * @param {{sessionId?:string, pid?:number, text:string}} input
 * @returns {string}
 */
export function reuseDeliveryId(input) {
	const target = input.sessionId ? `sid:${input.sessionId}` : `pid:${Number(input.pid)}`;
	const digest = crypto.createHash("sha256").update(String(input.text ?? ""), "utf8").digest("hex").slice(0, 16);
	return `peer-agent:reuse:${target}:${digest}`;
}

/**
 * 把一个 cwd 的 kickoff 投给已有活会话：**只经 `mailbox-send` CLI**（PLAN §3-4）。
 *
 * 为什么不在本包直接写 `inbox/<pid>/`：mailbox 根的唯一写者是 `pi-mailbox`（`docs/ownership.md` §2，
 * G2 机检）。复用路径要的是「投递」这个动作的语义，不是第二份写格式的实现；`mailbox-send` 就是契约出口，
 * 它顺带负责实例指纹（`--pin`）、幂等 id 与日志。失败一律 fail-soft：返回 `mailbox_missing` /
 * `mailbox_failed`，让调用方自己决定（本包不会因此改走「新建一个会话」，那是两件不同的事）。
 *
 * @param {{text:string, pid:number, sessionId?:string, env?:Record<string,string|undefined>, timeoutMs?:number}} input
 * @returns {{ok:true} | {ok:false, reason:"mailbox_missing"|"mailbox_failed", message:string}}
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
	const targetArgs = sessionId ? ["--session-id", sessionId] : ["--pid", String(pid)];
	const id = reuseDeliveryId({ sessionId: sessionId || undefined, pid, text: input.text });
	try {
		execFileSync(bin, [...targetArgs, "--from", "pi-peer-agent", "--id", id, input.text], {
			env,
			timeout,
			killSignal: "SIGKILL",
			stdio: ["ignore", "ignore", "pipe"],
		});
		return { ok: true };
	} catch (error) {
		const code = /** @type {any} */ (error)?.code;
		const stderr = String(/** @type {any} */ (error)?.stderr ?? "").trim().split("\n")[0];
		if (code === "ENOENT") {
			return { ok: false, reason: "mailbox_missing", message: `mailbox-send not found (${bin})` };
		}
		return {
			ok: false,
			reason: "mailbox_failed",
			message: `mailbox-send failed (${code ?? "error"})${stderr ? `: ${stderr.slice(0, 200)}` : ""}`,
		};
	}
}
