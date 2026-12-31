/** Optional host registry. Unknown protocol or registration failure never opens a network connection. */
import type { AutoState } from "pi-auto-core/state";
import { readWaitingEntriesForSession } from "pi-auto-core/contract";

export function createWaitingRegistration(state: () => AutoState | undefined, pending: () => { timers: number; jobs: number }) {
	return createSessionLivenessRegistration({
		sessionId: () => state()?.sessionId ?? "",
		isActive() {
			const current = state();
			if (!current?.sessionId) return false;
			if (current.keepAlive) {
				if (current.idleDueAt) return true;
				const { timers, jobs } = pending();
				if (timers + jobs > 0) return true;
			}
			// Online and by-session entries are already expiry-filtered at read time.
			return readWaitingEntriesForSession(process.pid, current.sessionId).length > 0;
		},
	});
}

export const SESSION_LIVENESS_REGISTRY_KEY = "@agegr/pi-web/session-liveness/v1";
export const SESSION_LIVENESS_PROTOCOL_VERSION = 1;

interface SessionLivenessProvider {
	name: string;
	sessionId: string;
	isActive(): boolean;
}

interface SessionLivenessRegistry {
	version: number;
	register(provider: SessionLivenessProvider): () => void;
}

export interface SessionLivenessSyncResult {
	/** 宿主提供了兼容的 registry。 */
	available: boolean;
	/** 当前处于已注册状态。 */
	registered: boolean;
	/** 当前注册绑定的会话 id（未注册为空串）。 */
	sessionId: string;
}

export interface SessionLivenessRegistration {
	sync(): SessionLivenessSyncResult;
	dispose(): void;
}

function resolveRegistry(scope: Record<PropertyKey, unknown> = globalThis): SessionLivenessRegistry | null {
	let value: unknown;
	try {
		value = scope[Symbol.for(SESSION_LIVENESS_REGISTRY_KEY)];
	} catch {
		return null;
	}
	if (!value || typeof value !== "object") return null;
	const registry = value as Partial<SessionLivenessRegistry>;
	if (registry.version !== SESSION_LIVENESS_PROTOCOL_VERSION || typeof registry.register !== "function") return null;
	return registry as SessionLivenessRegistry;
}

/** 宿主是否提供了可用的通用后台工作 registry（旧宿主能力探测）。 */
export function hasSessionLivenessRegistry(scope: Record<PropertyKey, unknown> = globalThis): boolean {
	return resolveRegistry(scope) !== null;
}

export function createSessionLivenessRegistration({
	name = "pi-auto-unattended",
	sessionId,
	isActive,
	scope = globalThis as Record<PropertyKey, unknown>,
}: {
	name?: string;
	sessionId: () => string;
	isActive: () => boolean;
	scope?: Record<PropertyKey, unknown>;
}): SessionLivenessRegistration {
	let release: (() => void) | undefined;
	let boundSessionId = "";

	const current = (): SessionLivenessSyncResult => ({
		available: resolveRegistry(scope) !== null,
		registered: release !== undefined,
		sessionId: boundSessionId,
	});

	const unregister = (): void => {
		const fn = release;
		release = undefined;
		boundSessionId = "";
		if (!fn) return;
		try {
			fn();
		} catch {
			/* 宿主 release 失败不影响本会话；注册态已按本地清空 */
		}
	};

	const sync = (): SessionLivenessSyncResult => {
		const registry = resolveRegistry(scope);
		if (!registry) {
			unregister();
			return { available: false, registered: false, sessionId: "" };
		}
		let sid = "";
		let active = false;
		try {
			sid = String(sessionId() ?? "").trim();
			active = isActive() === true;
		} catch {
			active = false;
		}
		if (!active || !sid || sid === "unknown") {
			unregister();
			return { available: true, registered: false, sessionId: "" };
		}
		if (release && boundSessionId === sid) return current();
		unregister();
		try {
			const fn = registry.register({ name, sessionId: sid, isActive });
			if (typeof fn !== "function") return { available: false, registered: false, sessionId: "" };
			release = fn;
			boundSessionId = sid;
			return { available: true, registered: true, sessionId: sid };
		} catch {
			return { available: false, registered: false, sessionId: "" };
		}
	};

	return {
		sync,
		dispose: unregister,
	};
}
