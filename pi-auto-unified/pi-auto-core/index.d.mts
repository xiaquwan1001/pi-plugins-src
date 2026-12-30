/**
 * pi-auto-core 的类型声明（手写；改签名时与实现一起改）。
 * `index.mjs` 是纯 Node 共享运行时（仅依赖零依赖 pi-plugin-kit），无扩展、不进 settings.packages。
 */

export interface AutoState {
	pid: number;
	cwd: string;
	sessionId: string;
	keepAlive: boolean;
	rounds: number;
	outcome: string;
	phase: string;
	startedAt: string;
	updatedAt: string;
	procStart?: string;
	handoffStage?: number;
	handoffPercent?: number | null;
	handoffReminders?: number;
	/** 已提醒过的交接线阈值集合（默认档位 35/45/60；同一会话每个阈值只提醒一次）。 */
	handoffFired?: number[];
	contextPercentMax?: number | null;
	lastHandoffAt?: string | null;
	idleNudges?: number;
	idleDate?: string;
	idleDueAt?: string | null;
}

export interface WaitScope {
	sessionId: string;
	startedAt: string;
}

export type WaitOrigin = "session" | "shared";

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

export type WakeKind = "timer" | "bg" | "idle" | "nudge" | "handoff" | "night" | "boot";
export type DeliverAs = "steer" | "followUp";

export interface WakeMessage {
	text: string;
	kind?: WakeKind;
	cwd?: string;
	dedupeKey?: string;
	deliverAs?: DeliverAs;
}

export type SendUserMessage = (text: string, options: { deliverAs: DeliverAs }) => unknown;

export interface Waker {
	wake(message: WakeMessage): void;
	flush(): number;
	clear(cwd?: string): number;
	pending(): WakeMessage[];
	dispose(): void;
}

export type InheritPolicy = "none" | "adopt" | "own";

export const REHYDRATE_MAX_AGE_MS: number;

export function agentDir(env?: NodeJS.ProcessEnv): string;
export function audit(fields: Record<string, unknown>): void;
export function auditLegacyOnce(pid: number, kind: string, ids: string[], detail?: Record<string, unknown>): void;
export function bootConsumedRoot(cwd: string): string;
export function cwdTag(cwd: string): string;
export function formatLocal(d: Date): string;
export function inChildProcess(env?: NodeJS.ProcessEnv): boolean;
export function localDate(d?: Date): string;
export function nextMarkerPath(cwd: string): string;
export function nextMarkerRoot(): string;
export function pidAlive(pid: number, start?: string): boolean;
export function procStartTime(pid?: number): string | undefined;
export function readJson<T = unknown>(file: string): T | null;
export function shellQuote(value: string): string;
export function writeJsonAtomic(file: string, value: unknown, opts?: Record<string, unknown>): boolean;

export function initialKeepAlive(env?: NodeJS.ProcessEnv): boolean;
export function createSessionScope(fallback?: { sessionId?: string; startedAt?: string }): {
	selfScope(): WaitScope;
	receiving(): boolean;
};
export function pruneDeadSessionStates(opts?: { selfPid?: number }): { removed: number };
export function readState(pid?: number): AutoState | null;
export function removeState(pid?: number): void;
export function rehydrateState(disk: AutoState | null, cwd: string, sessionId: string, now?: number): AutoState | undefined;
export function writeState(state: AutoState): boolean;
export function clearKeepAliveState(opts?: { pid?: number; sessionId?: string; note?: string | null }): boolean;

export function coalesceMs(env?: NodeJS.ProcessEnv): number;
export function createWaker(send: SendUserMessage, opts?: { coalesceMs?: number; onError?: (error: unknown) => void }): Waker;
export function mergeWakes(list: WakeMessage[]): { text: string; deliverAs: DeliverAs };

export function once(ms: number, fn: () => void): ReturnType<typeof setTimeout>;
export function every(intervalMs: number, fn: () => void): ReturnType<typeof setInterval>;
export function cancel(handle: unknown): void;
export function unref(handle: unknown): void;
export function guard(fn: () => void): void;

