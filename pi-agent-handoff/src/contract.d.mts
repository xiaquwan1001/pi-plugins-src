/** `pi-agent-handoff/contract` 类型声明（与 src/contract.mjs 一一对应）。 */

export const HANDOFF_CONTRACT_API_VERSION: 1;

export type HandoffEventType = "dispatch" | "swapped";

/** 交接审计读出的历史上下文：结构上明确不是当前认领（历史轨迹，不是任务状态机）。 */
export type HandoffHistoryContext = {
	kind: "handoff-history";
	source: "handoff";
	historical: true;
	active: false;
	activeClaim: false;
	claimStatus: "historical";
	title: string;
	goal: string | null;
	briefFile: string | null;
	sessionId: string;
	sourceSessionId: string | null;
	fromSessionId: string | null;
	at: string | null;
	event: HandoffEventType;
	via: string | null;
	observedAt: string;
};

/** 旧导出兼容形状：字段保留，但明确标注为历史/非活跃认领。 */
export type HandoffClaim = {
	source: "handoff";
	title: string;
	goal: string | null;
	briefFile: string | null;
	sessionId: string;
	at: string | null;
	event: HandoffEventType;
	historical: true;
	active: false;
	activeClaim: false;
	claimStatus: "historical";
};

export type HandoffContractReadOpts = {
	env?: Record<string, string | undefined>;
	stateDir?: string;
	now?: number | Date | string;
};

export function handoffStateRoot(env?: Record<string, string | undefined>): string;
export function handoffBriefsDir(env?: Record<string, string | undefined>): string;
export type HandoffDeparture = { fromSessionId: string; toSessionId: string; event: HandoffEventType; at: string };
/** Outgoing handoff evidence only. Does not assert current ownership or liveness. */
export function readHandoffDeparture(
	target: { sessionId: string; cwd: string; since: string },
	opts?: HandoffContractReadOpts,
): HandoffDeparture | null;
/** Ordered delivery receipts for one self-subscription; null if no confirmed handoff. */
export function readHandoffRoute(
	target: { sessionId: string; cwd: string; since: string },
	opts?: HandoffContractReadOpts,
): { sessionId: string; departures: HandoffDeparture[] }
	| { sessionId: null; departures: HandoffDeparture[]; reason: "handoff-cycle" } | null;
/** Unambiguous local TUI/Hub pointer for a recipient, not an active claim. */
export function readHandoffPointer(
	target: { sessionId: string; cwd: string }, opts?: HandoffContractReadOpts,
): string | null;
export function readHandoffContext(
	target: { sessionId?: string },
	opts?: HandoffContractReadOpts,
): HandoffHistoryContext | null;
export function readHandoffContexts(
	targets: Array<string | { sessionId?: string }>,
	opts?: HandoffContractReadOpts,
): Map<string, HandoffHistoryContext>;
export function annotateHandoffContexts<T extends Record<string, any>>(
	entries: T[],
	opts?: HandoffContractReadOpts,
): Array<T & { handoffContext: HandoffHistoryContext | null }>;
export function isActiveHandoffClaim(value: unknown): boolean;
export function filterActiveHandoffClaims(items: unknown): HandoffHistoryContext[];
export function readHandoffClaim(
	target: { sessionId?: string },
	opts?: HandoffContractReadOpts,
): HandoffClaim | null;
