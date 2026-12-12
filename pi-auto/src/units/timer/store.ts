/**
 * 会话内计时器契约：权威列表落盘 `timers/<pid>.json`（写方只有本单元）。
 *
 * 落盘而不是只放内存：`/new`、`/reload`、交棒是同一进程换扩展实例，磁盘列表让新实例重新武装。
 * 进程死了就不再有唤醒 —— 这是「会话内」计时器，不跨进程（跨天用 systemd timer + mailbox-send）。
 *
 * **文件名按 pid，身份在条目里**（v2）：一个 pid 只有一个写方一份文件（`writeJsonAtomic` 的并发语义不变），
 * 而每条有自己的 `sessionId` + `origin`。`/new`、`/fork` 只 reload 扩展实例、pid 不变，所以「谁该被这条
 * 叫醒」只能看条目字段，不能看文件名。`/reload`、`/resume` 的 sessionId 不变 ⇒ 天然继承，零特判。
 *
 * v1 老文件（裸数组、条目没有 `sessionId`）**读完就退休**：`retireLegacyTimers()` 把它们从盘上摘掉并落一条审计，
 * 不做「按时间窗猜归属」的迁移（2026-12-12 起；那条路唯一的价值是给已经不存在的会话补一次唤醒，代价是猜错就跨会话叫醒）。
 */
import fs from "node:fs";
import path from "node:path";

import { audit, autoRoot, pidAlive, procStartTime, writeJsonAtomic } from "../../kit/paths.ts";
import type { WaitOrigin } from "../../kit/state.ts";

/** 计时器上限：会话内 setTimeout 只可靠到几小时~几天。 */
export const MAX_TIMER_MS = 7 * 86_400_000;

export type TimerEntry = {
	id: string;
	dueAt: number;
	note: string;
	createdAt: string;
	/** 谁排的：agent 工具 / TUI `/timer`。 */
	source?: string;
	/** 排这条时的会话 cwd：同一个 cwd 的待响计时器默认互斥。 */
	cwd?: string;
	/** 归属会话（v2 起必填）。换会话后只有本会话（或 `origin:"shared"`）的条目会被武装。 */
	sessionId: string;
	/** 默认 `"session"`：只属于排它的那个会话，换会话即休眠。 */
	origin?: WaitOrigin;
};

/** 盘上的条目：`sessionId`/`origin` 可选只是为**读完就退休**的 v1 老文件留一个读形状（见 `retireLegacyTimers`）。 */
export type StoredTimerEntry = Omit<TimerEntry, "sessionId" | "origin"> & { sessionId?: string; origin?: WaitOrigin };

/** 文件信封（v2）；读侧仍认 v1 裸数组（只为认出并退休它们，见 `retireLegacyTimers`）。 */
export type TimerFile = {
	v: 1 | 2;
	pid: number;
	/** 写这份文件的进程启动时刻（kit 的 `procStart` 口径）：pid 复用的防线。 */
	procStart: string | null;
	entries: StoredTimerEntry[];
};

/**
 * 同一个 cwd 只留一个待响计时器（默认语义）。
 *
 * 2026-12-05 事故（两个长跑项目各一次）：一轮里每到 checkpoint 就再排一个 `auto_timer`，
 * 旧条目没人撤 ⇒ 6 条 dueAt 挤在 15 分钟内，到点各塞一条，同一个收口动作被叫 4 次。
 */
export function supersedePendingTimers(list: StoredTimerEntry[], entry: TimerEntry): { list: StoredTimerEntry[]; replaced: StoredTimerEntry[] } {
	const key = (t: StoredTimerEntry) => t.cwd ?? "";
	const replaced = list.filter((t) => key(t) === key(entry) && t.id !== entry.id);
	return { list: [...list.filter((t) => !replaced.includes(t)), entry], replaced };
}

export function timersRoot(): string {
	return path.join(autoRoot(), "timers");
}

export function timersPath(pid: number = process.pid): string {
	return path.join(timersRoot(), `${pid}.json`);
}

/** 这条会不会叫醒本会话：自己的会话条目 + 显式共享。 */
export function isOwnTimer(entry: StoredTimerEntry, sessionId: string): boolean {
	return entry.origin === "shared" || entry.sessionId === sessionId;
}

