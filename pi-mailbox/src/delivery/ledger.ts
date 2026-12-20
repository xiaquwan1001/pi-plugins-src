/**
 * 投递台账 `state/delivered-ids.json` 的唯一读写实现（drain 与 pending 共用）。
 *
 * 为什么单独成模块：`drain.ts` 已把 `pending.ts` 当作上游（`collectPendingGarbage`），
 * 若 `pending.ts` 反向 import `drain.ts` 会形成环；台账是两者共享的最小面，单独下沉。
 */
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

/** 落盘台账；**写不进去只告警**（投递已经成功，不能让状态文件坏掉回滚或阻断投递）。 */
export function saveDeliveredLedger(ledger: DeliveredLedger, now: number = Date.now(), root: string = mailboxRoot()): void {
	try {
		pruneLedger(ledger.ids, now, DELIVERED_ID_TTL_MS);
		pruneLedger(ledger.keys, now, DELIVERED_KEY_TTL_MS);
		atomicWriteJson(deliveredLedgerFile(root), {
			version: 1,
			ids: Object.fromEntries(ledger.ids),
			keys: Object.fromEntries(ledger.keys),
		});
	} catch (error) {
		logLine("error", { where: "delivered-ledger", error: String(error) });
	}
}
