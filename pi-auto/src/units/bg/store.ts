/**
 * 后台命令契约（`auto_bg`）：`bg/<pid>.json` 索引 + 每条命令的 out.log / rc 文件。
 *
 * 「跑完叫我」靠会话内轻量轮询 rc 落盘，不挂钟点；与计时器的区别是「按命令真的结束」而不是按时刻。
 */
import fs from "node:fs";
import path from "node:path";

import { audit, autoRoot, pidAlive, writeJsonAtomic } from "../../kit/paths.ts";

export type BgJob = {
	id: string;
	pid: number;
	command: string;
	cwd: string;
	log: string;
	rcFile: string;
	startedAt: string;
	/** 超时保底的绝对时刻（ISO）。缺字段的旧条目由 `bgDeadlineAt()` 按 `startedAt` + 默认值补算。 */
	deadlineAt?: string;
	/** 本条命令的超时窗口（毫秒）。0/缺省 ⇒ 用 `bgTimeoutMs()`（默认 6 h）。 */
	timeoutMs?: number;
	/**
	 * 起这条命令那一刻的 `/proc/<pid>/stat` starttime（`pi-plugin-kit` 的 `procStart`）。
	 * 超时保底**杀进程组前必须先核对它**：只按 pid 杀，pid 复用（宿主重启、大量短命令）就可能把
	 * 别人（甚至 `pi-hub`、systemd 单元主进程）的进程组整组 TERM 掉。缺字段的旧条目只能按 pid 尽力。
	 */
	procStart?: string;
};

/**
 * 超时保底的默认值：**6 小时**。命令真的会跑更久，就显式传 `timeout`（例 `"12h"`）或调大
 * `PI_AUTO_BG_TIMEOUT_MS`。存在的理由：agent 写漏了 `timeout -k` 的命令可能永不返回，
 * 而 auto_bg 的唤醒只来自「命令结束」⇒ 没有保底时这个会话会被一条死命令永久挂住。
 */
export const DEFAULT_BG_TIMEOUT_MS = 6 * 3_600_000;

/** `PI_AUTO_BG_TIMEOUT_MS`：空/非法/≤0 ⇒ 默认值（保底不能被关掉，只能改大改小）。 */
export function bgTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.PI_AUTO_BG_TIMEOUT_MS ?? "");
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BG_TIMEOUT_MS;
}

/**
 * 条目的超时线（毫秒时间戳）。新条目用 `deadlineAt`；旧条目（本轮之前写的索引）按
 * `startedAt + (timeoutMs || 默认)` 补算 —— 绝不因为缺字段就当场判超时（那会误杀正在跑的批）。
 */
export function bgDeadlineAt(job: BgJob, fallbackMs: number = bgTimeoutMs()): number {
	const explicit = job.deadlineAt ? Date.parse(job.deadlineAt) : Number.NaN;
	if (Number.isFinite(explicit)) return explicit;
	const started = job.startedAt ? Date.parse(job.startedAt) : Number.NaN;
	const base = Number.isFinite(started) ? started : Date.now();
	return base + (job.timeoutMs && job.timeoutMs > 0 ? job.timeoutMs : fallbackMs);
}

export function bgRoot(): string {
	return path.join(autoRoot(), "bg");
}

export function bgIndexPath(pid: number = process.pid): string {
	return path.join(bgRoot(), `${pid}.json`);
}

/** 索引里的原始条目（**不过滤** `pid ≤ 1`）：清孤儿时要看到脏条目才能删掉它们。 */
function readRawJobs(pid: number): BgJob[] {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(bgIndexPath(pid), "utf8"));
		if (!Array.isArray(raw)) return [];
		return raw.filter((job): job is BgJob => typeof job?.pid === "number");
	} catch {
		return [];
	}
}

export function readJobs(pid: number = process.pid): BgJob[] {
	// pid ≤ 1 是脏条目（起进程失败写成 -1、被写坏的 0）：-1 取反后是 kill(1)，0 会打自己的进程组。
	return readRawJobs(pid).filter((job) => job.pid > 1);
}

export function writeJobs(list: BgJob[], pid: number = process.pid): void {
	const file = bgIndexPath(pid);
	if (!list.length) {
		try {
			fs.rmSync(file, { force: true });
		} catch {
			/* 删不掉就留一份空索引：读侧过滤后等于没有后台命令 */
		}
		return;
	}
	// 原子写只有一处实现（kit：`<file>.<pid>.tmp` + rename）；写不进去只影响本会话的索引。
	writeJsonAtomic(file, list);
}

