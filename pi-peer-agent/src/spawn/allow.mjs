/**
 * spawn/allow.mjs —— allow.json 入口解析（只读，委托 L1）。
 */
import { resolveAllowFile as resolveAllowFileCore } from "pi-source-gate";

/**
 * allow.json（handoff-watch 的唯一真源，只读）：委托 L1 `pi-source-gate`，按 peer 旧口径关掉
 * `PI_TASKBOARD_ALLOW_FILE` 覆盖层（`PI_SPAWN_ALLOW_FILE` > `PI_AUTO_AGENT_STATE` > 默认路径）。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveAllowFile(env = process.env) {
	return resolveAllowFileCore(env, { taskboardEnv: false });
}
