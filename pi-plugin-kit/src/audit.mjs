/**
 * 审计旁路原语（纯 Node、零宿主 import、零模块级状态）。
 *
 * 落盘口径与 `pi-auto-core#audit` 逐条同式：`<autoRoot>/audit.log` 追加 JSONL（`ts` 在最前，
 * 超 2 MiB 走 `rotateLogUnique` 带 pid 唯一名轮转），字段里的家目录前缀压成 `~`，任何失败都吞掉
 * （审计失败绝不影响会话）。
 *
 * 根只有一个：`PI_AUTO_AGENT_STATE` || `<agentDir>/state/auto`。为什么默认落这份共用旁路而不是
 * 本包自己的 `state/<pkg>/`：全仓下游消费者（pi-auto 家族、`tests/contracts/contract-check.mjs`、
 * `scripts/check-clean-agent.mjs`、`pi-bash-timeout/test/helper.mjs`）都读 `<state>/auto/audit.log`，
 * 改落点会让这些消费者静默收不到事件（见 audit-residual-r1 Lane C 报告）。
 */
import path from "node:path";

import { agentDir, expandHome } from "./paths.mjs";
import { DEFAULT_LOG_MAX_BYTES, appendAuditLine } from "./log.mjs";

/**
 * 审计根：`opts.env.PI_AUTO_AGENT_STATE` 优先，否则 `<opts.agentDir || agentDir(opts.env)>/state/auto`。
 * 与 `pi-auto-core/src/paths.mjs#autoRoot` 同一口径（无参调用走 `process.env`）。
 * @param {{env?: NodeJS.ProcessEnv | Record<string, string | undefined>, agentDir?: string}} [opts]
 * @returns {string}
 */
export function auditRoot(opts = {}) {
	const env = opts.env ?? process.env;
	const fromEnv = typeof env?.PI_AUTO_AGENT_STATE === "string" ? env.PI_AUTO_AGENT_STATE.trim() : "";
	if (fromEnv) return fromEnv;
	return path.join(opts.agentDir || agentDir(env), "state", "auto");
}

/**
 * 审计文件路径：`<auditRoot>/audit.log`。
 * @param {{env?: NodeJS.ProcessEnv | Record<string, string | undefined>, agentDir?: string}} [opts]
 * @returns {string}
 */
export function auditPath(opts = {}) {
	return path.join(auditRoot(opts), "audit.log");
}

/** 把字段里的家目录前缀压成 `~`（递归处理数组/对象，字符串原样返回）。 */
function tildeHome(value, home) {
	if (typeof value === "string") {
		return value === home || value.startsWith(`${home}${path.sep}`) ? `~${value.slice(home.length)}` : value;
	}
	if (Array.isArray(value)) return value.map((item) => tildeHome(item, home));
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, tildeHome(item, home)]));
	}
	return value;
}

/**
 * 追加一条审计：`<auditRoot>/audit.log`，JSONL，超 `DEFAULT_LOG_MAX_BYTES` 先唯一名轮转。
 * 任何失败（写盘/序列化/根解析）都吞掉，不返回、不抛。
 * @param {Record<string, any>} fields
 * @param {{env?: NodeJS.ProcessEnv | Record<string, string | undefined>, agentDir?: string}} [opts]
 * @returns {void}
 */
export function audit(fields, opts = {}) {
	try {
		const env = opts.env ?? process.env;
		const home = String(expandHome("~", env));
		const redacted = tildeHome(fields, home);
		appendAuditLine(auditPath({ ...opts, env }), redacted, { maxBytes: DEFAULT_LOG_MAX_BYTES });
	} catch {
		/* 审计失败不影响会话 */
	}
}
