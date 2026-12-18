/**
 * pi-source-gate —— `takeover/allow.json` 来源闸判据的唯一零依赖实现面（L1 库）。
 *
 * 本文件是纯 JS（`.mjs`）+ 手写 `index.d.mts`：发布出口 `pi-source-gate` 要从 node_modules
 * 被纯 Node 直接 import，所以不 import `pi-plugin-kit`、不 import 宿主 pi，也不 import 其他
 * workspace 包。类型真源是 `index.d.mts`，改签名两侧一起改。
 *
 * 行为基线（迁移前两边实现的 3 处差异，均以显式契约保留）：
 *   1. `parseAllowDocument` 失败时返回 `problem` 码（`allow-version` 等）；**成功时不带 `problem` 键**
 *      （`{defaultEnabled, workspaces}` 精确形状，消费方若不需要 problem 自行剥掉）。
 *   2. `allowWorkspace(allow, cwdReal)` 假定调用方已把 cwd 解析成 realpath（本库不做 realpath，
 *      也不碰文件系统；`pi-taskboard/src/pump.mjs` 的 `workspaceAllowed` 薄适配负责 realpath）。
 *   3. `resolveAllowFile` 认 `PI_SPAWN_ALLOW_FILE` > `PI_TASKBOARD_ALLOW_FILE`（taskboard 额外的覆盖）
 *      > `PI_AUTO_AGENT_STATE/takeover/allow.json` > `<agentDir>/state/auto/takeover/allow.json`；
 *      `opts.taskboardEnv === false` 可关掉 `PI_TASKBOARD_ALLOW_FILE` 这一层（peer 旧口径）。
 */
import os from "node:os";
import path from "node:path";

/** 本库对外接口版本（破坏性变更必须抬这个常量）。 */
export const SOURCE_GATE_API_VERSION = 1;

/** 无值守来源：必须显式放行（`--allow`）或该 realpath 在 takeover/allow.json 里开启。 */
export const UNATTENDED_SOURCES = ["mailbox", "auto", "handoff"];

/** 家目录：`env.HOME` trim 后非空就用它，否则 `os.homedir()`（与 kit `homeDir` 同口径）。 */
function homeDir(env = process.env) {
	const fromEnv = typeof env?.HOME === "string" ? env.HOME.trim() : "";
	return fromEnv || os.homedir();
}

/** agent 目录：`PI_CODING_AGENT_DIR`（trim 后非空）> `<home>/.pi/agent`。 */
function agentDir(env = process.env) {
	const fromEnv = typeof env?.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
	if (fromEnv) return fromEnv;
	return path.join(homeDir(env), ".pi", "agent");
}

/** `~` / `~/x` 展开；`~user`、相对路径、空串原样返回（与 kit `expandHome` 同口径）。 */
function expandHome(p, env = process.env) {
	if (typeof p !== "string" || p === "") return p;
	if (p !== "~" && !p.startsWith("~/")) return p;
	const home = homeDir(env);
	return p === "~" ? home : `${home}${p.slice(1)}`;
}

/**
 * allow.json 的形状（handoff-watch 的唯一真源，本库只读）：`{version:1, defaultEnabled, workspaces:[{path, enabled}]}`。
 * 任何不确定形态 ⇒ `(defaultEnabled:false, {})`，**fail-closed**：坏文件不许变成全开。
 * 失败时带 `problem` 码；成功时**不带 `problem` 键**（精确 `{defaultEnabled, workspaces}`）。
 * @param {unknown} doc
 * @returns {{defaultEnabled:boolean, workspaces:Record<string,boolean>, problem?:string}}
 */
export function parseAllowDocument(doc) {
	const closed = { defaultEnabled: false, workspaces: {} };
	if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { ...closed, problem: "allow-not-object" };
	const record = /** @type {Record<string, unknown>} */ (doc);
	if (record.version !== 1) return { ...closed, problem: "allow-version" };
	if (typeof record.defaultEnabled !== "boolean") return { ...closed, problem: "allow-default-not-bool" };
	const list = record.workspaces === undefined ? [] : record.workspaces;
	if (!Array.isArray(list)) return { ...closed, problem: "allow-workspaces-not-list" };
	/** @type {Record<string,boolean>} */
	const workspaces = {};
	for (const item of list) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return { ...closed, problem: "allow-entry-not-object" };
		const entry = /** @type {Record<string, unknown>} */ (item);
		if (typeof entry.path !== "string" || !entry.path.trim()) return { ...closed, problem: "allow-entry-path" };
		const enabled = entry.enabled === undefined ? true : entry.enabled;
		if (typeof enabled !== "boolean") return { ...closed, problem: "allow-entry-enabled" };
		workspaces[entry.path] = enabled;
	}
	return { defaultEnabled: record.defaultEnabled, workspaces };
}

/**
 * 这个 realpath 在 allow.json 里开不开：条目优先，否则 `defaultEnabled`（与 handoff-watch 的 `workspace_enabled()` 同式）。
 * `cwdReal` 必须由调用方先做 realpath（本库不碰文件系统，也不做 realpath）。
 * @param {{defaultEnabled:boolean, workspaces:Record<string,boolean>}} allow
 * @param {string} cwdReal
 * @returns {boolean}
 */
export function allowWorkspace(allow, cwdReal) {
	if (!cwdReal) return false;
	if (Object.prototype.hasOwnProperty.call(allow.workspaces, cwdReal)) return allow.workspaces[cwdReal] === true;
	return allow.defaultEnabled === true;
}

/**
 * allow.json 路径解析：`PI_SPAWN_ALLOW_FILE` > `PI_TASKBOARD_ALLOW_FILE`（taskboard 覆盖，可用
 * `opts.taskboardEnv === false` 关闭）> `PI_AUTO_AGENT_STATE/takeover/allow.json` >
 * `<agentDir>/state/auto/takeover/allow.json`。显式路径先 trim 再做 `~` 展开；相对路径原样保留。
 * @param {Record<string, string | undefined>} [env]
 * @param {{taskboardEnv?: boolean}} [opts]
 * @returns {string}
 */
export function resolveAllowFile(env = process.env, opts = {}) {
	const spawnEnv = env?.PI_SPAWN_ALLOW_FILE?.trim();
	const taskboardEnv = opts?.taskboardEnv === false ? "" : env?.PI_TASKBOARD_ALLOW_FILE?.trim();
	const explicit = spawnEnv || taskboardEnv;
	if (explicit) {
		const expanded = expandHome(explicit, env);
		return typeof expanded === "string" ? expanded : explicit;
	}
	const autoRoot = env?.PI_AUTO_AGENT_STATE?.trim() || path.join(agentDir(env), "state", "auto");
	return path.join(autoRoot, "takeover", "allow.json");
}

/**
 * 来源闸：`tool`/`cli` 默认放行；无值守来源要 `explicitAllow` 或 allow.json 开启。
 * @param {{source:string, explicitAllow?:boolean, allow?:{defaultEnabled:boolean, workspaces:Record<string,boolean>}, cwdReal?:string}} input
 * @returns {boolean}
 */
export function sourceAllowed(input) {
	if (!UNATTENDED_SOURCES.includes(input.source)) return true;
	if (input.explicitAllow === true) return true;
	return allowWorkspace(input.allow ?? { defaultEnabled: false, workspaces: {} }, input.cwdReal ?? "");
}
