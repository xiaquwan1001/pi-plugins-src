/**
 * 离线队列（C2）：`<root>/pending/<sessionId>/<id>.json` → 原子认领到 `inbox/<pid>/`。
 *
 * 时机：`session_start` 与每次 4s tick（都在 `drain()` 里，先认领再 drainInbox）。
 * 去重：按 message `id` + sessionId（pending 目录本身按 sessionId 分箱；已投 id 记在
 * `<root>/state/delivered-ids.json`，命中即扣下不投）。GC：pending 文件/空目录保留 7 天。
 *
 * waiting 联动（keepalive-align-r2 Q6）：离线排队的件在 `<autoRoot>/waiting/by-session/<sessionId>.json`
 * 有一条 `{source:"mailbox", ref:<message id>, since, deadline:queuedAt+7d}` 等待条目（写方在
 * `bin/mailbox-send#queueOffline`，与 pending 落盘同一成功路径）。**本文件只负责撤**：件被消耗（认领进
 * inbox 或命中 delivered-ids 被重复丢弃）时按 `(source:"mailbox", ref:id)` 撤；GC 7 天清 pending 时同步清
 * 已失效的 waiting 条目（仍有效的 waiting 不误清）。
 *
 * 依赖方向（P-3 定案）：`pi-mailbox`（L2 插件/CLI）→ `pi-auto-core/contract`（L1 共享库）的 waiting helper。
 * `state/auto` 根解析与 waiting 信封格式的唯一 owner 是 pi-auto-core（`docs/capabilities.md`：插件之间不 import
 * 对方实现，只 import toolkit；core 是已建成的 L1 工具包）—— 本包不自己拼 autoRoot、不抄 waiting 格式。
 * 注意 waiting 根（autoRoot）与信箱根（mailboxRoot）是两个根：`root` 参数只管信箱根。
 */
import fs from "node:fs";
import path from "node:path";

import { readWaitingEntriesForSession, removeWaitingForSession } from "pi-auto-core/contract";

import { logLine } from "../log.mjs";
import { mailboxRoot, pendingDir } from "../paths.mjs";
import { GARBAGE_AGE_MS } from "../gc.ts";

/**
 * 撤一条离线排队的 waiting 条目（`source:"mailbox"`, `ref:<message id>`）：by-session 等待箱与在线 pid 投影
 * 由 pi-auto-core 两处同撤。
 * `expiredOnly`（GC 用）只在条目**已失效**时才撤：GC 清 7 天前的 pending 时同步清 waiting，但别人续过
 * deadline、仍在有效期内的 waiting 条目一律不动（过期口径复用 pi-auto-core 的 `validExpectWake`）。
 *
 * @returns {boolean} 是否真的撤掉了条目（没条目 / 无 id / 仍有效不撤 ⇒ false）
 */
function clearPendingWaiting(
	sessionId: string | null | undefined,
	id: string | null | undefined,
	options: { now?: number; expiredOnly?: boolean } = {},
): boolean {
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	const ref = typeof id === "string" ? id.trim() : "";
	if (!sid || !ref) return false;
	if (options.expiredOnly) {
		const now = Number.isFinite(options.now) ? (options.now as number) : Date.now();
		// 只读 by-session（离线/跨进程等待真源）；读路径已按共用过期口径剪掉失效条目。
		const stillValid = readWaitingEntriesForSession(undefined, sid, { now }).some(
			(entry) => entry.source === "mailbox" && entry.ref === ref,
		);
		if (stillValid) return false;
	}
	return removeWaitingForSession(sid, { source: "mailbox", ref });
}

function deliveredIds(root: string, now: number): Set<string> {
	const ids = new Set<string>();
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(root, "state", "delivered-ids.json"), "utf-8"));
		const map = raw && typeof raw === "object" && raw.ids && typeof raw.ids === "object" ? raw.ids : {};
		for (const [id, ts] of Object.entries(map)) {
			if (typeof ts === "number" && Number.isFinite(ts) && now - ts < 24 * 60 * 60_000) ids.add(id);
		}
	} catch {
		/* 台账缺失/坏掉 = 空（fail-open，不影响认领） */
	}
	return ids;
}

/**
 * 把 `pending/<sessionId>/` 里可用的件认领到 `inboxDir`；返回认领条数。
 * 每个 pending 文件用 rename 原子移走（跨进程/崩溃不会双投）；坏件留下（GC 7d 清）。
 */
