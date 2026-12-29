/**
 * A2：通用后台工作 provider 的会话级注册/注销（宿主能力探测 + 旧宿主回退判据）。
 *
 * 契约来自 hub `session-liveness.mjs`：宿主在 factory 阶段把 registry 挂到
 * `globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")]`，形状为
 *   `{ version: 1, register(provider) -> release() }`
 * 其中 provider = `{ name, sessionId, sessionFile?, isActive(): boolean }`。
 *
 * 本模块只做机械的注册/注销与能力探测，不定义「什么是等待件」——判据仍由调用方注入
 * （`hasWaiting`，与租约心跳共用同一份），宿主不扫描插件状态。
 *
 * 纪律：
 *   - 只在宿主明确提供兼容 registry 时走通用 provider；没有 registry（旧宿主）返回
 *     `available:false`，调用方回退到既有 HTTP lease 心跳。
 *   - provider 按会话 id 绑定：会话 id 变了（/new、fork、交棒）先 release 旧的再注册新的。
 *   - 等待件撤销 / isActive 变 false / session_shutdown / reload 都必须 release。
 *   - register 抛错或返回值不是函数 ⇒ 视为当前宿主不可用（回退旧路径），不崩会话。
 */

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
	/** 宿主提供了兼容的 registry（true = 调用方不要再发 HTTP lease）。 */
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
	name = "pi-auto-lease",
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