/**
 * 同一进程里已经告警过的坏件。
 *
 * `readTimers()` 是**读路径**（底栏 `statusSegments` / `nextDue` / `auto_timer list` 都调它）：
 * rename 移不走（只读/权限/`.bad` 位置被占）时以前每次绘制底栏都重记一条 `timers-corrupt`。
 * 同一份文件只告警一次（读路径可能每秒重入，重复告警只会淹没日志）。
 */
const salvageWarned = new Set<string>();

/** 老件退休的审计去重（同一次启动里 `reconcile()` 可能被调多次；退休本身幂等，但审计按批只记一次）。 */
const legacyAudited = new Set<string>();

/** 同一条退休批只落一次审计：键是**批指纹**（kind + 这批 id），不是 `${pid}:${kind}`。 */
function auditLegacyOnce(pid: number, kind: string, ids: string[], detail: Record<string, unknown>): void {
	const key = `${pid}:${kind}:${[...ids].sort().join(",")}`;
	if (legacyAudited.has(key)) return;
	legacyAudited.add(key);
	audit({ kind, ids, ...detail });
}

/**
 * 坏件处理：把解析不了的列表挪到 `<pid>.json.bad` 并落一条审计，再按「没有计时器」返回。
 *
 * 为什么不再静默 `[]`：静默等于「这轮的唤醒凭空消失」，事后只有「会话没被叫起来」这一个现象可查；
 * 挪走原件（而不是原地留着）是为了让下一次写盘恢复干净状态 —— 留原地会让每次 `readTimers()` 都重复告警。
 */
function salvageCorruptTimers(file: string, reason: string): void {
	const backup = `${file}.bad`;
	let moved = false;
	try {
		fs.renameSync(file, backup);
		moved = true;
	} catch {
		/* 挪不动（权限/只读）就只告警：调用方照样拿到空列表 */
	}
	if (salvageWarned.has(file)) return;
	salvageWarned.add(file);
	audit({ kind: "timers-corrupt", pid: process.pid, file, backup, moved, reason });
}

const isTimerShaped = (t: unknown): boolean =>
	Boolean(t) && typeof (t as TimerEntry).dueAt === "number" && typeof (t as TimerEntry).id === "string";

/**
 * 读整份文件（v2 信封 / v1 裸数组）。坏 JSON 与既不是数组也不是信封的东西走 `timers-corrupt` 的旧口径。
 */
export function readTimerFile(pid: number = process.pid): TimerFile | null {
	const file = timersPath(pid);
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return null; // 没有这份文件 = 本会话没排过计时器（正常路径，不告警）
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		salvageCorruptTimers(file, String(error).slice(0, 200));
		return null;
	}
	if (Array.isArray(raw)) {
		// v1：裸数组，条目没有 sessionId/origin/procStart（交给 retireLegacyTimers 退休）。
		return { v: 1, pid, procStart: null, entries: raw.filter(isTimerShaped) as StoredTimerEntry[] };
	}
	const envelope = raw as { entries?: unknown; procStart?: unknown } | null;
	if (envelope && typeof envelope === "object" && Array.isArray(envelope.entries)) {
		return {
			v: 2,
			pid,
			procStart: typeof envelope.procStart === "string" ? envelope.procStart : null,
			entries: envelope.entries.filter(isTimerShaped) as StoredTimerEntry[],
		};
	}
	salvageCorruptTimers(file, `not-array:${typeof raw}`);
	return null;
}

/** 盘上所有条目（**不过滤归属**）：`reconcile` 判休眠、`off` 文案、`auto_timer list` 要看得见别会话的件。 */
export function readTimers(pid: number = process.pid): StoredTimerEntry[] {
	return readTimerFile(pid)?.entries ?? [];
}

/** 只会叫醒这个会话的条目（自己的 + `origin:"shared"`）。读/武装/计数都走这个口径。 */
export function readTimersFor(sessionId: string, pid: number = process.pid): StoredTimerEntry[] {
	return readTimers(pid).filter((t) => isOwnTimer(t, sessionId));
}

export function writeTimers(list: StoredTimerEntry[], pid: number = process.pid): boolean {
	const file = timersPath(pid);
	if (!list.length) {
		try {
			fs.rmSync(file, { force: true });
		} catch {
			/* 删不掉就留一份空列表：读侧过滤后等于没有计时器 */
		}
		return true;
	}
	// 原子写只有一处实现（kit：`<file>.<pid>.tmp` + rename）；写不进去就少一次唤醒，不阻断会话。
	return writeJsonAtomic(file, { v: 2, pid, procStart: procStartTime() ?? null, entries: list } satisfies TimerFile);
}

