/**
 * 信箱日志：一行一条 JSON 追加到 `<root>/logs/<kind>.log`，超过阈值原子轮转。
 *
 * 唯一名轮转与 JSONL 追加已收敛到 `pi-plugin-kit`（`rotateLogUnique` / `appendAuditLine`）；
 * 本文件只保留信箱自己的文件名（`logPath`）与默认阈值，签名/静默/字段序保持不变。
 *
 * 纯 JS（`.mjs`）+ 手写 `log.d.mts`：`pi-mailbox/contract` 要从 `node_modules` 里被纯 Node 直接 import，
 * 那儿 Node 不剥离 `.ts`（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING）。
 */
import path from "node:path";

import { DEFAULT_LOG_MAX_BYTES, appendAuditLine, rotateLogUnique } from "pi-plugin-kit";

import { logsDir } from "./paths.mjs";

export const LOG_MAX_BYTES = DEFAULT_LOG_MAX_BYTES;
/** 轮转出来的历史文件（`<kind>.log.<pid>`）保留期：留一周够追现场，不能无界长。 */
const ROTATED_KEEP_MS = 7 * 86_400_000;

/**
 * `<kind>.log` 的绝对路径。
 * @param {string} kind
 * @param {string} [root]
 * @returns {string}
 */
export function logPath(kind, root = logsDir()) {
	return path.join(root, `${kind}.log`);
}

/**
 * 超过 `maxBytes` 就把当前文件挪到唯一名字（`<file>.<pid>`）；不存在的文件静默跳过。
 * 委托 kit `rotateLogUnique`（保持旧语义：清 `.1`、按保留期清历史、void 返回、不抛）。
 * @param {string} file
 * @param {number} [maxBytes]
 * @param {number} [now]
 * @returns {void}
 */
export function rotateLog(file, maxBytes = LOG_MAX_BYTES, now = Date.now()) {
	rotateLogUnique(file, maxBytes, ROTATED_KEEP_MS, now);
}

/**
 * 追加一条结构化日志；任何失败都吞掉（信箱坏了不能影响会话本身）。
 * 委托 kit `appendAuditLine`：`ts` 在最前、随后 `pid` 与 fields 原序。
 * @param {string} kind
 * @param {Record<string, unknown>} fields
 * @param {string} [root]
 * @returns {void}
 */
export function logLine(kind, fields, root = logsDir()) {
	try {
		appendAuditLine(logPath(kind, root), { pid: process.pid, ...fields }, { maxBytes: LOG_MAX_BYTES });
	} catch {
		/* 日志失败不影响主流程 */
	}
}
