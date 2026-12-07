/**
 * 作业侧的运行期闭包：**一次会话进程一份**的计时器/后台命令句柄。
 *
 * 与 `src/session/runtime.ts` 分开：这一半只管「什么时候叫醒本会话」，不读会话开关、不写
 * `session-<pid>.json`。两半只共享 `src/core`（路径/审计/信箱）与磁盘契约（timers/、bg/）。
 */
import fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit, formatLocal } from "../core/paths.ts";
import { enqueueMailbox } from "../core/mailbox.ts";
import { readJobs, writeJobs } from "./bg.ts";
import type { BgJob } from "./bg.ts";
import { readTimers, TIMER_STALE_MS, writeTimers } from "./timers.ts";
import type { TimerEntry } from "./timers.ts";

/** 底栏状态行的 key：作业侧独立一段，不和会话开关抢同一格。 */
export const JOBS_STATUS_KEY = "pi-auto-jobs";

export interface JobsRuntime {
	pi: ExtensionAPI;
	ctxRef: ExtensionContext | undefined;
	/** 磁盘列表是权威，这里只挂「到点提醒」的句柄。 */
	timerHandles: Map<string, ReturnType<typeof setTimeout>>;
	bgPoller: ReturnType<typeof setInterval> | undefined;
	fireTimer(entry: TimerEntry): void;
	armTimer(entry: TimerEntry): void;
	reconcileTimers(): void;
	refreshBgPoller(): void;
	paintStatus(ctx?: ExtensionContext): void;
}

export function createJobsRuntime(pi: ExtensionAPI): JobsRuntime {
	const timerHandles = new Map<string, ReturnType<typeof setTimeout>>();
	let bgPoller: ReturnType<typeof setInterval> | undefined;
	let ctxRef: ExtensionContext | undefined;

	// ---- 底栏：`tm2@15:06 bg1`（只读磁盘；没有等待件就不占格）----------
	const paintStatus = (ctx?: ExtensionContext): void => {
		const c = ctx ?? ctxRef;
		if (!c) return;
		const bits: string[] = [];
		const timers = readTimers();
		if (timers.length) {
			const next = Math.min(...timers.map((t) => t.dueAt));
			bits.push(`tm${timers.length}@${formatLocal(new Date(next)).slice(11)}`);
		}
		const jobs = readJobs();
		if (jobs.length) bits.push(`bg${jobs.length}`);
		try {
			c.ui?.setStatus?.(JOBS_STATUS_KEY, bits.join(" "));
		} catch {
			/* print/json 模式没有状态行 */
		}
	};

	const fireTimer = (entry: TimerEntry): void => {
		timerHandles.delete(entry.id);
		writeTimers(readTimers().filter((t) => t.id !== entry.id));
		paintStatus();
		const at = formatLocal(new Date(entry.dueAt));
		const lateMin = Math.max(0, Math.round((Date.now() - entry.dueAt) / 60_000));
		enqueueMailbox(
			`【pi-auto 计时器】到点（${at}）${lateMin >= 2 ? `，迟到 ${lateMin} 分钟` : ""}：${entry.note}\n` +
				"先核实状态：这单若已完成，只回一句确认 + `auto_timer cancel all` + `auto_switch off`，别重做一遍。" +
				"开关仍开且活没完就接着推进；等的东西还没好就再 `auto_timer` 排下一次（默认会替换掉本 cwd 的旧计时器）。",
			{
				cwd: entry.cwd,
				kind: "timer",
				// 同一 cwd 的计时器唤醒只该有一次：叠着的旧件由 enqueueMailbox 就地替换。
				dedupeKey: `timer:${entry.cwd ?? ""}`,
				// 到点后 20 分钟还没被投递（会话忙完一整轮 / 已 off）= 过期指令，扣下更好
				ttlMs: TIMER_STALE_MS,
			},
		);
		audit({ kind: "timer-fired", id: entry.id, dueAt: at, note: entry.note.slice(0, 120), cwd: entry.cwd, lateMin });
	};

	const armTimer = (entry: TimerEntry): void => {
		const prev = timerHandles.get(entry.id);
		if (prev) clearTimeout(prev);
		const handle = setTimeout(() => fireTimer(entry), Math.max(0, entry.dueAt - Date.now()));
		(handle as unknown as { unref?: () => void }).unref?.();
		timerHandles.set(entry.id, handle);
		paintStatus();
	};

	/** 以磁盘为准对齐句柄：删掉消失的、补上新增的、到点的立即触发。 */
	const reconcileTimers = (): void => {
		const disk = readTimers();
		const ids = new Set(disk.map((t) => t.id));
		for (const [id, h] of [...timerHandles]) {
			if (ids.has(id)) continue;
			clearTimeout(h);
			timerHandles.delete(id);
		}
		for (const t of disk) {
			if (timerHandles.has(t.id)) continue;
			if (t.dueAt <= Date.now()) fireTimer(t);
			else armTimer(t);
		}
		paintStatus();
	};

	/** 后台任务完成轮询：只在有活任务时挂一个 5 s 的 unref 定时器。 */
	const refreshBgPoller = (): void => {
		if (bgPoller) {
			clearInterval(bgPoller);
			bgPoller = undefined;
		}
		if (!readJobs().length) return;
		const pollMs = Number(process.env.PI_AUTO_BG_POLL_MS ?? "");
		const interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 5_000;
		bgPoller = setInterval(() => {
			const jobs = readJobs();
			if (!jobs.length) {
				refreshBgPoller();
				return;
			}
			let changed = false;
			const keep: BgJob[] = [];
			for (const job of jobs) {
				let rc: string | undefined;
				try {
					rc = fs.readFileSync(job.rcFile, "utf8").trim();
				} catch {
					rc = undefined;
				}
				if (rc === undefined) {
					keep.push(job);
					continue;
				}
				changed = true;
				let tail = "";
				try {
					tail = fs.readFileSync(job.log, "utf8").slice(-800).trim();
				} catch {
					tail = "（日志读不到）";
				}
				enqueueMailbox(
					`【pi-auto 后台命令结束】${job.command}\n` +
						`  rc=${rc}  日志：${job.log}\n` +
						(tail ? `  日志尾：\n${tail}\n` : "") +
						"开关仍开就接着收这单（读数/收口/提交）；做完才 `auto_switch({action:\"off\"})`。",
				);
				audit({ kind: "bg-done", id: job.id, rc, log: job.log, command: job.command.slice(0, 120) });
			}
			if (changed) {
				writeJobs(keep);
				paintStatus();
			}
		}, interval);
		(bgPoller as unknown as { unref?: () => void }).unref?.();
	};

	return {
		pi,
		timerHandles,
		fireTimer,
		armTimer,
		reconcileTimers,
		refreshBgPoller,
		paintStatus,
		get ctxRef() {
			return ctxRef;
		},
		set ctxRef(next: ExtensionContext | undefined) {
			ctxRef = next;
		},
		get bgPoller() {
			return bgPoller;
		},
		set bgPoller(next: ReturnType<typeof setInterval> | undefined) {
			bgPoller = next;
		},
	};
}
