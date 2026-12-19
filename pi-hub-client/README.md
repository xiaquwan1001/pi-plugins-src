# pi-hub-client

**pi-hub 客户端端点解析 + 可选 HTTP 传输面的唯一实现面（L1 库）**：把「hub 在哪、用哪个 token、
鉴权头长什么样、是不是本机端点、是否 hub 代管会话」以及 HTTP 机械搬运（URL 拼接、fetch、调用方显式超时、
文本→JSON 解析、通用错误信封解包）收口成一个纯函数库。

本包只有库面：无 `extensions/`、无 `pi.extensions`、不注册 tool / command / 事件、不进 `settings.packages`。
仅依赖零 runtime 依赖的 `pi-plugin-kit`、无 `@earendil-works/*` 导入，纯 `.mjs` + 手写 `.d.mts`。
消费方：`pi-agent-handoff` / `pi-peer-agent` / `pi-taskboard`（端点解析 + HTTP 传输）与 `pi-hub-status`
（`hubConfigDir` 配置目录）。

**只搬传输机制，不搬失败语义**：`hubCapability` / `hubSubmit` / `hubProbe` / `hubSpawn` / `hubRequest`
留在各原包，各自保留超时值、重试谓词、401/404/405 词表、响应字段校验与 reason 映射（handoff 与
peer-agent 是两套失败语义，有意不在库层合并）。`pi-auto/src/units/lease` 的严格门槛
（`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN`，不读 listen.json、不回退 token 文件）是安全阀，也留在原处；
`pi-hub-status` 的 `resolveHubTarget` 是监听面口径，同样不合并。

## 安装

作为本仓 workspace 的库依赖使用（不进 `settings.packages`，不单独安装）：

```bash
npm install -w <consumer-package>
```

## 用法

```js
import {
  resolveHubEndpoint,
  authHeaders,
  isLocalEndpoint,
  hubManaged,
  hubFetchJson,
  hubErrorOf,
  HUB_PATHS,
} from "pi-hub-client";

const endpoint = resolveHubEndpoint(process.env);
if (endpoint && hubManaged(process.env)) {
  // endpoint = { url, token, tokenSource, port }
  await fetch(`${endpoint.url}${HUB_PATHS.handoff}`, { headers: authHeaders(endpoint) });
}

// 可选 HTTP 传输面：不设默认超时、不重试、不分类错误；失败语义留调用方。
const res = await hubFetchJson(endpoint, {
  method: "POST",
  apiPath: HUB_PATHS.handoff,
  body: { cwd: "/tmp/proj", brief: "...", stopOld: true },
  timeoutMs: 60_000,
});
if (!res.ok) {
  const { code, message } = hubErrorOf(res.body, res.status);
  // code 原样交出；reason 词表与 retryable 由调用方决定
}

// taskboard 的端口覆盖与配置目录覆盖：
const withOverride = resolveHubEndpoint(env, { port: 8888, configDir: "/tmp/pi-hub" });
```

## 导出面（`HUB_CLIENT_API_VERSION = 1`）

- 常量：`HUB_CLIENT_API_VERSION = 1`、`DEFAULT_HUB_PORT = 6768`。
- `hubConfigDir(env = process.env)`：`PI_HUB_CONFIG_DIR`（trim 后非空）> `env.HOME || os.homedir()` 下
  `.config/pi-hub`。
- `normalizeHubHost(host)`：`0.0.0.0` / `::` / 空 ⇒ `127.0.0.1`；含 `:` 且未加括号的 IPv6 ⇒ `[addr]`。
- `resolveHubEndpoint(env = process.env, opts = {})`：返回
  `{ url, token, tokenSource, port }` 或 `undefined`。
  - 端点优先级：`PI_HUB_URL`（去尾斜杠）> `<configDir>/listen.json` > 回环默认 `http://127.0.0.1:6768`；
  - token：`PI_HUB_TOKEN`（trim 后非空）> `<configDir>/token`（trim 后非空）> `none`；
  - `opts.port`：taskboard 的端口覆盖（数字或数字串，有限正数生效；`null`/`undefined`/`""` 按原行为）；
    带 `PI_HUB_URL` 时保留 URL 其余部分并按 WHATWG URL 重写端口；
  - `opts.configDir`：覆盖配置目录（taskboard 用）；
  - `listen.json` 端口非法（非有限或 `<= 0`，且没有 `opts.port` 覆盖）⇒ `undefined`；
  - `port` 字段是解析出的端口（taskboard 提示文案用）；handoff/peer 的薄包装只取 `{url, token, tokenSource}`
    保持既有返回形状（contract-check C33 对拍精确字段）。
