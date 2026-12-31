/** `pi-taskboard/contract` 类型声明（与 src/contract.mjs 一一对应）。 */

export const TASKBOARD_CONTRACT_API_VERSION: 2;

export type TaskboardClaimStatus =
	| "active"
	| "expired"
	| "terminal"
	| "archived"
	| "released"
	| "deleted"
	| "unconfirmed"
	| "pid-reuse";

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
	observedAt: string;
	expiresAt: string | null;
	taskExpiresAt: string | null;
	ttlSec: number | null;
	valid: boolean;
	status: TaskboardClaimStatus;
	reason: string | null;
	matchedBy: "sessionId" | "pid";
	transport?: string;
};

export type TaskboardClaimTarget = {
	sessionId?: string;
	pid?: number;
	procStart?: string | null;
};

export type TaskboardClaimOptions = {
	env?: Record<string, string | undefined>;
	file?: string;
	now?: number | (() => number);
	includeInactive?: boolean;
};

export type TaskboardClaimsSnapshot = {
	apiVersion: 2;
	observedAt: string;
	includeInactive: boolean;
	file: string;
	available: boolean;
	status: "ok" | "unavailable";
	reason: string | null;
	schemaVersion: number | null;
	supportedSchemaVersion: number;
	claims: TaskboardClaim[];
};

export function taskboardStateRoot(env?: Record<string, string | undefined>): string;
export function taskboardDbFile(env?: Record<string, string | undefined>): string;
export function inspectTaskboardClaims(
	target?: TaskboardClaimTarget,
	opts?: TaskboardClaimOptions,
): TaskboardClaimsSnapshot;
export function listTaskboardClaims(
	target?: TaskboardClaimTarget,
	opts?: TaskboardClaimOptions,
): TaskboardClaim[];
export function readTaskboardClaims(
	targets: readonly TaskboardClaimTarget[],
	opts?: TaskboardClaimOptions,
): (TaskboardClaim | null)[];
export function readTaskboardClaim(
	target?: TaskboardClaimTarget,
	opts?: TaskboardClaimOptions,
): TaskboardClaim | null;
