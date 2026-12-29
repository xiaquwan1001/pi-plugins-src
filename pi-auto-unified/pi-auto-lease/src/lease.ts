/**
 * 等待件心跳（hub 代管会话的「续活」）：本会话有会叫醒它的等待件（own bg job 未结单 / 本会话待响 timer）时，
 * 周期性 `POST ${PI_HUB_URL}/v1/sessions/${sessionId}/lease`，让 hub 的空闲回收不把这条会话停掉。
 *
 * 背景（suite-triage-r1 T2）：hub 每 60s 按 `lastActivity` 回收空闲会话（`IDLE_MS=600s`、`EVICT_IDLE_MS=30s`），
 * 而 `auto_bg` / `auto_timer` 的唤醒是**进程内**的 —— 会话被 hub 停掉 ⇒ 唤醒丢失、命令照跑。
 * hub 侧现成入口 `POST /v1/sessions/:id/lease` 只 `touch()`（不 spawn、不产生消息、不新增协议），
 * 窄令牌 `PI_HUB_TOKEN` 也已放行它（`pi-hub/src/session-token.mjs`）。
 *
 * 纪律：
 *   - 只在 hub 代管会话里工作：`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN` 三者齐全才建定时器；
 *     非 hub 会话零行为变化（不建句柄、不发请求）。
 *   - 句柄 `unref()`（`kit/schedule.every`），不拖住进程退出；`dispose()` / 无等待件即停。
 *   - 请求短超时（≤3s），任何失败/超时**静默**：hub 不在、401、500、拒连都不影响会话与唤醒。
 *   - 只发 http(s)：其它 scheme 的 `PI_HUB_URL` 当「没配」处理（不发请求）。
 *   - 端点归一/鉴权头/HTTP 机械搬运复用 `pi-hub-client`（`resolveHubEndpoint`/`hubFetchJson`）；
 *     严格门槛（`PI_HUB=1` + 显式 `PI_HUB_URL`/`PI_HUB_TOKEN`、不读 `listen.json`、不回退 token 文件）
 *     仍留本文件，只把已校验的两项传进 resolver，不让它有机会回退。
 */
import { MAX_TIMEOUT_MS, every } from "pi-auto-core";
import { hubFetchJson, hubManaged, resolveHubEndpoint } from "pi-hub-client";
import type { HubFetchLike } from "pi-hub-client";

/** 默认心跳间隔：远小于 hub `IDLE_MS=600s` 与 `EVICT_IDLE_MS=30s`。 */
export const DEFAULT_LEASE_MS = 10_000;

/** 心跳间隔下限：`"0.5"` / `"1"` 这类小值不能经 `every()`（只保 1ms）变成毫秒级轮询。 */
export const MIN_LEASE_MS = 1_000;

/** 单次 lease 请求的超时上限（契约：≤3s）。 */
export const LEASE_TIMEOUT_MS = 3_000;

export interface LeaseEndpoint {
	url: string;
	token: string;
}

export interface LeaseUnit {
	/** 以「本会话此刻有没有等待件 + hub 环境齐不齐」为准启停心跳（幂等，可反复调）。 */
	refresh(): void;
	/** 会话结束 / 扩展卸载：撤句柄，之后不再发请求。 */
	dispose(): void;
}

/**
 * 心跳间隔：`PI_AUTO_LEASE_MS` 覆盖；空/非有限/≤0 回落默认 10s，过小值按安全下限 1000ms 算
 * （`"0.5"` / `"1"` floor 成 0/1ms 就成轮询了）。
 */
export function leaseIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_LEASE_MS ?? "").trim();
	if (!raw) return DEFAULT_LEASE_MS;
	const ms = Number(raw);
	if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_LEASE_MS;
	return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_LEASE_MS, Math.floor(ms)));
}

/**
 * 解析 hub lease 端点：`PI_HUB=1`（hub spawn 时注入）且 `PI_HUB_URL`、`PI_HUB_TOKEN` 都有值才算数。
 * 任一不齐 / URL 非 http(s) ⇒ `undefined`（调用方当「没配」处理，不发请求、不建定时器）。
 */
