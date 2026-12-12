/**
 * 后台命令契约（`auto_bg`）：`bg/<pid>.json` 索引 + 每条命令的 out.log / rc 文件。
 *
 * 「跑完叫我」靠会话内轻量轮询 rc 落盘，不挂钟点；与计时器的区别是「按命令真的结束」而不是按时刻。
 */
import fs from "node:fs";
import path from "node:path";

import { audit, autoRoot, pidAlive, procStartTime, writeJsonAtomic } from "../../kit/paths.ts";
import type { WaitOrigin, WaitScope } from "../../kit/state.ts";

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
};

/** 盘上的条目：v1 老索引没有归属字段。 */
export type StoredBgJob = Omit<BgJob, "sessionId" | "origin"> & { sessionId?: string; origin?: WaitOrigin };

/** 索引信封（v2）；读侧兼容 v1 裸数组。 */
export type BgIndexFile = {
	v: 1 | 2;
	pid: number;
	procStart: string | null;
	entries: StoredBgJob[];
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
export function bgDeadlineAt(job: StoredBgJob, fallbackMs: number = bgTimeoutMs()): number {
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

/** 条目已落盘的退出码；rc 还没写（命令被杀/随宿主退出）返回 `undefined`。 */
function readRc(job: StoredBgJob): string | undefined {
	try {
		return fs.readFileSync(job.rcFile, "utf8").trim();
	} catch {
		return undefined;
	}
}

/** 索引里的原始条目（**不过滤** `pid ≤ 1`）：清孤儿时要看到脏条目才能删掉它们。 */
function readRawJobs(pid: number): StoredBgJob[] {
	return readBgIndex(pid)?.entries ?? [];
}

export function readJobs(pid: number = process.pid): StoredBgJob[] {
	// pid ≤ 1 是脏条目（起进程失败写成 -1、被写坏的 0）：-1 取反后是 kill(1)，0 会打自己的进程组。
	return readRawJobs(pid).filter((job) => job.pid > 1);
}

/** 认不出归属的旧条目用的 sessionId 占位：休眠（不删、不 wake、不轮询叫醒），可被 `cancel` 看见。 */
export const LEGACY_BG_SESSION_ID = "legacy-unknown";

/**
 * v1 老条目（没有 `sessionId`）的归属判定：与计时器同一口径 —— 排在本会话开始之后 ⇒ 本会话的，更早/认不出 ⇒ 休眠。
 *
 * 以前这里「没有 `sessionId` 就恒真」，于是 `/new` 之后新会话会被上一进程的作业叫醒，而且那条永远不会拿到归属。
 */
function legacyClaimVerdict(job: StoredBgJob, scope: WaitScope): "claimed" | "dormant" {
	const started = Date.parse(String(job.startedAt ?? ""));
	const sessionStart = Date.parse(String(scope.startedAt ?? ""));
	return Number.isFinite(started) && Number.isFinite(sessionStart) && started >= sessionStart ? "claimed" : "dormant";
}

/** 这条命令会不会叫醒本会话：自己的（或本会话认领的旧条目）+ 显式共享。 */
export function isOwnJob(job: StoredBgJob, scope: WaitScope): boolean {
	if (job.origin === "shared") return true;
	if (job.sessionId) return job.sessionId === scope.sessionId;
	return legacyClaimVerdict(job, scope) === "claimed";
}

/** 老索引迁移的审计去重：按**批指纹**（kind + 这批 id），同一批不重复刷，不同批各记一次。 */
const legacyAudited = new Set<string>();

function auditLegacyOnce(pid: number, kind: string, ids: string[], detail: Record<string, unknown>): void {
	const key = `${pid}:${kind}:${[...ids].sort().join(",")}`;
	if (legacyAudited.has(key)) return;
	legacyAudited.add(key);
	audit({ kind, ids, ...detail });
}

/**
 * 惰性迁移 v1 老索引（`session_start` 的 prune 之前跑一次）：没有归属字段的条目按时间窗认领或标休眠，
 * 写回 v2 信封。认领/休眠都不删条目 —— 休眠的现场（out.log/rc）还在，等归属会话回来或进程死时再收。
 */
export function claimLegacyBgJobs(scope: WaitScope, pid: number = process.pid): { claimed: number; dormant: number } {
	const out = { claimed: 0, dormant: 0 };
	const jobs = readBgIndex(pid)?.entries ?? [];
	if (!jobs.some((job) => !job.sessionId)) return out;
	const claimedIds: string[] = [];
	const dormantIds: string[] = [];
	const migrated = jobs.map((job) => {
		if (job.sessionId) return job;
		if (legacyClaimVerdict(job, scope) === "claimed") {
			claimedIds.push(job.id);
			return { ...job, sessionId: scope.sessionId, origin: job.origin ?? "session" };
		}
		dormantIds.push(job.id);
		return { ...job, sessionId: LEGACY_BG_SESSION_ID, origin: "session" as const };
	});
	out.claimed = claimedIds.length;
	out.dormant = dormantIds.length;
	writeJobs(migrated, pid);
	if (claimedIds.length) auditLegacyOnce(pid, "bg-legacy-claimed", claimedIds, { sessionId: scope.sessionId });
	if (dormantIds.length) auditLegacyOnce(pid, "bg-legacy-dormant", dormantIds, { sessionId: LEGACY_BG_SESSION_ID, current: scope.sessionId });
	return out;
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
			if (isOwn(job)) {
				if (!job.notifiedAt) received.push(job);
				else alreadyReported += 1;
			} else foreignSettled.push(job);
			continue;
		}
		if (job.pid > 1 && isAlive(job.pid)) {
			keep.push(job);
			continue;
		}
		if (isOwn(job)) {
			// pid 已死但 rc 已落盘 = 命令真的结束（例如 off 期间收工）：按完成收货，而不是按「命令消失」报。
			// 归属会话不在时轮询被撤，这里就是补发那一次完成通知的唯一入口。
			const rc = readRc(job);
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
		if (!Number.isFinite(pid)) continue;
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
