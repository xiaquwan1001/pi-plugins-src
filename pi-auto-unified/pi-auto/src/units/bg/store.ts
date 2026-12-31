/**
 * 后台命令契约（`auto_bg`）：`bg/<pid>.json` 索引 + 每条命令的 out.log / rc 文件。
 *
 * 「跑完叫我」靠会话内轻量轮询 rc 落盘，不挂钟点；与计时器的区别是「按命令真的结束」而不是按时刻。
 */
import fs from "node:fs";
import path from "node:path";

import { audit, auditLegacyOnce, isOwnWaitingEntry, pidAlive, procStartTime, writeJsonAtomic } from "pi-auto-core";
import { bgIndexPath as contractBgIndexPath } from "pi-auto-core/contract";
import type { WaitOrigin, WaitScope } from "pi-auto-core";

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
	 * 别人（甚至 `pi-hub`、systemd 单元主进程）的进程组整组 TERM 掉。缺字段的旧条目不发信号。
	 */
	procStart?: string;
	/** 排这条命令的会话（v2 起必填）：换会话后别人的命令照样轮询/超时，但**不叫醒**本会话。 */
	sessionId: string;
	/** 默认 `"session"`；`auto_bg({shared:true})` 才是 `"shared"`（跨会话长期命令）。 */
	origin?: WaitOrigin;
	/** 归属会话已经不在了、但命令到了终态：结单留档（不 wake、不删），等归属会话回来收货。 */
	settledAt?: string;
	/** 结单时的退出码（与 rc 文件同值），给留档条目看。 */
	rc?: string;
	/** 这条终态已经向归属会话报告过（`bg-received`）：prune 只做一次收货，reload 不重复补发。 */
	notifiedAt?: string;
	outcome?: "done" | "lost" | "timeout" | "cancelled";
	/** 已报告超时，仍在跟踪；不重复发信号或唤醒。 */
	timeoutError?: string;
};

/** 盘上的条目：`sessionId`/`origin` 可选只是为**读完就退休**的 v1 老索引留一个读形状（见 `retireLegacyBgJobs`）。 */
export type StoredBgJob = Omit<BgJob, "sessionId" | "origin"> & { sessionId?: string; origin?: WaitOrigin };

/** 索引信封（v2）；读侧仍认 v1 裸数组（只为认出并退休它们，见 `retireLegacyBgJobs`）。 */
export type BgIndexFile = {
	v: 1 | 2;
	pid: number;
	procStart: string | null;
	entries: StoredBgJob[];
};

/** `<autoRoot>/bg` —— 由 `pi-auto-core/contract` 的 `bgIndexPath` 派生（路径口径唯一真源）。 */
export function bgRoot(): string {
	return path.dirname(bgIndexPath());
}

/** 委托 `pi-auto-core/contract#bgIndexPath`（`<autoRoot>/bg/<pid>.json`）。 */
export function bgIndexPath(pid: number = process.pid): string {
	return contractBgIndexPath(pid);
}

/** 读整份索引（v2 信封 / v1 裸数组归一成 `v:1`）；坏 JSON 按「没有后台命令」处理。 */
export function readBgIndex(pid: number = process.pid): BgIndexFile | null {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(bgIndexPath(pid), "utf8"));
	} catch {
		return null;
	}
	const shaped = (job: unknown): boolean => typeof (job as BgJob)?.pid === "number";
	if (Array.isArray(raw)) return { v: 1, pid, procStart: null, entries: raw.filter(shaped) as StoredBgJob[] };
	const envelope = raw as { entries?: unknown; procStart?: unknown } | null;
	if (envelope && typeof envelope === "object" && Array.isArray(envelope.entries)) {
		return {
			v: 2,
			pid,
			procStart: typeof envelope.procStart === "string" ? envelope.procStart : null,
			entries: envelope.entries.filter(shaped) as StoredBgJob[],
		};
	}
	return null;
}

/**
 * 条目已落盘的退出码；rc 还没写（命令被杀/随宿主退出）返回 `undefined`。
 *
 * **空文件也算「还没写」**（2026-12-14 CI flake 定位）：写方是
 * `printf '%s' "$?" > rc`，shell 先截断再写 —— 读方恰好落在两步之间就会读到空串。
 * 把空串当成 `rc=""` 会让「settledAt 已留档、rc 却空」的条目出现（公开镜像 CI 实测
 * `pi-auto` 用例 ⑫ `'' !== '3'`），而且空串不是合法退出码，只可能是这个窗口。
 */
export function readJobRc(job: StoredBgJob): string | undefined {
	if (!validJobPaths(job)) return undefined;
	const rc = readWindow(job.rcFile, 64)?.text.trim();
	return rc || undefined;
}

/** id 是唯一的路径分量；既不相信工具输入，也不跟随索引、归档里的替代路径。 */
function jobDir(id: string): string | undefined {
	if (typeof id !== "string" || !/^bg-[a-zA-Z0-9_-]{1,128}$/.test(id)) return undefined;
	const dir = path.join(bgRoot(), id);
	try {
		if (fs.lstatSync(bgRoot()).isDirectory() && fs.lstatSync(dir).isDirectory()) return dir;
	} catch { /* 现场不存在 */ }
	return undefined;
}

