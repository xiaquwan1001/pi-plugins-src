/**
 * 会话内计时器契约：权威列表落盘 `timers/<pid>.json`（写方只有本单元）。
 *
 * 落盘而不是只放内存：`/new`、`/reload`、交棒是同一进程换扩展实例，磁盘列表让新实例重新武装。
 * 进程死了就不再有唤醒 —— 这是「会话内」计时器，不跨进程（跨天用 systemd timer + mailbox-send）。
 */
import fs from "node:fs";
import path from "node:path";

import { autoRoot } from "../../kit/paths.ts";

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

export function readTimers(pid: number = process.pid): TimerEntry[] {
	try {
		const raw = JSON.parse(fs.readFileSync(timersPath(pid), "utf8"));
		if (!Array.isArray(raw)) return [];
		return raw.filter((t) => t && typeof t.dueAt === "number" && typeof t.id === "string") as TimerEntry[];
	} catch {
		return [];
	}
}

export function writeTimers(list: TimerEntry[], pid: number = process.pid): void {
	try {
		fs.mkdirSync(timersRoot(), { recursive: true });
		const file = timersPath(pid);
		if (!list.length) {
			fs.rmSync(file, { force: true });
			return;
		}
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* 写不进去就少一次唤醒，不阻断会话 */
	}
}

/** 清掉「持有者 pid 已经不在了」的计时器文件（崩溃/重启留下的孤儿，不参与唤醒）。 */
export function pruneDeadTimerFiles(
	isAlive: (pid: number) => boolean = (pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			// EPERM = 进程在但不属于我们；只把 ESRCH 当死亡
			return (error as NodeJS.ErrnoException)?.code === "EPERM";
		}
	},
): number {
	let removed = 0;
	let files: string[] = [];
	try {
		files = fs.readdirSync(timersRoot());
	} catch {
		return 0;
	}
	for (const file of files) {
		const m = /^(\d+)\.json$/.exec(file);
		if (!m) continue;
		const pid = Number(m[1]);
		if (pid === process.pid) continue;
		if (isAlive(pid)) continue;
		try {
			fs.rmSync(path.join(timersRoot(), file), { force: true });
			removed += 1;
		} catch {
			/* ignore */
		}
	}
	return removed;
}
