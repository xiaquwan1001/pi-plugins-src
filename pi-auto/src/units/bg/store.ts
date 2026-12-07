/**
 * 后台命令契约（`auto_bg`）：`bg/<pid>.json` 索引 + 每条命令的 out.log / rc 文件。
 *
 * 「跑完叫我」靠会话内轻量轮询 rc 落盘，不挂钟点；与计时器的区别是「按命令真的结束」而不是按时刻。
 */
import fs from "node:fs";
import path from "node:path";

import { autoRoot } from "../../kit/paths.ts";

export type BgJob = {
	id: string;
	pid: number;
	command: string;
	cwd: string;
	log: string;
	rcFile: string;
	startedAt: string;
};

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
	try {
		fs.mkdirSync(bgRoot(), { recursive: true });
		const file = bgIndexPath(pid);
		if (!list.length) {
			fs.rmSync(file, { force: true });
			return;
		}
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* ignore */
	}
}

/**
 * `bg/<id>/` 目录的保留期：对应条目已经没了（进程被杀/被取消），但 out.log 与 rc 是现场，留一天够看。
 * 与 pi-mailbox 的死收件箱同一个天数口径（各自实现，不互相依赖）。
 */
export const DEAD_JOB_DIR_AGE_MS = 86_400_000;

/** 进程在不在（EPERM = 在但不属于我们，只把 ESRCH 当死亡）。 */
function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

/**
 * 清掉本会话索引里的孤儿条目：`pid ≤ 1` 的脏条目、以及 pid 已经不在的（命令被 kill/重启后
 * 永远没人写 rc，留一行「running」只会让人以为还有活在跑）。返回删掉的条数。
 */
export function pruneDeadBgJobs(
	isAlive: (pid: number) => boolean = processAlive,
	pid: number = process.pid,
): number {
	const jobs = readRawJobs(pid);
	const keep = jobs.filter((job) => job.pid > 1 && isAlive(job.pid));
	const removed = jobs.length - keep.length;
	if (removed > 0) writeJobs(keep, pid);
	return removed;
}

/** 所有索引文件（含其他会话的）引用到的 job id：这些目录还有人认领，不能当垃圾清。 */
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
