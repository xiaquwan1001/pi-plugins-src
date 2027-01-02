import fs from "node:fs";
import { audit, procStartTime, writeJsonAtomic, type WaitOrigin } from "pi-auto-core";

type WaitingIndex<T> = { v: 2; pid: number; procStart: string | null; entries: T[] };

/** 只解 v2 信封。BG 回收日志要看所有引用，不能先按会话或条目有效性过滤。 */
export function readWaitingIndex(file: string, pid: number, corrupt?: (file: string, reason: string) => void): WaitingIndex<unknown> | null {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
	try {
		const index = JSON.parse(text);
		if (index?.v !== 2 || index.pid !== pid || !Array.isArray(index.entries)) return null;
		if (index.procStart !== null && (typeof index.procStart !== "string" || !/^\d+$/.test(index.procStart))) return null;
		return index;
	} catch (error) {
		corrupt?.(file, String(error).slice(0, 200));
		return null;
	}
}

/** 先校验宿主身份，再让条目进入收养、轮询或武装路径。读不到启动时间不推断进程已死。 */
export function currentIndex<T extends { id: string }>(
	kind: "timers" | "bg", file: string, pid: number, valid: (entry: unknown) => entry is T,
	corrupt?: (file: string, reason: string) => void,
): WaitingIndex<T> | null {
	const index = readWaitingIndex(file, pid, corrupt);
	if (!index) return null;
	const entries = index.entries.filter(valid);
	const own = procStartTime(pid);
	if (index.procStart === null || index.procStart === own) return { ...index, entries };
	if (pid === process.pid && own) {
		audit({ kind: `${kind}-foreign-process-retired`, ids: entries.map(e => e.id), pid, file, procStart: index.procStart, own });
		writeWaitingIndex(file, pid, []);
	}
	return null;
}

export function validSessionId(id: unknown): id is string {
	return typeof id === "string" && id !== "" && id === id.trim() && id !== "unknown";
}

/** 共享件也必须有来源会话；缺省 origin 是私有，未知值不能当作可收养的私有件。 */
export function isWaitingEntry(entry: unknown): entry is { id: string; sessionId: string; origin?: WaitOrigin } {
	const e = entry as { id?: unknown; sessionId?: unknown; origin?: unknown } | null;
	return typeof e?.id === "string" && !!e.id.trim() && validSessionId(e.sessionId) &&
		(e.origin === undefined || e.origin === "session" || e.origin === "shared");
}

export function writeWaitingIndex<T>(file: string, pid: number, entries: T[]): boolean {
	if (entries.length) return writeJsonAtomic(file, { v: 2, pid, procStart: procStartTime(pid) ?? null, entries } satisfies WaitingIndex<T>);
	try {
		fs.rmSync(file, { force: true });
		return true;
	} catch {
		return false;
	}
}
