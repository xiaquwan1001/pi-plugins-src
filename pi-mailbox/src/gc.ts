/**
 * 收件箱卫生。
 *
 * 两类垃圾都是**无界增长**的实测问题：
 *   1. 认领后进程被杀 ⇒ `<name>.json.delivering` 永远不会被重新看到；
 *   2. `.bad/.expired/.dropped/.stale/.held/.rejected` 证据文件与死 pid 的收件箱目录（只增不减）；
 */
import fs from "node:fs";
import path from "node:path";

import { fileMtimeMs } from "pi-plugin-kit";

import { legacyHandoffReason } from "./delivery/plan.ts";
import { inboxRoot } from "./paths.mjs";
import { pidAlive } from "./presence.mjs";
import { logLine } from "./log.mjs";
import { warnDeprecated } from "./deprecations.mjs";

/** 已认领（`.delivering`）但这么久没投出去 = 认领它的进程死了，放回收件箱重投。 */
export const DELIVERING_STALE_MS = 10 * 60_000;
/**
 * 认领名里带 pid 时的「慢投递」上限：认领者**还活着**就只在这个年龄之后才按超时放回（默认 30 分钟）。
 * 为什么不再用 10 分钟：文件躺在 `.delivering` 上但进程好好地活着（长注入/卡在宿主里）时，
 * 按 mtime 放回等于把正在投的件再投一遍 —— 这正是「同一文件投两次」的成因之一。
 */
export const DELIVERING_ALIVE_MAX_MS = 3 * DELIVERING_STALE_MS;
/**
 * 认领名：新格式 `x.json.<pid>.delivering`（带认领 pid）/ 旧格式 `x.json.delivering`（兼容读）。
 * 两种都必须认（滚动升级期旧进程会写旧名），命中后目标名都是 `x.json`。
 * **旧格式兼容读已弃用**（`src/deprecations.mjs` 的 `format:delivering-without-pid`，0.10.3 起、1.0.0 移除）：
 * 命中一次就警告一次（同进程），让「还在跟旧版写方混跑」这件事在日志/stderr 里可观测。
 */
export const DELIVERING_NAME = /\.json(?:\.(\d+))?\.delivering$/;
/**
 * 证据文件（.bad/.expired/.dropped/.stale/.held/.rejected/.wrong-recipient）的保留期；
 * `.rejected` 是异步投递失败的死信、`.wrong-recipient` 是收件实例不符的扣件（同档清理）。
 */
export const GARBAGE_AGE_MS = 7 * 86_400_000;
// 同值 7 天也是离线排队 waiting 条目的 deadline 口径（pending 7d GC 窗口）；`bin/mailbox-send` 里的
// `PENDING_WAITING_TTL_MS` 与这里同值 —— 那个 CLI 是发布面，不能 import `.ts`（见其常量注释）。
/** 死 pid 收件箱目录的保留期：进程没了就没人再来投它，留一天给人看现场足够。 */
export const DEAD_INBOX_AGE_MS = 86_400_000;
/**
 * **空**死目录的保留期（默认 5 分钟）：`inbox/<pid>/` 里一个文件都没有、pid 也死了，就是 fanout 会话留下的
 * 空壳，没有现场可留 —— 按「一个心跳量级」早删，不必陪死件的 1 天保留期一起攒（实测这类空壳数量可观、且从无内容）。
 * env `PI_MAILBOX_EMPTY_DIR_TTL_MS` 可调（诊断/测试用：非负数字生效，空/非法值退回默认）。
 */
export const EMPTY_INBOX_DIR_AGE_MS = 5 * 60_000;

/** 空死目录的实际阈值：`PI_MAILBOX_EMPTY_DIR_TTL_MS` 每次现读（与路径同口径，import 后再设也生效）。 */
function emptyDirAgeMs(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): number {
	const text = String(env.PI_MAILBOX_EMPTY_DIR_TTL_MS ?? "").trim();
	const ms = text === "" ? Number.NaN : Number(text);
	return Number.isFinite(ms) && ms >= 0 ? ms : EMPTY_INBOX_DIR_AGE_MS;
}

