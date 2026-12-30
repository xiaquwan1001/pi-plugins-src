/**
 * `index.mjs` 的类型声明（手写；改签名时与实现一起改）。
 * 只读解析库，extension 与测试共用同一份判据。
 */

/** 会话 JSONL 只读库对外接口版本。 */
export const SESSION_JSONL_API_VERSION: number;

/** 会话文件扩展名匹配（`.jsonl` / `.jsonl.gz`）。 */
export const SESSION_FILE_RE: RegExp;

/** 会话头发现的最大单行扫描字节（1 MiB）。 */
export const MAX_SESSION_HEADER_SCAN_BYTES: number;

/** 尾窗默认字节数（1 MiB）。 */
export const DEFAULT_TAIL_WINDOW_BYTES: number;

/** 任意会话 entry（JSONL 行解析后的对象；本库不假设固定形状）。 */
export type SessionEntry = Record<string, unknown>;

/** `parseEntries()` 的结果：解析出的 entry 与跳过的坏行/尾半行数。 */
export type ParseResult = {
	entries: SessionEntry[];
	badLines: number;
	incompleteTail: boolean;
	salvageable?: number;
};

export type ParseEntriesOptions = {
	salvage?: boolean;
};

export type ReadSessionEntriesOptions = {
	gunzip?: boolean;
	requireHeader?: boolean;
};

export type TruncateResult = {
	text: string;
	truncated: boolean;
	dropped: number;
};

export type HeaderScanField = {
	present: boolean;
	duplicates: number;
	escaped: boolean;
	valueStart: number;
	valueEnd: number;
	rawValue: Buffer | null;
};

export type HeaderKeyScan = {
	fields: {
		cwd: HeaderScanField;
		parentSession: HeaderScanField;
	};
	ambiguous: boolean;
	ambiguousKeys: string[];
};

export type HeaderDiscovery = {
	status: "header" | "empty-file" | "unparsable-header" | "header-scan-limit";
	fileSize: number;
	header: SessionEntry | null;
	lineStart?: number;
	lineEnd?: number;
	terminatorEnd?: number;
	hadNewline?: boolean;
	rawLine?: Buffer;
	hasTrailingNewline?: boolean;
};

export type DiscoverHeaderOptions = {
	maxScanBytes?: number;
	readChunkBytes?: number;
};

export type HeaderBasicAnalysis = HeaderDiscovery & {
	scan?: HeaderKeyScan;
	keyAmbiguous?: boolean;
	ambiguousKeys?: string[];
	headerCwd?: string | undefined;
	cwdIsString?: boolean;
	missingHeaderCwd?: boolean;
	parentSession?: string | null;
	version?: number | null;
	sessionId?: string;
	sourceSize?: number;
	sourceMtimeMs?: number;
};

export type RawJsonValueResult = { ok: boolean; value: string | undefined };

export type ScanTailLinesOptions = { chunkBytes?: number };
export type ScanTailLinesResult = { malformed: number; tornTail: boolean; hasTailBytes: boolean };

export type InspectSessionFileOptions = {
	maxScanBytes?: number;
	tailWindowBytes?: number;
	now?: number;
	freshMs?: number;
};

export type InspectSessionFileResult =
	| { missing: true }
	| {
			missing: false;
			size: number;
			mtimeMs: number;
			scanned: number;
			truncatedScan: boolean;
			lines: number;
			badLines: number;
			salvageable: number;
			nulLines: number;
			nulOffsets: number[];
			tailPartial: boolean;
			tailFresh: boolean;
			tailBytes: number;
			lastWriteMs: number;
	  };

export type TailTextResult = { text: string; truncatedHead: boolean; byteOffset: number };

export type ReduceSessionSummaryOptions = {
	maxBytes?: number;
	tailBytes?: number;
	skipUserText?: (text: string) => boolean;
};

export type SessionSummary = {
	sessionId: string;
	cwd: unknown;
	firstUser: string | null;
	lastUser: string | null;
	lastAssistant: string | null;
	lastActivity: string | null;
	messages: number;
};

export type ListSessionFilesOptions = {
	maxDepth?: number;
	excludedDirNames?: string[];
	excludedDirPrefixes?: string[];
	includeGz?: boolean;
	headerProbe?: boolean;
	headerProbeBytes?: number;
	headerProbeChars?: number;
	headerMarker?: string;
};

/** 解析 JSONL 文本（跳过坏行/尾半行并计数，不抛）。 */
export function parseEntries(text: string, opts?: ParseEntriesOptions): ParseResult;

/** 粘连行抢救：返回坏半行后面可解析且带 type 的完整条目，救不了返回 null。 */
export function salvageLine(line: string): SessionEntry | null;

/** `message.content` → 正文（string 原样；text 块按行拼接）。 */
export function textOfContent(content: unknown): string;

/** `message` → 正文（等价 `textOfContent(message?.content)`）。 */
export function extractMessageText(message: { content?: unknown } | null | undefined): string;

