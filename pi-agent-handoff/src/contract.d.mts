/** `pi-agent-handoff/contract` 类型声明（与 src/contract.mjs 一一对应）。 */

export const HANDOFF_CONTRACT_API_VERSION: 1;

export type HandoffClaim = {
	source: "handoff";
	title: string;
	goal: string | null;
	briefFile: string | null;
	sessionId: string;
	at: string | null;
	event: string;
};

export function handoffStateRoot(env?: Record<string, string | undefined>): string;
export function handoffBriefsDir(env?: Record<string, string | undefined>): string;
export function readHandoffClaim(
	target: { sessionId?: string },
	opts?: { env?: Record<string, string | undefined>; stateDir?: string; now?: number },
): HandoffClaim | null;
