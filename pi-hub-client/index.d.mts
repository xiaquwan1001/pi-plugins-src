/**
 * `index.mjs` 的类型声明（手写；改签名时与实现一起改）。
 * 出口 `pi-hub-client` 是纯 Node 面（零依赖），从 `node_modules` 里可被直接 import。
 */

/** 端点库对外接口版本。 */
export const HUB_CLIENT_API_VERSION: number;

/** hub 默认端口。 */
export const DEFAULT_HUB_PORT: 6768;

/** 端点解析结果。`url` 不带尾斜杠；`port` 是解析出的端口（taskboard 提示文案用）。 */
export type HubEndpoint = {
	url: string;
	token: string;
	tokenSource: "PI_HUB_TOKEN" | "config-file" | "none";
	port: number;
};

/** `resolveHubEndpoint` 选项：taskboard 的端口覆盖与配置目录覆盖。 */
export type ResolveHubEndpointOptions = {
	port?: number | string | null;
	configDir?: string | null;
};

/** hub 配置目录：`PI_HUB_CONFIG_DIR` > `env.HOME || os.homedir()` 下 `.config/pi-hub`。 */
export function hubConfigDir(env?: Record<string, string | undefined>): string;

/** 监听地址归一：`0.0.0.0` / `::` / 空 → `127.0.0.1`；IPv6 加括号。 */
export function normalizeHubHost(host?: string): string;

/** 端点解析：`PI_HUB_URL` > `listen.json` > 回环默认 6768；token `PI_HUB_TOKEN` > token 文件 > none。 */
export function resolveHubEndpoint(
	env?: Record<string, string | undefined>,
	opts?: ResolveHubEndpointOptions,
): HubEndpoint | undefined;

/** 鉴权头：token 非空 ⇒ `{ authorization: "Bearer <token>" }`，否则 `{}`。 */
export function authHeaders(endpoint?: { token?: string }): Record<string, string>;

/** 端点是否在本机回环地址（handoff 的 pointer kickoff 判据）。 */
export function isLocalEndpoint(url: string): boolean;

/** 是否处于 hub 代管会话（`PI_HUB=1`）。 */
export function hubManaged(env?: Record<string, string | undefined>): boolean;

/** hub API 路径常量（三消费方实际用到的端点）。 */
export const HUB_PATHS: Readonly<{
	handoff: "/v1/handoff";
	health: "/v1/health";
	sessions: "/v1/sessions";
	workspaces: "/v1/workspaces";
	usage: "/v1/usage";
}>;

/** 传输面需要的最小端点形状（`url` 不带尾斜杠；`token` 空则不加鉴权头）。 */
export type HubHttpEndpoint = { url?: string; token?: string };

/** 传输面可注入的 Response-like 最小形状。 */
export type HubFetchLike = (url: string, init?: Record<string, unknown>) => Promise<{
	ok: boolean;
	status: number;
	text?: () => Promise<string>;
	json?: () => Promise<unknown>;
}>;

/** `hubFetchJson` 选项：只搬同形参数，失败语义由调用方决定。 */
export type HubFetchJsonOptions = {
	method?: string;
	apiPath?: string;
	body?: unknown;
	timeoutMs?: number | null;
	headers?: Record<string, string>;
	fetchImpl?: HubFetchLike;
};

/** `hubFetchJson` 返回：解析状态与原文如实交出，不吞错、不分类（`res.text()` 读流异常按空串处理）。 */
export type HubFetchJsonResult = {
	ok: boolean;
	status: number;
	parsed: boolean;
	body: unknown;
	rawText: string;
};

/**
 * 通用 hub HTTP 传输面（零业务语义）：URL 拼接、authHeaders/content-type、fetch 注入、
 * 仅显式 `timeoutMs` 的 `AbortSignal.timeout`、一次 `res.text()` 后解析；不设默认超时、不重试、不分类错误。
 */
export function hubFetchJson(
	endpoint?: HubHttpEndpoint,
	options?: HubFetchJsonOptions,
): Promise<HubFetchJsonResult>;

/** 错误信封解包：嵌套 `{error:{code,message}}` 与扁平 `{code,message}` 都认；缺字段给安全兜底。 */
export function hubErrorOf(body: unknown, status: number): { code: string; message: string };
