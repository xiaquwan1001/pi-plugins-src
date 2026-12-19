/**
 * pi-session-registry —— 在线名册（presence）的唯一实现面（仅依赖零依赖 pi-plugin-kit）。
 *
 * 本文件是纯 JS（`.mjs`）+ 手写 `registry.d.mts`：发布出口 `pi-session-registry/lib` 要从
 * `node_modules` 被纯 Node 直接 import，只依赖零 runtime 依赖的 `pi-plugin-kit`，不 import 宿主 pi。
 * 类型真源是 `registry.d.mts`；改签名两侧一起改。
 *
 * 磁盘布局保持与 pi-mailbox 完全兼容：`<mailboxRoot>/presence/<pid>.json`。根解析优先级照搬
 * `pi-mailbox/src/paths.mjs#mailboxRoot()`：`PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX`
 * > `<agent dir>/mailbox`；取值里的 `~` / `~/x` 展开成 home、空白按未设。注意这里不发出弃用警告
 * （库面仅依赖零依赖 pi-plugin-kit，警告只属于 pi-mailbox 的兼容层）。
 *
 * 判活/扫描/写盘判据逐条对照旧实现（迁移时不许改行为）：
 *   - `readPresence` / `listPresence` ← `pi-mailbox/src/presence.mjs`（坏件 fail-open，90s 过期默认）；
 *   - `writePresenceFile` ← `pi-mailbox/src/contract.mjs`（tmp + rename + fsync 目录，mode 0644）；
 *   - `collectPresenceGarbage` ← `pi-mailbox/src/gc.ts`（死 pid 且 mtime 超 5 分钟宽限；自己的 pid 永不删）；
 *   - `canonPath` / `peersInCwd` / `isSubagentRunSessionFile` / `isDescendantProcess` /
 *     `peerSessionPresence` / `listLivePresence` ← `pi-peer-agent/src/state.mjs`
 *     （`listLivePresence` 另加 `procStart` 与现读比对：有值且不符即剔除，防 pid 复用）。
 */
import fs from "node:fs";
import path from "node:path";

import { canonPath as kitCanonPath, expandHome, pidAlive as kitPidAlive, procStart, writeJsonAtomic } from "pi-plugin-kit";

/** 名册库对外接口版本（规范名 `<面>_API_VERSION`）。破坏性变更必须抬这个常量。 */
export const REGISTRY_API_VERSION = 1;

/** 名册条目里读方真正依赖的必填字段（与 `contractVersion: 2` 的 presence 表一致）。 */
export const PRESENCE_REQUIRED = ["pid", "cwd", "heartbeatAt"];

/** presence 字段契约版本（与 pi-mailbox contract.md 的 `contractVersion` 同值）。 */
export const PRESENCE_CONTRACT_VERSION = 2;

/** writer 扩展的心跳间隔（15s）。 */
export const DEFAULT_HEARTBEAT_MS = 15000;

/** 读方判心跳过期的默认窗口（90s）。 */
export const DEFAULT_STALE_MS = 90000;

/** 死 pid 名册文件的宽限期（5 分钟；只按 pid 死活判，不按心跳新旧）。 */
export const DEAD_PRESENCE_AGE_MS = 300000;

/** 运行期名册清扫的节流间隔（60s）。 */
export const PRESENCE_GC_INTERVAL_MS = 60000;

/**
 * 名册根 —— 唯一 owner（mailbox 侧只转出本函数）。解析口径：
 * `PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `<agent dir>/mailbox`。
 * 空白串按未设；`~` / `~/x` 走 kit `expandHome`（env.HOME 优先，否则 os.homedir）；默认不跟 `PI_CODING_AGENT_DIR`。
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function registryRoot(env = process.env) {
	const own = env?.PI_MAILBOX_DIR?.trim();
	if (own) return String(expandHome(own, env));
	const legacyAuto = env?.PI_AUTO_MAILBOX_DIR?.trim();
	if (legacyAuto) return String(expandHome(legacyAuto, env));
	const legacyWechat = env?.PI_WECHAT_MAILBOX?.trim();
	if (legacyWechat) return String(expandHome(legacyWechat, env));
	return path.join(String(expandHome("~", env)), ".pi", "agent", "mailbox");
}

/**
 * `<root>/presence`：每个交互会话一份 `<pid>.json`。
 * @param {string} [root]
 * @returns {string}
 */
export function presenceDir(root = registryRoot()) {
	return path.join(root, "presence");
}

