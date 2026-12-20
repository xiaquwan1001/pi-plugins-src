/**
 * 离线队列（C2）：`<root>/pending/<sessionId>/<id>.json` → 原子认领到 `inbox/<pid>/`。
 *
 * 时机：`session_start` 与每次 4s tick（都在 `drain()` 里，先认领再 drainInbox）。
 * 去重：按 message `id` + sessionId（pending 目录本身按 sessionId 分箱；已投 id 记在
 * `<root>/state/delivered-ids.json`，命中即扣下不投）。GC：pending 文件/空目录保留 7 天。
 */
import fs from "node:fs";
import path from "node:path";

import { logLine } from "../log.mjs";
import { mailboxRoot, pendingDir } from "../paths.mjs";
import { GARBAGE_AGE_MS } from "../gc.ts";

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
			continue;
		}
		const tsMs = Date.parse(String(message.ts ?? ""));
		const stamp = Number.isFinite(tsMs) ? tsMs : now;
		const destName = `${stamp}-${Math.random().toString(36).slice(2, 8)}-${name}`;
		const dest = path.join(inboxDir, destName);
		try {
			fs.renameSync(full, dest);
			moved += 1;
		} catch (error) {
			if ((error as { code?: string })?.code === "EXDEV") {
				try {
					fs.copyFileSync(full, dest);
					fs.rmSync(full, { force: true });
					moved += 1;
				} catch {
					/* 下一次 tick 再试 */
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
			try {
				fs.rmSync(full, { force: true });
				result.removedFiles += 1;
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
