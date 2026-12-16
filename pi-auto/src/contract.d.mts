export declare const AUTO_API_VERSION: 2;
export declare const CONTRACT_VERSION: 2;
export declare const DEFAULT_BG_TIMEOUT_MS: number;

export interface SessionLiveness {
	found: boolean;
	parked: boolean;
	keepAlive: boolean;
	phase: string | null;
	idleDueAt: string | null;
	pendingTimers: number;
	pendingBg: number;
	reasons: string[];
	problem: string;
	pendingWork: boolean;
	inactive: boolean;
	nextWakeAt: string | null;
}

export interface ContractOpts {
	env?: NodeJS.ProcessEnv;
	agentDir?: string;
}

export interface DescribeSessionInput extends ContractOpts {
	pid?: number | null;
	sessionId?: string | null;
	cwd?: string | null;
	now?: number;
}

export declare function agentDirOf(env?: NodeJS.ProcessEnv): string;
export declare function autoRoot(opts?: ContractOpts): string;
export declare function statePath(pid: number, opts?: ContractOpts): string;
export declare function timersPath(pid: number, opts?: ContractOpts): string;
export declare function bgIndexPath(pid: number, opts?: ContractOpts): string;
export declare function readAutoState(pid: number, opts?: ContractOpts): Record<string, unknown> | null;
export declare function readTimerEntries(pid: number, opts?: ContractOpts): Array<Record<string, unknown>>;
export declare function readBgEntries(pid: number, opts?: ContractOpts): Array<Record<string, unknown>>;
export declare function describeSession(input?: DescribeSessionInput): SessionLiveness;
export declare function sessionParked(input?: DescribeSessionInput): boolean;