/** 按 UTF-8 字节边界截断正文（不切断多字节字符；maxBytes=0 不限）。 */
export function truncateUtf8(text: string, maxBytes: number, mode?: "head" | "tail"): TruncateResult;

/** 读文件字节区间 `[start, end)`；只读。 */
export function readRange(file: string, start: number, end: number): Buffer;

/** 文件里最后一个 `\n` 的绝对偏移；没有返回 -1。 */
export function lastNewlineOffset(file: string, tailWindowBytes?: number): number;

/** 只读读一份会话文件（透明支持 `.jsonl.gz`）；默认首行必须是 session 头，否则 throw。 */
export function readSessionEntries(file: string, opts?: ReadSessionEntriesOptions): ParseResult;

/** 只读 header 发现；状态词表 header | empty-file | unparsable-header | header-scan-limit。 */
export function discoverHeader(filePath: string, opts?: DiscoverHeaderOptions): HeaderDiscovery;

/** 扫描 header 行顶层 cwd/parentSession 字段字节区间（只读；重复/转义键标 ambiguous）。 */
export function scanTopLevelKeys(lineBuf: Buffer): HeaderKeyScan | null;

/** 把顶层字段原始字节解析成字符串；缺失/非字符串返回 `{ok:false}`。 */
export function rawJsonValueToString(field: HeaderScanField | null | undefined): RawJsonValueResult;

/** 只读 header 摘要（header 发现 + 顶层键扫描；不含哈希）。 */
export function analyzeHeaderFileBasic(filePath: string, opts?: DiscoverHeaderOptions): HeaderBasicAnalysis;

/** 流式统计尾段坏行/torn tail/hasTailBytes（StringDecoder 跨 chunk UTF-8 安全）。 */
export function scanTailLines(file: string, startOffset?: number, opts?: ScanTailLinesOptions): ScanTailLinesResult;

/** 只读体检一个会话文件：NUL/badLines/salvageable/tailPartial/tailBytes（新鲜度由 now/freshMs 注入）。 */
export function inspectSessionFile(file: string, opts?: InspectSessionFileOptions): InspectSessionFileResult;

/** 只读尾窗文本；byteOffset 是返回文本首字节在文件里的偏移。 */
export function readTailText(file: string, tailBytes: number): TailTextResult;

/** 活跃分支：按 id/parentId 从最后一条带 id 的 entry 回溯；v1 无 id 退化为线性顺序。 */
export function activeBranchEntries(entries: SessionEntry[]): SessionEntry[];

/** 排除有父会话时早于本会话 header 的历史；不改变传入的活跃分支。 */
export function ownSessionEntries<T>(entries: T[], header?: { parentSession?: string; timestamp?: string } | null): T[];

export type SessionTurnCounts = {
	userTurns: number;
	assistantTurns: number;
	validAssistantTurns: number;
	toolCalls: number;
	totalCalls: number;
	modelIds: string[];
	lastModel: string | null;
	lastProvider: string | null;
};

/** 统计会话条目的用户轮次/助手轮次/工具调用数/出现过的模型（纯只读，不含政策阈值）。 */
export function countSessionTurns(entries: SessionEntry[]): SessionTurnCounts;

export type SessionActivityCounts = SessionTurnCounts & {
	/** 工具结果 nestedCalls.calls 中的已记录调用数，含失败。 */
	nestedToolCalls: number;
	/** toolCalls + nestedToolCalls，不含助手轮次。 */
	allToolCalls: number;
};

/** 保留原 toolCalls 和 totalCalls 口径，另计已记录的嵌套调用及工具调用合计。 */
export function countSessionActivity(entries: SessionEntry[]): SessionActivityCounts;

/** 分支某点之后最后一个 compaction 的标识（id 或 timestamp），没有返回 null。 */
export function compactionAfter(branch: SessionEntry[], branchIndex: number): string | null;

/** 末尾不完整信号：branchForkOrRollback / branchBroken / unfinishedTail / tailStopReason=<r>。 */
export function sessionTailSignals(entries: SessionEntry[], branch: SessionEntry[]): string[];

/** 只读归约会话摘要（大文件尾窗采样，小文件流式读；skipUserText 由调用方注入）。 */
export function reduceSessionSummary(file: string, opts?: ReduceSessionSummaryOptions): Promise<SessionSummary | null>;

/** 递归列举会话文件（只读、不跟 symlink；默认跳过 subagent-artifacts）。 */
export function listSessionFiles(root: string, opts?: ListSessionFilesOptions): string[];

/** 文件名 → sessionId（去 .gz/.jsonl 后取最后一个 `_` 之后的部分）。 */
export function sessionIdFromFile(file: string): string;

/** cwd → 会话 bucket 目录名（`--<path with /,\\: replaced by ->--`）。 */
export function sessionBucketName(cwd: string): string;

/** `<agentDir>/sessions` 根（env 由调用方解析后传入 agentDir）。 */
export function sessionsRoot(agentDir: string): string;
