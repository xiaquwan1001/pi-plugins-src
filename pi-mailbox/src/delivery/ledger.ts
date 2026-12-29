/**
 * 投递台账 `state/delivered-ids.json` 的唯一读写实现（drain 与 pending 共用）。
 *
 * 为什么单独成模块：`drain.ts` 已把 `pending.ts` 当作上游（`collectPendingGarbage`），
 * 若 `pending.ts` 反向 import `drain.ts` 会形成环；台账是两者共享的最小面，单独下沉。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { atomicWriteJson } from "../contract.mjs";
import { logLine } from "../log.mjs";
import { mailboxRoot } from "../paths.mjs";

/** 已投 `id` 的记忆期：24h 足够覆盖写方重试/双写，又不让台账无界长。 */
export const DELIVERED_ID_TTL_MS = 24 * 60 * 60_000;
/**
 * pi-auto `dedupeKey` 的**跨批**去重窗口：10 分钟，与「认领超时放回」同量级 ——
 * 要压的是「同一条逻辑消息落在两次 4s 轮询之间」的重复件，不是长期业务的重复语义。
 */
export const DELIVERED_KEY_TTL_MS = 10 * 60_000;
/** 台账环形上限：默认不限制（0 = 无限）；`PI_MAILBOX_DELIVERED_LEDGER_MAX` 设正数才启用。 */
export function deliveredLedgerMax(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): number {
	const n = Number(env.PI_MAILBOX_DELIVERED_LEDGER_MAX ?? "");
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 投递台账：`state/delivered-ids.json`（读方自己写，写方不需要知道）。 */
export type DeliveredLedger = { ids: Map<string, number>; keys: Map<string, number> };

function deliveredLedgerFile(root: string = mailboxRoot()): string {
	return path.join(root, "state", "delivered-ids.json");
}

function fillLedger(target: Map<string, number>, raw: unknown, now: number, ttlMs: number): void {
	if (!raw || typeof raw !== "object") return;
	for (const [key, ts] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof ts === "number" && Number.isFinite(ts) && now - ts < ttlMs) target.set(key, ts);
	}
}

/** 读台账（缺失/坏掉 = 空台账：fail-open，绝不因为状态文件坏了停止投递）。 */
export function loadDeliveredLedger(now: number = Date.now(), root: string = mailboxRoot()): DeliveredLedger {
	const ledger: DeliveredLedger = { ids: new Map(), keys: new Map() };
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(fs.readFileSync(deliveredLedgerFile(root), "utf-8")) ?? {};
	} catch {
		return ledger;
	}
	fillLedger(ledger.ids, raw.ids, now, DELIVERED_ID_TTL_MS);
	fillLedger(ledger.keys, raw.keys, now, DELIVERED_KEY_TTL_MS);
	return ledger;
}

/** pending 认领只需要「已投 id 集合」（不读 dedupeKey 窗），TTL 与 drain 同源。 */
export function readDeliveredIds(root: string = mailboxRoot(), now: number = Date.now()): Set<string> {
	return new Set(loadDeliveredLedger(now, root).ids.keys());
}

/** 记一条已投消息的幂等键（id / pi-auto dedupeKey）；只改内存台账，落盘由 saveDeliveredLedger() 统一做。 */
export function rememberDelivered(ledger: DeliveredLedger, now: number, id?: string, key?: string): void {
	if (id) ledger.ids.set(id, now);
	if (key) ledger.keys.set(key, now);
}

/** 过期剔除 + 可选环形截断（设了上限才截断，默认不限制）。 */
function pruneLedger(map: Map<string, number>, now: number, ttlMs: number): void {
	for (const [key, ts] of map) if (now - ts >= ttlMs) map.delete(key);
	const cap = deliveredLedgerMax();
	if (cap <= 0 || map.size <= cap) return;
	const keep = [...map.entries()].sort((a, b) => a[1] - b[1]).slice(-cap);
	map.clear();
	for (const [key, ts] of keep) map.set(key, ts);
}

// ---------------------------------------------------------------- 台账 RMW 跨进程锁
//
// 为什么需要：`state/delivered-ids.json` 是同一 root 下**所有** pid / 批次共享的一份全局台账。
// `drainInbox()` 每批开头读一次快照，`commitDelivered()` 若拿内存快照直接 `atomicWriteJson` 覆盖，
// 两个进程交错提交（A 读空 → B 读空 → A 写 {a} → B 写 {b}）就会把 A 的幂等键吞掉，
// pending 回读认不出重复件。修法：写路径走短锁，锁内**重读磁盘 → 按 id 合并取最大时间戳 → TTL 裁剪 → 原子写回**。
//
// 锁 = `<delivered-ids.json>.lock`（`openSync(..., "wx")` = O_CREAT|O_EXCL 排他创建），内容 `{token,pid,at}`：
//   - 陈旧锁（`at` / mtime 超过 `DELIVERED_LEDGER_LOCK_STALE_MS`）按 token 复核后回收，防进程被 kill -9 后永久卡锁；
//   - 写入后回读复核 token 仍属自己才算持锁（并发回收者可能刚删掉）；
//   - 释放按 token 校验，只删自己的锁；
//   - 获取做有限重试（短退避 + `Atomics.wait` 同步睡眠），仍失败就放弃并告警（fail-open，不阻断投递）。

const DELIVERED_LEDGER_LOCK_STALE_MS = 5_000;
const DELIVERED_LEDGER_LOCK_RETRIES = 14;
const DELIVERED_LEDGER_LOCK_RETRY_DELAY_MS = 10;

const lockSleepCell = new Int32Array(new SharedArrayBuffer(4));

