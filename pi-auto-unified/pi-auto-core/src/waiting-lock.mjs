/**
 * 等待箱信封 RMW 的跨进程文件锁（Node 同步 fs 实现；pi-mailbox/bin/mailbox-send 是独立进程）。
 *
 * 锁文件 = `<目标文件>.lock`，用 `openSync(..., "wx")` 排他创建，锁内写 `{token, pid, at}`：
 *   - 陈旧锁（锁内容 `at` 或文件 mtime 超过 `WAITING_LOCK_STALE_MS`，默认 5s）可在校验 token 后夺取；
 *   - 写入 token 后回读复核仍是自己：被并发回收者删除/替换则不视为持锁（不删别人的锁，继续有限重试）；
 *   - 释放按 token 校验，只删自己持有的锁，不误删别人刚拿到的新锁；
 *   - 获取失败做有限重试（默认 9 次，短退避，`Atomics.wait` 同步睡眠），仍失败返回 undefined。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { audit } from "./paths.mjs";

export const WAITING_LOCK_STALE_MS = 5_000;
/** 有限重试次数（首个尝试 + 9 次重试；高并发写方互不丢件，失败最终仍返回 false + 审计）。 */
export const WAITING_LOCK_RETRIES = 9;
export const WAITING_LOCK_RETRY_DELAY_MS = 10;

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** 同步睡眠（mailbox-send 等同步调用方用；Atomics.wait 在 Node 主线程可用）。 */
function sleepSync(ms) {
	if (!(ms > 0)) return;
	try {
		Atomics.wait(sleepCell, 0, 0, ms);
	} catch {
		const end = Date.now() + ms;
		while (Date.now() < end) {
			/* 极端环境不支持 Atomics.wait 时忙等兜底 */
		}
	}
}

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

/** 读锁记录（坏 JSON / 空文件按 mtime 当作无 token 的旧锁）；不存在返回 undefined。 */
function readLockRecord(lockPath) {
	let mtimeMs;
	let raw;
	try {
		mtimeMs = fs.statSync(lockPath).mtimeMs;
		raw = fs.readFileSync(lockPath, "utf8");
	} catch {
		return undefined;
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		parsed = undefined;
	}
	const at = Number(parsed?.at);
	return {
		token: typeof parsed?.token === "string" ? parsed.token : undefined,
		at: Number.isFinite(at) ? at : mtimeMs,
		mtimeMs,
	};
}

function isStale(record, now, staleMs) {
	if (!record) return false;
	return now - Math.min(record.at, record.mtimeMs) > staleMs;
}

/**
 * 尝试夺取陈旧锁：按 token 复核后只删「仍是刚才那把旧锁」；返回是否回收了锁文件。
 * @param {string} lockPath
 * @param {{lockStaleMs?: number}} [opts]
 */
export function reclaimStaleLockFile(lockPath, opts = {}) {
	const { staleMs } = lockOptions(opts);
	const now = Date.now();
	const first = readLockRecord(lockPath);
	if (!isStale(first, now, staleMs)) return false;
	const second = readLockRecord(lockPath);
	// token 变了 = 期间有人重新拿到锁，不能误删。
	if (!second || second.token !== first.token || !isStale(second, now, staleMs)) return false;
	try {
		fs.unlinkSync(lockPath);
		return true;
	} catch {
		return false;
	}
}

/**
 * 获取文件锁；失败返回 undefined（调用方不得写盘）。
 * @param {string} file 目标文件路径（锁文件为 `${file}.lock`）
 * @param {{lockStaleMs?: number, lockAttempts?: number, lockRetryDelayMs?: number}} [opts]
 */
export function acquireWaitingLock(file, opts = {}) {
	const lockPath = waitingLockPath(file);
	const { staleMs, attempts, retryDelayMs } = lockOptions(opts);
	const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
	} catch {
		/* 目录建不出时让 openSync 决定失败 */
	}
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		let fd;
		for (let reclaims = 0; ; ) {
			try {
				fd = fs.openSync(lockPath, "wx", 0o600);
				break;
			} catch (error) {
				if (error?.code !== "EEXIST") return undefined;
				const record = readLockRecord(lockPath);
				if (reclaims < 3 && isStale(record, Date.now(), staleMs) && reclaimStaleLockFile(lockPath, { lockStaleMs: staleMs })) {
					// 陈旧锁已回收：立刻重试，不消耗本次尝试（避免只试 1 次时白回收）。
					reclaims += 1;
					continue;
				}
				break;
			}
		}
		if (fd === undefined) {
			if (attempt + 1 < attempts) sleepSync(retryDelayMs * (attempt + 1));
			continue;
		}
		try {
			fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, at: Date.now() }));
		} catch {
			try {
				fs.closeSync(fd);
			} catch {
				/* ignore */
			}
			try {
				fs.unlinkSync(lockPath);
			} catch {
				/* ignore */
			}
			return undefined;
		}
		try {
			fs.closeSync(fd);
		} catch {
			/* ignore */
		}
		// TOCTOU 复核：写入后锁文件可能已被并发回收者删除或替换；只认仍写着本 token 的锁。
		// 被抢走时本次不视为持锁（不删别人的锁），按有限重试继续。
		const held = readLockRecord(lockPath);
		if (!held || held.token !== token) {
			if (attempt + 1 < attempts) sleepSync(retryDelayMs * (attempt + 1));
			continue;
		}
		return { lockPath, token };
	}
	return undefined;
}

/** 释放锁：按 token 校验，只删自己持有的锁；锁已被别人换掉时不删。 */
export function releaseWaitingLock(handle) {
	if (!handle?.lockPath || !handle?.token) return false;
	const record = readLockRecord(handle.lockPath);
	if (!record) return true;
	if (record.token !== handle.token) return false;
	try {
		fs.unlinkSync(handle.lockPath);
		return true;
	} catch {
		return false;
	}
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
	const handle = acquireWaitingLock(file, opts);
	if (!handle) {
		audit({ kind: "waiting-lock-failed", op, file, lock: waitingLockPath(file) });
		return { locked: false };
	}
	try {
		return { locked: true, value: fn() };
	} finally {
		releaseWaitingLock(handle);
	}
}
