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
