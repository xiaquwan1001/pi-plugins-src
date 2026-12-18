# pi-hub-client

**pi-hub 客户端端点解析的唯一实现面（L1 库）**：把「hub 在哪、用哪个 token、鉴权头长什么样、
是不是本机端点、是否 hub 代管会话」收口成一个纯函数库。

本包只有库面：无 `extensions/`、无 `pi.extensions`、不注册 tool / command / 事件、不进 `settings.packages`。
仅依赖零 runtime 依赖的 `pi-plugin-kit`、无 `@earendil-works/*` 导入，纯 `.mjs` + 手写 `.d.mts`。
消费方：`pi-agent-handoff` / `pi-peer-agent` / `pi-taskboard`（端点解析）与 `pi-hub-status`（`hubConfigDir` 配置目录）。

**不搬 HTTP 层**：`hubCapability` / `hubSubmit` / `hubProbe` / `hubSpawn` / `hubRequest` 留在各原包
（handoff 与 peer-agent 的超时/重试/401 词表/掉 `from` 重试是两套失败语义，有意不合并）。
`pi-auto/src/units/lease` 的严格门槛（`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN`，不读 listen.json、不回退 token 文件）
是安全阀，也留在原处；`pi-hub-status` 的 `resolveHubTarget` 是监听面口径，同样不合并。

## 用法

```js
import { resolveHubEndpoint, authHeaders, isLocalEndpoint, hubManaged } from "pi-hub-client";

const endpoint = resolveHubEndpoint(process.env);
if (endpoint && hubManaged(process.env)) {
  // endpoint = { url, token, tokenSource, port }
  await fetch(`${endpoint.url}/v1/handoff`, { headers: authHeaders(endpoint) });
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

## 迁移关系

- `pi-agent-handoff/src/providers/hub.ts`：`resolveHubEndpoint` / `isLocalEndpoint` / `hubManaged` 委托本库，
  保留本文件导出名与 `{url, token, tokenSource}` 形状；HTTP 层留在原文件。
- `pi-peer-agent/src/transports/hub.mjs`：resolver 委托本库；HTTP 层与 `HUB_TIMEOUT_MS` / `HUB_MIN_BRIEF_CHARS` /
  `kindForSource` 留在原包。
- `pi-taskboard/src/boot.mjs`：resolver 改调 `resolveHubEndpoint(env, { port, configDir })`，保留返回的 `port`
  与 `hubConfigDir` / `normalizeHubHost` / `DEFAULT_HUB_PORT` 导出；`hubRequest` 留在原文件。
- 行为以 `pi-mailbox/bin/contract-check.mjs` 的 C33 对拍夹具为准。