- `authHeaders(endpoint)`：token 非空 ⇒ `{ authorization: "Bearer <token>" }`，否则 `{}`
  （对齐三个现有调用点的小写 `authorization`）。
- `isLocalEndpoint(url)`：端点是否本机回环 / `localhost` / `*.localhost`（handoff 的 pointer kickoff 判据）。
- `hubManaged(env = process.env)`：`env.PI_HUB?.trim() === "1"`。
- `HUB_PATHS`：端点路径常量 `{ handoff, health, sessions, workspaces, usage }`（query 由调用方拼）。
- `hubFetchJson(endpoint, { method, apiPath, body, timeoutMs, headers, fetchImpl })`：返回
  `{ ok, status, parsed, body, rawText }`。复用 `authHeaders`（小写 `authorization`，空 token 不加）；
  有 JSON body 时加 `content-type: application/json`；只在显式传 `timeoutMs` 时用 `AbortSignal.timeout`
  （不设默认超时、不内置重试）；一次 `res.text()` 后解析（空串/非法 JSON 不吞错，交 `parsed:false` +
  `body:null` + `rawText`）；fetch 抛错原样抛出，不做业务分类。
- `hubErrorOf(body, status)`：返回 `{ code, message }`；同时认嵌套 `{error:{code,message}}` 与扁平
  `{code,message}`，缺 `code` 给 `""`、缺 `message` 给 `hub returned <status>`。

## 迁移关系

- `pi-agent-handoff/src/providers/hub.ts`：`resolveHubEndpoint` / `isLocalEndpoint` / `hubManaged` 委托本库，
  HTTP 机械搬运走 `hubFetchJson` / `hubErrorOf` / `HUB_PATHS`；保留导出名、`{url, token, tokenSource}` 形状、
  `hubCapability`/`hubSubmit` 的失败语义（现无超时，不静默加）。
- `pi-peer-agent/src/transports/hub.mjs`：resolver 与传输面委托本库；保留 `HUB_TIMEOUT_MS` / `HUB_MIN_BRIEF_CHARS` /
  `kindForSource`、掉 `from` 重试与 401/404/405 词表。
- `pi-taskboard/src/boot.mjs`：resolver 改调 `resolveHubEndpoint(env, { port, configDir })`，传输面走 `hubFetchJson`；
  保留返回的 `port` 与 `hubConfigDir` / `normalizeHubHost` / `DEFAULT_HUB_PORT` 导出、`hubRequest` 的
  `{ok,status,data}` 形状与调用方超时/未解析端点守卫。
- 行为以 `tests/contracts/contract-check.mjs` 的 C33（端点解析）与 C34（HTTP 传输面）对拍夹具为准。

## 排障 / 已知限制

- `resolveHubEndpoint` 返回 `undefined`：仅当没有 `PI_HUB_URL`、`<configDir>/listen.json` 的 `port` 非有限/`<= 0` 且未传 `opts.port`；先查 `listen.json` 或设 `PI_HUB_URL`。
- `tokenSource: "none"`：`PI_HUB_TOKEN` 未设且 `<configDir>/token` 读不到/为空，调用方会得到 401（不猜「没装 hub」）。
- `hubFetchJson` 不设默认超时、不重试：调用方不传 `timeoutMs` 就没有超时；`fetch` 抛错原样抛出；`parsed:false` 表示响应体不是 JSON（`rawText` 仍在）。
- 失败语义（`hubCapability` / `hubSubmit` / `hubProbe` / `hubSpawn` / `hubRequest` 的超时/重试/reason 词表）不在本库，排障时看各消费方。
