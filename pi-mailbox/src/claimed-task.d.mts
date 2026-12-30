/** `pi-mailbox/tasks` 类型声明（与 src/claimed-task.mjs 一一对应）。 */

export const CLAIMED_TASK_API_VERSION: 2;

export type ClaimedTask = {
	source: "taskboard";
	taskId: string | null;
	title: string;
	state: string | null;
	attempt: number | null;
	memberId: string | null;
	sessionId: string | null;
	briefFile: string | null;
	progress: number | null;
	at: string | null;
	observedAt: string | null;
	expiresAt: string | null;
	taskExpiresAt: string | null;
	valid: true;
	status: string;
	matchedBy: string | null;
};

export type HandoffContext = {
	kind: "handoff-history";
	source: "handoff";
	historical: true;
	active: false;
	activeClaim: false;
	claimStatus: "historical";
	title: string;
	goal: string | null;
	briefFile: string | null;
	sessionId: string | null;
	sourceSessionId: string | null;
	fromSessionId: string | null;
	at: string | null;
	event: string | null;
	via: string | null;
	observedAt: string | null;
};

export type ClaimedTaskSourceLoader = (
	target: { sessionId: string; pid: number | null; procStart: string | null; cwd: string | null; sessionFile: string | null },
	opts: { env: Record<string, string | undefined>; now?: number },
) => unknown | Promise<unknown>;

export function readClaimedTask(
	entry: Record<string, any>,
	opts?: {
		env?: Record<string, string | undefined>;
		now?: number;
		loaders?: Record<string, ClaimedTaskSourceLoader | null | undefined>;
	},
): Promise<ClaimedTask | null>;

export function readHandoffContext(
	entry: Record<string, any>,
	opts?: {
		env?: Record<string, string | undefined>;
		now?: number;
		loaders?: Record<string, ClaimedTaskSourceLoader | null | undefined>;
	},
): Promise<HandoffContext | null>;

export function annotateClaimedTasks<T extends Record<string, any>>(
	entries: T[],
	opts?: {
		env?: Record<string, string | undefined>;
		now?: number;
		loaders?: Record<string, ClaimedTaskSourceLoader | null | undefined>;
	},
): Promise<Array<T & { claimedTask: ClaimedTask | null; handoffContext: HandoffContext | null }>>;