/**
 * `bg/<id>/` 目录的保留期：对应条目已经没了（进程被杀/被取消），但 out.log 与 rc 是现场，留一天够看。
 * 与 pi-mailbox 的死收件箱同一个天数口径（各自实现，不互相依赖）。
 */
export const DEAD_JOB_DIR_AGE_MS = 86_400_000;

/**
 * 清掉本会话索引里的孤儿条目：`pid ≤ 1` 的脏条目、以及 pid 已经不在的（命令被 kill/重启后
 * 永远没人写 rc，留一行「running」只会让人以为还有活在跑）。返回删掉的条数。
 *
 * 每条被删的死 job 都落 `bg-lost`（A3-P1-2）：否则「命令被 kill」与「命令还在跑」在磁盘上不可区分 ——
 * 轮询路径的 `bg-lost` 只在活进程里发，已经没人跑的会话永远发不出来。`onLost` 把这一批交给
 * 调用方并发**一次**唤醒（不按条叫醒：启动时的清理不该刷一屏消息）。
 */
export function pruneDeadBgJobs(
	isAlive: (pid: number) => boolean = pidAlive,
	pid: number = process.pid,
	onLost?: (lost: BgJob[]) => void,
): number {
	const jobs = readRawJobs(pid);
	const keep = jobs.filter((job) => job.pid > 1 && isAlive(job.pid));
	const lost = jobs.filter((job) => !keep.includes(job));
	if (!lost.length) return 0;
	for (const job of lost) audit({ kind: "bg-lost", id: job.id, pid: job.pid, via: "prune", cwd: job.cwd });
	writeJobs(keep, pid);
	onLost?.(lost);
	return lost.length;
}

/**
 * 所有索引文件（含其他会话的）引用到的 job id：这些目录还有人认领，不能当垃圾清。
 *
 * 死会话的 `bg/<pid>.json` 先回收（A3-P1-2）：没人再收货的索引会把 job 目录**永久**钉住
 * （目录清理按「有人认领」跳过），而索引本身只是本会话的一张快照，删了不丢现场（out.log/rc 还在目录里）。
 */
function referencedJobIds(): Set<string> {
	const ids = new Set<string>();
	let files: string[] = [];
	try {
		files = fs.readdirSync(bgRoot());
	} catch {
		return ids;
	}
	for (const file of files) {
		if (!file.endsWith(".json")) continue;
		const pid = Number(/^(\d+)\.json$/.exec(file)?.[1]);
		if (Number.isFinite(pid) && pid !== process.pid && !pidAlive(pid)) {
			try {
				fs.rmSync(path.join(bgRoot(), file), { force: true });
				audit({ kind: "bg-index-pruned", pid, file });
				continue;
			} catch {
				/* 删不掉就继续当它在（宁可不收目录，也不要把有人认领的现场清掉） */
			}
		}
		let raw: unknown;
		try {
			raw = JSON.parse(fs.readFileSync(path.join(bgRoot(), file), "utf8"));
		} catch {
			continue;
		}
		if (!Array.isArray(raw)) continue;
		for (const job of raw) {
			if (typeof job?.id === "string") ids.add(job.id);
		}
	}
	return ids;
}

/**
 * 清掉没人认领的 `bg/<id>/` 目录：索引里已经没有这个 id，且目录本身超过 `maxAgeMs`。
 * 没索引就没法判断「还在跑」，所以只按年龄清（一天的现场足够）。返回删掉的目录数。
 */
export function pruneDeadBgDirs(now: number = Date.now(), maxAgeMs: number = DEAD_JOB_DIR_AGE_MS): number {
	const referenced = referencedJobIds();
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(bgRoot());
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of entries) {
		if (name.endsWith(".json") || referenced.has(name)) continue;
		const dir = path.join(bgRoot(), name);
		let mtimeMs: number;
		try {
			const info = fs.statSync(dir);
			if (!info.isDirectory()) continue;
			mtimeMs = info.mtimeMs;
		} catch {
			continue;
		}
		if (now - mtimeMs < maxAgeMs) continue;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
			removed += 1;
		} catch {
			/* ignore */
		}
	}
	return removed;
}
