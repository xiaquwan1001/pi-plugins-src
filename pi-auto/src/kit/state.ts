/**
 * 会话状态契约：`session-<pid>.json` 的字段、读盘/回灌规则。
 * 唯一写口是 `units/session/runtime.ts` 的 `saveState()`（其他单元只读）。
 *
 * 为什么还要文件：`/new`、`/reload`、交棒都是**同一进程换扩展实例**（pid 不变），模块级状态随之重建；
 * 夜间提醒与「开关关着就不叫醒」也要读盘判开关。pi 的 `appendEntry` 随会话文件走，交接后新会话看不到。
 */
import fs from "node:fs";
import path from "node:path";

import { autoRoot, pidAlive, procStartTime, readJson, statePath, writeJsonAtomic } from "./paths.ts";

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
	 * 写这份状态的进程启动时刻（kit 的 `procStart` 口径）：回灌的进程身份闸——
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

/**
 * 等待件（计时器 / 后台命令）的归属判据。
 *
 * 落点文件名仍按 pid（一个 pid 一个写方），身份在**条目里**：`sessionId` 是排它的那个会话，`origin` 说
 * 这条是否跨会话。`startedAt` 只给「旧版写下的、没有 sessionId 的条目」用（按时间窗判是不是本会话的）。
 */
export interface WaitScope {
	sessionId: string;
	/** 本会话开始时刻（ISO）；空串 = 无可比起点（旧件只能保守处理）。 */
	startedAt: string;
}

/**
 * 谁该为这条等待件（计时器 / 后台命令）的唤醒负责。
 *
 * `"shared"` 是**显式**的：TUI `/timer` 是用户排的，不绑定工作目录、也不随 agent 收工消失；把它降级成
 * `"session"` 就等于「agent 一 off 就静默丢掉用户意图」。`"session"` 是默认：换会话即休眠（不删、不 arm）。
 */
export type WaitOrigin = "session" | "shared";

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

/**
 * 清掉死进程留下的 `session-<pid>.json`：`session_start` 调一次（不做定时 GC）。
 *
 * 判据：文件名里的 pid 与文件内 `procStart`（进程启动时刻）对不上当前 `/proc/<pid>` ⇒ 删。
 *   - 跳过本进程（它自己正在写）；读不出的文件（坏 JSON/无权限）不动：没证据不删现场。
 *   - 旧文件缺 `procStart` 时退回「只判 pid 是否存在」：pid 不在就能确定持有进程已死。
 */
export function pruneDeadSessionStates(opts: { selfPid?: number } = {}): { removed: number } {
	const selfPid = opts.selfPid ?? process.pid;
	let names: string[] = [];
	try {
		names = fs.readdirSync(autoRoot());
	} catch {
		return { removed: 0 };
	}
	let removed = 0;
	for (const name of names) {
		const match = /^session-(\d+)\.json$/.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		if (pid === selfPid) continue;
		const file = path.join(autoRoot(), name);
		const disk = readJson<AutoState>(file);
		if (!disk) continue;
		if (pidAlive(pid, disk.procStart ?? undefined)) continue;
		try {
			fs.rmSync(file, { force: true });
			removed += 1;
		} catch {
			/* 删不掉就留到下一次 session_start */
		}
	}
	return { removed };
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
 *
 * 预算字段（idle 当天次数 / 交接 stage / 观测到的最高上下文）**只在同一个 sessionId 时保留**：
 * `/reload`、`resume` 是同一个会话换实例 ⇒ 原样接上；`/new`、`fork`、交棒是新会话 ⇒ 从 0 起算
 * （否则新会话的基线就带着上一会话的交接 stage，第一轮就超线乒乓）。`keepAlive` 同样按会话：
 * 新会话回到默认开关（`off` 不该被 `/new` 带走，`on` 也不该把新会话当接续）。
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
	const startedAt = new Date(now).toISOString();
	if (disk.sessionId === sessionId) {
		// 同一个会话换实例（/reload、/resume）：会话内的账原样接上，只清「实例级的排程」。
		return { ...disk, sessionId, rounds: 0, outcome: "completed", phase: "start", idleDueAt: null, startedAt };
	}
	return {
		...disk,
		sessionId,
		keepAlive: initialKeepAlive(),
		rounds: 0,
		outcome: "completed",
		phase: "start",
		idleDueAt: null,
		idleNudges: undefined,
		idleDate: undefined,
		handoffStage: undefined,
		handoffPercent: undefined,
		handoffReminders: undefined,
		contextPercentMax: undefined,
		lastHandoffAt: undefined,
		startedAt,
	};
}
