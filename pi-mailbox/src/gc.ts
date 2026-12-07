/**
 * 收件箱卫生 + 换会话扣件（读方语义 7）。
 *
 * 两类垃圾都是**无界增长**的实测问题（2026-12-05 审计）：
 *   1. 认领后进程被杀 ⇒ `<name>.json.delivering` 永远不会被重新看到；
 *   2. `.bad/.expired/.dropped/.stale` 证据文件与死 pid 的收件箱目录（实测 576 个死目录）。
 */
import fs from "node:fs";
import path from "node:path";

import { inboxRoot } from "./paths.mjs";
import { pidAlive } from "./presence.mjs";
import { logLine } from "./log.mjs";

/** 已认领（`.delivering`）但这么久没投出去 = 认领它的进程死了，放回收件箱重投。 */
export const DELIVERING_STALE_MS = 10 * 60_000;
/** 证据文件（.bad/.expired/.dropped/.stale）的保留期。 */
export const GARBAGE_AGE_MS = 7 * 86_400_000;
/** 死 pid 收件箱目录的保留期：进程没了就没人再来投它，留一天给人看现场足够。 */
export const DEAD_INBOX_AGE_MS = 86_400_000;

/** `session_start` 里「换了会话实例」的 reason（`/new`、`/fork`；`resume`/`reload`/`startup` 不算）。 */
export const SESSION_REPLACEMENT_REASONS = new Set(["new", "fork"]);

/** 文件/目录的 mtime；取不到按“现在”算（宁可晚删，不可误删）。 */
function mtimeOf(target: string): number {
	try {
		return fs.statSync(target).mtimeMs;
	} catch {
		return Date.now();
	}
}

/**
 * 收件箱卫生：放回超时未投的 `.delivering`，清理过期证据文件与死 pid 目录。
 * `root` 是**收件箱根**（`<mailboxRoot>/inbox`，里面是 `<pid>/` 目录）。
 */
export function collectInboxGarbage(
	root: string = inboxRoot(),
	now: number = Date.now(),
	isAlive: (pid: number) => boolean = pidAlive,
): { requeued: number; removedDirs: number; removedFiles: number } {
	const result = { requeued: 0, removedDirs: 0, removedFiles: 0 };
	let dirs: string[];
	try {
		dirs = fs.readdirSync(root);
	} catch {
		return result;
	}
	for (const name of dirs) {
		const dir = path.join(root, name);
		let entries: string[];
		try {
			if (!fs.statSync(dir).isDirectory()) continue;
			entries = fs.readdirSync(dir);
		} catch {
			continue;
		}
		const pid = Number(name);
		let newest = mtimeOf(dir);
		for (const entry of entries) {
			const full = path.join(dir, entry);
			newest = Math.max(newest, mtimeOf(full));
			if (entry.endsWith(".json.delivering")) {
				if (now - mtimeOf(full) < DELIVERING_STALE_MS) continue;
				try {
					fs.renameSync(full, full.slice(0, -".delivering".length));
					result.requeued += 1;
				} catch {
					/* 别的进程刚投掉 */
				}
				continue;
			}
			if (!/\.(bad|expired|dropped|stale)$/.test(entry)) continue;
			if (now - mtimeOf(full) < GARBAGE_AGE_MS) continue;
			try {
				fs.rmSync(full, { force: true });
				result.removedFiles += 1;
			} catch {
				/* ignore */
			}
		}
		// 死 pid 的目录：谁也不会再来投它，过期后整个删掉
		if (!isAlive(pid) && now - newest >= DEAD_INBOX_AGE_MS) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
				result.removedDirs += 1;
			} catch {
				/* ignore */
			}
		}
	}
	return result;
}

/** 投递件的最小形状（扣件判据只看 from/kind/ts）。 */
export type InboxEntry = { from?: string | null; kind?: string | null; ts?: string | null; [key: string]: unknown };

