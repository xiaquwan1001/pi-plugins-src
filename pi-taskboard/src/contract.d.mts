/** `pi-taskboard/contract` 类型声明（与 src/contract.mjs 一一对应）。 */

export const TASKBOARD_CONTRACT_API_VERSION: 1;

export type TaskboardClaim = {
	source: "taskboard";
	taskId: string;
	memberId: string | null;
	title: string;
	state: string;
	claimState: string;
	attempt: number;
	sessionId: string | null;
	pid: number | null;
	progress: number;
	board: string | null;
	cwd: string | null;
	updatedAt: string | null;
	transport?: string;
};

export function taskboardStateRoot(env?: Record<string, string | undefined>): string;
export function taskboardDbFile(env?: Record<string, string | undefined>): string;
export function listTaskboardClaims(
	target?: { sessionId?: string; pid?: number; procStart?: string | null },
	opts?: { env?: Record<string, string | undefined>; file?: string; now?: number },
): TaskboardClaim[];
export function readTaskboardClaim(
	target?: { sessionId?: string; pid?: number; procStart?: string | null },
	opts?: { env?: Record<string, string | undefined>; file?: string; now?: number },
): TaskboardClaim | null;
