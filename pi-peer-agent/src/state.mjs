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
import crypto from "node:crypto";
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
 * 这份 presence 的 sessionFile 是不是**子代理 run 归档**（不是平级会话）。
 *
 * 形如 `<parent>/subagent-artifacts/<runId>/run-0/session.jsonl`，或 `<sessionFile 同名目录>/<runId>/run-<n>/session.jsonl`。
 * pi-subagents 的子代理跑在自己的进程里（`node ... subagent-runner-bootstrap.ts`），cwd 常常与本会话相同，
 * 也会进 presence —— 它不是「同一工作区里另一个平级会话」，报它等于**提醒自己**
 * （2026-12-14：/tree 回退重发时冲出来的那条积压通报就是这么来的）。
 * @param {unknown} file
 * @returns {boolean}
 */
export function isSubagentRunSessionFile(file) {
	const text = typeof file === "string" ? file : "";
	if (!text) return false;
	return text.split(path.sep).some((part) => part === "subagent-artifacts" || /^run-\d+$/.test(part));
}

/**
 * `pid` 是不是 `ancestorPid` 的后代（Linux `/proc/<pid>/stat` 的 ppid 链，最多爬 `depth` 层）。
 *
 * 用「后代」判据的原因：本会话自己拉起的辅助进程（子代理 runner、临时 `pi --mode rpc` 探针）
 * 同 cwd、独立 pid、也会进 presence，但它们不是平级会话。读不到 `/proc` / 非 Linux / 爬不到顶
 * 一律 `false`（**不猜**：宁可按平级处理，也不要漏掉真人开的第二个会话）。
 * @param {number} pid
 * @param {number} ancestorPid
 * @param {number} [depth]
 * @returns {boolean}
 */
export function isDescendantProcess(pid, ancestorPid, depth = 16) {
	let current = Number(pid);
	const target = Number(ancestorPid);
	if (!Number.isInteger(current) || current <= 0) return false;
	if (!Number.isInteger(target) || target <= 0) return false;
	if (current === target) return false;
	for (let hop = 0; hop < depth; hop += 1) {
		let stat;
		try {
			stat = fs.readFileSync(`/proc/${current}/stat`, "utf8");
		} catch {
			return false;
		}
		// comm 可能带空格/括号：ppid 是**最后一个** `)` 之后的第 2 个字段。
		const close = stat.lastIndexOf(")");
		if (close < 0) return false;
		const fields = stat.slice(close + 1).trim().split(/\s+/);
		const ppid = Number(fields[1]);
		if (!Number.isInteger(ppid) || ppid <= 0) return false;
		if (ppid === target) return true;
		if (ppid === current || ppid === 1) return false;
		current = ppid;
	}
	return false;
}

/**
 * 只留**真·平级会话**的 presence 条目：排除自己、自己拉起的后代进程、子代理 run 归档。
 *
 * 读侧（通报观察器）与写侧（`spawn()` 的 peers / 复用目标）共用这一份判据，避免两处各写一遍
 * 然后漂。`excludeDescendants:false` 只给「如实盘点进程」的排障面用。
 * @param {Array<Record<string, any>>} entries
 * @param {{selfPid?:number, excludeDescendants?:boolean}} [opts]
 * @returns {Array<Record<string, any>>}
 */
export function peerSessionPresence(entries, opts = {}) {
	const selfPid = Number(opts.selfPid ?? process.pid);
	const excludeDescendants = opts.excludeDescendants !== false;
	return (Array.isArray(entries) ? entries : []).filter((entry) => {
		const pid = Number(entry?.pid);
		if (!Number.isInteger(pid) || pid <= 0) return false;
		if (pid === selfPid) return false;
		if (isSubagentRunSessionFile(entry?.sessionFile)) return false;
		if (excludeDescendants && isDescendantProcess(pid, selfPid)) return false;
		return true;
	});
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
