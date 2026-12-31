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

export { cancel, every, guard, once, unref } from "./src/schedule.mjs";
export const MAX_TIMEOUT_MS: number;
export function parseAfter(raw: string, now?: Date): Date;
export { clearAutoControl, getAutoControl, offerAutoControl } from "./src/ports.mjs";
export {
	DEFAULT_BG_TIMEOUT_MS,
	bgDeadlineAt,
	inheritPolicyFor,
	isOwnWaitingEntry,
	parentSessionOf,
	bgAdoptedAudit,
	bgPruneAudit,
	planAdoptWaiting,
	sessionStartAudit,
	sessionStartPolicy,
	statePruneAudit,
	timerAdoptedAudit,
	timerPruneAudit,
	waitAdoptedAudit,
} from "./src/policy.mjs";
export {
	AUTO_API_VERSION,
	CONTRACT_VERSION,
	agentDirOf,
	autoRoot,
	bgIndexPath,
	describeSession,
	readAutoState,
	readBgEntries,
	readTimerEntries,
	sessionParked,
	statePath,
	timersPath,
	waitingPath,
	WAITING_GRACE_MS,
	WAITING_SOURCES,
	WAITING_CONTRACT_VERSION,
	readWaitingBySessionEnvelope,
	readWaitingEnvelope,
	readWaitingEntries,
	readWaitingEntriesForSession,
	resolveSessionPid,
	sortEntries,
	validExpectWake,
	waitingBySessionDir,
	waitingBySessionPath,
	waitingRoot,
} from "./contract.mjs";
export type { SessionLiveness, ExpectWakeEntry, WaitingBySessionEnvelope, WaitingEnvelope, ContractOpts, DescribeSessionInput } from "./contract.mjs";
export type { InheritPolicy, AdoptWaitingPlan, SessionStartPolicy, SessionStartAuditInput } from "./src/policy.mjs";
