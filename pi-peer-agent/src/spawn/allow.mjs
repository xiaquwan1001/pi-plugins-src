// Peer 的来源闸。调用方负责 realpath；这里只解析选项，不访问文件系统或宿主。
import path from "node:path";
import { agentDir, expandHome } from "pi-plugin-kit";

/** 无值守来源：必须显式放行（`--allow`）或该 realpath 在 takeover/allow.json 里开启。 */
export const UNATTENDED_SOURCES = ["mailbox", "auto", "handoff"];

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
 * 只认 PI_SPAWN_ALLOW_FILE，忽略旧 Taskboard 的路径覆盖；空白时回到 Auto 根。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveAllowFile(env = process.env) {
	const explicit = env?.PI_SPAWN_ALLOW_FILE?.trim();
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
