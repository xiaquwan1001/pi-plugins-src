export declare const AUTO_API_VERSION: 4;
export declare const CONTRACT_VERSION: 4;
export declare const DEFAULT_BG_TIMEOUT_MS: number;

export interface SessionLiveness {
	found: boolean;
	parked: boolean;
	keepAlive: boolean;
	phase: string | null;
	idleDueAt: string | null;
	pendingTimers: number;
	pendingBg: number;
	reasons: string[];
	problem: string;
	pendingWork: boolean;
	inactive: boolean;
	nextWakeAt: string | null;
	waiting: boolean;
	expectWake: ExpectWakeEntry[];
}

export interface ExpectWakeEntry {
	source: "mailbox" | "taskboard";
	since: string;
	deadline: string | null;
	ref: string;
}

export interface WaitingEnvelope {
	contractVersion: number;
	pid: number;
	procStart?: string;
	sessionId: string;
	entries: ExpectWakeEntry[];
}

/** Q1 by-session 等待箱信封（离线/跨进程等待真源）。 */
export interface WaitingBySessionEnvelope {
	contractVersion: number;
	sessionId: string;
	entries: ExpectWakeEntry[];
}

export interface PruneWaitingStats {
	removedFiles: number;
	prunedEntries: number;
}

export interface ContractOpts {
	env?: NodeJS.ProcessEnv;
	agentDir?: string;
	/** waiting 信封文件锁的可注入参数（默认 5s 陈旧、9 次重试、10ms 退避）。 */
	lockStaleMs?: number;
	lockAttempts?: number;
	lockRetryDelayMs?: number;
}

export interface DescribeSessionInput extends ContractOpts {
	pid?: number | null;
	sessionId?: string | null;
	cwd?: string | null;
	now?: number;
}

export declare function agentDirOf(env?: NodeJS.ProcessEnv): string;
export declare function autoRoot(opts?: ContractOpts): string;
export declare function statePath(pid: number, opts?: ContractOpts): string;
export declare function timersPath(pid: number, opts?: ContractOpts): string;
export declare function bgIndexPath(pid: number, opts?: ContractOpts): string;
export declare function waitingPath(pid: number, opts?: ContractOpts): string;
export declare function waitingBySessionDir(opts?: ContractOpts): string;
export declare function waitingBySessionPath(sessionId: string, opts?: ContractOpts): string | undefined;
export declare function readAutoState(pid: number, opts?: ContractOpts): Record<string, unknown> | null;
export declare function readTimerEntries(pid: number, opts?: ContractOpts): Array<Record<string, unknown>>;
export declare function readBgEntries(pid: number, opts?: ContractOpts): Array<Record<string, unknown>>;
export declare function describeSession(input?: DescribeSessionInput): SessionLiveness;
export declare function sessionParked(input?: DescribeSessionInput): boolean;

export declare const WAITING_GRACE_MS: number;
export declare const WAITING_SOURCES: string[];
export declare const WAITING_CONTRACT_VERSION: number;
export declare function waitingRoot(opts?: ContractOpts): string;
export declare function sortEntries(entries: ExpectWakeEntry[]): ExpectWakeEntry[];
export declare function validExpectWake(entries: ExpectWakeEntry[], now?: number): ExpectWakeEntry[];
export declare function readWaitingEnvelope(pid: number, opts?: ContractOpts): WaitingEnvelope | null;
export declare function readWaitingBySessionEnvelope(sessionId: string, opts?: ContractOpts): WaitingBySessionEnvelope | null;
export declare function readWaitingEntries(pid: number, opts?: ContractOpts): ExpectWakeEntry[];
export declare function readWaitingEntriesForSession(
	pid: number | null | undefined,
	sessionId: string,
	opts?: ContractOpts & { now?: number },
): ExpectWakeEntry[];
export declare function writeWaitingEntry(
	entry: { pid: number; sessionId: string; source: string; since?: string; deadline?: string | null; ref: string },
	opts?: ContractOpts & { procStart?: string },
): boolean;
export declare function removeWaitingEntries(
	sel: { pid: number; sessionId: string; source?: string; ref?: string },
	opts?: ContractOpts,
): boolean;
export declare function resolveSessionPid(sessionId: string, opts?: ContractOpts): number | undefined;
export declare function writeWaitingForSession(
	sessionId: string,
	entry: { source: string; since?: string; deadline?: string | null; ref: string },
	opts?: ContractOpts,
): boolean;
export declare function removeWaitingForSession(
	sessionId: string,
	sel?: { source?: string; ref?: string },
	opts?: ContractOpts,
): boolean;
export declare function pruneWaiting(root: string, options?: { now?: number; lockStaleMs?: number; lockAttempts?: number; lockRetryDelayMs?: number }): PruneWaitingStats;


/** v4 additive：判活/回收派生层（与 hub auto-status 冻结语义同义）。 */
export interface AutoDetail {
	available: boolean;
	parked: boolean;
	keepAlive: boolean;
	pendingTimers: number;
	pendingBg: number;
	pendingWork: boolean;
	waiting: boolean;
	inactive: boolean;
	idleDueAt: string | null;
	nextWakeAt: string | null;
	baseNextWakeAt: string | null;
	expectWake: ExpectWakeEntry[];
	reasons: string[];
	timerDueAts: Array<string | number>;
	bgDeadlines: Array<string | number>;
}

export interface ParkedState {
	parked: boolean;
	exempt: boolean;
	thresholdOverride: number | null;
	staleWaiting: boolean;
	staleParked: boolean;
	failOpen: boolean;
}

export declare const PARKED_GRACE_MS: 300000;
export declare const OFF_IDLE_MS: 30000;
export declare function normalizeAutoDetail(res: unknown): AutoDetail;
export declare function activeExpectWakeOf(detail: unknown, now?: number, waitingGraceMs?: number): ExpectWakeEntry[];
export declare function isStaleWaiting(detail: unknown, now?: number, waitingGraceMs?: number): boolean;
export declare function parkedStateOf(
	detail: unknown,
	now?: number,
	opts?: { parkedGraceMs?: number; waitingGraceMs?: number; offIdleMs?: number },
): ParkedState;
export declare function parkedExemptOf(detail: unknown, now?: number, waitingGraceMs?: number): boolean | null;
export declare function wakeTimesOf(detail: unknown): number[];
export declare function isStaleParked(detail: unknown, now?: number, graceMs?: number, waitingGraceMs?: number): boolean;
