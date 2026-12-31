export type AutoWakeHold =
	| { state: "paused"; reason: "terminal-error" | "aborted" }
	| { state: "stopped"; reason: "session-stopped" };
export type AutoWakeAdmission = AutoWakeHold | { state: "allowed" | "unknown"; reason?: never };
type Options = { env?: Record<string, string | undefined>; agentDir?: string };
export function inspectAutoWakeAdmission(target: { sessionId?: string | null }, opts?: Options): AutoWakeAdmission;
export function recordAutoWakeAdmission(decision: {
	sessionId: string; reason: AutoWakeHold["reason"] | "explicit-success";
}, opts?: Options): boolean;
