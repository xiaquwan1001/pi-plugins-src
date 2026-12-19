/**
 * pi-plugin-kit —— pi 插件共用的叶子工具（纯 Node、零宿主 import、几乎零状态：唯一例外是
 * `claimSettleDispatch()` 的进程级仲裁槽，理由写在那段注释里）。
 *
 * 为什么单独成包：`agentDir` / 原子写 / 审计轮转 / `/proc` starttime 这几件事在四个插件里各写过一份，
 * 已经漂移过（pi-auto 的 audit.log 一度没轮转；`/proc stat` 解析两处各写一次）。这里只收**没有语义争议**
 * 的工具；有产品口径的（比如 mailbox 的投递、session-integrity 的 owner 协议）留在各自包里。
 *
 * 失败口径统一：**一律不抛**。读/写/轮转/判活失败只是「这次没做成」，调用方按少一次动作处理。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * pi 的 agent 目录：`PI_CODING_AGENT_DIR`（去空白）优先，否则 `<home>/.pi/agent`。
 * `home` 取 `env.HOME`，没有就用 `os.homedir()`。纯函数，不缓存（测试可传 env）。
 *
 * @param {NodeJS.ProcessEnv} [env] 默认 `process.env`
 * @returns {string} 永远返回一个路径（不会失败）
 */
export function agentDir(env = process.env) {
	const fromEnv = typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
	if (fromEnv) return fromEnv;
	return path.join(homeDir(env), ".pi", "agent");
}

/**
 * 家目录：`env.HOME` trim 后非空就用它，否则 `os.homedir()`。`agentDir()` 与 `expandHome()` 共用这一处，
 * 免得「`~` 指哪个目录」在 kit 内部先分叉。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
function homeDir(env = process.env) {
	const fromEnv = typeof env?.HOME === "string" ? env.HOME.trim() : "";
	return fromEnv || os.homedir();
}

/**
 * `~` / `~/x` 展开成 `<home>/x`（`home` 取 `env.HOME` trim 后非空，否则 `os.homedir()`）。
 *
 * 只认裸 `~` 与 `~/…`：`~user/x` 是另一个用户的家目录，本机不知道 ⇒ **原样返回**；非字符串 / 空串也原样返回
 * （`undefined` 进来就是 `undefined`，调用方按「没写」处理）。不抛。
 *
 * @overload
 * @param {string} p
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
/**
 * @overload
 * @param {unknown} p
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {unknown}
 */
/**
 * @param {unknown} p
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {unknown} 入参本身（不需要展开或不是字符串时），否则展开后的绝对路径
 */
export function expandHome(p, env = process.env) {
	if (typeof p !== "string" || p === "") return p;
	if (p !== "~" && !p.startsWith("~/")) return p;
	const home = homeDir(env);
	return p === "~" ? home : `${home}${p.slice(1)}`;
}

/**
 * 把路径归一成 realpath：`~`/`~/…` 先按 `env.HOME`（否则 `os.homedir()`）展开，
 * 再 `fs.realpathSync`；路径不存在/读不到则退回 `path.resolve`。空串/非字符串返回 `""`。不抛。
 *
 * @overload
 * @param {string} p
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
/**
 * @overload
 * @param {unknown} p
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
/**
 * @param {unknown} p
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {string}
 */
export function canonPath(p, env = process.env) {
	const text = typeof p === "string" ? p : "";
	if (!text) return "";
	const expanded = /** @type {string} */ (expandHome(text, env));
	try {
		return fs.realpathSync(expanded);
	} catch {
		return path.resolve(expanded);
	}
}

/**
 * 读一份 JSON。文件不存在 / 解析失败 / 读失败都返回 `undefined`（不抛）。
 *
 * @template T
 * @param {string} file
 * @returns {T | undefined}
 */
export function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * 原子写一份 JSON：先写 `<file>.<pid>.tmp` 再 rename（同目录内 rename 是原子的）。
 * tmp 名带 pid：两个进程写同一个目标（`timers/<pid>.json` 由各自 pid 区分，但 `state.json` 这类可能被并发写）
 * 时不再互相覆盖对方的半截文件；失败路径清掉的也是自己那一份，不会删掉别人的。
 * 任一步失败都返回 `false`，并且不留下 `.tmp`（失败路径会尽力清理）。成功返回 `true`。
 *
 * `mode` 可选：调用方要 0600 这类权限时传 `{ mode: 0o600 }`（不传就沿用进程 umask，别在这里硬编码）。
 * `compact` 可选：`true` 写单行 JSON（仍带结尾换行）；不传按 pretty（2 空格缩进）。默认行为与旧版一致。
 * `fsyncDir` 可选：`true` 时 rename 后 fsync 父目录（掉电后目录项不丢；文件系统不支持时静默跳过）。
 *
 * @param {string} file
 * @param {unknown} value
 * @param {{mode?: number, compact?: boolean, fsyncDir?: boolean}} [opts]
 * @returns {boolean}
 */
