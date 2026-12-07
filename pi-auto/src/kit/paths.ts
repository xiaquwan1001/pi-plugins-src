/**
 * 最小公共件（纯 Node，不 import 宿主 pi、不 import 任何 unit）：
 * 状态根、状态文件位置、审计旁路、时刻格式、子进程判定。
 *
 * 根只有一个：`PI_AUTO_AGENT_STATE` || `<agentDir>/state/auto`（与 1.0 同口径，老状态文件可直接回灌）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

/** 共享状态根（session/timers/bg/audit）。 */
export function autoRoot(): string {
	return process.env.PI_AUTO_AGENT_STATE?.trim() || path.join(agentDir(), "state", "auto");
}

export function statePath(pid: number): string {
	return path.join(autoRoot(), `session-${pid}.json`);
}

/**
 * 本进程启动时刻：`/proc/self/stat` 第 22 字段（开机以来的 clock tick 数）。
 * `comm` 可能含空格/括号，所以取**最后一个** `)` 之后的字段：那里第 1 个是 state（第 3 字段），
 * starttime 是第 22 字段 ⇒ index 19。非 Linux / 读失败一律 undefined（不许抛）。
 */
export function procStartTime(): string | undefined {
	try {
		const raw = fs.readFileSync("/proc/self/stat", "utf8");
		const rest = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
		return rest[19] || undefined;
	} catch {
		return undefined;
	}
}

/** 子代理进程（含 pi-subagents async runner）：无人值守语义不归它，直接不参与。 */
export function inChildProcess(env: NodeJS.ProcessEnv = process.env): boolean {
	const depth = (v: string | undefined) => Number(v ?? "") >= 1;
	return (
		env.PI_SUBAGENT_CHILD === "1" ||
		depth(env.PI_SUBAGENT_DEPTH) ||
		depth(env.PI_FABRIC_DEPTH) ||
		Boolean(env.PI_FABRIC_AGENT_NAME) ||
		Boolean(env.PI_SUBAGENT_PARENT_SESSION) ||
		env.PI_ASYNC_NATIVE_RUNNER === "1"
	);
}

/** 本地时刻 `YYYY-MM-DD HH:MM`（展示/审计用）。 */
export function formatLocal(d: Date): string {
	const pad2 = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 本地日历日 `YYYY-MM-DD`（按天计数的口径；别用 UTC 的 toISOString）。 */
export function localDate(d: Date): string {
	const off = d.getTimezoneOffset() * 60_000;
	return new Date(d.getTime() - off).toISOString().slice(0, 10);
}

/** 审计日志轮转阈值（与 pi-mailbox 的 `LOG_MAX_BYTES` 同值，便于两边对读）。 */
const AUDIT_MAX_BYTES = 2 * 1024 * 1024;

/** 只追加的审计旁路：任何读者都不依赖它，写失败也绝不影响会话。 */
export function audit(fields: Record<string, unknown>): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		const file = path.join(autoRoot(), "audit.log");
		// 与 pi-mailbox 的 logLine 同式（超 2 MiB 先 rename 成 `.1` 再追加），但有意不 import 它：
		// pi-auto 的卖点就是「不装 pi-mailbox 也能用」，两边各自一份十行实现，不互相依赖。
		try {
			if (fs.statSync(file).size > AUDIT_MAX_BYTES) fs.renameSync(file, `${file}.1`);
		} catch {
			/* 文件还不存在 */
		}
		fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...fields })}\n`);
	} catch {
		/* 审计失败不影响会话 */
	}
}

/** 原子写一份 JSON（临时文件 + rename；失败不抛，调用方按「少一次动作」处理）。 */
export function writeJsonAtomic(file: string, value: unknown): boolean {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
		fs.renameSync(tmp, file);
		return true;
	} catch {
		return false;
	}
}

export function readJson<T>(file: string): T | null {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return null;
	}
}

/** POSIX 单引号转义（拼 shell 命令用）。 */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}
