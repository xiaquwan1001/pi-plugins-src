/**
 * 状态根、路径与会话文件契约：`session-<pid>.json`、`retired/<slug>.json` 的位置、slug 口径、
 * 审计旁路（`audit.log`），以及「哪些进程参与本插件」的判定。
 *
 * 根只有一个，且必须与 lib.sh:PI_AUTO_AGENT_STATE 同名同义：
 * `PI_AUTO_AGENT_STATE` || `<agentDir>/state/auto`。`PI_AUTO_STATE_DIR` 是 CLI 的运行态/日志根
 * （`pi_state_file`/`sid.*`/`.locks`），不参与这里。
 *
 * 本文件是 `src/contract/` 的叶子：不 import 兄弟模块，也不 import 宿主 pi API。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type AutoState = {
	pid: number;
	cwd: string;
	slug: string;
	sessionId: string;
	boot: boolean;
	keepAlive: boolean;
	rounds: number;
	outcome: string;
	phase: string;
	lastNudgeAt: string | null;
	startedAt: string;
	updatedAt: string;
	/**
	 * 写这份状态的进程启动时刻（`/proc/self/stat` 第 22 字段，owner=扩展）：
	 * 回灌的进程身份闸——同 pid 同 cwd 也可能来自「死会话状态留 1 天 + pid 复用」，
	 * 而 pid 一样时 procStart 必不同。非 Linux / 读不到时缺省（回灌回落新鲜度闸）。
	 */
	procStart?: string;
	/** 交接线状态：0 未到线 / 1 已提醒 / 2 提醒过仍未交接（升级口径）。 */
	handoffStage?: number;
	handoffPercent?: number | null;
	handoffReminders?: number;
	/** 观测到的最高上下文百分比（审计用，便于事后核「为什么这时交接」）。 */
	contextPercentMax?: number | null;
	/** 上次真正发交接指令的时刻（ISO）：防「交接出来的新会话基线就超线」时的乒乓。 */
	lastHandoffAt?: string | null;
	/** idle 轻推：当天已推次数 / 计数所属日期 / 下一次到点时刻（ISO，null=没排）。 */
	idleNudges?: number;
	idleDate?: string;
	idleDueAt?: string | null;
	/** 「批次完成 → 交棒」：当天次数 / 日期 / 各批次完成摘要（跨会话累计，写进下一份 brief 的「不要重做」）/ 上次交接时刻。 */
	renewCount?: number;
	renewDate?: string;
	renewDone?: string[];
	lastRenewAt?: string | null;
	/**
	 * 兜底「已经做过了」的两个标记（**owner = daemon `lib.sh`，扩展只读不写**）：
	 * `renewFallbackAt` = 死 pid 支已补过兜底 brief；`renewNudgeAt` = 停滞支已递过 nudge。
	 * 扩展侧 `touch()` 写盘前必须把它们从磁盘合并回来，否则整份重写会抹掉。
	 */
	renewFallbackAt?: string | null;
	renewNudgeAt?: string | null;
	/** 停滞 nudge 投递失败的时刻（owner 同上）：daemon 据此做退避，别每 tick 重试一次。 */
	renewNudgeFailAt?: string | null;
};

export const STATUS_KEY = "pi-auto";

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

/**
 * 共享状态根（session/retired/plan/timers/bg/audit）。
 * 必须与 lib.sh:PI_AUTO_AGENT_STATE 同名同义：`PI_AUTO_AGENT_STATE` || `<agentDir>/state/auto`。
 * `PI_AUTO_STATE_DIR` 是 CLI 的运行态/日志根（`pi_state_file`/`sid.*`/`.locks`），不参与这里。
 */
export function autoRoot(): string {
	return process.env.PI_AUTO_AGENT_STATE?.trim() || path.join(agentDir(), "state", "auto");
}

export function retiredRoot(): string {
	return path.join(autoRoot(), "retired");
}

/**
 * 工作目录 → retired 文件名。必须与 lib.sh:pi_slug_for 同构：
 * 相对 $HOME 的路径，非 [A-Za-z0-9_-] 全部折成 '-'，连续 '-' 合并，去首尾。
 */
export function slugFor(cwd: string): string {
	const home = path.resolve(os.homedir());
	const abs = path.resolve(cwd);
	if (abs === home) return "home";
	const rel = abs.startsWith(`${home}${path.sep}`) ? abs.slice(home.length + 1) : abs.replace(/^\/+/, "");
	const clean = rel.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
	return clean || "root";
}

/** 子代理进程（含 pi-subagents async runner）：续轮不关它的事，直接不参与。 */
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

/** 托管会话的判据（新名 + 兼容旧名）。 */
const BOOT_ENV = ["PI_AUTO_SESSION_ID", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"] as const;

export function isBootSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return BOOT_ENV.some((k) => Boolean(env[k]?.trim()));
}

export function statePath(pid: number): string {
	return path.join(autoRoot(), `session-${pid}.json`);
}

export function readState(pid: number): AutoState | null {
	try {
		return JSON.parse(fs.readFileSync(statePath(pid), "utf8")) as AutoState;
	} catch {
		return null;
	}
}

/**
 * 本进程的启动时刻：`/proc/self/stat` 第 22 字段（starttime，开机以来的 clock tick 数）。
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

export function localDate(d: Date): string {
	const off = d.getTimezoneOffset() * 60_000;
	return new Date(d.getTime() - off).toISOString().slice(0, 10);
}

export function audit(fields: Record<string, unknown>): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		fs.appendFileSync(path.join(autoRoot(), "audit.log"), `${JSON.stringify({ ts: new Date().toISOString(), ...fields })}\n`);
	} catch {
		/* 审计失败不影响会话 */
	}
}

export function writeState(state: AutoState): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		const file = statePath(state.pid);
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* 写不进去就少一次 nudge，不阻断会话 */
	}
}

export function resolveDir(input: string): string {
	const home = process.env.HOME?.trim() || os.homedir();
	const raw = input.trim();
	const expanded = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
	return path.resolve(expanded);
}
