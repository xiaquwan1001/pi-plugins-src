/**
 * 纯函数层：解析 hub 地址、把 `/v1/health` 摊成几行。不碰磁盘、不联网、不读全局状态（env 由调用方传）。
 *
 * 地址优先级与 hub 的 `src/listen.mjs` 一致：`PI_HUB_HOST`/`PI_HUB_PORT`（env）> `listen.json` > 默认
 * 回环地址 + hub 的默认端口。**故意不追 hub 的 flag 层**：flag 只在 hub 那个进程里存在，插件侧看不到。
 */

export type HubTarget = {
	baseUrl: string;
	host: string;
	port: number;
	source: "env" | "listen.json" | "default";
};

export type HealthPayload = {
	ok?: boolean;
	version?: string;
	liveSessions?: number;
	liveLimit?: number;
	idleMs?: number;
	unknownEvents?: number;
	sessionLock?: string;
	piVersion?: string | null;
	startedAt?: string;
	listen?: { host?: string; port?: number };
	tls?: { enabled?: boolean; fingerprint256?: string; selfSigned?: boolean };
};

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 6768;

function text(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed || null;
}

export function parsePort(value: unknown): number | null {
	if (value === null || value === undefined || value === "") return null;
	const n = typeof value === "number" ? value : Number(String(value).trim());
	return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/** IPv6 字面量要加方括号，否则 `http://::1:6768` 是非法 URL。 */
function hostForUrl(host: string): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * `listen.json` 只按字段取值（坏 JSON / 非对象 / 字段非法都当「这一层不提供」），与 hub 的读法是同一口径：
 * **配置坏了不能让命令崩**，退到下一层即可。
 */
export function resolveHubTarget(input: {
	env?: Record<string, string | undefined>;
	listen?: unknown;
}): HubTarget {
	const env = input.env ?? {};
	const listen = input.listen && typeof input.listen === "object" && !Array.isArray(input.listen) ? (input.listen as Record<string, unknown>) : {};

	const envHost = text(env.PI_HUB_HOST);
	const envPort = parsePort(env.PI_HUB_PORT);
	if (envHost || envPort !== null) {
		const host = envHost ?? text(listen.host) ?? DEFAULT_HOST;
		const port = envPort ?? parsePort(listen.port) ?? DEFAULT_PORT;
		return { baseUrl: `http://${hostForUrl(host)}:${port}`, host, port, source: "env" };
	}

	const fileHost = text(listen.host);
	const filePort = parsePort(listen.port);
	if (fileHost || filePort !== null) {
		const host = fileHost ?? DEFAULT_HOST;
		const port = filePort ?? DEFAULT_PORT;
		return { baseUrl: `http://${hostForUrl(host)}:${port}`, host, port, source: "listen.json" };
	}

	return { baseUrl: `http://${DEFAULT_HOST}:${DEFAULT_PORT}`, host: DEFAULT_HOST, port: DEFAULT_PORT, source: "default" };
}

function minutes(ms: unknown): string | null {
	return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? `${Math.round(ms / 60000)} min` : null;
}

function uptime(startedAt: unknown): string | null {
	if (typeof startedAt !== "string") return null;
	const t = Date.parse(startedAt);
	if (!Number.isFinite(t)) return null;
	const s = Math.max(0, Math.round((Date.now() - t) / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.round(s / 60)} min`;
	return `${(s / 3600).toFixed(1)} h`;
}

/**
 * 把 health 摊成「首行结论 + 细节」。缺失字段一律省略（hub 不同版本字段集不同，硬编格式会假报）。
 */
export function formatHealth(health: HealthPayload | null | undefined, target: HubTarget): string[] {
	const h = health ?? {};
	const listen = h.listen && (text(h.listen.host) || parsePort(h.listen.port) !== null)
		? `${text(h.listen.host) ?? target.host}:${parsePort(h.listen.port) ?? target.port}`
		: `${target.host}:${target.port}`;
	const live = typeof h.liveSessions === "number" ? h.liveSessions : null;
	const limit = typeof h.liveLimit === "number" ? h.liveLimit : null;
	const parts = [
		`hub ${h.version ? `v${h.version}` : "(版本未知)"}`,
		live !== null ? `活会话 ${live}${limit !== null ? `/${limit}` : ""}` : null,
		`监听 ${listen}`,
		h.tls?.enabled ? "TLS 开" : "TLS 关",
	].filter(Boolean);
	const lines = [parts.join(" · ")];
	const tail: string[] = [];
	const up = uptime(h.startedAt);
	if (up) tail.push(`运行 ${up}`);
	const idle = minutes(h.idleMs);
	if (idle) tail.push(`空闲回收 ${idle}`);
	if (typeof h.unknownEvents === "number" && h.unknownEvents > 0) tail.push(`不认识的事件 ${h.unknownEvents}`);
	if (h.sessionLock) tail.push(`写保护 ${h.sessionLock}`);
	if (h.piVersion) tail.push(`pi ${h.piVersion}`);
	// 地址行：优先用 hub 自报的真实绑定值（被 systemd 的 PI_HUB_HOST 覆盖时，listen.json 会是错的）。
	const boundHost = text(h.listen?.host) ?? target.host;
	const boundPort = parsePort(h.listen?.port) ?? target.port;
	lines.push(`地址 ${h.tls?.enabled ? "https" : "http"}://${hostForUrl(boundHost)}:${boundPort}/`);
	if (tail.length > 0) lines.push(tail.join(" · "));
	return lines;
}

/** hub 没应答时的一句话：先给最可能的修法，再给实测错误（不猜「是不是没装」）。 */
export function formatUnreachable(error: string, target: HubTarget): string {
	return `pi-hub 没应答（${target.baseUrl}，地址来源 ${target.source}）：${error}\n先确认服务：systemctl --user status pi-hub / pi-hub status；没装就 npm i -g pi-hub-server`;
}
