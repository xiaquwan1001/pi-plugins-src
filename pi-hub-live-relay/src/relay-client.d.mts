import type { Socket } from "node:net";

export const DEFAULT_BACKOFF_MS: readonly number[];
export const PING_INTERVAL_MS: number;
export const READ_TIMEOUT_MS: number;
export const HELLO_TIMEOUT_MS: number;

export interface RelayTimerScheduler {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(timer: unknown): void;
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(timer: unknown): void;
}

export interface RelayClientOptions {
	sessionId: string;
	cwd?: string;
	pid?: number;
	relayVersion?: number;
	env?: Record<string, string | undefined>;
	backoffMs?: number[];
	pingIntervalMs?: number;
	readTimeoutMs?: number;
	helloTimeoutMs?: number;
	connect?: (socketPath: string) => Socket;
	scheduler?: Partial<RelayTimerScheduler>;
	now?: () => number;
	onReady?: (info: { epoch: number; maxFrameBytes: number; replayWindow: number }) => void;
	onError?: (error: { code: string; message: string }) => void;
	onAck?: (relaySeq: number) => void;
}

export interface RelayClientState {
	stopped: boolean;
	socketPath: string | null;
	connected: boolean;
	ready: boolean;
	epoch: number | null;
	maxFrameBytes: number;
	replayWindow: number;
	relaySeq: number;
	attempt: number;
	lastError: { code: string; message: string } | null;
	lastAckSeq: number | null;
}

export interface RelayClient {
	start(): void;
	stop(): void;
	sendEvent(event: Record<string, unknown>): boolean;
	state(): RelayClientState;
}

export function createRelayClient(options: RelayClientOptions): RelayClient;
