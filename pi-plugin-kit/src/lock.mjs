/**
 * 跨进程文件锁原语（Node 同步 fs 实现；纯 Node、零宿主 import、零模块级状态）。
 *
 * 算法从两处逐字相同的本地实现提取（`pi-auto-core/src/waiting-lock.mjs` 与
 * `pi-mailbox/src/delivery/ledger.ts`）：锁文件 = `<目标文件>.lock`，用 `openSync(..., "wx")`
 * 排他创建，锁内写 `{token, pid, at}`：
 *   - 陈旧锁（锁内容 `at` 或文件 mtime 超过 `staleMs`）可在**按 token 复核**后夺取（两次读记录，
 *     token 变了就不删：期间有人刚重新拿到锁）；
 *   - 写入 token 后回读复核仍是自己：被并发回收者删除/替换则不视为持锁（不删别人的锁，继续有限重试）；
 *   - 释放按 token 校验，只删自己持有的锁，不误删别人刚拿到的新锁；
 *   - 获取失败做有限重试（短退避，`Atomics.wait` 同步睡眠），仍失败返回 `undefined`。
 *
 * 本模块**不内置审计/日志**：失败只以返回值表达（`undefined` / `false`），要不要落审计/告警由调用方决定。
 * 取锁失败一律不抛；唯一会上抛的是调用方自己 `fn()` 抛的错（`withFileLock` 原样传播，锁仍会被释放）。
 *
 * `attempts` **没有默认值**：必须由调用方显式给出（正整数）。缺省/非法 ⇒ 0 次尝试 ⇒ 拿不到锁
 * （`undefined`）。这是刻意的：重试次数是调用方的语义（等待件信封 10 次、投递台账 15 次…），
 * 本层不替任何人猜。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 陈旧锁判据默认值（锁内容 `at` 或文件 mtime 早于 now - 5s 即可回收）。 */
const DEFAULT_STALE_MS = 5_000;
/** 重试退避基数默认值（第 n 次重试睡 n * 10ms）。 */
const DEFAULT_RETRY_DELAY_MS = 10;

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** 同步睡眠（同步调用方用；Atomics.wait 在 Node 主线程可用，不可用时忙等兜底）。 */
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

/**
 * 锁文件路径：`<file>.lock`（与 `pi-auto-core` 的 `waitingLockPath` 同式）。
 * @param {string} file 目标文件路径
 * @returns {string}
 */
function lockPathOf(file) {
	return `${file}.lock`;
}

/**
 * 归一取锁选项。`attempts` 无默认：缺省/非法（非正整数）⇒ 0（拿不到锁）。
 * @param {{staleMs?: number, attempts?: number, retryDelayMs?: number}} [opts]
 */
function lockOptions(opts) {
	return {
		staleMs: Number.isFinite(opts?.staleMs) && opts.staleMs >= 0 ? opts.staleMs : DEFAULT_STALE_MS,
		attempts: Number.isInteger(opts?.attempts) && opts.attempts > 0 ? opts.attempts : 0,
		retryDelayMs:
			Number.isFinite(opts?.retryDelayMs) && opts.retryDelayMs >= 0 ? opts.retryDelayMs : DEFAULT_RETRY_DELAY_MS,
	};
}

/** 读锁记录（坏 JSON / 空文件按 mtime 当作无 token 的旧锁）；不存在/读不到返回 `undefined`。 */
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

/** 记录是否陈旧：`at` 与 mtime 取更早的那个，超过 `staleMs` 即陈旧。 */
function isStale(record, now, staleMs) {
	if (!record) return false;
	return now - Math.min(record.at, record.mtimeMs) > staleMs;
}

/**
 * 尝试夺取陈旧锁：按 token 复核后只删「仍是刚才那把旧锁」；返回是否回收了锁文件。
 * 不抛：锁不存在 / 不陈旧 / token 变了 / 删失败都返回 `false`。
 *
 * @param {string} lockPath 锁文件路径（`<file>.lock`，见 `acquireFileLock`）
 * @param {{staleMs?: number}} [opts]
 * @returns {boolean}
 */
export function reclaimFileLock(lockPath, opts = {}) {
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
 * 获取文件锁；失败返回 `undefined`（调用方不得写盘）。不抛。
 *
 * 选项：
 *   - `attempts`（**必填**，正整数）：总尝试次数（首个尝试 + 重试）；缺省/非法 ⇒ 拿不到锁；
 *   - `staleMs`（默认 5000）：陈旧锁判据；
 *   - `retryDelayMs`（默认 10）：第 n 次重试前睡 `n * retryDelayMs`。
 *
 * 成功返回 `{ lockPath, token }`；释放时把整个 handle 交给 `releaseFileLock`。
 *
 * @param {string} file 目标文件路径（锁文件为 `${file}.lock`）
 * @param {{attempts: number, staleMs?: number, retryDelayMs?: number}} opts
 * @returns {{lockPath: string, token: string} | undefined}
 */
export function acquireFileLock(file, opts) {
	const lockPath = lockPathOf(file);
	const { staleMs, attempts, retryDelayMs } = lockOptions(opts);
	if (attempts <= 0) return undefined;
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
				if (reclaims < 3 && isStale(record, Date.now(), staleMs) && reclaimFileLock(lockPath, { staleMs })) {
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

/**
 * 释放锁：按 token 校验，只删自己持有的锁；锁已被别人换掉时不删。不抛。
 * 锁文件已不在（被别人回收/清理）视作成功（`true`）；handle 无效 / token 不匹配 / 删除失败返回 `false`。
 *
 * @param {{lockPath?: string, token?: string}} handle `acquireFileLock` 的返回值
 * @returns {boolean}
 */
export function releaseFileLock(handle) {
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
 * 在文件锁内执行同步 RMW：拿到锁才执行 `fn()`，否则不执行、返回 `{locked:false}`。
 * 不内置审计；拿不到锁要不要告警/落审计由调用方决定。
 *
 * `fn()` 的返回值放在 `{locked:true, value}`；`fn()` 自己抛的错原样上抛（锁仍会被释放）。
 *
 * @template T
 * @param {string} file 目标文件路径
 * @param {{attempts: number, staleMs?: number, retryDelayMs?: number}} opts
 * @param {() => T} fn
 * @returns {{locked: true, value: T} | {locked: false}}
 */
export function withFileLock(file, opts, fn) {
	const handle = acquireFileLock(file, opts);
	if (!handle) return { locked: false };
	try {
		return { locked: true, value: fn() };
	} finally {
		releaseFileLock(handle);
	}
}
