/**
 * pi-presence-contract —— 在线名册（presence）契约的唯一实现（纯 `.mjs` + 手写 `index.d.mts`）。
 *
 * 零 runtime 依赖、零 `@earendil-works/*` 导入：不依赖 pi、不依赖 pi-plugin-kit，也不含任何插件 / 会话语义。
 * 只定义 `<root>/presence/<pid>.json` 契约：根/路径解析（`PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`）、
 * 文件字段与版本、心跳窗口、pid/procStart 判活、labels 解析、GC 判据、原子写与读面。
 * `pi-session-registry`（writer + peer 判据）、`pi-mailbox`、`pi-peer-agent` 与外部 `wechat-gateway` 共用本库。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 名册契约库对外接口版本（规范名 `<面>_API_VERSION`）。破坏性变更必须抬这个常量。 */
export const PRESENCE_API_VERSION = 1;

/** 名册条目里读方真正依赖的必填字段（与 `contractVersion: 2` 的 presence 表一致）。 */
export const PRESENCE_REQUIRED = ["pid", "cwd", "heartbeatAt"];

/** presence 字段契约版本（与 `docs/contract-mailbox.md` 的 `contractVersion` 同值）。 */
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
 * 家目录：`env.HOME` trim 后非空就用它，否则 `os.homedir()`。
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
function homeDir(env = process.env) {
	const fromEnv = typeof env?.HOME === "string" ? env.HOME.trim() : "";
	return fromEnv || os.homedir();
}

/**
 * `~` / `~/x` 展开成 `<home>/x`；只认裸 `~` 与 `~/…`，`~user/x` 与非字符串/空串原样返回（不抛）。
 * @param {unknown} p
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {unknown}
 */
export function expandHome(p, env = process.env) {
	if (typeof p !== "string" || p === "") return p;
	if (p !== "~" && !p.startsWith("~/")) return p;
	const home = homeDir(env);
	return p === "~" ? home : `${home}${p.slice(1)}`;
}

/**
 * 名册根 —— 唯一 owner。解析口径：`PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`。
 * 空白串按未设；`~` / `~/x` 展开（`env.HOME` 优先，否则 `os.homedir`）；默认不跟 `PI_CODING_AGENT_DIR`。
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function registryRoot(env = process.env) {
	const own = env?.PI_MAILBOX_DIR?.trim();
	if (own) return String(expandHome(own, env));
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
 * `<root>/presence/<pid>.json` 的完整路径（写方/读方共用，避免各自拼路径）。
 * @param {number} pid
 * @param {string} [root]
 * @returns {string}
 */
export function presenceFile(pid, root = registryRoot()) {
	return path.join(presenceDir(root), `${pid}.json`);
}

/**
 * `/proc/<pid>/stat` 的一行 → starttime（第 22 字段，index 19）；解析不出来返回 `undefined`。
 * @param {string} raw
 * @returns {string | undefined}
 */
function startTimeOfStat(raw) {
	const rest = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
	return rest[19] || undefined;
}

/**
 * 无 `/proc` 平台的判活：`kill(pid, 0)` 只探测存在性，`EPERM` / `EACCES` 也算活。
 * @param {number} pid
 * @returns {boolean}
 */
function killProbe(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM" || error?.code === "EACCES";
	}
}

/**
 * pid 是否还活着（且不是 pid 复用）：读得到 starttime，并且给了 `start` 时与之一致。
 *
 * 失败口径（判死会让人去抢活主人、删活会话的等待件，所以只认「真的不在」）：
 *   - `EACCES` / `EPERM`（进程在，只是本 uid 读不到它的 `/proc` 项）⇒ `true`；
 *   - `/proc/<pid>` 条目不在但 `kill(pid, 0)` 能确认存在 ⇒ `true`；
 *   - 其余 `/proc` 读失败或 starttime 解析不出 ⇒ `false`。
 * @param {number} pid
 * @param {string} [start] 期望的 starttime；不给就只判进程存在
 * @returns {boolean}
 */
