/**
 * 会话内计时器契约：权威列表落盘 `timers/<pid>.json`（写方只有本单元），进程死了就不再有唤醒
 * （跨天用 systemd timer + mailbox-send）。
 * **文件名按 pid，身份在条目里**（v2）：一个 pid 只有一份文件（`writeJsonAtomic` 并发语义不变），每条
 * 自带 `sessionId` + `origin`；`/new`、`/fork` reload 扩展实例而 pid 不变，`/reload`、`/resume` 的
 * sessionId 不变 ⇒ 继承/归属只看条目字段，零特判。
 */
import fs from "node:fs";
import path from "node:path";

import { audit, isOwnWaitingEntry, pidAlive } from "pi-auto-core";
import { timersPath as contractTimersPath } from "pi-auto-core/contract";
import type { TimerEntry } from "../../policy/timer.ts";
import { currentIndex, isWaitingEntry, writeWaitingIndex } from "../waiting-index.ts";

/** `<autoRoot>/timers` —— 由 `pi-auto-core/contract` 的 `timersPath` 派生（路径口径唯一真源）。 */
export function timersRoot(): string {
	return path.dirname(timersPath());
}

/** 委托 `pi-auto-core/contract#timersPath`（`<autoRoot>/timers/<pid>.json`）。 */
export function timersPath(pid: number = process.pid): string {
	return contractTimersPath(pid);
}

/**
 * 同一进程里已经告警过的坏件。
 *
 * `readTimers()` 是**读路径**（底栏 `statusSegments` / `nextDue` / `auto_timer list` 都调它）：
 * rename 移不走（只读/权限/`.bad` 位置被占）时以前每次绘制底栏都重记一条 `timers-corrupt`。
 * 同一份文件只告警一次（读路径可能每秒重入，重复告警只会淹没日志）。
 */
const salvageWarned = new Set<string>();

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

function isTimer(value: unknown): value is TimerEntry {
	const t = value as TimerEntry;
	return isWaitingEntry(value) && Number.isSafeInteger(t.dueAt) && t.dueAt > 0 && Number.isFinite(new Date(t.dueAt).getTime()) &&
		typeof t.note === "string" && typeof t.createdAt === "string" && Number.isFinite(Date.parse(t.createdAt)) &&
		(t.cwd === undefined || typeof t.cwd === "string");
}

export function readTimerFile(pid: number = process.pid) {
	return currentIndex("timers", timersPath(pid), pid, isTimer, salvageCorruptTimers);
}

/** 包含其他会话的休眠件。 */
export function readTimers(pid: number = process.pid): TimerEntry[] {
	return readTimerFile(pid)?.entries ?? [];
}

export function readTimersFor(sessionId: string, pid: number = process.pid): TimerEntry[] {
	return readTimers(pid).filter(t => isOwnWaitingEntry(t, sessionId));
}

export function writeTimers(list: TimerEntry[], pid: number = process.pid): boolean {
	return writeWaitingIndex(timersPath(pid), pid, list);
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
