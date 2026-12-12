/**
 * 信箱日志：一行一条 JSON 追加到 `<root>/logs/<kind>.log`，超过阈值原子轮转。
 *
 * 轮转必须是原子的（2026-12-07 审计 §3.2）：旧写法 `stat → rename(file, file + ".1")` 在多进程同写时
 * 会让 A 刚轮转出的 `.1` 被 B 的下一次 rename 直接覆盖（同一批证据丢掉一半）。现在 rename 到带 pid 的
 * 唯一名字，谁都不覆盖谁；旧方案留下的 `.1` 顺手清掉，历史 `.<pid>` 按保留期清。
 *
 * 纯 JS（`.mjs`）+ 手写 `log.d.mts`（2026-12-07 审计 L0 追加待办）：`pi-mailbox/contract` 要从
 * `node_modules` 里被纯 Node 直接 import，那儿 Node 不剥离 `.ts`（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING）。
 *
 * 「唯一名轮转」这一份**不进 kit**：`contract.mjs` 出口必须零 `pi-plugin-kit` 运行时依赖（同
 * `presence.mjs:13` 那句 `pidAlive` 的口径），kit 的 `rotateLogUnique` 只服务非契约消费方。
 */
import fs from "node:fs";
import path from "node:path";

import { logsDir } from "./paths.mjs";

export const LOG_MAX_BYTES = 2 * 1024 * 1024;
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
 * @param {string} file
 * @param {number} [maxBytes]
 * @param {number} [now]
 * @returns {void}
 */
export function rotateLog(file, maxBytes = LOG_MAX_BYTES, now = Date.now()) {
	let size;
	try {
		size = fs.statSync(file).size;
	} catch {
		return; // 文件还不存在
	}
	if (size <= maxBytes) return;
	try {
		fs.renameSync(file, `${file}.${process.pid}`);
	} catch {
		return; // 别的进程刚轮转过
	}
	try {
		fs.rmSync(`${file}.1`, { force: true }); // 旧覆盖式轮转的残留
	} catch {
		/* ignore */
	}
	pruneRotated(file, now);
}

/**
 * @param {string} file
 * @param {number} now
 * @returns {void}
 */
function pruneRotated(file, now) {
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
			if (now - fs.statSync(full).mtimeMs < ROTATED_KEEP_MS) continue;
			fs.rmSync(full, { force: true });
		} catch {
			/* ignore */
		}
	}
}

/**
 * 追加一条结构化日志；任何失败都吞掉（信箱坏了不能影响会话本身）。
 * @param {string} kind
 * @param {Record<string, unknown>} fields
 * @param {string} [root]
 * @returns {void}
 */
export function logLine(kind, fields, root = logsDir()) {
	try {
		fs.mkdirSync(root, { recursive: true });
		const file = logPath(kind, root);
		rotateLog(file);
		fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...fields })}\n`);
	} catch {
		/* 日志失败不影响主流程 */
	}
}
