/** pi-sudo-gate 手写类型声明（与 src/gate.mjs 同步）。 */
export declare const SUDO_GATE_API_VERSION: 1;
export declare const DEFAULT_CONFIRM_TIMEOUT_MS: number;
export declare const DEFAULT_INPUT_TIMEOUT_MS: number;
export declare const DEFAULT_COMMAND_TIMEOUT_MS: number;

export declare class SudoGateError extends Error {
	code: string;
	status: number;
	constructor(code: string, message: string, status?: number);
}

export interface UiLike {
	capabilities?: unknown;
	confirm?: (title: string, message: string, opts?: Record<string, unknown>) => Promise<boolean>;
	input?: (title: string, placeholder?: string, opts?: Record<string, unknown>) => Promise<string | undefined>;
}

export interface TransportOpts {
	tls?: boolean;
	local?: boolean;
	url?: string;
	origin?: string;
	host?: string;
	env?: NodeJS.ProcessEnv;
	allowPlaintext?: boolean;
}

export interface SudoExecResult {
	code: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

export declare function scrubSecret(text: unknown, secret: string): string;
export declare function resolveUiInputCapabilities(source: unknown): {
	supported: boolean;
	masked: boolean;
	sensitive: boolean;
};
export declare function resolveSensitiveInputCapability(input?: {
	uiCapabilities?: unknown;
	capabilities?: unknown;
	ui?: unknown;
}): { supported: boolean; masked: boolean; sensitive: boolean };
export declare function projectSensitiveInputOptions(base?: Record<string, unknown>): Record<string, unknown>;
export declare function isSecureTransport(opts?: TransportOpts): { allowed: boolean; reason: string };
export declare function assertSecureTransport(opts?: TransportOpts): { allowed: boolean; reason: string };
export declare function approveSudo(input: {
	ui?: UiLike;
	command: string;
	args?: string[];
	reason?: string;
	timeoutMs?: number;
	confirmTimeoutMs?: number;
	inputTimeoutMs?: number;
	transport?: TransportOpts;
	uiCapabilities?: unknown;
	capabilities?: unknown;
}): Promise<{ ok: true; password: string; command: string; steps: string[] }>;
export declare function defaultExecSudo(input: {
	command: string;
	args?: string[];
	password: string;
	timeoutMs?: number;
	spawnImpl?: Function;
}): Promise<SudoExecResult>;
export declare function runSudo(input: {
	ui?: UiLike;
	command: string;
	args?: string[];
	reason?: string;
	transport?: TransportOpts;
	uiCapabilities?: unknown;
	capabilities?: unknown;
	timeoutMs?: number;
	confirmTimeoutMs?: number;
	inputTimeoutMs?: number;
	execTimeoutMs?: number;
	execImpl?: (input: { command: string; args: string[]; password: string; timeoutMs: number }) => Promise<unknown>;
}): Promise<{
	ok: true;
	executed: true;
	code: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
	timedOut: false;
	steps: string[];
}>;
export declare function createSudoGate(defaults?: Record<string, unknown>): {
	approve(input?: Record<string, unknown>): Promise<{ ok: true; password: string; command: string; steps: string[] }>;
	run(input?: Record<string, unknown>): ReturnType<typeof runSudo>;
};