export function resolveLeaseEndpoint(env: NodeJS.ProcessEnv = process.env): LeaseEndpoint | undefined {
	if (!hubManaged(env)) return undefined;
	const rawUrl = String(env.PI_HUB_URL ?? "").trim();
	const token = String(env.PI_HUB_TOKEN ?? "").trim();
	if (!rawUrl || !token) return undefined;
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
	} catch {
		return undefined;
	}
	// 只传已校验的显式 URL/token（不带 PI_HUB_CONFIG_DIR/HOME）⇒ resolver 无 listen.json / token 文件可回退。
	const resolved = resolveHubEndpoint({ PI_HUB_URL: rawUrl, PI_HUB_TOKEN: token });
	if (!resolved) return undefined;
	return { url: resolved.url, token: resolved.token };
}

function leasePath(sessionId: string): string {
	return `/v1/sessions/${encodeURIComponent(sessionId)}/lease`;
}

/** lease 端点 URL：`${PI_HUB_URL}/v1/sessions/${sessionId}/lease`。 */
export function leaseUrl(endpoint: LeaseEndpoint, sessionId: string): string {
	return `${endpoint.url}${leasePath(sessionId)}`;
}

export function createLeaseUnit({
	sessionId,
	hasWaiting,
	env = process.env,
	fetchImpl,
}: {
	/** 当前会话 id（按运行时状态取：`/new`、fork 后 rt 会重写它）。 */
	sessionId: () => string;
	/** 本会话此刻有没有「会叫醒本会话」的等待件（入口注入：keepAlive 且 timer/bg 计数 > 0）。 */
	hasWaiting: () => boolean;
	env?: NodeJS.ProcessEnv;
	/** 测试注入：默认走 `pi-hub-client#hubFetchJson` 的内置 `fetch`。 */
	fetchImpl?: HubFetchLike;
}): LeaseUnit {
	let handle: ReturnType<typeof setInterval> | undefined;
	let inflight = false;

	const stop = (): void => {
		if (!handle) return;
		clearInterval(handle);
		handle = undefined;
	};

	const wanted = (): boolean => {
		try {
			return resolveLeaseEndpoint(env) !== undefined && hasWaiting() === true;
		} catch {
			return false;
		}
	};

	const send = async (endpoint: LeaseEndpoint, id: string): Promise<void> => {
		try {
			// hubFetchJson 负责 URL 拼接、Bearer 鉴权头、content-type/body、3s 超时与读尽响应体；
			// 失败原样抛出，由本包按「静默」纪律吞掉。
			await hubFetchJson(endpoint, {
				method: "POST",
				apiPath: leasePath(id),
				body: {},
				timeoutMs: LEASE_TIMEOUT_MS,
				...(fetchImpl ? { fetchImpl } : {}),
			});
		} catch {
			/* 静默：hub 不在 / 401 / 500 / 超时 / 网络错都不影响会话与唤醒 */
		}
	};

	const tick = (): void => {
		if (!wanted()) {
			stop();
			return;
		}
		const endpoint = resolveLeaseEndpoint(env);
		if (!endpoint) return;
		let id = "";
		try {
			id = String(sessionId() ?? "").trim();
		} catch {
			id = "";
		}
		// 认不出本会话就不能瞎续（"unknown" 会打到一条不存在的 id 上）。
		if (!id || id === "unknown" || inflight) return;
		inflight = true;
		void send(endpoint, id).finally(() => {
			inflight = false;
		});
	};

	return {
		refresh(): void {
			if (!wanted()) {
				stop();
				return;
			}
			if (handle) return;
			// 起表就先续一次（刚排上等待件就续，别等满一个间隔）
			tick();
			handle = every(leaseIntervalMs(env), tick);
		},
		dispose(): void {
			stop();
		},
	};
}
