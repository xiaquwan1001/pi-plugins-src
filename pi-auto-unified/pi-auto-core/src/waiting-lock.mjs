/**
 * 等待箱信封 RMW 的跨进程文件锁 —— **薄包装** `pi-plugin-kit` 的 `src/lock.mjs`
 * （token + 陈旧回收 + TOCTOU 复核算法与 `pi-mailbox` 投递台账共用一份实现，不再各抄一份）。
 *
 * 本文件只保留 pi-auto 自己的口径：
 *   - 旧导出名（`acquireWaitingLock` / `releaseWaitingLock` / `reclaimStaleLockFile` / `withWaitingLock`）与
 *     选项名（`lockStaleMs` / `lockAttempts` / `lockRetryDelayMs`）；
 *   - 默认值：陈旧 5s、**10 次尝试**（1 + 9 次重试）、退避 10ms；
 *   - 失败口径：拿不到锁不执行 `fn`、落 `waiting-lock-failed` 审计并返回 `{locked:false}`（kit 自身不审计）。
 */
import { acquireFileLock, reclaimFileLock, releaseFileLock, withFileLock } from "pi-plugin-kit";

import { audit } from "./paths.mjs";

export const WAITING_LOCK_STALE_MS = 5_000;
/** 有限重试次数（首个尝试 + 9 次重试；高并发写方互不丢件，失败最终仍返回 false + 审计）。 */
export const WAITING_LOCK_RETRIES = 9;
export const WAITING_LOCK_RETRY_DELAY_MS = 10;

/** 等待箱信封的锁文件路径：`<目标文件>.lock`。 */
export function waitingLockPath(file) {
	return `${file}.lock`;
}

function lockOptions(opts = {}) {
	return {
		staleMs: Number.isFinite(opts?.lockStaleMs) && opts.lockStaleMs >= 0 ? opts.lockStaleMs : WAITING_LOCK_STALE_MS,
		attempts: Number.isInteger(opts?.lockAttempts) && opts.lockAttempts > 0 ? opts.lockAttempts : WAITING_LOCK_RETRIES + 1,
		retryDelayMs:
			Number.isFinite(opts?.lockRetryDelayMs) && opts.lockRetryDelayMs >= 0
				? opts.lockRetryDelayMs
				: WAITING_LOCK_RETRY_DELAY_MS,
	};
}

/**
 * 回收陈旧锁（旧导出名 alias）：按 token 复核后只删「仍是刚才那把旧锁」；返回是否回收了。
 * @param {string} lockPath
 * @param {{lockStaleMs?: number}} [opts]
 */
export function reclaimStaleLockFile(lockPath, opts = {}) {
	return reclaimFileLock(lockPath, { staleMs: lockOptions(opts).staleMs });
}

/**
 * 获取等待箱锁；失败返回 undefined（调用方不得写盘）。
 * @param {string} file 目标文件路径（锁文件为 `${file}.lock`）
 * @param {{lockStaleMs?: number, lockAttempts?: number, lockRetryDelayMs?: number}} [opts]
 */
export function acquireWaitingLock(file, opts = {}) {
	return acquireFileLock(file, lockOptions(opts));
}

/** 释放锁：按 token 校验，只删自己持有的锁；锁已被别人换掉时不删。 */
export function releaseWaitingLock(handle) {
	return releaseFileLock(handle);
}

/**
 * 在文件锁内执行同步 RMW；拿不到锁时不执行 fn、保留原信封、落 `waiting-lock-failed` 审计并返回 `{locked:false}`。
 * @template T
 * @param {string} file
 * @param {object} opts
 * @param {string} op 审计里的操作名（writeWaitingEntry / removeWaitingForSession / pruneWaiting …）
 * @param {() => T} fn
 * @returns {{locked: boolean, value?: T}}
 */
export function withWaitingLock(file, opts, op, fn) {
	const result = withFileLock(file, lockOptions(opts), fn);
	if (!result.locked) {
		audit({ kind: "waiting-lock-failed", op, file, lock: waitingLockPath(file) });
		return { locked: false };
	}
	return { locked: true, value: result.value };
}