/**
 * pid 还活着吗？薄包装 kit `pidAlive(pid)`（/proc 读不到 start 时按 kit 口径 EPERM/EACCES 算活，
 * 无 /proc 平台退回 killProbe；与旧实现「EPERM 算活」同式）。
 * @param {number} pid
 * @returns {boolean}
 */
export const pidAlive = (pid) => kitPidAlive(pid);

/**
 * `/proc/<pid>/stat` 第 22 字段（进程 starttime）；非 Linux / 读不到返回 undefined。
 * 薄包装 kit `procStart(pid)`。
 * @param {number} pid
 * @returns {string | undefined}
 */
export const readProcStart = (pid) => procStart(pid);

/**
 * 读 `<root>/presence/<pid>.json`；没有/坏掉返回 null（读方一律 fail-open）。
 * @param {number} pid
 * @param {string} [root]
 * @returns {Record<string, unknown> | null}
 */
export function readPresence(pid, root = registryRoot()) {
	if (!Number.isFinite(pid)) return null;
	try {
		return JSON.parse(fs.readFileSync(path.join(presenceDir(root), `${pid}.json`), "utf8"));
	} catch {
		return null;
	}
}

/**
 * 列在线名册（读方视角的「谁在线」）：只收 `pid` + `cwd` 齐的条目，按心跳过期剔除，坏文件跳过。
 * 与 `pi-mailbox/src/presence.mjs#listPresence` 同式（缺 heartbeatAt 不算过期：旧写方兼容）。
 * @param {string} dir `presence/` 目录（调用方用 presenceDir() 算）
 * @param {{ staleMs?: number, now?: number }} [opts]
 * @returns {Record<string, unknown>[]}
 */
export function listPresence(dir, opts = {}) {
	const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : DEFAULT_STALE_MS;
	const now = Number.isFinite(opts.now) ? opts.now : Date.now();
	let files;
	try {
		files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const out = [];
	for (const file of files) {
		let entry;
		try {
			entry = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
		} catch {
			continue; // 坏件 fail-open：名册坏了不影响读方，只是「谁在线」少一行
		}
		if (!entry || !entry.pid || !entry.cwd) continue;
		const ts = Date.parse(String(entry.heartbeatAt ?? "")) || 0;
		if (ts && now - ts > staleMs) continue;
		out.push(entry);
	}
	return out;
}

/**
 * 列「活的」在线名册：必填字段齐 + 心跳未过期 + pidAlive + 有 `procStart` 时与现读一致。
 * 判据来自 `pi-peer-agent/src/state.mjs#listLivePresence`（`procStart` 比对为名册独立后的加固）。
 * @param {{ env?: Record<string, string | undefined>, root?: string, now?: number, staleMs?: number }} [opts]
 * @returns {Record<string, unknown>[]}
 */
export function listLivePresence(opts = {}) {
	const env = opts.env ?? process.env;
	const now = Number.isFinite(opts.now) ? opts.now : Date.now();
	const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : DEFAULT_STALE_MS;
	const root = typeof opts.root === "string" && opts.root ? opts.root : registryRoot(env);
	const dir = presenceDir(root);
	let names;
	try {
		names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names) {
		let entry;
		try {
			entry = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
		} catch {
			continue; // 半截/坏 JSON：fail-open 跳过
		}
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const pid = Number(entry.pid);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		if (typeof entry.cwd !== "string" || !entry.cwd.trim()) continue;
		const beat = Date.parse(String(entry.heartbeatAt ?? "")) || 0;
		if (beat && now - beat > staleMs) continue;
		if (!pidAlive(pid)) continue;
		if (entry.procStart !== undefined && entry.procStart !== null && entry.procStart !== "") {
			const actual = readProcStart(pid);
			// 读不到现 starttime（非 Linux / 权限）：按未知处理，不误杀；读得到且不同 ⇒ pid 已被复用。
			if (actual !== undefined && String(entry.procStart) !== String(actual)) continue;
		}
		out.push(entry);
	}
	return out;
}

/**
 * 把一个 cwd 归一成 realpath（薄委托 kit `canonPath`，保留既有导出名；不存在/读不到则 `path.resolve`）。
 * @param {string} p
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function canonPath(p, env = process.env) {
	return kitCanonPath(p, env);
}

/**
 * 这份 presence 的 sessionFile 是不是子代理 run 归档（不是平级会话）。
 * 形如 `…/subagent-artifacts/<runId>/run-0/session.jsonl` 或 `…/<runId>/run-<n>/session.jsonl`。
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
 * 读不到 `/proc` / 非 Linux / 爬不到顶一律 false（不猜）。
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
		// comm 可能带空格/括号：ppid 是最后一个 `)` 之后的第 2 个字段。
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
 * 只留真·平级会话的 presence 条目：排除自己、自己拉起的后代进程、子代理 run 归档。
 * @param {Array<Record<string, any>>} entries
 * @param {{ selfPid?: number, excludeDescendants?: boolean }} [opts]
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
 * 选第一个可复用的空闲平级会话（唯一判据面；pi-peer-agent / pi-taskboard 只薄包装调用）。
 *
 * 逐条判据（两消费方合并后的一致口径，弱化/删除任何一条都算行为变更）：
 *   - `self === true`（本会话自己）、`busy !== false`（严格空闲才复用）、`boot === true` / `bootSession` 非空
 *     （自动化托管会话不是 worker）、非法 pid（非正整数）；
 *   - `sessionId` trim 后为空（投递用 `--session-id` 钉实例）、`excludeSessionIds` 命中；
 *   - `sessionFile` 是子代理 run 归档（`isSubagentRunSessionFile`）；
 *   - 给了 `opts.cwd` 时按 realpath 精确匹配（不给则不按 cwd 过滤，由调用方先筛好）。
 *
 * 返回统一形状 `{ pid, sessionId, cwd, labels }`（`labels` 总是数组）；没有命中返回 `null`。
 *
 * @param {Array<Record<string, any>>} peers
 * @param {{ cwd?: string, excludeSessionIds?: Iterable<string>, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ pid: number, sessionId: string, cwd: string, labels: string[] } | null}
 */
export function pickReusablePeer(peers, opts = {}) {
	const env = opts.env ?? process.env;
	const cwdReal = typeof opts.cwd === "string" && opts.cwd.trim() ? canonPath(opts.cwd, env) : "";
	const exclude =
		opts.excludeSessionIds instanceof Set
			? opts.excludeSessionIds
			: new Set(Array.isArray(opts.excludeSessionIds) ? opts.excludeSessionIds : []);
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
		if (!sessionId) continue;
		if (exclude.has(sessionId)) continue;
		if (cwdReal && canonPath(peer.cwd, env) !== cwdReal) continue;
		return {
			pid,
			sessionId,
			cwd: String(peer.cwd ?? ""),
			labels: Array.isArray(peer.labels) ? peer.labels.map((label) => String(label)) : [],
		};
	}
	return null;
}

