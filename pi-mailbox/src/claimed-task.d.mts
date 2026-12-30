/** `pi-mailbox/tasks` 类型声明（与 src/claimed-task.mjs 一一对应）。 */

export const CLAIMED_TASK_API_VERSION: 1;

export type ClaimedTask = {
	source: string;
	taskId: string | null;
	title: string;
	state: string | null;
	attempt: number | null;
	memberId: string | null;
	sessionId: string | null;
	briefFile: string | null;
	progress: number | null;
	at: string | null;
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

export function annotateClaimedTasks<T extends Record<string, any>>(
	entries: T[],
	opts?: {
		env?: Record<string, string | undefined>;
		now?: number;
		loaders?: Record<string, ClaimedTaskSourceLoader | null | undefined>;
	},
): Promise<Array<T & { claimedTask: ClaimedTask | null }>>;
