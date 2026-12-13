/**
 * 收件箱卫生 + 换会话扣件（读方语义 7）。
 *
 * 三类垃圾都是**无界增长**的实测问题：
 *   1. 认领后进程被杀 ⇒ `<name>.json.delivering` 永远不会被重新看到；
 *   2. `.bad/.expired/.dropped/.stale/.rejected` 证据文件与死 pid 的收件箱目录（只增不减）；
 *   3. **死 pid 的 presence 名册文件**（实测绝大多数是死 pid，还夹着 0 字节半截文件）——
 *      读方按 `readdirSync(presence)` 遍历，幽灵会话会让 `mailbox-send --list` 说谎。
 */
import fs from "node:fs";
import path from "node:path";

import { inboxRoot, presenceDir } from "./paths.mjs";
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
 * 证据文件（.bad/.expired/.dropped/.stale/.rejected/.wrong-recipient）的保留期；
 * `.rejected` 是异步投递失败的死信、`.wrong-recipient` 是收件实例不符的扣件（同档清理）。
 */
export const GARBAGE_AGE_MS = 7 * 86_400_000;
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
 * 死 pid 名册文件的宽限期：心跳间隔 15s，5 分钟足够区分「刚退出」与「文件是尸块」。
 * 只按 **pid 死活** 判，不按心跳新旧 —— pid 被复用给别的进程时文件还在，误删会抹掉活会话的名册。
 */
export const DEAD_PRESENCE_AGE_MS = 5 * 60_000;
/** 名册清扫的节流间隔：`drainInbox()` 每 4s 跑一次，没必要每次都 stat 一遍整个名册目录。 */
export const PRESENCE_GC_INTERVAL_MS = 60_000;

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
		let newest = mtimeOf(dir);
		for (const entry of entries) {
			const full = path.join(dir, entry);
			newest = Math.max(newest, mtimeOf(full));
			const delivering = DELIVERING_NAME.exec(entry);
			if (delivering) {
				const claimPid = delivering[1] ? Number(delivering[1]) : null;
				const ageMs = now - mtimeOf(full);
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
			if (!/\.(bad|expired|dropped|stale|rejected|wrong-recipient)$/.test(entry)) continue;
			if (now - mtimeOf(full) < GARBAGE_AGE_MS) continue;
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

/**
 * 名册卫生：删掉**死 pid** 的 `<presenceDir>/<pid>.json`，返回删掉的 pid 列表。
 *
 * 判据只有一条：`isAlive(pid)` 为假 **且** 文件 mtime 早于 `DEAD_PRESENCE_AGE_MS`。
 *   - 活着的 pid 一律不动（哪怕心跳很旧：macOS 休眠/长阻塞都会让心跳停，但会话还在）——
 *     pid 复用场景下误删等于「活会话从名册里消失」；
 *   - 文件名不是正整数 pid 的垃圾文件（如 0 字节的半截 tmp）同样按 mtime 过期清掉；
 *   - **自己的 pid 永不删**（`ownPid`），防止 `pidAlive` 在某些容器/权限场景下误判。
 */
export function collectPresenceGarbage(
	dir: string = presenceDir(),
	now: number = Date.now(),
	isAlive: (pid: number) => boolean = pidAlive,
	ownPid: number = process.pid,
): { removed: number[]; inspected: number } {
	const result: { removed: number[]; inspected: number } = { removed: [], inspected: 0 };
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return result;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const pid = Number(name.slice(0, -".json".length));
		result.inspected += 1;
		const full = path.join(dir, name);
		if (Number.isInteger(pid) && pid > 0) {
			if (pid === ownPid || isAlive(pid)) continue;
		}
		if (now - mtimeOf(full) < DEAD_PRESENCE_AGE_MS) continue;
		try {
			fs.rmSync(full, { force: true });
			if (Number.isInteger(pid) && pid > 0) result.removed.push(pid);
		} catch {
			/* 别的进程刚好在写/删：下一轮再说 */
		}
	}
	if (result.removed.length) logLine("presence-gc", { pid: process.pid, removed: result.removed, inspected: result.inspected });
	return result;
}

let lastPresenceGc = 0;

/**
 * 节流版名册清扫：`drainInbox()` 每轮调用，实际最多 `PRESENCE_GC_INTERVAL_MS` 跑一次。
 * `force` 给测试与 `/mailbox` 手工清理用。
 */
export function maybeCollectPresenceGarbage(now: number = Date.now(), force = false): number {
	if (!force && now - lastPresenceGc < PRESENCE_GC_INTERVAL_MS) return 0;
	lastPresenceGc = now;
	try {
		return collectPresenceGarbage(presenceDir(), now).removed.length;
	} catch {
		return 0; // 卫生动作失败不影响投递
	}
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
 * 也要扫 `*.json.delivering` / `*.json.<pid>.delivering`：那是上一个进程认领到一半的件（gc 会把它放回 `*.json`）——
 * 只扫 `*.json` 会漏扣，旧 handoff 放回后再投给新会话。扣下时统一改名 `.stale`
 * （`x.json[.<pid>].delivering` → `x.json.stale`），日志记原文件名。
 * 没有收件箱 / 解析失败一律静默跳过（同 `collectInboxGarbage()` 的容错风格）：不因为信箱坏了影响会话。
 *
 * 返回扣下的条数（0 = 不是换会话 / 没有收件箱 / 没有这类件）。
 */
export function dropStaleHandoffs(inboxDir: string, reason: string | undefined): number {
	if (!SESSION_REPLACEMENT_REASONS.has(String(reason ?? ""))) return 0;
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
		if (message?.from !== "pi-auto" || message?.kind !== "handoff") continue;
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

/**
 * 内容级守卫（读方语义 7 的补丁）：换会话之前写的 `kind:"handoff"` 件，无论**文件名**是什么形态都算过期。
 *
 * 为什么不能只靠 `dropStaleHandoffs()` 的文件名口径：被认领的件（`x.json[.<pid>].delivering`）在 gc 放回后
 * 变回 `x.json` —— 那时它已经不在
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
