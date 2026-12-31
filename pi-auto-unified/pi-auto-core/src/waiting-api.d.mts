import type { ContractOpts } from "../contract.mjs";
export type { ContractOpts, ExpectWakeEntry } from "../contract.mjs";
export { readWaitingEntries, readWaitingEntriesForSession } from "../contract.mjs";
export interface PruneWaitingStats {
	removedFiles: number;
	prunedEntries: number;
}

export declare function writeWaitingEntry(
	entry: { pid: number; sessionId: string; source: string; since?: string; deadline?: string | null; ref: string },
	opts?: ContractOpts & { procStart?: string },
): boolean;
export declare function removeWaitingEntries(
	sel: { pid: number; sessionId: string; source?: string; ref?: string },
	opts?: ContractOpts,
): boolean;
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
