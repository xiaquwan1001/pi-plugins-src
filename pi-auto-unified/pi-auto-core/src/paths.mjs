/**
 * pi-auto 共享状态根与审计旁路（纯 Node，不 import 宿主 pi）。
 *
 * 通用叶子工具（agent 目录、JSON 读写、原子写、日志轮转、`/proc` starttime、shell 转义、本地日）由
 * `pi-plugin-kit` 提供；这里只保留 pi-auto 家族特有的口径（状态根位置、审计字段、时刻展示）。
 *
 * 根只有一个：`PI_AUTO_AGENT_STATE` || `<agentDir>/state/auto`（与 1.0 同口径，老状态文件可直接回灌）。
 */
import path from "node:path";
import {
	agentDir,
	audit as auditKit,
	inChildProcess,
	localDate,
	pidAlive,
	procStart,
	readJson as readJsonLeaf,
	sha256Hex,
	shellQuote,
	writeJsonAtomic,
} from "pi-plugin-kit";

export { agentDir, inChildProcess, localDate, pidAlive, shellQuote, writeJsonAtomic };

/** 本进程启动时刻（开机以来的 clock tick 数）；读不到一律 undefined。 */
export const procStartTime = procStart;

/** 读 JSON：解析/读失败 = `null`（调用方按「没有这份状态」处理，不抛）。 */
export function readJson(file) {
	return readJsonLeaf(file) ?? null;
}

/**
 * 共享状态根（session/timers/bg/audit）：`opts.env.PI_AUTO_AGENT_STATE` 优先，否则
 * `<opts.agentDir || agentDir(opts.env)>/state/auto`。无参调用走 `process.env`（既有调用点不变）。
 * @param {{env?: NodeJS.ProcessEnv | Record<string, string | undefined>, agentDir?: string}} [opts]
 * @returns {string}
 */
export function autoRoot(opts = {}) {
	const env = opts.env ?? process.env;
	const fromEnv = typeof env?.PI_AUTO_AGENT_STATE === "string" ? env.PI_AUTO_AGENT_STATE.trim() : "";
	if (fromEnv) return fromEnv;
	return path.join(opts.agentDir || agentDir(env), "state", "auto");
}

export function statePath(pid) {
	return path.join(autoRoot(), `session-${pid}.json`);
}

/** cwd 的短哈希（sha256 前 8 位十六进制）：跨进程可复算、同 cwd 恒定。 */
export function cwdTag(cwd) {
	return sha256Hex(cwd).slice(0, 8);
}

/** 「收工但留下下一批」意图 marker 目录：`<autoRoot>/next`。 */
export function nextMarkerRoot() {
	return path.join(autoRoot(), "next");
}

export function nextMarkerPath(cwd) {
	return path.join(nextMarkerRoot(), `${cwdTag(cwd)}.json`);
}

/** 开机简报「已认领」落点：`<autoRoot>/boot-consumed/<cwd 扁平名>-<短哈希>/`。 */
export function bootConsumedRoot(cwd) {
	const slug = cwd.replace(/^[/\\]+/, "").replace(/[^A-Za-z0-9._-]+/g, "_") || "root";
	return path.join(autoRoot(), "boot-consumed", `${slug}-${cwdTag(cwd)}`);
}

/** 本地时刻 `YYYY-MM-DD HH:MM`（展示/审计用）。 */
export function formatLocal(d) {
	const pad2 = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 只追加的审计旁路：任何读者都不依赖它，写失败也绝不影响会话。
 *
 * 实现委托 `pi-plugin-kit` 的 `audit`（同一份落盘口径：`<autoRoot>/audit.log`、JSONL + 唯一名轮转、
 * 字段里的家目录前缀压成 `~`、失败吞掉）；本包只保留 `audit(fields)` 这个旧签名。
 */
export function audit(fields) {
	auditKit(fields);
}

/** 老件（v1 裸列表/外进程文件）退休审计的去重集合：按批指纹（pid + kind + 排序后的 ids）只记一次。 */
const legacyAudited = new Set();

/**
 * 老件退休审计只落一次：同一批（pid + kind + 排序后 ids）重复调用不再刷审计，不同批各记一次。
 * pi-auto-timer / pi-auto-bg 的 v1 退休路径共用（原先两份逐字相同的本地实现）。
 * @param {number} pid
 * @param {string} kind
 * @param {string[]} ids
 * @param {Record<string, unknown>} [detail]
 * @returns {void}
 */
export function auditLegacyOnce(pid, kind, ids, detail = {}) {
	const key = `${pid}:${kind}:${[...ids].sort().join(",")}`;
	if (legacyAudited.has(key)) return;
	legacyAudited.add(key);
	audit({ kind, ids, ...detail });
}
