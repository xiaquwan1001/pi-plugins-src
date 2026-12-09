/**
 * 会话内计时器契约：权威列表落盘 `timers/<pid>.json`（写方只有本单元）。
 *
 * 落盘而不是只放内存：`/new`、`/reload`、交棒是同一进程换扩展实例，磁盘列表让新实例重新武装。
 * 进程死了就不再有唤醒 —— 这是「会话内」计时器，不跨进程（跨天用 systemd timer + mailbox-send）。
 */
import fs from "node:fs";
import path from "node:path";

import { audit, autoRoot, pidAlive, writeJsonAtomic } from "../../kit/paths.ts";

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
};

/**
 * 同一个 cwd 只留一个待响计时器（默认语义）。
 *
 * 2026-12-05 事故（y700-elden / lobcorp 各一次）：一轮里每到 checkpoint 就再排一个 `auto_timer`，
 * 旧条目没人撤 ⇒ 6 条 dueAt 挤在 15 分钟内，到点各塞一条，同一个收口动作被叫 4 次。
 */
export function supersedePendingTimers(list: TimerEntry[], entry: TimerEntry): { list: TimerEntry[]; replaced: TimerEntry[] } {
	const key = (t: TimerEntry) => t.cwd ?? "";
	const replaced = list.filter((t) => key(t) === key(entry) && t.id !== entry.id);
	return { list: [...list.filter((t) => !replaced.includes(t)), entry], replaced };
}

export function timersRoot(): string {
	return path.join(autoRoot(), "timers");
}

export function timersPath(pid: number = process.pid): string {
	return path.join(timersRoot(), `${pid}.json`);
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

export function readTimers(pid: number = process.pid): TimerEntry[] {
	const file = timersPath(pid);
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return []; // 没有这份文件 = 本会话没排过计时器（正常路径，不告警）
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		salvageCorruptTimers(file, String(error).slice(0, 200));
		return [];
	}
	if (!Array.isArray(raw)) {
		salvageCorruptTimers(file, `not-array:${typeof raw}`);
		return [];
	}
	return raw.filter((t) => t && typeof t.dueAt === "number" && typeof t.id === "string") as TimerEntry[];
}

export function writeTimers(list: TimerEntry[], pid: number = process.pid): void {
	const file = timersPath(pid);
	if (!list.length) {
		try {
			fs.rmSync(file, { force: true });
		} catch {
			/* 删不掉就留一份空列表：读侧过滤后等于没有计时器 */
		}
		return;
	}
	// 原子写只有一处实现（kit：`<file>.<pid>.tmp` + rename）；写不进去就少一次唤醒，不阻断会话。
	writeJsonAtomic(file, list);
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
