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
 * v1 老文件（裸数组、条目没有 `sessionId`）在 `claimLegacyTimers()` 里惰性迁移，见 §「老文件迁移」。
 */
import fs from "node:fs";
import path from "node:path";

import { audit, autoRoot, pidAlive, procStartTime, writeJsonAtomic } from "../../kit/paths.ts";
import type { WaitOrigin, WaitScope } from "../../kit/state.ts";

/** 计时器上限：会话内 setTimeout 只可靠到几小时~几天。 */
export const MAX_TIMER_MS = 7 * 86_400_000;

/** 认不出归属的旧条目用的 sessionId 占位：休眠（不删、不 arm），可被 `cancel` / `off` 文案看见。 */
export const LEGACY_SESSION_ID = "legacy-unknown";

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

/** 盘上的条目：v1 老文件没有归属字段，由 `claimLegacyTimers()` 补齐。 */
export type StoredTimerEntry = Omit<TimerEntry, "sessionId" | "origin"> & { sessionId?: string; origin?: WaitOrigin };

/** 文件信封（v2）；读侧兼容 v1 裸数组（归一成 `v:1`）。 */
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

/** 老件迁移的审计去重（同一次启动里 `reconcile()` 可能被调多次，迁移本身是幂等的）。 */
const legacyAudited = new Set<string>();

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
		// v1：裸数组，条目没有 sessionId/origin/procStart（交给 claimLegacyTimers 判归属）。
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

/** 一条老条目该变成什么（纯函数，四个分支见下）。`null` = 这条本来就有归属，不用迁移。 */
export type LegacyVerdict = "claimed" | "adopted-user" | "dormant" | "expired";

export interface LegacyDecision {
	verdict: LegacyVerdict;
	/** 迁移后的条目；`null` = 回收（超过上限的休眠件）。 */
	entry: StoredTimerEntry | null;
	reason?: "no-timestamp" | "expired";
}

/**
 * v1 老条目的归属判定（不猜内容，只用时间窗 + `source`）：
 *   - 本会话开始之后排的 ⇒ 认领（`source:"tui"` 仍是用户显式共享）；
 *   - 更早的 `source:"tui"` ⇒ 用户显式 `/timer`，标 `legacy-unknown` + `shared`，**照常 arm**（不许静默丢用户意图）；
 *   - 更早的非 tui（agent 的 checkpoint）⇒ `legacy-unknown` + `session`，**休眠**（不 arm、不删）；
 *   - `createdAt` 解析不出来 ⇒ 同上休眠（`reason:"no-timestamp"`）。
 * 休眠件只有 `dueAt` 早过 `MAX_TIMER_MS` 才回收（先审计）。
 */
export function classifyLegacyEntry(entry: StoredTimerEntry, scope: WaitScope, now: number = Date.now()): LegacyDecision | null {
	if (entry.sessionId) return null;
	const created = Date.parse(String(entry.createdAt ?? ""));
	const started = Date.parse(String(scope.startedAt ?? ""));
	const isTui = entry.source === "tui";
	if (Number.isFinite(created) && Number.isFinite(started) && created >= started) {
		return { verdict: "claimed", entry: { ...entry, sessionId: scope.sessionId, origin: isTui ? "shared" : "session" } };
	}
	if (Number.isFinite(created) && isTui) {
		return { verdict: "adopted-user", entry: { ...entry, sessionId: LEGACY_SESSION_ID, origin: "shared" } };
	}
	if (entry.dueAt < now - MAX_TIMER_MS) return { verdict: "expired", entry: null, reason: "expired" };
	return {
		verdict: "dormant",
		entry: { ...entry, sessionId: LEGACY_SESSION_ID, origin: "session" },
		reason: Number.isFinite(created) ? undefined : "no-timestamp",
	};
}

/**
 * 一次迁移最多记一条：去重键是**批指纹**（kind + 这批 id），不是 `${pid}:${kind}`。
 *
 * 用 `${pid}:${kind}` 时，同一进程里第二批不同的 dormant 条目（`/new` 换了会话又来一份老文件）
 * 会因为「第一批已经记过 dormant」而整批不落审计。同一批重复调用仍然只记一次（迁移是幂等的）。
 */
