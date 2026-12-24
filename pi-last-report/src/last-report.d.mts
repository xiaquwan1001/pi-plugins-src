/**
 * `src/last-report.mjs` 的类型声明（手写；改签名时与实现一起改）。
 * 出口 `pi-last-report` 是只读核心库，CLI 与测试共用同一份判据。
 */

/** 核心库对外接口版本。 */
export const LAST_REPORT_API_VERSION: number;

/** 任意会话 entry（JSONL 行解析后的对象；核心不假设固定形状）。 */
export type SessionEntry = Record<string, unknown>;

/** `parseEntries()` 的结果：解析出的 entry 与跳过的坏行/尾半行数。 */
export type ParseResult = {
	entries: SessionEntry[];
	badLines: number;
};

/** `selectLastReport()` 选项。 */
export type SelectLastReportOptions = {
	pick?: number;
	strict?: boolean;
	allowDegraded?: boolean;
};

/** `selectLastReport()` 结果（成功与可判定失败共用判别字段 `ok`）。 */
export type LastReportResult =
	| {
			ok: true;
			text: string;
			entryId: string | null;
			timestamp: string | null;
			model: string | null;
			provider: string | null;
			stopReason: string | null;
			turnIndex: number;
			textBytes: number;
			truncated: boolean;
			truncatedStop: boolean;
			staleAfterCompaction: boolean;
			compactionAt: string | null;
			skippedTail: number;
			skippedStopReasons: (string | null)[];
			degraded: boolean;
			warnings: string[];
	  }
	| {
			ok: false;
			reason: string;
			candidates?: number;
			stopReason?: string | null;
			compactionAt?: string | null;
			staleAfterCompaction?: boolean;
			skippedTail?: number;
			skippedStopReasons?: (string | null)[];
			warnings: string[];
	  };

/** `resolveSession()` 的结果。 */
export type ResolveSessionResult =
	| { ok: true; file: string; sessionId: string }
	| { ok: false; reason: string; candidates?: string[] };

/** `resolveSession()` 选项。 */
export type ResolveSessionOptions = {
	session?: string;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
};

/** 解析 JSONL 文本（跳过坏行/尾半行并计数，不抛）。 */
export function parseEntries(text: string): ParseResult;

/** 活跃分支：按 id/parentId 从最后一条带 id 的 entry 回溯；v1 无 id 退化为线性顺序。 */
export function activeBranchEntries(entries: SessionEntry[]): SessionEntry[];

/** 选最后一条（或 `--pick N` 倒数第 N 条）正式汇报；内部先算活跃分支。 */
export function selectLastReport(entries: SessionEntry[], opts?: SelectLastReportOptions): LastReportResult;

/** 路径 → 会话目录 slug（`--<path with / replaced by ->--`）。 */
export function slugOf(dir: string): string;

/** 解析要读的会话文件（只读 env 与磁盘，不启动 pi）。 */
export function resolveSession(opts?: ResolveSessionOptions): ResolveSessionResult;

/** 只读读一份会话文件（透明支持 `.jsonl.gz`）；首行必须是 `type: "session"` 头，失败即 throw。 */
export function readSessionEntries(file: string): ParseResult;
