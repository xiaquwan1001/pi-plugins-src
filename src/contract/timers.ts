/**
 * 会话内计时器契约：权威列表落盘 `timers/<pid>.json`，外部（`/timer`、`pi-auto timer`）只往
 * `timers/req/<pid>/` 丢请求文件；外加「多久之后」的相对时长解析与计时器消息有效期。
 *
 * 与 bash 的分界：写方只有本插件，`pi_timer_list` 只读、`pi_timer_req` 只写请求。
 *
 * 本文件只依赖 paths.autoRoot()。
 */
import fs from "node:fs";
import path from "node:path";

import { autoRoot } from "./paths.ts";

/** 计时器消息的有效期：到点后这么久还没被投递（会话忙/已 off）就当成过期指令扣下。 */
export const TIMER_STALE_MS = 20 * 60_000;

// ---------------------------------------------------------------- 计时器（会话内自主预约）
//
// 2026-12-05 事故：limbus 那轮 113 min 里有 110 min 是 `bash sleep 1500`（轮内阻塞等待），
// 一次 abort 就让整轮白等。改成「预约一个到点唤醒」：调完直接结束本轮，到点由 pi-mailbox
// 递一条消息把会话叫起来 —— 等待期间不烧 token、不占工具位、可 list/cancel。
//
// 落盘 `state/auto/timers/<pid>.json`（与 session-<pid>.json 分开，避免 touch() 覆盖它）。
// 进程死了就不再有唤醒（这是本工具与 auto_schedule 的分界：跨进程用 auto_schedule）。
export type TimerEntry = {
	id: string;
	dueAt: number;
	note: string;
	createdAt: string;
	/** 谁排的：agent 工具 / TUI `/timer` / CLI `pi-auto timer`。 */
	source?: string;
	/** 排这条时的会话 cwd：同一个 cwd 的待响计时器默认互斥（见 supersedePendingTimers）。 */
	cwd?: string;
};

/**
 * 同一个 cwd 只留一个待响计时器（默认语义）。
 *
 * 2026-12-05 事故（y700-elden / lobcorp 各一次）：一轮里每到 checkpoint 就再排一个 `auto_timer`，
 * 旧条目没人撤 ⇒ 6 条 dueAt 挤在 15 分钟内，到点各塞一条 mailbox，同一个收口动作被叫 4 次。
 * 那条活只要一次唤醒就够：新点覆盖旧点（`stack: true` 才允许并存）。
 */
export function supersedePendingTimers(
	list: TimerEntry[],
	entry: TimerEntry,
): { list: TimerEntry[]; replaced: TimerEntry[] } {
	const key = (t: TimerEntry) => t.cwd ?? "";
	const replaced = list.filter((t) => key(t) === key(entry) && t.id !== entry.id);
	return { list: [...list.filter((t) => !replaced.includes(t)), entry], replaced };
}

export function timersRoot(): string {
	return path.join(autoRoot(), "timers");
}

/** 外部（`/timer`、`pi-auto timer`）只往这里丢请求文件，权威列表仍由会话插件独占。 */
export function timersReqRoot(): string {
	return path.join(timersRoot(), "req");
}

export function timersReqDir(pid: number = process.pid): string {
	return path.join(timersReqRoot(), String(pid));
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

/** 清掉「持有者 pid 已经不在了」的计时器文件（崩溃/重启留下的孤儿，不参与唤醒）。 */
export function pruneDeadTimerFiles(isAlive: (pid: number) => boolean = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM = 进程在但不属于我们；只把 ESRCH 当死亡
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}): number {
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

/**
 * 认「多久之后」：25m / 90s / 2h / 150min / 25分钟 / 1天。
 * 只吃相对时长；绝对时点归 auto_schedule（不要在会话里挂一个跨进程的钟）。
 */
export function parseAfter(raw: string, now = new Date()): Date {
	const s = String(raw ?? "")
		.trim()
		.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.replace(/^\+/, "")
		.toLowerCase();
	const m = /^(\d+)\s*(毫秒|秒钟|秒|分钟|分|小时|钟头|天|ms|s|sec|secs|second|seconds|min|mins|minute|minutes|m|h|hr|hrs|hour|hours|d|day|days)$/.exec(s);
	if (!m) throw new Error(`认不出时长：${raw}（例：25m / 90s / 2h / 150min）`);
	const n = Number(m[1]);
	const u = m[2];
	const ms = /^(ms|毫秒)/.test(u)
		? 1
		: /^(s|sec|second)/.test(u) || /秒/.test(u)
		? 1_000
		: /^(m|min|minute)/.test(u) || /分/.test(u)
			? 60_000
			: /^(h|hr|hour)/.test(u) || /小时|钟头/.test(u)
				? 3_600_000
				: 86_400_000;
	return new Date(now.getTime() + n * ms);
}

/** 计时器一律走 auto_schedule 的上限：会话内 setTimeout 只可靠到几小时~几天。 */
export const MAX_TIMER_MS = 7 * 86_400_000;