function auditLegacyOnce(pid: number, kind: string, ids: string[], detail: Record<string, unknown>): void {
	const key = `${pid}:${kind}:${[...ids].sort().join(",")}`;
	if (legacyAudited.has(key)) return;
	legacyAudited.add(key);
	audit({ kind, ids, ...detail });
}

export interface LegacyMigration {
	claimed: number;
	adoptedUser: number;
	dormant: number;
	expired: number;
	/** pid 复用：整份索引是上一个进程的现场，回收掉的非 tui 条目数。 */
	prunedForeignProcess: number;
}

/**
 * 惰性迁移 v1 老文件（`reconcile()` 前跑一次；不写一次性迁移脚本、不批量改写）。
 *
 * 写失败就**保持旧形状继续跑**（`writeJsonAtomic` 失败不抛）：条目仍然没有 `sessionId` ⇒ 读侧过滤后
 * 等于休眠，绝不会叫醒错的会话。`pid` 复用（信封 `procStart` 与当前进程不同）先按死进程处理：
 * 非 tui 条目回收，用户 `/timer` 条目改休眠不删。
 */
export function claimLegacyTimers(scope: WaitScope, pid: number = process.pid, now: number = Date.now()): LegacyMigration {
	const out: LegacyMigration = { claimed: 0, adoptedUser: 0, dormant: 0, expired: 0, prunedForeignProcess: 0 };
	const file = readTimerFile(pid);
	if (!file) return out;
	const ownProcStart = procStartTime();
	const legacy = file.entries.filter((t) => !t.sessionId);
	const foreignProcess = Boolean(file.procStart && ownProcStart && file.procStart !== ownProcStart);
	if (!legacy.length && !foreignProcess) return out;

	if (foreignProcess) {
		// 这份文件是**上一个进程**写的（pid 复用）：条目一律休眠/回收，一条都不 arm。
		const keep: StoredTimerEntry[] = [];
		for (const entry of file.entries) {
			if (entry.source === "tui") keep.push({ ...entry, sessionId: LEGACY_SESSION_ID, origin: "session" });
			else out.prunedForeignProcess += 1;
		}
		audit({
			kind: "timers-legacy-pruned",
			pid,
			file: timersPath(pid),
			procStart: file.procStart,
			own: ownProcStart ?? null,
			kept: keep.length,
			pruned: out.prunedForeignProcess,
		});
		writeTimers(keep, pid);
		return out;
	}

	const keep: StoredTimerEntry[] = [];
	const ids: Record<LegacyVerdict, string[]> = { claimed: [], "adopted-user": [], dormant: [], expired: [] };
	for (const entry of file.entries) {
		const decision = classifyLegacyEntry(entry, scope, now);
		if (!decision) {
			keep.push(entry);
			continue;
		}
		ids[decision.verdict].push(entry.id);
		if (decision.verdict === "claimed") out.claimed += 1;
		else if (decision.verdict === "adopted-user") out.adoptedUser += 1;
		else if (decision.verdict === "dormant") out.dormant += 1;
		else out.expired += 1;
		if (decision.entry) keep.push(decision.entry);
	}
	// 顺序与旧实现一致：不静默丢，先审计再写。
	if (out.claimed) auditLegacyOnce(pid, "timer-legacy-claimed", ids["claimed"], { sessionId: scope.sessionId });
	if (out.adoptedUser) auditLegacyOnce(pid, "timer-legacy-adopted-user", ids["adopted-user"], { sessionId: scope.sessionId });
	if (out.dormant) auditLegacyOnce(pid, "timer-legacy-dormant", ids["dormant"], { sessionId: LEGACY_SESSION_ID, current: scope.sessionId });
	if (out.expired) auditLegacyOnce(pid, "timer-legacy-expired", ids["expired"], { maxMs: MAX_TIMER_MS });
	writeTimers(keep, pid);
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