export function validJobPaths(job: StoredBgJob): boolean {
	const dir = jobDir(job.id);
	return !!dir && job.log === path.join(dir, "out.log") && job.rcFile === path.join(dir, "rc");
}

/** 先开 fd 再按同一文件的大小定位；拒绝链接、设备、管道，非日志文件超限不解析。 */
function readWindow(file: string, limit: number, tail = false) {
	try {
		if (!fs.lstatSync(file).isFile()) return undefined;
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		try {
			const info = fs.fstatSync(fd);
			if (!info.isFile() || info.nlink !== 1 || (!tail && info.size > limit)) return undefined;
			const bytes = Buffer.alloc(Math.min(info.size, limit));
			const start = info.size - bytes.length;
			const n = fs.readSync(fd, bytes, 0, bytes.length, start);
			return { text: bytes.toString("utf8", 0, n), truncated: start > 0 };
		} finally {
			fs.closeSync(fd);
		}
	} catch { return undefined; }
}

export function readLogTail(job: StoredBgJob): string {
	const data = validJobPaths(job) && readWindow(job.log, 16_384, true);
	if (!data) return "（日志缺失或不可读）";
	const chars = Array.from(data.text);
	const cut = data.truncated || chars.length > 4000;
	return (cut ? "（日志已截断，仅显示尾部）\n" : "") + chars.slice(-4000).join("").trim();
}

/** 在现场目录留一份收据，不把它放进等待索引。shared 的共享范围仍限本宿主进程。 */
export function archiveJob(job: StoredBgJob): void {
	if (!job.sessionId || !validJobPaths(job)) return;
	const file = path.join(bgRoot(), job.id, "result.json");
	const record = { host: process.pid, start: procStartTime(), job: { ...job, settledAt: job.settledAt ?? new Date().toISOString() } };
	if (!writeJsonAtomic(file, record, { mode: 0o600, compact: true })) audit({ kind: "bg-archive-failed", id: job.id });
}

export function readReceipt(id: string, scope: WaitScope): StoredBgJob | undefined {
	const dir = jobDir(id);
	if (!dir) return undefined;
	try {
		const raw = readWindow(path.join(dir, "result.json"), 1_048_576);
		if (!raw) return undefined;
		const { host, start, job } = JSON.parse(raw.text);
		if (job?.id !== id || typeof job.command !== "string" || typeof job.sessionId !== "string" || !job.sessionId || !validJobPaths(job) || !isOwnJob(job, scope)) return undefined;
		if (job.sessionId !== scope.sessionId && (host !== process.pid || !start || start !== procStartTime())) return undefined;
		const age = Date.now() - Date.parse(job.settledAt);
		if (age >= 0 && age < DEAD_JOB_DIR_AGE_MS) return job;
	} catch { /* 坏收据视作不存在 */ }
	return undefined;
}

/** 索引里的原始条目（**不过滤** `pid ≤ 1`）：清孤儿时要看到脏条目才能删掉它们。 */
function readRawJobs(pid: number): StoredBgJob[] {
	return readBgIndex(pid)?.entries ?? [];
}

export function readJobs(pid: number = process.pid): StoredBgJob[] {
	// pid ≤ 1 是脏条目（起进程失败写成 -1、被写坏的 0）：-1 取反后是 kill(1)，0 会打自己的进程组。
	return readRawJobs(pid).filter((job) => job.pid > 1);
}

/**
 * 这条命令会不会叫醒本会话：自己的 + 显式共享。
 *
 * v1 老条目（没有 `sessionId`）**一律不算自己的**：归属只能靠时间窗猜，猜错就会在 `/new` 之后被上一进程的
 * 作业叫醒（2026-12-10 的 bug）。它们由 `retireLegacyBgJobs()` 退休，不参与归属判定。
 */
export function isOwnJob(job: StoredBgJob, scope: WaitScope): boolean {
	return !!job.sessionId && isOwnWaitingEntry(job, scope.sessionId);
}

/** 老件退休的审计去重由 `pi-auto-core#auditLegacyOnce` 统一维护（按批指纹只记一次）。 */
/**
 * **退休 v1 老索引里的条目**（没有 `sessionId` 的那些）：从索引移除并落一条 `bg-legacy-retired` 审计。
 *
 * 为什么是退休而不是「迁移/认领」（2026-12-12 决定）：
 *   - 2.0 起写口一律 v2 信封 + 每条带 `sessionId`，v1 只可能来自 ≤3.2.x，用户已经升了一整个发布周期；
 *   - 「按时间窗猜归属」是这套机制里唯一会**猜错**的地方（猜错就跨会话叫醒），而它的收益只剩给早已不存在的
 *     会话补一次通知；
 *   - 条目移除后，`bg/<id>/` 现场按 `pruneDeadBgDirs()` 的年龄口径自然回收（out.log/rc 还能被人看到一天），
 *     审计里留着 id，事后能查「哪几条被退休了」。
 *
 * 读侧仍认 v1 裸数组（这一版只为认出它们；下一版连同裸数组读兼容一起删）。
 */
