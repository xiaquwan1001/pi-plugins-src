/**
 * state.mjs —— 本服务的落账面：ledger / audit / 配额读数 / presence 只读与 mailbox 投递。
 *
 * 边界（PLAN §4/§6 lane D）：`<agentDir>/state/session-spawn/**` 的唯一写者就是本包。
 * ledger 的用途只有两个：`--list`（本服务拉起过谁）与配额读数（本小时建过几个）。
 * **它不参与幂等判定**：v1 的幂等完全归 hub（PLAN §2.4/§4），本地命中不能当成功凭证。
 * 失败口径跟 pi-plugin-kit 一致：读不到 = 没有（不抛）；写失败只影响这一次落账，不掩盖原始结果。
 *
 * 为什么 presence 也是只读实现而不是 import `pi-mailbox`：本包是零宿主依赖的叶子（PLAN §1），
 * `pi-mailbox/contract` 的 `mailboxRoot()` 口径已写在契约里（D1），这里照同一优先级读，
 * 唯一写动作是「复用活会话时投一条 mailbox 件」——与 `mailbox-send` 同形，不是新的名单。
 */
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { agentDir, expandHome, pidAlive, readJson, rotateLogUnique, writeJsonAtomic } from "pi-plugin-kit";

/** 审计/日志轮转阈值（与 pi-auto / pi-agent-handoff 的旁路日志同值）。 */
export const LOG_MAX_BYTES = 2 * 1024 * 1024;

/** presence 心跳过期窗口（与 `mailbox-send --stale` 默认 90 s 同值）。 */
export const PRESENCE_STALE_MS = 90_000;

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
 * 信箱根（只读口径，与 `pi-mailbox/src/paths.mjs:mailboxRoot()` 一致）：
 * `PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `<home>/.pi/agent/mailbox`。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function mailboxRoot(env = process.env) {
	const home = typeof env?.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : os.homedir();
	const raw =
		env?.PI_MAILBOX_DIR?.trim() ||
		env?.PI_AUTO_MAILBOX_DIR?.trim() ||
		env?.PI_WECHAT_MAILBOX?.trim() ||
		path.join(home, ".pi", "agent", "mailbox");
	const expanded = expandHome(raw, env);
	return typeof expanded === "string" ? expanded : raw;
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
	const file = auditFile(env);
	const line = JSON.stringify({ ts: new Date(now).toISOString(), ...event });
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		rotateLogUnique(file, LOG_MAX_BYTES);
		fs.appendFileSync(file, `${line}\n`);
		return true;
	} catch {
		return false;
	}
}

/**
 * 读 presence 名册（只读）：只收 `pid` + `cwd` 齐、心跳未过期、pid 还活的条目。
 * @param {{env?:Record<string,string|undefined>, now?:number, staleMs?:number}} [opts]
 * @returns {Array<Record<string, any>>}
 */
export function listLivePresence(opts = {}) {
	const env = opts.env ?? process.env;
	const now = typeof opts.now === "number" ? opts.now : Date.now();
	const staleMs = typeof opts.staleMs === "number" ? opts.staleMs : PRESENCE_STALE_MS;
	const dir = path.join(mailboxRoot(env), "presence");
	let names;
	try {
		names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names) {
		const entry = readJson(path.join(dir, name));
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const pid = Number(entry.pid);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		if (typeof entry.cwd !== "string" || !entry.cwd.trim()) continue;
		const beat = Date.parse(String(entry.heartbeatAt ?? "")) || 0;
		if (beat && now - beat > staleMs) continue;
		if (!pidAlive(pid)) continue;
		out.push(entry);
	}
	return out;
}

/**
 * 把一个 cwd 归一成 realpath（不存在/读不到则 `path.resolve`）。presence 的 cwd 与入参 cwd
 * 都走这里比较，否则 `/x/../y` 与 `/y` 算两个工作区。
 * @param {string} p
 * @returns {string}
 */
export function canonPath(p) {
	const text = typeof p === "string" ? p : "";
	if (!text) return "";
	try {
		return fs.realpathSync(expandHome(text));
	} catch {
		return path.resolve(String(expandHome(text)));
	}
}

/**
 * 同一 cwd 里活着的 presence 条目（按 realpath 精确匹配，不做前缀匹配）。
 * @param {Array<Record<string, any>>} entries
 * @param {string} cwdReal
 * @returns {Array<Record<string, any>>}
 */
export function peersInCwd(entries, cwdReal) {
	if (!cwdReal) return [];
	return entries.filter((entry) => canonPath(entry.cwd) === cwdReal);
}

/**
 * 复用目标：同 cwd 且 `busy !== true` 的第一个活会话（PLAN §3-4）。
 * @param {Array<Record<string, any>>} peers
 * @returns {Record<string, any>|null}
 */
export function pickReusablePeer(peers) {
	for (const peer of peers) {
		if (peer.busy === true) continue;
		return peer;
	}
	return null;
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
	if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: "mailbox_failed", message: "no target pid" };
	const bin = (env.PI_SESSION_SPAWN_MAILBOX_BIN ?? "").trim() || "mailbox-send";
	const timeout = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : 20_000;
	try {
		execFileSync(bin, ["--pid", String(pid), "--from", "pi-session-spawn", input.text], {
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