export function writeJsonAtomic(file, value, opts = {}) {
	const tmp = `${file}.${process.pid}.tmp`;
	const writeOpts = typeof opts.mode === "number" ? { mode: opts.mode } : undefined;
	try {
		const dir = path.dirname(file);
		fs.mkdirSync(dir, { recursive: true });
		const text = opts.compact ? `${JSON.stringify(value)}\n` : `${JSON.stringify(value, null, 2)}\n`;
		fs.writeFileSync(tmp, text, writeOpts);
		fs.renameSync(tmp, file);
		if (opts.fsyncDir) fsyncDir(dir);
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
 * fsync 一个目录（rename 是元数据操作，不 fsync 目录则掉电后目录项可能没落盘）。
 * 有的文件系统（/proc、部分 overlay）不支持 fsync 目录：失败不是致命错误，静默跳过。
 *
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
 * 原子写一份**文本**：先写同目录 tmp 再 rename（同目录内 rename 是原子的）。
 *
 * 与 `writeJsonAtomic` 的区别：内容按原样写入（不做 JSON 序列化/包裹），并可为文件与新建目录分别指定 mode。
 * 失败口径同 kit：任一步失败返回 `false` 且尽力清掉 tmp，不抛（成功返回 `true`）。
 *
 * tmp 名带 pid + 时间 + 随机后缀：同进程/跨进程并发写同一目标时互不覆盖，失败清理只删自己那一份。
 * `opts.mode` 落到文件（如 `0o644`）；`opts.dirMode` 落到新建目录（如 `0o700`）；不传均沿用进程 umask。
 *
 * @param {string} file
 * @param {string} text
 * @param {{mode?: number, dirMode?: number}} [opts]
 * @returns {boolean}
 */
export function writeFileAtomic(file, text, opts = {}) {
	const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	const writeOpts = typeof opts.mode === "number" ? { encoding: "utf8", mode: opts.mode } : { encoding: "utf8" };
	try {
		fs.mkdirSync(path.dirname(file), typeof opts.dirMode === "number" ? { recursive: true, mode: opts.dirMode } : { recursive: true });
		fs.writeFileSync(tmp, text, writeOpts);
		fs.renameSync(tmp, file);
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

/** 审计/日志轮转的默认阈值（2 MiB，与 pi-mailbox 的 `LOG_MAX_BYTES` 同值）。 */
export const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 单代轮转：文件超过 `maxBytes` 就 rename 成 `<file>.1`（旧 `.1` 被覆盖），否则不动。
 * 文件不存在 / stat 失败 / rename 失败都返回 `false`；没有超阈值也返回 `false`。轮转过返回 `true`。
 *
 * @param {string} file
 * @param {number} [maxBytes]
 * @returns {boolean}
 */
export function rotateLog(file, maxBytes = DEFAULT_LOG_MAX_BYTES) {
	try {
		if (!(fs.statSync(file).size > maxBytes)) return false;
		fs.renameSync(file, `${file}.1`);
		return true;
	} catch {
		return false;
	}
}

/** 轮转出来的历史文件（`<file>.<pid>`）的保留期：留一周够追现场，不能无界长。 */
const DEFAULT_ROTATED_KEEP_MS = 7 * 86_400_000;

/**
 * 多进程同写用的轮转：超过 `maxBytes` 就把当前文件 rename 到**带 pid 的唯一名字**（`<file>.<pid>`）。
 *
 * 边界：**同 pid 只留最近一代**。同一个进程再次轮转时 `.<pid>` 已经存在，rename 会盖掉自己上一代；
 * 跨进程则互不覆盖（每个 pid 一个名字）。要逐代留档得换成 `.<pid>.<序号>`，目前两个调用点都是「过了阈值
 * 就断代」的旁路日志，接受这个上限。
 *
 * 为什么不能沿用上面的 `rotateLog()`（单代 `.1`）：全局旁路日志（`state/auto/audit.log`、
 * `state/reload-queue/audit.log`）是所有会话共写的，A 刚 rename 出的 `.1` 会被 B 的下一次 rename 直接覆盖
 * —— 同一批证据丢掉一半。这里谁都不覆盖谁：唯一名 + 顺手清掉旧覆盖式留下的 `.1` + 按保留期 prune `.<pid>`。
 *
 * **与 `pi-mailbox/src/log.mjs:rotateLog` 同语义**：那一份因「契约出口零 `pi-plugin-kit` 运行时依赖」
 * （`pi-mailbox/src/presence.mjs:13`）而留在自己包里，不做回流；两处口径要一起改。
 *
 * `now` 是参数不是函数内 `Date.now()`：保留期判据要能被测试注入（生产调用点不传，取当前时刻）。
 *
 * 文件不存在 / 没超阈值 / rename 失败（别的进程刚轮转过）都返回 `false`，不抛；真的轮转了返回 `true`。
 *
 * @param {string} file
 * @param {number} [maxBytes]
 * @param {number} [keepMs] `.<pid>` 历史文件的保留期，默认 7 天
 * @param {number} [now] 判定保留期的当前时刻（毫秒），默认 `Date.now()`
 * @returns {boolean}
 */
export function rotateLogUnique(file, maxBytes = DEFAULT_LOG_MAX_BYTES, keepMs = DEFAULT_ROTATED_KEEP_MS, now = Date.now()) {
	let size;
	try {
		size = fs.statSync(file).size;
	} catch {
		return false; // 文件还不存在（或读不到）：没得轮转
	}
	if (size <= maxBytes) return false;
	try {
		fs.renameSync(file, `${file}.${process.pid}`);
	} catch {
		return false; // 别的进程刚轮转过：这一代已经被它搬走 / 搬不动
	}
	try {
		fs.rmSync(`${file}.1`, { force: true }); // 旧覆盖式轮转的残留
	} catch {
		/* 清不掉就算了：不是本次轮转的前提 */
	}
	pruneRotatedLogs(file, keepMs, now);
	return true;
}

/**
 * 清掉 `.<pid>` 历史里 `mtime` 早于 `now - keepMs` 的那些。只认「`<basename>.<纯数字>`」：别人的 tmp、
 * `.1` 与目标文件本身都不在清理范围内（`.1` 由 `rotateLogUnique` 单独清）。读不到的条目跳过，不抛。
 *
 * @param {string} file
 * @param {number} keepMs
 * @param {number} now
 * @returns {void}
 */
function pruneRotatedLogs(file, keepMs, now) {
	const dir = path.dirname(file);
	const prefix = `${path.basename(file)}.`;
	let names;
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.startsWith(prefix) || !/^\d+$/.test(name.slice(prefix.length))) continue;
		const full = path.join(dir, name);
		try {
			if (now - fs.statSync(full).mtimeMs < keepMs) continue;
			fs.rmSync(full, { force: true });
		} catch {
			/* 清不掉就留着：不是本次轮转的前提 */
		}
	}
}

/**
 * 追加一行审计（JSONL：`ts` 在最前，其余字段按 `fields` 原序）：建目录（递归）→
 * `rotateLogUnique(file, maxBytes)` → 追加 `JSON.stringify({ ts, ...fields }) + "\n"`。
 * 任何一步失败都返回 `false`，不抛（审计失败绝不影响调用方）。
 *
 * `now` 由参数注入（默认当前时刻）：保留期/时间戳要能被测试固定。
 *
 * @param {string} file
 * @param {Record<string, any>} [fields]
 * @param {{ maxBytes?: number, now?: Date | number | string }} [opts]
 * @returns {boolean}
 */
export function appendAuditLine(file, fields = {}, opts = {}) {
	const maxBytes = opts.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		rotateLogUnique(file, maxBytes);
		const now = opts.now === undefined ? new Date() : new Date(opts.now);
		fs.appendFileSync(file, `${JSON.stringify({ ts: now.toISOString(), ...fields })}\n`);
		return true;
	} catch {
		return false;
	}
}

/**
 * 进程的 starttime（`/proc/<pid>/stat` 第 22 字段，开机以来的 clock tick 数）。
 * `comm` 可能含空格/括号，所以取**最后一个** `)` 之后的字段：那里第 1 个是 state（第 3 字段），
 * starttime 是第 22 字段 ⇒ index 19。非 Linux / pid 非法 / 读失败一律 `undefined`。
 *
 * @param {number} [pid] 默认本进程
 * @returns {string | undefined}
 */
export function procStart(pid = process.pid) {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		return startTimeOfStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * `/proc/<pid>/stat` 的一行 → starttime；解析不出来返回 `undefined`。
 * @param {string} raw
 * @returns {string | undefined}
 */
function startTimeOfStat(raw) {
	const rest = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
	return rest[19] || undefined;
}

/**
 * 无 `/proc` 平台的判活：`kill(pid, 0)` 只探测存在性，`EPERM`/`EACCES` 也算活。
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
 *   - `ESRCH` / `/proc/<pid>` 条目不在且 `kill(pid, 0)` 也确认不在 ⇒ `false`；
 *   - `EACCES` / `EPERM`（进程在，只是本 uid 读不到它的 `/proc` 项）⇒ `true`：存在性已被内核确认，
 *     starttime 证明不了 ⇒ 给了 `start` 也按活处理；
 *   - `/proc/<pid>` 条目不在但 `kill(pid, 0)` 能确认存在（例如没有 `/proc` 的平台）⇒ `true`：
 *     同样**证明不了 starttime**，给了 `start` 也只能按活处理。
 *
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
 * POSIX 单引号转义（拼 shell 命令用）。
 *
 * @param {string} value
 * @returns {string}
 */
export function shellQuote(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * 「多久之后」相对时长解析（`auto_timer` 与 `PI_AUTO_IDLE_NUDGE` 共用一份口径）。
 *
 * 只吃相对时长；绝对时点请用 systemd timer + `mailbox-send`（不要在会话里挂一个跨进程的钟）。
 * 中文/英文单位都收，全角字符先归一化、开头的 `+` 去掉、大小写不敏感；认不出来直接抛（编程错误，不静默）。
 *
 * @param {string} raw
 * @param {Date} [now] 默认现在
 * @returns {Date}
 */
export function parseAfter(raw, now = new Date()) {
	const s = String(raw ?? "")
		.trim()
		.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.replace(/^\+/, "")
		.toLowerCase();
	const m =
		/^(\d+)\s*(毫秒|秒钟|秒|分钟|分|小时|钟头|天|ms|s|sec|secs|second|seconds|min|mins|minute|minutes|m|h|hr|hrs|hour|hours|d|day|days)$/.exec(
			s,
		);
	if (!m) throw new Error(`认不出时长：${raw}（例：25m / 90s / 2h / 150min）`);
	const n = Number(m[1]);
	const u = m[2];
	const ms = /^(ms|毫秒)/.test(u)
		? 1
		: /^(s|sec|second)/.test(u) || /秒/.test(u)
			? 1_000
			: /^(m|min|minute)/.test(u) || /分/.test(u)
				? 60_000
				: /^(h|hr|hour)/.test(u) || /小时|钟头/.test(u)
					? 3_600_000
					: 86_400_000;
	return new Date(now.getTime() + n * ms);
}

/**
 * 严格时长解析：`<正整数><单位>` → 毫秒；认不出返回 `null`（不抛）。
 *
 * 口径（与 taskboard `boot.mjs` 迁入前逐字一致，是窄口径，不是 `parseAfter` 的宽松口径）：
 * 只吃 `^(\d+)(s|m|h|d)$`（大小写不敏感，允许首尾空白因 `trim()`，**不**吃内部空格/中文/全角/前导 `+`/`min` 这类长单位）；
 * `0s` → `0`；乘出来不是安全整数的（溢出）→ `null`。
 *
 * @param {unknown} text
 * @returns {number | null}
 */
export function parseDurationMs(text) {
	const match = /^(\d+)(s|m|h|d)$/i.exec(String(text ?? "").trim());
	if (!match) return null;
	const unit = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }[match[2].toLowerCase()];
	const value = Number(match[1]) * unit;
	return Number.isSafeInteger(value) ? value : null;
}

/**
 * 一次性定时器：`ms < 0` 视为 0，句柄 `unref()`（后台提醒不拖住进程退出）。
 * 返回 `setTimeout` 句柄，取消用 `clearTimeout`。
 *
 * @param {number} ms
 * @param {() => void} fn
 * @returns {ReturnType<typeof setTimeout>}
 */
export function once(ms, fn) {
	const handle = setTimeout(fn, Math.max(0, Number(ms) || 0));
	handle.unref?.();
	return handle;
}

/**
 * 不拖住进程退出（`setTimeout` / `setInterval` 句柄都认；空值安全）。
 *
 * @param {{ unref?: () => void } | undefined | null} [handle]
 * @returns {void}
 */
export function unref(handle) {
	handle?.unref?.();
}

/**
 * 周期轮询（`intervalMs` 下限 1ms，句柄一律 `unref()`）。取消用 `cancel(handle)`。
 *
 * @param {number} intervalMs
 * @param {() => void} fn
 * @returns {ReturnType<typeof setTimeout>}
 */
export function every(intervalMs, fn) {
	const handle = setInterval(fn, Math.max(1, intervalMs));
	unref(handle);
	return handle;
}

/**
 * 取消句柄（`setTimeout` / `setInterval` 都认，Node 里 `clearTimeout` 对两者等价；空值安全）。
 *
 * @param {ReturnType<typeof setTimeout> | undefined | null} [handle]
 * @returns {void}
 */
export function cancel(handle) {
	if (handle) clearTimeout(handle);
}

/**
 * 定时器回调的兜底闸（2026-12-09 事故：pi 会话被残留句柄带崩）。
 *
 * 捕获 `fn` 抛出的任何异常并交给 `onError(error)`（缺省空操作）；`onError` 自己再抛也吞掉，
 * 保证异常绝不抛回定时器回调（宿主会把「旧 ctx 被访问」当致命错误直接杀进程）。
 *
 * @param {() => void} fn
 * @param {(error: unknown) => void} [onError]
 * @returns {void}
 */
export function guard(fn, onError) {
	try {
		fn();
	} catch (error) {
		try {
			onError?.(error);
		} catch {
			/* 兜底回调自己抛错也不许外泄 */
		}
	}
}

/**
 * 本地日历日 `YYYY-MM-DD`（按天计数的口径；别用 UTC 的 `toISOString`）。
 *
 * @param {Date} [d] 默认现在
 * @returns {string}
 */
export function localDate(d = new Date()) {
	const off = d.getTimezoneOffset() * 60_000;
	return new Date(d.getTime() - off).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- 进程身份 / 「被拉起 / 被托管」口径

/**
 * 本进程是不是子进程（pi-subagents 的 async runner 一类）：子进程不注册工具/命令、也不算「有人在看」。
 *
 * 六个 marker 与 `pi-agent-handoff/src/config.ts:inChildProcess` **逐条一致**（此前两份手抄：
 * `pi-auto/src/kit/paths.ts` + `pi-agent-handoff/src/config.ts`；`config.ts:64` 注释声称的
 * 「`gate.sh` 做两处名单文本对拍」并不存在，所以只能靠这里单点）。
 *
 * 判据细节（照抄现状，不改语义）：
 * - `PI_SUBAGENT_CHILD` / `PI_ASYNC_NATIVE_RUNNER` 只认字面 `"1"`（`"true"` 不算）；
 * - `PI_SUBAGENT_DEPTH` / `PI_FABRIC_DEPTH` 只要 `Number(v) >= 1`（`"0"` / 非数字都不算）；
 * - `PI_FABRIC_AGENT_NAME` / `PI_SUBAGENT_PARENT_SESSION` **非空即真**（不 trim：空白串也算，与源实现一致）。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {boolean}
 */
export function inChildProcess(env = process.env) {
	const depthAtLeastOne = (value) => Number(value ?? "") >= 1;
	const markers = [
		["PI_SUBAGENT_CHILD", (value) => value === "1"],
		["PI_SUBAGENT_DEPTH", depthAtLeastOne],
		["PI_FABRIC_DEPTH", depthAtLeastOne],
		["PI_FABRIC_AGENT_NAME", (value) => Boolean(value)],
		["PI_SUBAGENT_PARENT_SESSION", (value) => Boolean(value)],
		["PI_ASYNC_NATIVE_RUNNER", (value) => value === "1"],
	];
	return markers.some(([name, isChild]) => isChild(env?.[name]));
}

/** 「被自动化拉起」的读侧白名单：`PI_HUB_BOOT` 是唯一的开关位（只认 `"1"`，有生产者）；
 *  其余四个是历史兼容名（值本身就是 id/路径，**非空即真**）。与 `pi-agent-handoff/src/config.ts` 的
 *  `BOOT_ENV` 同名同序（唯一实现；`pi-mailbox/index.ts` 直接调本函数，2026-12-11 起不再手抄）。 */
const BOOT_ENV = ["PI_HUB_BOOT", "PI_AUTO_SESSION_ID", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"];

/** 只设了开关位、没给显式 id 时的固定会话名（hub 开机拉起的会话都叫这个）。 */
const HUB_BOOT_SESSION = "hub-boot";

/**
 * 「这个会话是自动化拉起的吗、叫什么名字」—— 两份字段都要，因为消费方口径不同：
 * `boot` 是**要不要跳过它**（发送方默认不打扰自动化会话），`bootSession` 是**它叫什么**。
 *
 * - `boot`：五个名字任一命中（`PI_HUB_BOOT` 只认 `"1"`，其余四个 trim 后非空即真）。
 * - `bootSession`：`PI_BOOT_SESSION_ID`（trim 后非空）优先；只有 `PI_HUB_BOOT="1"` 时用固定名
 *   `"hub-boot"`；都没有 = `null`（不认识的名字不编名字 —— `PI_AUTO_SESSION_ID` 等只判 boot）。
 *   空串/空白串当没写：否则会出现「`boot:false` 却有 bootSession」的自相矛盾记录。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {{ boot: boolean, bootSession: string | null }}
 */
export function bootMarker(env = process.env) {
	const textOf = (name) => {
		const value = env?.[name];
		return typeof value === "string" ? value.trim() : "";
	};
	const boot = BOOT_ENV.some((name) => (name === "PI_HUB_BOOT" ? textOf(name) === "1" : Boolean(textOf(name))));
	const hubBoot = textOf("PI_HUB_BOOT") === "1";
	const bootSession = textOf("PI_BOOT_SESSION_ID") || (hubBoot ? HUB_BOOT_SESSION : null);
	return { boot, bootSession };
}

/** 读一次可能抛异常的属性（旧 ctx 在会话被替换后**一碰就抛**，所以每处访问各包一次）。 */
function safeRead(fn) {
	try {
		return fn();
	} catch {
		return undefined;
	}
}

/** 取不到的字符串一律给 `null`（不给 `""` / `"unknown"` / `"__global__"` 这类包内自造的兜底）。 */
function textOrNull(value) {
	return typeof value === "string" && value ? value : null;
}

/**
 * 会话身份（跨包唯一取法）：`pid` / `sessionId` / `sessionFile` / `cwd` / `boot` / `bootSession`。
 *
 * 此前四种取法、三种空值兜底（`getSessionId()` 直写 / `?? ""` / `?? "__global__"` / 可选链），
 * `cwd` 又有 `sessionManager.getCwd() || ctx.cwd` 与 `ctx.cwd` 两套 —— 这里按 mailbox 的写实口径统一
 * （`getCwd()` 优先，空了退回 `ctx.cwd`），空值统一 `null`，跨包比较才有同一个口径。
 *
 * **任何一处属性访问都可能抛**（旧 ctx 失效）：逐个 `try/catch`，拿不到就是 `null`，本函数永不抛。
 *
 * @param {unknown} ctx pi 的 extension context（只按鸭子类型读，不 import 宿主类型）
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 只用于 `boot`/`bootSession`，默认 `process.env`
 * @returns {{ pid: number, sessionId: string | null, sessionFile: string | null, cwd: string | null,
 *   boot: boolean, bootSession: string | null }}
 */
export function sessionIdentity(ctx, env = process.env) {
	const marker = bootMarker(env);
	const sessionManager = safeRead(() => ctx?.sessionManager);
	return {
		pid: process.pid,
		sessionId: textOrNull(safeRead(() => sessionManager?.getSessionId?.())),
		sessionFile: textOrNull(safeRead(() => sessionManager?.getSessionFile?.())),
		cwd: textOrNull(safeRead(() => sessionManager?.getCwd?.())) ?? textOrNull(safeRead(() => ctx?.cwd)),
		boot: marker.boot,
		bootSession: marker.bootSession,
	};
}

/** 投递时机的合法写法（大小写/连字符/下划线都收；其余一律当没写）。 */
function normalizeDeliverAs(raw) {
	const value = String(raw ?? "")
		.trim()
		.toLowerCase();
	if (value === "steer") return "steer";
	if (value === "followup" || value === "follow-up" || value === "follow_up") return "followUp";
	return undefined;
}

/**
 * 这条消息什么时候进上下文（`"steer"` = 下一次 LLM 调用前插进去；`"followUp"` = 等本轮收尾）。
 *
 * 优先级：消息自带 `deliverAs` > `PI_MAILBOX_DELIVER` > `"steer"`（pi 的默认口径）。
 * 写错的值一律当没写、逐级回退，**绝不抛也不吞消息**（老写方没有这个字段，读方升级不能让它丢件）。
 * 与 `pi-mailbox/src/delivery.ts:resolveDeliverAs` **逐条一致**（此前两处兜底：wake 侧缺省 `steer`、
 * mailbox 侧读 env）。
 *
 * @param {{ deliverAs?: unknown } | null | undefined} message
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {"steer" | "followUp"}
 */
export function deliverAsOf(message, env = process.env) {
	const fromMessage = safeRead(() => normalizeDeliverAs(message?.deliverAs));
	return fromMessage ?? normalizeDeliverAs(env?.PI_MAILBOX_DELIVER) ?? "steer";
}

/**
 * 同批唤醒的合并抬头（`pi-mailbox` 的 `planDelivery()` 与 pi-auto 的 `mergeWakes()` 历史上是同一条文案）。
 * 抬头自己带来源标签 `【pi:batch】`（合并是 kit 层的事，不属于某个插件的语义），条数写在人话里。
 * @param {number} count
 * @returns {string}
 */
function mergeBatchHeader(count) {
	return `【pi:batch】同批 ${count} 条（同一轮到点的几条），按序处理：`;
}

/**
 * 同批合并 / 同 key 去重 / 批级投递时机 —— 纯函数（不改入参、不碰盘、不读 env、零宿主依赖）。
 *
 * 规则（两条消费方的现状口径，S1 单点化；语义以现状为准，不新增能力）：
 *   1. **同来源**：只有 `isSource(item)` 为真的条目参与合并与去重；其余条目原样逐条（`singles`）。
 *   2. **同 key 只留最新**：来源条目且 `keyOf(item)` 非空时，同 key 多条目只留一条 ——
 *      先比 `tsOf()` 解析出的时刻（大的更新），**相等或解析不出**时比 `orderOf()`（大的更新；
 *      mailbox 传文件名（毫秒前缀 ⇒ 字典序=时间序），pi-auto 传队列下标）。落选者进 `dropped`，
 *      带 `dedupe:<key>` 理由（与 mailbox 的 `logs/dropped.log` 口径一字不差）。
 *   3. **整批时机取保守口径**：批里只要有一条 `deliverAsOf(item) === "followUp"`，整批 `followUp`；
 *      全 `steer` 才 `steer`。按「最后一条」定会把 pi-auto `handoff` 的「等本轮收尾」抬成「插进当前轮」。
 *   4. **至少两条才合并**：批里只剩一条时不包装（原文直投），`merged` 为 `null`。
 *
 * 返回的 `batch` / `singles` 都保持入参里的相对顺序（去重只删条目、不改顺序）。
 *
 * @template T
 * @param {T[]} items
 * @param {{
 *   source?: string,
 *   fromOf?: (item: T) => string | null | undefined,
 *   isSource?: (item: T) => boolean,
 *   keyOf?: (item: T) => string | null | undefined,
 *   tsOf?: (item: T) => string | null | undefined,
 *   textOf?: (item: T) => string | null | undefined,
 *   deliverAsOf?: (item: T) => string | null | undefined,
 *   orderOf?: (item: T, index: number) => number | string,
 * }} [opts] `source` 默认 `"pi-auto"`（配合默认 `fromOf` = `item.from`）；给了 `isSource` 就用它
 * @returns {{
 *   batch: T[],
 *   merged: { text: string, deliverAs: "steer" | "followUp", items: T[], count: number } | null,
 *   singles: T[],
 *   dropped: { item: T, reason: string }[],
 * }}
 */
export function mergeBatch(items, opts = {}) {
	const list = Array.isArray(items) ? items : [];
	const source = typeof opts.source === "string" && opts.source ? opts.source : "pi-auto";
	const fromOf = opts.fromOf ?? ((item) => item?.from);
	const isSource = opts.isSource ?? ((item) => fromOf(item) === source);
	const keyOf = opts.keyOf ?? ((item) => item?.dedupeKey);
	const tsOf = opts.tsOf ?? ((item) => item?.ts);
	const textOf = opts.textOf ?? ((item) => item?.text);
	const deliverAsOf = opts.deliverAsOf ?? ((item) => item?.deliverAs);
	const orderOf = opts.orderOf ?? ((_item, index) => index);
	const indexOf = new Map();
	list.forEach((item, index) => {
		if (!indexOf.has(item)) indexOf.set(item, index);
	});
	const keyOfItem = (item) => String(keyOf(item) ?? "");
	const isNewer = (x, y) => {
		const tx = Date.parse(String(tsOf(x) ?? ""));
		const ty = Date.parse(String(tsOf(y) ?? ""));
		if (Number.isFinite(tx) && Number.isFinite(ty) && tx !== ty) return tx > ty;
		return orderOf(x, indexOf.get(x) ?? 0) > orderOf(y, indexOf.get(y) ?? 0);
	};

	const newest = new Map();
	const dropped = [];
	for (const item of list) {
		if (!isSource(item)) continue;
		const key = keyOfItem(item);
		if (!key) continue;
		const prev = newest.get(key);
		if (!prev) {
			newest.set(key, item);
			continue;
		}
		if (isNewer(item, prev)) {
			newest.set(key, item);
			dropped.push({ item: prev, reason: `dedupe:${key}` });
		} else {
			dropped.push({ item, reason: `dedupe:${key}` });
		}
	}

	const survivors = new Set(newest.values());
	const kept = list.filter((item) => !isSource(item) || !keyOfItem(item) || survivors.has(item));
	const batch = kept.filter(isSource);
	const merged =
		batch.length >= 2
			? {
					text: `${mergeBatchHeader(batch.length)}\n${batch
						.map((item, i) => `${i + 1}) ${String(textOf(item) ?? "").trim()}`)
						.join("\n")}`,
					deliverAs: batch.some((item) => deliverAsOf(item) === "followUp") ? "followUp" : "steer",
					items: batch,
					count: batch.length,
			  }
			: null;
	const mergedItems = new Set(batch);
	return {
		batch,
		merged,
		singles: merged ? kept.filter((item) => !mergedItems.has(item)) : kept,
		dropped,
	};
}

/* ─────────────────────────── 消息来源标签（notify tag） ─────────────────────────── */

/**
 * 插件注入消息（唤醒/提醒/投递/交接 kickoff）的统一来源标签，用来**机械区分**：
 *   1) 用户自己敲的话（**没有**标签）；
 *   2) 哪个插件/子系统、因哪件事注入的话（`source` + `kind`）。
 *
 * 语法（冻结，机检正则 `NOTIFY_TAG_RE`）：
 *
 *     【pi:<source>】<正文>          只有来源
 *     【pi:<source>:<kind>】<正文>   来源 + 事件类别
 *
 * - `source`/`kind` 一律 **小写 ASCII** `[a-z0-9][a-z0-9-]*`，冒号分隔、位置固定、必须在文本开头；
 * - 标签后面是否带空格自由（人读时建议一个空格），解析只看标签本身；
 * - `kind:"in"` 是约定：**带标签但内容是人的话**（微信/其他通道转进来的用户输入），
 *   这样 `source !== undefined && kind !== "in"` 才是「插件自己产生的话」。
 *
 * 为什么用这套而不是 `pi.sendMessage` 的 custom message：唤醒类消息必须以 user message 投递
 * （要起一轮、要进上下文），跨进程通道（mailbox/微信/hub）又只搬字符串，所以标签只能写在文本里。
 */
export const NOTIFY_TAG_RE = /^【pi:([a-z0-9][a-z0-9-]*)(?::([a-z0-9][a-z0-9-]*))?】/;

const TAG_PART_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * 造一个来源标签。参数不合法直接抛（这是编程错误，不是 IO 失败，不该被静默吞掉）。
 *
 * @param {string} source 插件/子系统名（不带 `pi-` 前缀）：`auto` / `mailbox` / `handoff` / `wechat` / `hub`
 * @param {string} [kind] 事件类别：`idle` / `timer` / `bg` / `handoff` / `boot` / `nightly` / `in` …
 * @returns {string} `【pi:auto:timer】`
 */
export function notifyTag(source, kind) {
	const s = String(source ?? "").trim();
	if (!TAG_PART_RE.test(s)) throw new Error(`notifyTag: bad source ${JSON.stringify(source)}（要求小写 ASCII [a-z0-9-]）`);
	if (kind === undefined || kind === null || String(kind).trim() === "") return `【pi:${s}】`;
	const k = String(kind).trim();
	if (!TAG_PART_RE.test(k)) throw new Error(`notifyTag: bad kind ${JSON.stringify(kind)}（要求小写 ASCII [a-z0-9-]）`);
	return `【pi:${s}:${k}】`;
}

/**
 * 解析来源标签（只认文本开头的那一个）。没有标签 ⇒ `undefined`（= 用户自己输入的文本）。
 *
 * @param {unknown} text
 * @returns {{ source: string, kind?: string, tag: string } | undefined}
 */
export function parseNotifyTag(text) {
	if (typeof text !== "string") return undefined;
	const m = NOTIFY_TAG_RE.exec(text);
	if (!m) return undefined;
	return m[2] ? { source: m[1], kind: m[2], tag: m[0] } : { source: m[1], tag: m[0] };
}

/**
 * 给一段文本打标签（**幂等**：已经带合法标签就原样返回，避免 `【pi:mailbox】 【pi:auto:timer】…` 套娃）。
 *
 * @param {string} text
 * @param {string} source
 * @param {string} [kind]
 * @returns {string}
 */
export function tagMessage(text, source, kind) {
	const body = String(text ?? "");
	return parseNotifyTag(body) ? body : `${notifyTag(source, kind)} ${body}`;
}

/**
 * settle 派发仲裁：**同一个 settle 周期最多一个派发者**。
 *
 * 为什么需要（2026-12-12 审计的债）：`agent_settled` 有四个 handler（pi-auto 轻推、pi-agent-handoff 派
 * `/handoff-new`、pi-reload-queue 派 `/reload-later`、pi-session-integrity 心跳），其中三个会在
 * settle 后 `pi.sendUserMessage`。宿主把这些消息塞进同一条 deferred 队列、按调用顺序执行，顺序取决于
 * 扩展注册顺序且没有任何测试 —— 两个命令撞在同一周期时，一个会吃掉另一个的 settle 语义。
 *
 * 契约：派发方在 `sendUserMessage` **之前**调本函数；拿到 `ok:false` 就**本次不派发**，把自己的
 * pending 原样留着（不清、不 take），下一个 settle 周期重新尝试。最坏情况是「晚一个周期」，
 * 不会「丢一次」，也不会「两个一起发」。
 *
 * 周期判据：宿主对同一次 settle 的**所有 handler 传同一个 event 对象**
 * （`pi-coding-agent` 的 `extensionRunner.emit()` 是 `for (handler of handlers) await handler(event, ctx)`），
 * 所以这里直接用 event 的引用相等当周期 ID —— 不需要时间窗、不需要时钟，也不受 handler 顺序影响。
 *
 * 状态放在 `globalThis[Symbol.for("pi.settleDispatch.v1")]` 而不是模块级变量：从 npm 装的每个插件各带
 * 一份 kit 副本（monorepo 里是软链、装上包就是各一份），模块级变量在那种情况下**不共享**，仲裁会失效。
 * 这是本文件唯一一处进程级状态，只存一个 event 引用，活到下一次 settle。
 */
const SETTLE_DISPATCH_KEY = Symbol.for("pi.settleDispatch.v1");

/**
 * @param {object} cycle 宿主给的 settle 事件对象（同一个 settle 的 handler 拿到的是同一个引用）
 * @param {string} owner 派发方标识，只用于解释「谁赢了」（如 `handoff` / `reload-queue`）
 * @returns {{ ok: true, owner: string } | { ok: false, owner: string, winner: string }}
 */
export function claimSettleDispatch(cycle, owner) {
	const name = String(owner ?? "").trim();
	if (!name) throw new Error("claimSettleDispatch: owner 不能为空");
	if (!cycle || typeof cycle !== "object") throw new Error("claimSettleDispatch: cycle 必须是宿主事件对象");
	const slot = (globalThis[SETTLE_DISPATCH_KEY] ??= { cycle: null, owner: "" });
	if (slot.cycle === cycle) return { ok: false, owner: name, winner: slot.owner };
	slot.cycle = cycle;
	slot.owner = name;
	return { ok: true, owner: name };
}

/* ─────────────────────────── 跨包基元：glob / 哈希 / 会话 id / spawn 计数 ─────────────────────────── */

/**
 * glob → RegExp（写保护豁免与 project-rules `pathGlob` 共用的唯一实现）。
 *
 * 语法：`*`（单段内任意字符）、`?`（单段内一个字符）、`**`（任意多段，含 0 段）、**字面量**；
 * 不含字符类/花括号。反斜杠先归一成 `/`；`**` 跨点目录（`node:path.matchesGlob` 会拒绝跨隐藏段，
 * 所以 `**\/generated/**` 在 `~/.cache` 下会失效，这里不采用）。整串锚定，并接受可选的前导 `/`。
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
export function globToRegExp(pattern) {
	const normalized = String(pattern ?? "").split("\\").join("/");
	let source = "";
	for (let i = 0; i < normalized.length; i++) {
		const char = normalized.charAt(i);
		if (char === "*") {
			if (normalized[i + 1] === "*") {
				// `**/` 可消费 0 段：`**/a` 同时匹配 `a` 与 `x/y/a`。
				if (normalized[i + 2] === "/") {
					source += "(?:[^/]+/)*";
					i += 2;
				} else {
					source += ".*";
					i += 1;
				}
				continue;
			}
			source += "[^/]*";
			continue;
		}
		if (char === "?") {
			source += "[^/]";
			continue;
		}
		source += /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
	}
	return new RegExp(`^/?${source}$`);
}

/**
 * sha256 十六进制摘要（小写）。`string` 按 UTF-8 编码，`Uint8Array`（含 `Buffer`）按原始字节；
 * 其它值按 `String(value ?? "")` 兜底（不抛）。
 *
 * @param {string | Uint8Array} value
 * @returns {string}
 */
export function sha256Hex(value) {
	const hash = crypto.createHash("sha256");
	hash.update(typeof value === "string" ? value : value instanceof Uint8Array ? value : String(value ?? ""));
	return hash.digest("hex");
}

/**
 * 规范化 JSON：对象键按字典序排序、数组保序，循环引用替换成 `null`（与 project-rules 旧实现逐字一致）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
	const seen = new WeakSet();
	const walk = (v) => {
		if (v === null || typeof v !== "object") return v;
		if (seen.has(v)) return null;
		seen.add(v);
		if (Array.isArray(v)) return v.map(walk);
		const out = {};
		for (const key of Object.keys(v).sort()) out[key] = walk(v[key]);
		return out;
	};
	return JSON.stringify(walk(value));
}

/**
 * 从 pi 的 extension ctx 取会话 id：`sessionManager.getSessionId()` 优先，缺失时退回 `ctx.sessionId`；
 * 取不到（含旧 ctx 属性访问抛错）一律返回 `""`，**不抛**。
 *
 * 注：与旧 `sessionIdOf` 的两套兜底（`"unknown"` / `""`）不同，kit 只给 `""`；
 * 需要 `"unknown"` 的调用点自己在调用处兜底。
 *
 * @param {unknown} ctx
 * @returns {string}
 */
export function sessionIdOf(ctx) {
	try {
		const sm = ctx?.sessionManager;
		if (sm && typeof sm.getSessionId === "function") return sm.getSessionId() || "";
	} catch {
		/* 旧 ctx 失效：继续试直接字段 */
	}
	try {
		return typeof ctx?.sessionId === "string" ? ctx.sessionId : "";
	} catch {
		return "";
	}
}

/**
 * 本小时 spawn 次数（纯函数）：跳过 `reused === true` 的记录，`at` 落在 `[now - 3600000, now]` 内计数。
 * `records` 可为任意数组：非对象/数组项、坏项一律跳过（不抛）；非数组输入返回 0。
 *
 * @param {unknown[]} records
 * @param {number} now
 * @returns {number}
 */
export function countSpawnsThisHour(records, now) {
	if (!Array.isArray(records)) return 0;
	const from = now - 60 * 60 * 1000;
	let count = 0;
	for (const record of records) {
		if (!record || typeof record !== "object" || Array.isArray(record)) continue;
		if (record.reused === true) continue;
		const at = Number(record.at ?? 0);
		if (at >= from && at <= now) count += 1;
	}
	return count;
}

/**
 * 命令行参数分词（quote-aware）：`"..."` / `'...'` 内的空白保留并去掉引号，其余按空白切。
 * 正则与旧本地实现（pi-taskboard / pi-peer-agent 的 `parseCommandArgs`）逐字一致；非字符串按空串处理。
 *
 * @param {string} args
 * @returns {string[]}
 */
export function tokenizeCommandArgs(args) {
	const tokens = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	const text = typeof args === "string" ? args : "";
	let match;
	while ((match = re.exec(text))) tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
	return tokens;
}

/**
 * 文本截断口径：trim 后非空就截到 ≤max 字符，否则 `undefined`（非字符串一律 `undefined`）。
 *
 * @param {unknown} value
 * @param {number} max
 * @returns {string | undefined}
 */
export function clampText(value, max) {
	const text = typeof value === "string" ? value.trim() : "";
	return text ? text.slice(0, max) : undefined;
}

/**
 * 从 env 读一个正毫秒数：trim 后非空、`Number` 有限且 `> 0` 才用，否则回落 `fallbackMs`。
 * 空串必须先判空：`Number("") === 0`，否则「没配」会被读成 0 ms 超时。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined> | undefined} env
 * @param {string} key
 * @param {number} fallbackMs
 * @returns {number}
 */
export function parseEnvPositiveMs(env, key, fallbackMs) {
	const raw = String(env?.[key] ?? "").trim();
	if (raw === "") return fallbackMs;
	const ms = Number(raw);
	return Number.isFinite(ms) && ms > 0 ? ms : fallbackMs;
}
