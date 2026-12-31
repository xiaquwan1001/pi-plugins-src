import type { WaitOrigin } from "pi-auto-core";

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

/** 计时器上限：会话内 setTimeout 只可靠到几小时~几天。 */
export const MAX_TIMER_MS = 7 * 86_400_000;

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

export function timerLateMinutes(dueAt: number, now: number): number {
	return Math.max(0, Math.round((now - dueAt) / 60_000));
}
