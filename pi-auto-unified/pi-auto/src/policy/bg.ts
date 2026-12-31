import { MAX_TIMEOUT_MS } from "pi-plugin-kit";
import { DEFAULT_BG_TIMEOUT_MS } from "pi-auto-core/policy";

/** `PI_AUTO_BG_TIMEOUT_MS`：空/非法/≤0 ⇒ 默认值（保底不能被关掉，只能改大改小）。 */
export function bgTimeoutMs(env: NodeJS.ProcessEnv): number {
	const raw = Number(env.PI_AUTO_BG_TIMEOUT_MS ?? "");
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BG_TIMEOUT_MS;
}

/**
 * `PI_AUTO_BG_POLL_MS` 的轮询间隔：空/非法/≤0 回落 5s；超过 2^31-1 夹到 `MAX_TIMEOUT_MS`
 * （Node 会把超上限的 interval 钳成 1ms，变成忙轮询）。
 */
export function bgPollIntervalMs(env: NodeJS.ProcessEnv): number {
	const pollMs = Number(env.PI_AUTO_BG_POLL_MS ?? "");
	const interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 5_000;
	return Math.min(MAX_TIMEOUT_MS, interval);
}

export function startupWakeDelayMs(env: NodeJS.ProcessEnv): number {
	const raw = env.PI_AUTO_STARTUP_WAKE_MS?.trim();
	const n = raw ? Number(raw) : NaN;
	return Number.isFinite(n) && n >= 0 ? n : 1000;
}