/**
 * **退休 v1 老条目**（没有 `sessionId` 的那些）与「整份文件不是本进程写的」两种情况。
 *
 * 为什么不再「按时间窗猜归属」（2026-12-12 决定）：
 *   - 2.0 起写口一律 v2 信封 + 每条带 `sessionId`，v1 只可能来自 ≤3.2.x；
 *   - 猜测口径（`createdAt >= sessionStartedAt` 认领、`source:"tui"` 收养）是这套机制里唯一会**猜错**的地方，
 *     猜错的后果是把别的会话的等待当成本会话的（或反过来静默吃掉用户意图）；而它唯一的收益是给已经不存在的
 *     会话补一次唤醒 —— 会话内计时器本来就没这能力（进程一死唤醒就不存在了）；
 *   - 留着「休眠 + legacy-unknown」的旧条目只会让索引单调增长，且每次 `reconcile` 都要重新判一遍。
 *
 * 退休口径：从盘上移除 + 一条审计（`timer-legacy-retired`，按批去重），`auto_timer list` 不再看见它们。
 * 「整份文件是别的进程写的」（信封 `procStart` 与当前进程不同 = pid 复用）整份退休：那些会话已经不在了，
 * 保留只会在下一次同 pid 起来时被误判成自己的。
 *
 * 读侧仍认 v1 裸数组（这一版只为认出它们；下一版连同裸数组读兼容一起删）。
 */
export interface LegacyRetirement {
	entries: number;
	foreignProcess: boolean;
	/** 两条审计的批次 id 快照（排障用）。 */
	ids: string[];
}

export function retireLegacyTimers(pid: number = process.pid): LegacyRetirement {
	const out: LegacyRetirement = { entries: 0, foreignProcess: false, ids: [] };
	const file = readTimerFile(pid);
	if (!file) return out;
	const ownProcStart = procStartTime();
	const foreignProcess = Boolean(file.procStart && ownProcStart && file.procStart !== ownProcStart);
	const legacy = file.entries.filter((entry) => !entry.sessionId);
	if (!foreignProcess && !legacy.length) return out;

	if (foreignProcess) {
		// 整份文件属于上一个进程（pid 复用）：一条都不留，先审计再删。
		const ids = file.entries.map((entry) => entry.id);
		auditLegacyOnce(pid, "timers-foreign-process-retired", ids, {
			pid,
			file: timersPath(pid),
			procStart: file.procStart,
			own: ownProcStart ?? null,
		});
		out.foreignProcess = true;
		out.entries = file.entries.length;
		out.ids = ids;
		writeTimers([], pid);
		return out;
	}

	const ids = legacy.map((entry) => entry.id);
	auditLegacyOnce(pid, "timer-legacy-retired", ids, { since: "v2-only", pid });
	writeTimers(
		file.entries.filter((entry) => entry.sessionId),
		pid,
	);
	out.entries = legacy.length;
	out.ids = ids;
	return out;
}

/**
 * 清掉「持有者 pid 已经不在了」的计时器文件（崩溃/重启留下的孤儿，不参与唤醒）。
 *
 * 也收 `<pid>.json.bad`（A1-F6）：salvage 只会在写侧恢复干净状态，坏件本身没人删 ⇒ 随崩溃次数单调累积。
 * **只删 pid 已确证死亡的那份**（活会话的坏件留着供人工找回），且删前先落 `timers-bad-pruned`（死会话的现场）。
 */
export function pruneDeadTimerFiles(isAlive: (pid: number) => boolean = pidAlive): number {
	let removed = 0;
	let files: string[] = [];
	try {
		files = fs.readdirSync(timersRoot());
	} catch {
		return 0;
	}
	for (const file of files) {
		const m = /^(\d+)\.json(\.bad)?$/.exec(file);
		if (!m) continue;
		const pid = Number(m[1]);
		if (pid === process.pid) continue;
		if (isAlive(pid)) continue;
		if (m[2]) audit({ kind: "timers-bad-pruned", pid, file });
		try {
			fs.rmSync(path.join(timersRoot(), file), { force: true });
			removed += 1;
		} catch {
			/* ignore */
		}
	}
	return removed;
}