/**
 * 原子写一份 JSON（薄包装 kit `writeJsonAtomic`）：单行 JSON、mode 默认 0600、rename 后 fsync 目录。
 * kit 失败返回 false，这里保持旧写方语义：失败仍 throw（含 mkdir/写/rename 失败）。
 * @param {string} file
 * @param {unknown} value
 * @param {{ mode?: number }} [options]
 * @returns {void}
 */
const writePresenceJsonAtomic = (file, value, options = {}) => {
	const ok = writeJsonAtomic(file, value, { compact: true, mode: options.mode ?? 0o600, fsyncDir: true });
	if (!ok) throw new Error(`writePresenceJsonAtomic: 写入失败 ${file}`);
};

/**
 * 写名册条目（原子写）；返回落盘路径。payload 由调用方按 presence 字段表拼。
 * @param {number} pid
 * @param {Record<string, unknown>} payload
 * @param {string} [root]
 * @returns {string}
 */
export function writePresenceFile(pid, payload, root = registryRoot()) {
	const file = path.join(presenceDir(root), `${pid}.json`);
	writePresenceJsonAtomic(file, payload, { mode: 0o644 });
	return file;
}

/** 一条标签的规范化形状：`<ns>:<value>`，全小写；总长 ≤64（ns 1-16 + `:` + value 1-47）。 */
const LABEL_PATTERN = /^[a-z][a-z0-9-]{0,15}:[a-z0-9][a-z0-9._-]{0,46}$/;
/** 项目默认标签文件（相对会话 cwd）：一行一条，`#` 注释。 */
const LABELS_FILE = path.join(".pi", "mailbox-target");

/**
 * 标签条数上限：默认不限制（0 = 无限）；`PI_MAILBOX_LABELS_MAX` 设正数才启用。
 * @param {Record<string, string | undefined>} env
 * @returns {number}
 */
