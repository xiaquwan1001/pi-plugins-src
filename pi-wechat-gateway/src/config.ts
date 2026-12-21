import fs from "node:fs";
import path from "node:path";

import { agentDir, homeDir } from "pi-plugin-kit";
import { registryRoot } from "pi-session-registry/lib";

export type GatewayConfig = {
	baseUrl: string;
	/** 微信 CDN（媒体上传/下载）基址；默认上游 `CDN_BASE_URL`。 */
	cdnBaseUrl: string;
	token: string;
	userId: string;
	accountId: string;
	stateDir: string;
	credentialsFile: string;
	credentialCleared: boolean;
	/** pi-mailbox 名册目录（`<mailboxRoot>/presence`）：只给 status.online 与 `wechat_send pid=` 用，不参与投递。 */
	presenceDir: string;
	quietFrom: number; // 分钟数（0-1439）
	quietTo: number;
	throttleMs: number;
	/** 命中 `rate-limited` 后，在没有新入站刷新会话时最长等多久再试（ms）。 */
	rateLimitCooldownMs: number;
	pollTimeoutMs: number;
	requireReplyTtlMs: number;
	/** 超过这个年龄的入站消息按「积压」标注（默认 10 分钟）。 */
	staleAfterMs: number;
	hubSlug: string;
};

