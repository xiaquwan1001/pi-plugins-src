/**
 * 会话状态契约：`session-<pid>.json` 的字段、读盘/回灌规则。
 * 唯一写口是 pi-auto 的 `units/session/runtime.ts` 的 `saveState()`（其他单元只读）。
 *
 * 为什么还要文件：`/new`、`/reload`、交棒都是**同一进程换扩展实例**（pid 不变），模块级状态随之重建；
 * 夜间提醒与「开关关着就不叫醒」也要读盘判开关。
 */
import fs from "node:fs";
import path from "node:path";

import { autoRoot, pidAlive, procStartTime, readJson, statePath, writeJsonAtomic } from "./paths.mjs";

export { inspectAutoWakeAdmission, recordAutoWakeAdmission } from "./wake-admission.mjs";

/** 回灌的兜底新鲜度闸：只在状态文件没写 `procStart`（旧版扩展写下的）时生效。 */
export const REHYDRATE_MAX_AGE_MS = 10 * 60_000;

export function readState(pid = process.pid) {
	return readJson(statePath(pid));
}

/** 唯一的写盘口径（调用方先补 `procStart`）。 */
export function writeState(state) {
	return writeJsonAtomic(statePath(state.pid), state);
}

export function removeState(pid = process.pid) {
	try {
		fs.rmSync(statePath(pid), { force: true });
	} catch {
		/* ignore */
	}
}

/**
 * 清掉死进程留下的 `session-<pid>.json`：`session_start` 调一次（不做定时 GC）。
 * 文件名里的 pid 与文件内 `procStart` 对不上当前 `/proc/<pid>` ⇒ 删；跳过本进程与读不出的文件。
 */
export function pruneDeadSessionStates(opts = {}) {
	const selfPid = opts.selfPid ?? process.pid;
	let names = [];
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
		const disk = readJson(file);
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

/**
 * 失败/拒收路径自查自清：把当前会话的 keepAlive 置 false（经共享状态写口，不直写私有路径）。
 * 只认盘上存在且 sessionId 匹配（给了的话）的状态文件；return true 表示确实写掉了开关。
 */
export function clearKeepAliveState({ pid = process.pid, sessionId, note = null } = {}) {
	const disk = readState(pid);
	if (!disk || typeof disk !== "object") return false;
	if (sessionId && disk.sessionId && disk.sessionId !== sessionId) return false;
	if (disk.keepAlive !== true) return false;
	const own = procStartTime();
	if (disk.procStart && own && disk.procStart !== own) return false;
	writeState({ ...disk, keepAlive: false, updatedAt: new Date().toISOString(), ...(note ? { keepAliveOffReason: note } : {}) });
	return true;
}

/**
 * 等待件扩展共用的会话归属/接收判定：每次现读本进程 `session-<pid>.json`。
 * - `selfScope()`：状态里的 sessionId/startedAt，缺省用调用方维护的 fallback（最终回落 `"unknown"` / `""`）；
 * - `receiving()`：状态存在时看 `keepAlive === true`；读不到状态 fail-open 为 `true`（与拆分前扩展内联实现逐字同式）。
 * @param {{sessionId?: string, startedAt?: string}} [fallback]
 * @returns {{selfScope: () => {sessionId: string, startedAt: string}, receiving: () => boolean}}
 */
export function createSessionScope(fallback = {}) {
	const selfScope = () => {
		const state = readState(process.pid);
		return {
			sessionId: state?.sessionId ?? fallback.sessionId ?? "unknown",
			startedAt: state?.startedAt ?? fallback.startedAt ?? "",
		};
	};
	const receiving = () => {
		const state = readState(process.pid);
		return state ? state.keepAlive === true : true;
	};
	return { selfScope, receiving };
}

/** 首会话的开关：默认关（最小侵入），显式 `PI_AUTO_DEFAULT_ON=1|on|true|yes` 才开。 */
export function initialKeepAlive(env = process.env) {
	const raw = (env.PI_AUTO_DEFAULT_ON ?? "").trim().toLowerCase();
	return raw === "1" || raw === "on" || raw === "true" || raw === "yes";
}

/**
 * 换会话回灌：只保留「跨会话累计的账」，重置属于这一次会话的字段。
 * 判据：同 pid + 同 cwd + 进程身份（`procStart` 相同；旧文件缺 procStart 时用 10 分钟新鲜度兜底）。
 */
export function rehydrateState(disk, cwd, sessionId, now = Date.now()) {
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
		handoffFired: undefined,
		contextPercentMax: undefined,
		lastHandoffAt: undefined,
		startedAt,
	};
}