/** 同步小睡（`Atomics.wait` 不可用时忙等兜底）；临界区只有几次 fs 调用，最多等几百毫秒。 */
function sleepSync(ms: number): void {
	if (!(ms > 0)) return;
	try {
		Atomics.wait(lockSleepCell, 0, 0, ms);
	} catch {
		const end = Date.now() + ms;
		while (Date.now() < end) {
			/* ignore */
		}
	}
}

function deliveredLedgerLockPath(root: string): string {
	return `${deliveredLedgerFile(root)}.lock`;
}

type LedgerLockRecord = { token?: string; at: number; mtimeMs: number };
type LedgerLockHandle = { lockPath: string; token: string };

function readLockRecord(lockPath: string): LedgerLockRecord | undefined {
	let mtimeMs: number;
	let raw: string;
	try {
		mtimeMs = fs.statSync(lockPath).mtimeMs;
		raw = fs.readFileSync(lockPath, "utf-8");
	} catch {
		return undefined;
	}
	let parsed: { token?: unknown; at?: unknown } | undefined;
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

function isStaleLock(record: LedgerLockRecord | undefined, now: number): boolean {
	if (!record) return false;
	return now - Math.min(record.at, record.mtimeMs) > DELIVERED_LEDGER_LOCK_STALE_MS;
}

/** 回收陈旧锁：按 token 复核后只删「仍是刚才那把旧锁」；返回是否删了。 */
function reclaimStaleLedgerLock(lockPath: string): boolean {
	const now = Date.now();
	const first = readLockRecord(lockPath);
	if (!isStaleLock(first, now)) return false;
	const second = readLockRecord(lockPath);
	if (!second || second.token !== first?.token || !isStaleLock(second, now)) return false;
	try {
		fs.unlinkSync(lockPath);
		return true;
	} catch {
		return false;
	}
}

function acquireLedgerLock(root: string): LedgerLockHandle | undefined {
	const lockPath = deliveredLedgerLockPath(root);
	const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
	try {
		fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	} catch {
		/* 目录建不出时让 openSync 决定失败 */
	}
	const attempts = DELIVERED_LEDGER_LOCK_RETRIES + 1;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		let fd: number | undefined;
		for (let reclaims = 0; ; ) {
			try {
				fd = fs.openSync(lockPath, "wx", 0o600);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") return undefined;
				if (reclaims < 3 && isStaleLock(readLockRecord(lockPath), Date.now()) && reclaimStaleLedgerLock(lockPath)) {
					reclaims += 1;
					continue;
				}
				break;
			}
		}
		if (fd === undefined) {
			if (attempt + 1 < attempts) sleepSync(DELIVERED_LEDGER_LOCK_RETRY_DELAY_MS * (attempt + 1));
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
		// TOCTOU 复核：写入后锁可能已被并发回收者删除/替换；只认仍写着本 token 的锁。
		const held = readLockRecord(lockPath);
		if (!held || held.token !== token) {
			if (attempt + 1 < attempts) sleepSync(DELIVERED_LEDGER_LOCK_RETRY_DELAY_MS * (attempt + 1));
			continue;
		}
		return { lockPath, token };
	}
	return undefined;
}

function releaseLedgerLock(handle: LedgerLockHandle): void {
	const record = readLockRecord(handle.lockPath);
	if (!record) return;
	if (record.token !== handle.token) return;
	try {
		fs.unlinkSync(handle.lockPath);
	} catch {
		/* ignore */
	}
}

/**
 * 台账的**合并写**：短锁内重读磁盘现有集合，与本内存台账按 id 合并（同 id 取最大时间戳），
 * 再按 TTL / 环形上限裁剪后原子写回；成功后把合并结果同步回 `ledger`（同批后续判定看得见别家写入）。
 * 拿不到锁 / 写失败只告警并返回 `false`（投递已经成功，不能让状态文件坏掉回滚或阻断投递）。
 */
export function mergeDeliveredLedger(ledger: DeliveredLedger, now: number = Date.now(), root: string = mailboxRoot()): boolean {
	const handle = acquireLedgerLock(root);
	if (!handle) {
		logLine("error", { where: "delivered-ledger-lock", root, lock: deliveredLedgerLockPath(root) });
		return false;
	}
	try {
		const disk = loadDeliveredLedger(now, root);
		const ids = new Map(disk.ids);
		for (const [key, ts] of ledger.ids) {
			const prev = ids.get(key);
			if (prev === undefined || ts > prev) ids.set(key, ts);
		}
		const keys = new Map(disk.keys);
		for (const [key, ts] of ledger.keys) {
			const prev = keys.get(key);
			if (prev === undefined || ts > prev) keys.set(key, ts);
		}
		pruneLedger(ids, now, DELIVERED_ID_TTL_MS);
		pruneLedger(keys, now, DELIVERED_KEY_TTL_MS);
		atomicWriteJson(deliveredLedgerFile(root), {
			version: 1,
			ids: Object.fromEntries(ids),
			keys: Object.fromEntries(keys),
		});
		ledger.ids.clear();
		for (const [key, ts] of ids) ledger.ids.set(key, ts);
		ledger.keys.clear();
		for (const [key, ts] of keys) ledger.keys.set(key, ts);
		return true;
	} catch (error) {
		logLine("error", { where: "delivered-ledger", error: String(error) });
		return false;
	} finally {
		releaseLedgerLock(handle);
	}
}

/** 落盘台账（读改写互斥 + 与磁盘现有集合合并，不再覆盖别家写入）；**写不进去只告警**。 */
export function saveDeliveredLedger(ledger: DeliveredLedger, now: number = Date.now(), root: string = mailboxRoot()): void {
	mergeDeliveredLedger(ledger, now, root);
}
