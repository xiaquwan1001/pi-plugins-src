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
export function homeDir(env = process.env) {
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
 * 文件/目录的 mtime（毫秒）；`stat` 失败（不存在/读不到）返回 `undefined`（不抛）。
 * 需要「读不到按现在算」的卫生清理调用方自己接 `?? fallback`。
 *
 * @param {string} target
 * @returns {number | undefined}
 */
export function fileMtimeMs(target) {
	try {
		return fs.statSync(target).mtimeMs;
	} catch {
		return undefined;
	}
}