export function pidAlive(pid, start) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	let raw;
	try {
		raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		const code = error?.code;
		if (code === "EACCES" || code === "EPERM") return true;
		if (code === "ENOENT") return killProbe(pid);
		return false;
	}
	const actual = startTimeOfStat(raw);
	if (!actual) return false;
	if (start === undefined || start === null || start === "") return true;
	return actual === start;
}

/**
 * `/proc/<pid>/stat` 第 22 字段（进程 starttime）；非 Linux / 非法 pid / 读不到返回 `undefined`。
 * @param {number} [pid]
 * @returns {string | undefined}
 */
export function readProcStart(pid = process.pid) {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		return startTimeOfStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * 文件/目录的 mtime（毫秒）；`stat` 失败（不存在/读不到）返回 `undefined`（不抛）。
 * @param {string} target
 * @returns {number | undefined}
 */
function fileMtimeMs(target) {
	try {
		return fs.statSync(target).mtimeMs;
	} catch {
		return undefined;
	}
}

/**
 * fsync 一个目录（rename 是元数据操作，不 fsync 目录则掉电后目录项可能没落盘）。
 * 不支持 fsync 目录的文件系统静默跳过。
 * @param {string} dir
 * @returns {void}
 */
function fsyncDir(dir) {
	let fd;
	try {
		fd = fs.openSync(dir, "r");
		fs.fsyncSync(fd);
	} catch {
		/* ignore */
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
 * 原子写一份 JSON（内部原语）：先写 `<file>.<pid>.tmp` 再 rename（同目录内 rename 是原子的）。
 * 单行 JSON + 结尾换行；mode 由调用方指定；`fsyncDir` 时 rename 后 fsync 父目录。
 * 任一步失败返回 `false` 且尽力清掉自己的 tmp，不抛。
 * @param {string} file
 * @param {unknown} value
 * @param {{ mode?: number }} [opts]
 * @returns {boolean}
 */
function writeJsonAtomic(file, value, opts = {}) {
	const tmp = `${file}.${process.pid}.tmp`;
	const writeOpts = typeof opts.mode === "number" ? { mode: opts.mode } : undefined;
	try {
		const dir = path.dirname(file);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, writeOpts);
		fs.renameSync(tmp, file);
		fsyncDir(dir);
		return true;
	} catch {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* 清理也失败：保持原样，不抛 */
		}
		return false;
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
		return JSON.parse(fs.readFileSync(presenceFile(pid, root), "utf8"));
	} catch {
		return null;
	}
}

/**
 * 列在线名册（读方视角的「谁在线」）：只收 `pid` + `cwd` 齐的条目，按心跳过期剔除，坏文件跳过。
 * 缺 heartbeatAt 不算过期（旧写方兼容）。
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
 * 写名册条目（原子写，mode 0644）；返回落盘路径。payload 由调用方按 presence 字段表拼。
 * 失败仍 throw（含 mkdir/写/rename 失败），与旧写方语义一致。
 * @param {number} pid
 * @param {Record<string, unknown>} payload
 * @param {string} [root]
 * @returns {string}
 */
export function writePresenceFile(pid, payload, root = registryRoot()) {
	const file = presenceFile(pid, root);
	const ok = writeJsonAtomic(file, payload, { mode: 0o644 });
	if (!ok) throw new Error(`writePresenceFile: 写入失败 ${file}`);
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
 * 读本会话的可寻址名字：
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

/**
 * 名册卫生：删掉死 pid 的 `<presenceDir>/<pid>.json`，返回删掉的 pid 列表。
 * 判据：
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
		if (now - (fileMtimeMs(full) ?? Date.now()) < DEAD_PRESENCE_AGE_MS) continue;
		try {
			fs.rmSync(full, { force: true });
			if (Number.isInteger(pid) && pid > 0) result.removed.push(pid);
		} catch {
			/* 别的进程刚好在写/删：下一轮再说 */
		}
	}
	return result;
}