function labelsMax(env) {
	const n = Number(env?.PI_MAILBOX_LABELS_MAX ?? "");
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 标签文件读取上限（字节）：默认不限制（0 = 无限）；`PI_MAILBOX_LABELS_FILE_MAX_BYTES` 设正数才启用。
 * @param {Record<string, string | undefined>} env
 * @returns {number}
 */
function labelsFileMaxBytes(env) {
	const n = Number(env?.PI_MAILBOX_LABELS_FILE_MAX_BYTES ?? "");
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 读本会话的可寻址名字（严格照搬 `pi-mailbox/index.ts` 的 labels 语义）：
 * `PI_MAILBOX_LABELS`（逗号分隔，整体覆盖文件）> `<cwd>/.pi/mailbox-target`（一行一条，`#` 注释/空行忽略）。
 * 都没有 = `[]`（`source:"none"`）；非法条目逐条丢弃；设了条数上限时多出来的也进 `dropped`；
 * 标签文件超过上限只读前 N 字节并切到最后一整行（`truncated:true`）。本函数不写日志、不抛。
 * @param {string} cwd
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ labels: string[], source: "env" | "file" | "none", dropped: string[], truncated: boolean }}
 */
export function resolveLabels(cwd, env = process.env) {
	const fromEnv = String(env?.PI_MAILBOX_LABELS ?? "");
	let raw;
	let source = "none";
	let truncated = false;
	if (fromEnv.trim()) {
		// 确定性优先：给了 env 就只看 env（不合并），否则同一个会话在两种来源下会有两种身份。
		source = "env";
		raw = fromEnv.split(",");
	} else {
		let text = null;
		const file = path.join(String(cwd ?? ""), LABELS_FILE);
		try {
			const fileCap = labelsFileMaxBytes(env);
			if (fileCap > 0 && fs.statSync(file).size > fileCap) {
				const buffer = Buffer.alloc(fileCap);
				const fd = fs.openSync(file, "r");
				let read = 0;
				try {
					read = fs.readSync(fd, buffer, 0, buffer.length, 0);
				} finally {
					fs.closeSync(fd);
				}
				text = buffer.subarray(0, read).toString("utf8");
				const lastNewline = text.lastIndexOf("\n");
				if (lastNewline >= 0) text = text.slice(0, lastNewline);
				truncated = true;
			} else {
				text = fs.readFileSync(file, "utf8");
			}
		} catch {
			text = null; // 没有这个文件 = 该来源不存在（不是失败，也不记日志）
		}
		raw = text ? text.split("\n") : [];
		if (text !== null) source = "file";
	}
	const labels = [];
	const dropped = [];
	const labelCap = labelsMax(env);
	for (const line of raw) {
		const value = line.trim().toLowerCase();
		if (!value || value.startsWith("#")) continue; // env 里顺手写的注释同样当噪声跳过
		if (!LABEL_PATTERN.test(value)) {
			dropped.push(line.trim());
			continue;
		}
		if (!labels.includes(value)) labels.push(value);
	}
	if (labelCap > 0 && labels.length > labelCap) dropped.push(...labels.splice(labelCap));
	return { labels, source, dropped, truncated };
}

/** 文件 mtime；取不到按“现在”算（宁可晚删，不可误删）。 */
function mtimeOf(target) {
	try {
		return fs.statSync(target).mtimeMs;
	} catch {
		return Date.now();
	}
}

/**
 * 名册卫生：删掉死 pid 的 `<presenceDir>/<pid>.json`，返回删掉的 pid 列表。
 * 照搬 `pi-mailbox/src/gc.ts#collectPresenceGarbage`：
 *   - 活着的 pid 一律不动（哪怕心跳很旧）；自己的 pid 永不删（`ownPid`）；
 *   - 死 pid 且文件 mtime 早于 `DEAD_PRESENCE_AGE_MS`（5 分钟宽限）才删；
 *   - 文件名不是正整数 pid 的垃圾文件（如 0 字节半截 tmp）按 mtime 过期清掉（不进 `removed`）。
 * @param {string} [dir]
 * @param {number} [now]
 * @param {(pid: number) => boolean} [isAlive]
 * @param {number} [ownPid]
 * @returns {{ removed: number[], inspected: number }}
 */
export function collectPresenceGarbage(dir = presenceDir(), now = Date.now(), isAlive = pidAlive, ownPid = process.pid) {
	const result = { removed: [], inspected: 0 };
	let names;
	try {
		names = fs.readdirSync(dir);
	} catch {
		return result;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const pid = Number(name.slice(0, -".json".length));
		result.inspected += 1;
		const full = path.join(dir, name);
		if (Number.isInteger(pid) && pid > 0) {
			if (pid === ownPid || isAlive(pid)) continue;
		}
		if (now - mtimeOf(full) < DEAD_PRESENCE_AGE_MS) continue;
		try {
			fs.rmSync(full, { force: true });
			if (Number.isInteger(pid) && pid > 0) result.removed.push(pid);
		} catch {
			/* 别的进程刚好在写/删：下一轮再说 */
		}
	}
	return result;
}