/**
 * 收件箱卫生：放回超时未投的 `.delivering`，清理过期证据文件与死 pid 目录。
 * `root` 是**收件箱根**（`<mailboxRoot>/inbox`，里面是 `<pid>/` 目录）。
 * 放回判据（2026-12-09）：
 *   - 新格式 `x.json.<pid>.delivering`：认领 pid **已死**就立即放回（死者不可能再投）；
 *     活着则只在年龄 > `DELIVERING_ALIVE_MAX_MS`（3× stale）时放回 —— 活着的慢投递不再被判超时。
 *   - 旧格式 `x.json.delivering`（无 pid）：保持原口径（年龄 ≥ `DELIVERING_STALE_MS` 就放回）。
 * 每次放回都记一行 `logs/requeued.log`（`file` / `claimedPid` / `ageMs` / `dead`）——“放回”没有其它观测通道，
 * 否则消息默默晚投十分钟也查不出来。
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
		const claimedPid = Number.isInteger(pid) && pid > 0 ? pid : null;
		let newest = fileMtimeMs(dir) ?? Date.now();
		for (const entry of entries) {
			const full = path.join(dir, entry);
			newest = Math.max(newest, fileMtimeMs(full) ?? Date.now());
			const delivering = DELIVERING_NAME.exec(entry);
			if (delivering) {
				const claimPid = delivering[1] ? Number(delivering[1]) : null;
				const ageMs = now - (fileMtimeMs(full) ?? Date.now());
				// 旧格式（无认领 pid）= 兼容读，已登记弃用；只在这里警告，别在判别分支里再警告一次。
				if (claimPid === null) warnDeprecated("format:delivering-without-pid");
				const dead = !isAlive(claimPid ?? pid);
				const staleMs = claimPid === null ? DELIVERING_STALE_MS : DELIVERING_ALIVE_MAX_MS;
				// 旧格式没有认领 pid，只能按年龄判（兼容读）；新格式先看认领者死活，再看「慢得离谱」。
				if (claimPid === null ? ageMs < DELIVERING_STALE_MS : !dead && ageMs <= DELIVERING_ALIVE_MAX_MS) continue;
				try {
					fs.renameSync(full, full.replace(DELIVERING_NAME, ".json"));
					result.requeued += 1;
					// 「放回」必须可观测（2026-12-09 审计 P2）：哪个件、原先是谁认领的（文件名 pid 段；旧格式只能记
					// inbox 目录名）、躺了多久、认领者是否已死（`dead` 区分「认领进程被杀」与「活着的慢投递超上限」）。
					logLine("requeued", {
						pid: process.pid,
						file: entry,
						claimedPid: claimPid ?? claimedPid,
						ageMs,
						staleMs,
						dead,
					});
				} catch {
					/* 别的进程刚投掉 */
				}
				continue;
			}
			if (!/\.(bad|expired|dropped|stale|held|rejected|wrong-recipient)$/.test(entry)) continue;
			if (now - (fileMtimeMs(full) ?? Date.now()) < GARBAGE_AGE_MS) continue;
			try {
				fs.rmSync(full, { force: true });
				result.removedFiles += 1;
			} catch {
				/* ignore */
			}
		}
		// 空死目录：没有文件就没现场可留，按 EMPTY_INBOX_DIR_AGE_MS 早删；有件的死 pid 目录仍按
		// DEAD_INBOX_AGE_MS（1 天）留够看现场的时间 —— 附件/正文都还可能等人去看。
		if (entries.length === 0 && !isAlive(pid) && now - newest >= emptyDirAgeMs()) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
				result.removedDirs += 1;
			} catch {
				/* ignore */
			}
			continue;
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

// 以下只兼容 index.ts 旧导出，扩展不再按 session_start 扫描或记录换会话时间。
export type InboxEntry = { from?: string | null; kind?: string | null; ts?: string | null; [key: string]: unknown };

/** @deprecated 仅供显式调用的旧脚本。正常投递由收件时的隔离判据负责。 */
export function dropStaleHandoffs(inboxDir: string, reason: string | undefined): number {
	if (reason !== "new" && reason !== "fork") return 0;
	let names: string[];
	try {
		names = fs.readdirSync(inboxDir).filter((f) => f.endsWith(".json") || DELIVERING_NAME.test(f));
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
		if (!legacyHandoffReason(message)) continue;
		try {
			fs.renameSync(full, `${full.replace(DELIVERING_NAME, ".json")}.stale`);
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

/** @deprecated 仅兼容旧脚本的时间比较；不能据此放行交接件。 */
export function isHandoffFromBeforeReplacement(message: InboxEntry, replacedAt: string | undefined): boolean {
	if (!replacedAt || !legacyHandoffReason(message)) return false;
	const at = Date.parse(replacedAt);
	const ts = Date.parse(String(message.ts ?? ""));
	return Number.isFinite(at) && Number.isFinite(ts) && ts < at;
}
