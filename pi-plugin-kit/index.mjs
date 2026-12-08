/**
 * pi-plugin-kit —— pi 插件共用的叶子工具（纯 Node、零宿主 import、零模块状态）。
 *
 * 为什么单独成包：`agentDir` / 原子写 / 审计轮转 / `/proc` starttime 这几件事在四个插件里各写过一份，
 * 已经漂移过（pi-auto 的 audit.log 一度没轮转；`/proc stat` 解析两处各写一次）。这里只收**没有语义争议**
 * 的工具；有产品口径的（比如 mailbox 的投递、session-integrity 的 owner 协议）留在各自包里。
 *
 * 失败口径统一：**一律不抛**。读/写/轮转/判活失败只是「这次没做成」，调用方按少一次动作处理。
 */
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
	const home = typeof env.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : os.homedir();
	return path.join(home, ".pi", "agent");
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
 * 原子写一份 JSON：先写 `<file>.tmp` 再 rename（同目录内 rename 是原子的）。
 * 任一步失败都返回 `false`，并且不留下 `.tmp`（失败路径会尽力清理）。成功返回 `true`。
 *
 * @param {string} file
 * @param {unknown} value
 * @returns {boolean}
 */
export function writeJsonAtomic(file, value) {
	const tmp = `${file}.tmp`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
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
		const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const rest = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
		return rest[19] || undefined;
	} catch {
		return undefined;
	}
}

/**
 * pid 是否还活着（且不是 pid 复用）：读得到 starttime，并且给了 `start` 时与之一致。
 * 非 Linux（无 `/proc`）恒 `false` —— 调用方应把它当「无法证明存活」，不是「已死」。
 *
 * @param {number} pid
 * @param {string} [start] 期望的 starttime；不给就只判进程存在
 * @returns {boolean}
 */
export function pidAlive(pid, start) {
	const actual = procStart(pid);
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
 * 本地日历日 `YYYY-MM-DD`（按天计数的口径；别用 UTC 的 `toISOString`）。
 *
 * @param {Date} [d] 默认现在
 * @returns {string}
 */
export function localDate(d = new Date()) {
	const off = d.getTimezoneOffset() * 60_000;
	return new Date(d.getTime() - off).toISOString().slice(0, 10);
}