export const MAX_TIMEOUT_MS: number;
export function parseAfter(raw: string, now?: Date): Date;

export function inheritPolicyFor(reason: string, parentSession?: string | null): InheritPolicy;
export function parentSessionOf(ctx: unknown): string | undefined;

export interface SessionStartPolicy {
	reason: string;
	parentSession: string | undefined;
	policy: InheritPolicy;
}

export interface AdoptWaitingPlan<T> {
	entries: T[];
	ids: string[];
	from: string[];
}

export interface SessionStartAuditInput {
	cwd: string;
	resumed: unknown;
	sessionId: string;
	policy: InheritPolicy;
	parentSession?: string;
}

export function sessionStartPolicy(event: { reason?: string } | undefined, ctx: unknown): SessionStartPolicy;
export function planAdoptWaiting<T extends { id: string; sessionId?: string; origin?: string }>(entries: T[], sessionId: string): AdoptWaitingPlan<T>;
export function sessionStartAudit(input: SessionStartAuditInput): Record<string, unknown>;
export function waitAdoptedAudit(by: string, adopted?: { timers?: number; jobs?: number }, cwd?: string): Record<string, unknown> | null;
export function timerAdoptedAudit(by: string, ids: string[], sessionId: string, from: string[]): Record<string, unknown>;
export function bgAdoptedAudit(by: string, ids: string[], sessionId: string): Record<string, unknown>;
export function timerPruneAudit(removed: number, cwd: string): Record<string, unknown> | null;
export function bgPruneAudit(pruned?: { jobs?: number; dirs?: number }, cwd?: string): Record<string, unknown> | null;
export function statePruneAudit(removed: number, cwd: string): Record<string, unknown> | null;
export interface ReconcileWaitingUnitsInput {
	reason?: string;
	policy?: InheritPolicy;
	cwd?: string;
	/** 按 session_start event 对象去重：同一对象只执行一次并返回上次结果（跨 core 副本经共享槽 WeakMap 共享）；缺省不去重。 */
	once?: object | null;
}
export interface ReconcileWaitingUnitsResult {
	adoptedTimers: number;
	adoptedJobs: number;
	timerPruned: number;
	bgPruned: { jobs: number; dirs: number };
}
export function reconcileWaitingUnits(input?: ReconcileWaitingUnitsInput): ReconcileWaitingUnitsResult;

export function attachWaitingUnit(options: {
	kind: "timer" | "bg";
	send: SendUserMessage;
	createUnit(wake: Waker["wake"], onChange: () => void, selfScope: () => WaitScope, receiving: () => boolean): {
		/** Timer 收到退出事件；BG 无参停轮询。 */
		dispose(event?: { reason?: string }): void;
	};
}): {
	start(event: { reason?: string } | undefined, ctx: { cwd: string; sessionManager?: { getSessionId?(): string } }): void;
	shutdown(event?: { reason?: string }): void;
};

export function claimSessionStartOwner(owner: unknown): boolean;
export function hasSessionStartOwner(): boolean;
export function releaseSessionStartOwner(owner?: unknown): void;
export function offerSharedWaker(waker: Waker): void;
export function getSharedWaker(): Waker | undefined;
export function clearSharedWaker(waker?: Waker): void;
export function createSharedWake(ownWaker: Waker): (message: WakeMessage) => void;
export function registerWaitingUnit(kind: string, unit: unknown): void;
export function getWaitingUnit(kind: string): unknown;
export function clearWaitingUnit(kind: string, unit?: unknown): void;
export function setWaitingChangeHandler(handler: (() => void) | undefined): void;
export function clearWaitingChangeHandler(handler?: () => void): void;
export function addWaitingChangeListener(handler: () => void): () => void;
export function removeWaitingChangeListener(handler: () => void): void;
export function notifyWaitingChange(): void;
export function offerAutoControl(control: unknown): void;
export function getAutoControl(): { clearKeepAlive?: (ctx?: unknown, note?: string) => boolean } | undefined;
export function clearAutoControl(control: unknown): void;

