/**
 * 会话状态契约：`session-<pid>.json` 的字段、读盘/回灌规则。
 * 唯一写口是 `units/session/runtime.ts` 的 `saveState()`（其他单元只读）。
 *
 * 为什么还要文件：`/new`、`/reload`、交棒都是**同一进程换扩展实例**（pid 不变），模块级状态随之重建；
 * 夜间提醒与「开关关着就不叫醒」也要读盘判开关。pi 的 `appendEntry` 随会话文件走，交接后新会话看不到。
 */
import fs from "node:fs";

import { procStartTime, readJson, statePath, writeJsonAtomic } from "./paths.ts";

export interface AutoState {
	pid: number;
	cwd: string;
	sessionId: string;
	/** 本会话是否允许 idle 轻推（`auto_switch on|off`）。 */
	keepAlive: boolean;
	rounds: number;
	outcome: string;
	phase: string;
	startedAt: string;
	updatedAt: string;
	/**
	 * 写这份状态的进程启动时刻（`/proc/self/stat` 第 22 字段）：回灌的进程身份闸——
	 * 同 pid 同 cwd 也可能来自「死会话状态留 1 天 + pid 复用」，而 pid 一样时 procStart 必不同。
	 */
	procStart?: string;
	/** 交接线状态：0 未到线 / 1 已提醒 / 2 提醒过仍未交接（升级口径）。 */
	handoffStage?: number;
	handoffPercent?: number | null;
	handoffReminders?: number;
	/** 观测到的最高上下文百分比（审计用，便于事后核「为什么这时交接」）。 */
	contextPercentMax?: number | null;
	/** 上次真正发交接提醒的时刻（ISO）：防「交接出来的新会话基线就超线」时的乒乓。 */
	lastHandoffAt?: string | null;
	/** idle 轻推：当天已推次数 / 计数所属日期 / 下一次到点时刻（ISO，null=没排）。 */
	idleNudges?: number;
	idleDate?: string;
	idleDueAt?: string | null;
}

/** 回灌的兜底新鲜度闸：只在状态文件没写 `procStart`（旧版扩展写下的）时生效。 */
export const REHYDRATE_MAX_AGE_MS = 10 * 60_000;

export function readState(pid: number = process.pid): AutoState | null {
	return readJson<AutoState>(statePath(pid));
}

/** 唯一的写盘口径（调用方先补 `procStart`）。 */
export function writeState(state: AutoState): boolean {
	return writeJsonAtomic(statePath(state.pid), state);
}

export function removeState(pid: number = process.pid): void {
	try {
		fs.rmSync(statePath(pid), { force: true });
	} catch {
		/* ignore */
	}
}

/** 首会话的开关：默认开（无人值守会话默认已开），`PI_AUTO_DEFAULT_ON=0|off|false|no` 可关。 */
export function initialKeepAlive(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.PI_AUTO_DEFAULT_ON ?? "").trim().toLowerCase();
	if (!raw) return true;
	return !(raw === "0" || raw === "off" || raw === "false" || raw === "no");
}

/**
 * 换会话回灌：只保留「跨会话累计的账」，重置属于这一次会话的字段。
 * 判据：同 pid + 同 cwd + 进程身份（`procStart` 相同；旧文件缺 procStart 时用 10 分钟新鲜度兜底）。
 */
export function rehydrateState(
	disk: AutoState | null,
	cwd: string,
	sessionId: string,
	now = Date.now(),
): AutoState | undefined {
	if (!disk || disk.pid !== process.pid || disk.cwd !== cwd) return undefined;
	const own = procStartTime();
	if (disk.procStart && own) {
		if (disk.procStart !== own) return undefined;
	} else {
		const stamp = Date.parse(String(disk.updatedAt ?? ""));
		if (!Number.isFinite(stamp) || now - stamp > REHYDRATE_MAX_AGE_MS) return undefined;
	}
	return {
		...disk,
		sessionId,
		rounds: 0,
		outcome: "completed",
		phase: "start",
		idleDueAt: null,
		contextPercentMax: null,
		startedAt: new Date(now).toISOString(),
	};
}