export function retireLegacyBgJobs(pid: number = process.pid): { retired: number } {
	const jobs = readBgIndex(pid)?.entries ?? [];
	const legacy = jobs.filter((job) => !job.sessionId);
	if (!legacy.length) return { retired: 0 };
	const keep = jobs.filter((job) => job.sessionId);
	auditLegacyOnce(pid, "bg-legacy-retired", legacy.map((job) => job.id), {
		since: "v2-only",
		pid,
		firstStartedAt: legacy.map((job) => job.startedAt).sort()[0] ?? null,
	});
	writeJobs(keep, pid);
	return { retired: legacy.length };
}

export function writeJobs(list: StoredBgJob[], pid: number = process.pid): void {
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
	writeJsonAtomic(file, { v: 2, pid, procStart: procStartTime() ?? null, entries: list } satisfies BgIndexFile);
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
 *
 * 结单留档（`settledAt`）的归宿必须显式（否则索引单调增长）：归属会话回来了 ⇒ 交给 `onSettled`
 * 「收货」（逐条 wake 一次后删，现场目录按年龄留 1 天）；不回来 ⇒ pruner 带 `bg-settled-pruned` 回收。
 */
export function pruneDeadBgJobs(
	isAlive: (pid: number) => boolean = pidAlive,
	pid: number = process.pid,
	onLost?: (lost: StoredBgJob[]) => void,
	/** 归属判据：别人的死条目静默回收（只落审计），不叫醒本会话。 */
	isOwn: (job: StoredBgJob) => boolean = () => true,
	/** 归属会话回来收货：这一批终态留档交给本会话报告一次（随后条目从索引移除）。 */
	onSettled?: (received: StoredBgJob[]) => void,
): number {
	const jobs = readRawJobs(pid);
	const keep: StoredBgJob[] = [];
	const lost: StoredBgJob[] = [];
	const received: StoredBgJob[] = [];
	const foreignSettled: StoredBgJob[] = [];
	let foreign = 0;
	let alreadyReported = 0;
	for (const job of jobs) {
		// 已经结单留档的（终态）：归属会话回来就收货，不回来就由 pruner 带审计回收。
		// `notifiedAt` 是「已报告」的幂等标记：同一个 job 只补发一次，重复 reload 不再刷。
		if (job.settledAt) {
			archiveJob(job);
			if (isOwn(job)) {
				if (!job.notifiedAt) received.push(job);
				else alreadyReported += 1;
			} else foreignSettled.push(job);
			continue;
		}
		if (Number.isInteger(job.pid) && job.pid > 1 && job.pid <= 0x7fffffff && isAlive(job.pid)) {
			keep.push(job);
			continue;
		}
		const rc = readJobRc(job);
		archiveJob({ ...job, rc, outcome: rc === undefined ? "lost" : "done" });
		if (isOwn(job)) {
			// pid 已死但 rc 已落盘 = 命令真的结束（例如 off 期间收工）：按完成收货，而不是按「命令消失」报。
			// 归属会话不在时轮询被撤，这里就是补发那一次完成通知的唯一入口。
			if (rc !== undefined) {
				const now = new Date().toISOString();
				received.push({ ...job, rc, settledAt: now, notifiedAt: now });
				continue;
			}
			lost.push(job);
			continue;
		}
		foreign += 1;
		audit({ kind: "bg-lost", id: job.id, pid: job.pid, via: "prune", foreign: true, cwd: job.cwd });
	}
	const removed = lost.length + foreign + received.length + foreignSettled.length + alreadyReported;
	if (!removed) return 0;
	for (const job of lost) audit({ kind: "bg-lost", id: job.id, pid: job.pid, via: "prune", cwd: job.cwd });
	for (const job of foreignSettled) {
		audit({ kind: "bg-settled-pruned", id: job.id, pid: job.pid, rc: job.rc ?? null, sessionId: job.sessionId ?? null, via: "prune", cwd: job.cwd });
	}
	writeJobs(keep, pid);
	if (lost.length) onLost?.(lost);
	if (received.length) onSettled?.(received);
	return removed;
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
		if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) continue;
		if (pid !== process.pid && !pidAlive(pid)) {
			try {
				fs.rmSync(path.join(bgRoot(), file), { force: true });
				audit({ kind: "bg-index-pruned", pid, file });
				continue;
			} catch {
				/* 删不掉就继续当它在（宁可不收目录，也不要把有人认领的现场清掉） */
			}
		}
		// 两种形状都要认（v1 裸数组 / v2 信封）：写口已经一律 v2，只认裸数组会让引用集为空。
		for (const job of readBgIndex(pid)?.entries ?? []) ids.add(job.id);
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
		if (referenced.has(name) || !jobDir(name)) continue;
		const dir = path.join(bgRoot(), name);
		let mtimeMs: number;
		try {
			const info = fs.lstatSync(dir);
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