const envInt = (name: string, fallback: number): number => {
	// 注意：`Number("") === 0`。旧写法把「没设这个变量」当成 0，于是 throttle/pollTimeout/
	// requireReplyTtl 全部静默变成 0（节流失效、「最近提问」路由直接死掉），2026-12-05 实测才发现。
	const raw = process.env[name];
	if (raw == null || raw.trim() === "") return fallback;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const envStr = (name: string, fallback: string): string => process.env[name]?.trim() || fallback;

/**
 * 名册根：2026-12-18 起直接转出 `pi-session-registry/lib` 的 `registryRoot()`（保留旧导出名 `mailboxRoot`），
 * 口径仍是 `PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `<agent dir>/mailbox`，
 * 与 pi-mailbox 的 `mailboxRoot()` 同式（`tests/contracts/contract-check.mjs` C1 对拍）。
 * `PI_WECHAT_MAILBOX` 降级为只读别名 —— 它曾经是本仓独有的名字，读方不认。
 * 入站不再写信箱（2026-12-07），这里只用来定位 `presence/`。
 */
export function mailboxRoot(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
	return registryRoot(env);
}

/**
 * 2026-12-07 起入站只有队列一条路：旧 `PI_WECHAT_DELIVER`（mailbox|queue）不再有含义。
 * 设了就给一句提示（不改行为、不报错）—— 免得有人以为改它能把消息投进 pi-mailbox 信箱。
 */
export function retiredDeliveryNotice(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string | null {
	const raw = env.PI_WECHAT_DELIVER?.trim();
	if (!raw) return null;
	// 写 `queue` 的人本来就得到队列：行为一致，不用打扰（线上配置与 mcp.json 里还留着这一行）
	if (raw.toLowerCase() === "queue") return null;
	return `PI_WECHAT_DELIVER=${raw} 已失效：入站只有 <stateDir>/inbox-queue 一条路，由 wechat_pull 拉取`;
}

/** "HH:MM" → 分钟；解析失败回退默认。 */
export function parseClock(value: string, fallbackMin: number): number {
	const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
	if (!m) return fallbackMin;
	const h = Number(m[1]);
	const min = Number(m[2]);
	if (h > 23 || min > 59) return fallbackMin;
	return h * 60 + min;
}

export type Credentials = { token: string; userId: string; baseUrl?: string; cdnBaseUrl?: string; accountId?: string };

export function loadCredentials(file: string): Credentials {
	const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
	const token = String(raw.token ?? "").trim();
	const userId = String(raw.userId ?? raw.user_id ?? "").trim();
	// 不在这里抛：`login` 子命令本来就是在没有凭据时用的；只有真正要发/收的路径才校验
	return { token, userId, baseUrl: raw.baseUrl ? String(raw.baseUrl) : undefined, cdnBaseUrl: raw.cdnBaseUrl ? String(raw.cdnBaseUrl) : undefined, accountId: raw.accountId ? String(raw.accountId) : undefined };
}

/**
 * 旧插件（`pi-wechat-assistant`）的落盘目录：`PI_WECHAT_LEGACY_DIR` 优先，否则 `<agentDir>/wechat-assistant`
 * （`agentDir()` = `PI_CODING_AGENT_DIR` 或 `<agent dir>/`，与 iLink 官方插件同一布局）。
 * 只有「兼容/过渡」三处用它：读旧凭据、平移旧游标、logout 时提示旧凭据位置。
 */
export function legacyPluginDir(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
	return env.PI_WECHAT_LEGACY_DIR?.trim() || path.join(agentDir(env), "wechat-assistant");
}

export function loadConfig(): GatewayConfig {
	const stateDir = envStr("PI_WECHAT_STATE", path.join(homeDir(), ".pi", "wechat"));
	// 优先用网关自己扫码得到的凭据；没有再退回旧插件那份（兼容/过渡）
	const ownCreds = path.join(stateDir, "credentials.json");
	// 有墓碑（`pi-wechat-gateway credentials clear`）就不再退回旧插件凭据：那份可能已解绑，
	// 静默读回来会表现为「清除了却还在轮询 / 一直 -2」，比没有凭据更难查。
	const cleared = fs.existsSync(path.join(stateDir, "credentials.cleared"));
	const credentialsFile = envStr(
		"PI_WECHAT_CREDENTIALS",
		fs.existsSync(ownCreds) || cleared ? ownCreds : path.join(legacyPluginDir(), "credentials.json"),
	);
	const creds = ((): Credentials => {
		try {
			return loadCredentials(credentialsFile);
		} catch {
			return { token: "", userId: "" };
		}
	})();
	const presenceDir = path.join(mailboxRoot(), "presence");
	return {
		baseUrl: envStr("PI_WECHAT_BASE_URL", creds.baseUrl || "https://ilinkai.weixin.qq.com"),
		cdnBaseUrl: envStr("PI_WECHAT_CDN_BASE_URL", creds.cdnBaseUrl || "https://novac2c.cdn.weixin.qq.com/c2c"),
		token: creds.token,
		userId: creds.userId,
		accountId: creds.accountId ?? "",
		stateDir,
		credentialsFile,
		credentialCleared: cleared,
		presenceDir,
		quietFrom: parseClock(envStr("PI_WECHAT_QUIET_FROM", "23:40"), 23 * 60 + 40),
		quietTo: parseClock(envStr("PI_WECHAT_QUIET_TO", "07:30"), 7 * 60 + 30),
		throttleMs: envInt("PI_WECHAT_THROTTLE_MS", 1500),
		rateLimitCooldownMs: envInt("PI_WECHAT_RATE_LIMIT_COOLDOWN_MS", 30 * 60_000),
		pollTimeoutMs: envInt("PI_WECHAT_POLL_TIMEOUT_MS", 35_000),
		requireReplyTtlMs: envInt("PI_WECHAT_REPLY_TTL_MS", 30 * 60_000),
		staleAfterMs: envInt("PI_WECHAT_STALE_AFTER_MS", 10 * 60_000),
		hubSlug: envStr("PI_WECHAT_HUB_SLUG", "inbox"),
	};
}

export function gwPaths(stateDir: string) {
	return {
		outbox: path.join(stateDir, "outbox"),
		working: path.join(stateDir, "working"),
		sent: path.join(stateDir, "sent"),
		failed: path.join(stateDir, "failed"),
		pending: path.join(stateDir, "pending"),
		inboxQueue: path.join(stateDir, "inbox-queue"),
		inboxQueueRead: path.join(stateDir, "inbox-queue-read"),
		sync: path.join(stateDir, "sync.json"),
		context: path.join(stateDir, "context-tokens.json"),
		heartbeat: path.join(stateDir, "heartbeat.json"),
		/** `ret=-2 prepare failed` 的落盘标记（context_token 过期的证据，成功发送后清掉）。 */
		contextStale: path.join(stateDir, "context-stale.json"),
		/** `ret=-2 prepare failed` 且会话 token 新鲜 = 频控/回复配额（不是凭据或 token 过期）。 */
		rateLimited: path.join(stateDir, "rate-limited.json"),
		log: path.join(stateDir, "gateway.log"),
	};
}
