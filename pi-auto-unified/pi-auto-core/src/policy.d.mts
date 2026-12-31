export type InheritPolicy = "none" | "adopt" | "own";

export function inheritPolicyFor(reason: string, parentSession?: string | null): InheritPolicy;
export function parentSessionOf(ctx: unknown): string | undefined;

export interface SessionStartPolicy {
	reason: string;
	parentSession: string | undefined;
	policy: InheritPolicy;
}

/** Restrict synchronous waiting-unit adoption to the direct source; undefined denies adoption. */
export function withWaitingAdoption<T>(target: string, source: string | undefined, run: () => T): T;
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
export function isOwnWaitingEntry(entry: { origin?: string; sessionId?: string } | null | undefined, sessionId: string): boolean;
export const DEFAULT_BG_TIMEOUT_MS: number;
type Deadline = { deadlineAt?: string; startedAt?: string; timeoutMs?: number };
export function bgDeadlineAt(job: Deadline, fallbackMs: number, fallbackStart: number): number;
export function bgDeadlineAt(job: Deadline, fallbackMs?: number): number | undefined;
