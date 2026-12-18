/**
 * pi-session-registry —— 在线名册（presence）的唯一零依赖实现面。
 *
 * 本文件是纯 JS（`.mjs`）+ 手写 `registry.d.mts`：发布出口 `pi-session-registry/lib` 要从
 * `node_modules` 被纯 Node 直接 import，所以不 import `pi-plugin-kit`、不 import 宿主 pi。
 * 类型真源是 `registry.d.mts`；改签名两侧一起改。
 *
 * 磁盘布局保持与 pi-mailbox 完全兼容：`<mailboxRoot>/presence/<pid>.json`。根解析优先级照搬
 * `pi-mailbox/src/paths.mjs#mailboxRoot()`：`PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX`
 * > `<agent dir>/mailbox`；取值里的 `~` / `~/x` 展开成 home、空白按未设。注意这里不发出弃用警告
 * （库面零依赖，警告只属于 pi-mailbox 的兼容层）。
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
import os from "node:os";
import path from "node:path";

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
 * `~` / `~/x` 展开成 `<home>/x`（与 pi-mailbox/src/paths.mjs 同式；`~user` 不支持，原样返回）。
 * home 优先取传入 env 的 `HOME`（trim 后非空），否则回落 `os.homedir()` —— 函数式传 env 的语义与 kit `expandHome(p, env)` 一致。
 * @param {string} p
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
function expandHomeTilde(p, env = process.env) {
	const home = (typeof env?.HOME === "string" && env.HOME.trim()) || os.homedir();
	if (p === "~") return home;
	if (p.startsWith("~/")) return path.join(home, p.slice(2));
	return p;
}

/**
 * 名册根 —— 与 `pi-mailbox/src/paths.mjs#mailboxRoot()` 完全一致的解析口径：
 * `PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `<agent dir>/mailbox`。
 * 空白串按未设；`~` / `~/x` 展开成 home；默认不跟 `PI_CODING_AGENT_DIR`。
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function registryRoot(env = process.env) {
	const home = (typeof env?.HOME === "string" && env.HOME.trim()) || os.homedir();
	const own = env?.PI_MAILBOX_DIR?.trim();
	if (own) return expandHomeTilde(own, env);
	const legacyAuto = env?.PI_AUTO_MAILBOX_DIR?.trim();
	if (legacyAuto) return expandHomeTilde(legacyAuto, env);
	const legacyWechat = env?.PI_WECHAT_MAILBOX?.trim();
	if (legacyWechat) return expandHomeTilde(legacyWechat, env);
	return path.join(home, ".pi", "agent", "mailbox");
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
 * pid 还活着吗？EPERM 也算活着（别人的进程）。
 * @param {number} pid
 * @returns {boolean}
 */
export function pidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
	}
}

/**
 * `/proc/<pid>/stat` 第 22 字段（进程 starttime）；非 Linux / 读不到返回 undefined。
 * comm 可能带空格/括号：取最后一个 `)` 之后的字段，那里第 1 个是 state，starttime 是 index 19。
 * @param {number} pid
 * @returns {string | undefined}
 */
export function readProcStart(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const rest = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
		return rest[19] || undefined;
	} catch {
		return undefined;
	}
}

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
 * 把一个 cwd 归一成 realpath（不存在/读不到则 `path.resolve`）。
 * @param {string} p
 * @returns {string}
 */
export function canonPath(p) {
	const text = typeof p === "string" ? p : "";
	if (!text) return "";
	try {
		return fs.realpathSync(expandHomeTilde(text));
	} catch {
		return path.resolve(String(expandHomeTilde(text)));
	}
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
 * 原子写一份 JSON：`<file>.tmp.<pid>.<rand>` → `rename` → fsync 目录。
 * 与 `pi-mailbox/src/contract.mjs#atomicWriteJson` 同形（这里保留零依赖独立副本，不 import kit）。
 * @param {string} file
 * @param {unknown} value
 * @param {{ mode?: number }} [options]
 * @returns {void}
 */
function writePresenceJsonAtomic(file, value, options = {}) {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: options.mode ?? 0o600 });
		fs.renameSync(tmp, file);
	} catch (error) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* ignore */
		}
		throw error;
	}
	fsyncDir(dir);
}

/**
 * @param {string} dir
 * @returns {void}
 */
function fsyncDir(dir) {
	let fd;
	try {
		fd = fs.openSync(dir, "r");
		fs.fsyncSync(fd);
	} catch {
		/* 有的文件系统（/proc、部分 overlay）不支持 fsync 目录：不是致命错误 */
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}
}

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