export function drainPendingForSession({
	sessionId,
	inboxDir,
	root = mailboxRoot(),
	now = Date.now(),
}: {
	sessionId?: string | null;
	inboxDir: string;
	root?: string;
	now?: number;
}): number {
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	if (!sid) return 0;
	const dir = path.join(pendingDir(root), sid);
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
	} catch {
		return 0;
	}
	if (!names.length) return 0;
	fs.mkdirSync(inboxDir, { recursive: true });
	const ledger = deliveredIds(root, now);
	let moved = 0;
	for (const name of names) {
		const full = path.join(dir, name);
		let message: Record<string, unknown>;
		try {
			message = JSON.parse(fs.readFileSync(full, "utf-8"));
		} catch {
			continue;
		}
		if (!message || typeof message !== "object" || Array.isArray(message)) continue;
		const id = typeof message.id === "string" ? message.id.trim() : "";
		if (id && ledger.has(id)) {
			try {
				fs.rmSync(full, { force: true });
			} catch {
				/* ignore */
			}
			logLine("dropped", { pid: process.pid, file: name, from: message.from, id, reason: "duplicate-id", source: "pending" });
			// 件已被消耗（命中台账 ⇒ 不会再投）：它那条 waiting 也是死条目，同步撤（否则会话会白等 7 天）。
			clearPendingWaiting(sid, id);
			continue;
		}
		const tsMs = Date.parse(String(message.ts ?? ""));
		const stamp = Number.isFinite(tsMs) ? tsMs : now;
		const destName = `${stamp}-${Math.random().toString(36).slice(2, 8)}-${name}`;
		const dest = path.join(inboxDir, destName);
		try {
			fs.renameSync(full, dest);
			moved += 1;
			// 认领成功才撤 waiting（认领失败留在 pending 的件，waiting 必须还在）。
			clearPendingWaiting(sid, id);
		} catch (error) {
			if ((error as { code?: string })?.code === "EXDEV") {
				try {
					fs.copyFileSync(full, dest);
					fs.rmSync(full, { force: true });
					moved += 1;
					clearPendingWaiting(sid, id);
				} catch {
					/* 下一次 tick 再试（waiting 保持不动） */
				}
			}
		}
	}
	return moved;
}

/** pending GC：删除超过 7 天的文件与空目录（GARBAGE_AGE_MS 同口径）。 */
export function collectPendingGarbage(root: string = mailboxRoot(), now: number = Date.now()): { removedFiles: number; removedDirs: number } {
	const result = { removedFiles: 0, removedDirs: 0 };
	const dir = pendingDir(root);
	let sessions: string[];
	try {
		sessions = fs.readdirSync(dir);
	} catch {
		return result;
	}
	for (const sid of sessions) {
		const sessionDir = path.join(dir, sid);
		let names: string[];
		try {
			if (!fs.statSync(sessionDir).isDirectory()) continue;
			names = fs.readdirSync(sessionDir);
		} catch {
			continue;
		}
		let newest = 0;
		try {
			newest = fs.statSync(sessionDir).mtimeMs;
		} catch {
			newest = now;
		}
		for (const name of names) {
			const full = path.join(sessionDir, name);
			let mtime = now;
			try {
				mtime = fs.statSync(full).mtimeMs;
				newest = Math.max(newest, mtime);
			} catch {
				continue;
			}
			if (now - mtime < GARBAGE_AGE_MS) continue;
			// 7 天窗口到点：先拿 message id（载荷里的 id 为准，坏件退回文件名 —— 写方生成的 pending 文件名就是 id），
			// 再删文件，删成功才同步清 waiting（`expiredOnly`：仍有效的 waiting 不误清）。
			let messageId = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
			if (messageId) {
				try {
					const payload = JSON.parse(fs.readFileSync(full, "utf-8"));
					if (payload && typeof payload === "object" && typeof payload.id === "string" && payload.id.trim()) {
						messageId = payload.id.trim();
					}
				} catch {
					/* 坏件：按文件名当 id */
				}
			}
			try {
				fs.rmSync(full, { force: true });
				result.removedFiles += 1;
				if (messageId) clearPendingWaiting(sid, messageId, { now, expiredOnly: true });
			} catch {
				/* ignore */
			}
		}
		if (now - newest >= GARBAGE_AGE_MS) {
			try {
				if (fs.readdirSync(sessionDir).length === 0) {
					fs.rmSync(sessionDir, { recursive: true, force: true });
					result.removedDirs += 1;
				}
			} catch {
				/* ignore */
			}
		}
	}
	return result;
}