export const AUTO_API_VERSION: 4;
export const CONTRACT_VERSION: 4;
export const DEFAULT_BG_TIMEOUT_MS: number;
export function agentDirOf(env?: NodeJS.ProcessEnv): string;
export function autoRoot(opts?: ContractOpts): string;
export function statePath(pid: number, opts?: ContractOpts): string;
export function timersPath(pid: number, opts?: ContractOpts): string;
export function bgIndexPath(pid: number, opts?: ContractOpts): string;
export function readAutoState(pid: number, opts?: ContractOpts): Record<string, unknown> | null;
export function readTimerEntries(pid: number, opts?: ContractOpts): Array<Record<string, unknown>>;
export function readBgEntries(pid: number, opts?: ContractOpts): Array<Record<string, unknown>>;
export function describeSession(input?: DescribeSessionInput): SessionLiveness;
export function sessionParked(input?: DescribeSessionInput): boolean;
export function waitingPath(pid: number, opts?: ContractOpts): string;
export function waitingBySessionDir(opts?: ContractOpts): string;
export function waitingBySessionPath(sessionId: string, opts?: ContractOpts): string | undefined;
export const WAITING_GRACE_MS: number;
export const WAITING_SOURCES: string[];
export const WAITING_CONTRACT_VERSION: number;
export function waitingRoot(opts?: ContractOpts): string;
export function isOwnWaitingEntry(entry: { origin?: string; sessionId?: string } | null | undefined, sessionId: string): boolean;
export function sortEntries(entries: ExpectWakeEntry[]): ExpectWakeEntry[];
export function validExpectWake(entries: ExpectWakeEntry[], now?: number): ExpectWakeEntry[];
export function readWaitingEnvelope(pid: number, opts?: ContractOpts): Record<string, unknown> | null;
export function readWaitingBySessionEnvelope(sessionId: string, opts?: ContractOpts): WaitingBySessionEnvelope | null;
export function readWaitingEntries(pid: number, opts?: ContractOpts): ExpectWakeEntry[];
export function readWaitingEntriesForSession(pid: number | null | undefined, sessionId: string, opts?: ContractOpts & { now?: number }): ExpectWakeEntry[];
export function writeWaitingEntry(entry: { pid: number; sessionId: string; source: string; since?: string; deadline?: string | null; ref: string }, opts?: ContractOpts & { procStart?: string }): boolean;
export function removeWaitingEntries(sel: { pid: number; sessionId: string; source?: string; ref?: string }, opts?: ContractOpts): boolean;
export function resolveSessionPid(sessionId: string, opts?: ContractOpts): number | undefined;
export function writeWaitingForSession(sessionId: string, entry: { source: string; since?: string; deadline?: string | null; ref: string }, opts?: ContractOpts): boolean;
export function removeWaitingForSession(sessionId: string, sel?: { source?: string; ref?: string }, opts?: ContractOpts): boolean;
export function pruneWaiting(root: string, options?: { now?: number; lockStaleMs?: number; lockAttempts?: number; lockRetryDelayMs?: number }): PruneWaitingStats;


/** v4 additive：判活/回收派生层（与 hub auto-status 冻结语义同义）。 */
export const PARKED_GRACE_MS: number;
export const OFF_IDLE_MS: number;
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
export function normalizeAutoDetail(res: unknown): AutoDetail;
export function activeExpectWakeOf(detail: unknown, now?: number, waitingGraceMs?: number): ExpectWakeEntry[];
export function isStaleWaiting(detail: unknown, now?: number, waitingGraceMs?: number): boolean;
export function parkedStateOf(
	detail: unknown,
	now?: number,
	opts?: { parkedGraceMs?: number; waitingGraceMs?: number; offIdleMs?: number },
): ParkedState;
export function parkedExemptOf(detail: unknown, now?: number, waitingGraceMs?: number): boolean | null;
export function wakeTimesOf(detail: unknown): number[];
export function isStaleParked(detail: unknown, now?: number, graceMs?: number, waitingGraceMs?: number): boolean;