/**
 * 读方语义 7（2026-12-06）：换会话时扣下上一会话残留的 **pi-auto 交接件**。
 *
 * 信箱按 `inbox/<pid>/` 分箱，而 `/new` 与 pi-auto 交接换会话是**同进程换实例**（pid 不变）：
 * 上一会话排的那条 `kind:"handoff"`（「本会话别再开新活、去写 brief」）会留给新会话的
 * `session_start`，投进去就诱发第二次交棒 —— 那件事已经发生了。所以这里先把它改名 `.stale`
 * 并记 `logs/dropped.log`（`reason:"stale-after-session-replacement"`）。
 *
 * 只认 `from==="pi-auto" && kind==="handoff"`：其余 kind（`timer`/`bg`/`idle`/`nudge`/null）
 * 是给**新会话**的合法唤醒（盘上计时器与进程同 pid 存活），一条都不许动。
 * 必须在 `drainInbox()` **之前**调用，否则同一次 `session_start` 就把它投出去了。
 * 也要扫 `*.json.delivering`：那是上一个进程认领到一半的件（`DELIVERING_STALE_MS` 后会被放回 `*.json`）——
 * 只扫 `*.json` 会漏扣，旧 handoff 十分钟后再投给新会话。扣下时统一改名 `.stale`
 * （`x.json.delivering` → `x.json.stale`），日志记原文件名。
 * 没有收件箱 / 解析失败一律静默跳过（同 `collectInboxGarbage()` 的容错风格）：不因为信箱坏了影响会话。
 *
 * 返回扣下的条数（0 = 不是换会话 / 没有收件箱 / 没有这类件）。
 */
export function dropStaleHandoffs(inboxDir: string, reason: string | undefined): number {
	if (!SESSION_REPLACEMENT_REASONS.has(String(reason ?? ""))) return 0;
	let names: string[];
	try {
		names = fs.readdirSync(inboxDir).filter((f) => f.endsWith(".json") || f.endsWith(".json.delivering"));
	} catch {
		return 0;
	}
	let dropped = 0;
	for (const name of names) {
		const full = path.join(inboxDir, name);
		let message: InboxEntry;
		try {
			message = JSON.parse(fs.readFileSync(full, "utf-8"));
		} catch {
			continue; // 解析失败的留给 drainInbox 记 .bad，这里不抢
		}
		if (message?.from !== "pi-auto" || message?.kind !== "handoff") continue;
		try {
			fs.renameSync(full, `${full.replace(/\.delivering$/, "")}.stale`);
		} catch {
			continue; // 别的进程刚认领/删掉
		}
		dropped += 1;
		logLine("dropped", {
			pid: process.pid,
			file: name,
			from: message.from,
			kind: message.kind,
			reason: "stale-after-session-replacement",
			text: String(message.text ?? "").slice(0, 200),
		});
	}
	return dropped;
}

/**
 * 内容级守卫（读方语义 7 的补丁）：换会话之前写的 `kind:"handoff"` 件，无论**文件名**是什么形态都算过期。
 *
 * 为什么不能只靠 `dropStaleHandoffs()` 的文件名口径：被认领的件（`x.json.delivering`）在
 * `DELIVERING_STALE_MS` 之后会被 `requeueClaimed()` 放回 `x.json` —— 那时它已经不在
 * `session_start` 的扣件时机里，文件名/认领状态都恢复成「没投过」，若新会话还在，它照样被投出去
 * （第二次交棒）。`ts` 不会变，所以判据按内容：`ts < replacedAt`。
 *
 * 判据只覆盖 `from === "pi-auto" && kind === "handoff"`：其余 kind 是给新会话的合法唤醒。
 */
export function isHandoffFromBeforeReplacement(message: InboxEntry, replacedAt: string | undefined): boolean {
	if (!replacedAt) return false;
	if (message?.from !== "pi-auto" || message?.kind !== "handoff") return false;
	const at = Date.parse(replacedAt);
	const ts = Date.parse(String(message.ts ?? ""));
	return Number.isFinite(at) && Number.isFinite(ts) && ts < at;
}
