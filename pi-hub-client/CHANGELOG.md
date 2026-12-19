# CHANGELOG

## 0.1.7 — 2026-12-19（`hubConfigDir` 家目录口径走 kit `homeDir`）

- `index.mjs#hubConfigDir` 改走 `pi-plugin-kit#homeDir(env)`（去本地 `os.homedir()` 逻辑）；`kit` 下限 ^0.6.11；无行为变化；用例 21 未变。


## 0.1.6 — 2026-12-19（README 补 install/排障主题）

- README 补 install/troubleshoot 主题；plugin-review 重复候选白名单把本包 `resolveHubEndpoint`（G5 唯一 owner）登记为合法实现；无代码/行为变化；用例 21 未变。

## 0.1.5 — 2026-12-19（注释与 README 引用清理）

- 清理 `index.mjs` 注释与 README 旧引用；无代码/行为变化；用例 21 未变。

## 0.1.4 — 2026-12-18（capability-converge3 lane H）

- 新增可选 HTTP 传输面（零业务语义）：`hubFetchJson`（URL 拼接 + `authHeaders`/`content-type` + fetch 注入 +
  仅显式 `timeoutMs` 的 `AbortSignal.timeout` + 一次 `res.text()` 后解析（读流异常按空串处理），返回 `{ok,status,parsed,body,rawText}`）、
  `hubErrorOf`（嵌套/扁平错误信封解包，缺字段安全兜底）、`HUB_PATHS`（handoff/health/sessions/workspaces/usage）。
- 三消费方（`pi-agent-handoff/src/providers/hub.ts`、`pi-peer-agent/src/transports/hub.mjs`、
  `pi-taskboard/src/boot.mjs`）的 HTTP 机械搬运改走本库；各自失败语义/超时/重试/词表/`{ok,status,data}` 保持（2 处边界加固：handoff 成功态 `null` JSON 体 → `hub-bad-response`、错误体空 `code` → `http-<status>`）。
- `pi-mailbox/bin/contract-check.mjs` 新增 C34 对拍（timeout/非 JSON/401/重试分支）；用例 17→21。
- 内部依赖改为 caret 范围（`^0.6.7`；仅内部 API 不兼容变更时抬下限，不再精确 pin）；用例 17→21。

## 0.1.3 — 2026-12-18（描述/README 刷新）

- 描述/README 刷新（消费者补 hub-status）+ kit pin 0.6.7；用例 17 未变。

## 0.1.2 — 2026-12-18（capability-converge3 收口）

- repin kit 0.6.6；hubConfigDir 被 pi-hub-status 消费；用例 17 未变。

## 0.1.1 — 2026-12-18（capability-converge2：去本地副本）

- 删除本地 `readJson`，改从 `pi-plugin-kit` 0.6.5 import；README/描述口径改为「仅依赖零依赖 pi-plugin-kit」。
- 用例 17（未变）。

## 0.1.0 — 2026-12-18

- 首发：把 `pi-hub` 客户端端点解析收口成零依赖纯库 `pi-hub-client`（无扩展、无 `pi.extensions`、不进
  `settings.packages`）；只搬 resolver 家族，**不搬 HTTP 层**（handoff/peer 的失败语义不同，留在原包）。
- 导出面（`HUB_CLIENT_API_VERSION = 1`）：
  - 常量 `HUB_CLIENT_API_VERSION`、`DEFAULT_HUB_PORT`（6768）；
  - `hubConfigDir(env)`：`PI_HUB_CONFIG_DIR` > `env.HOME || os.homedir()` 下 `.config/pi-hub`；
  - `normalizeHubHost(host)`：`0.0.0.0` / `::` / 空 ⇒ `127.0.0.1`，IPv6 加括号；
  - `resolveHubEndpoint(env, opts?)`：`PI_HUB_URL` > `listen.json` > 回环默认；token `PI_HUB_TOKEN`（trim 后非空）
    > token 文件 > `none`；支持 `opts.port`（taskboard 端口覆盖）与 `opts.configDir`，返回
    `{ url, token, tokenSource, port }`；非法 listen 端口（无覆盖时）⇒ `undefined`；
  - `authHeaders(endpoint)`：`{ authorization: "Bearer <token>" }` 或 `{}`；
  - `isLocalEndpoint(url)`：handoff pointer kickoff 的本机判据；
  - `hubManaged(env)`：`PI_HUB=1`。
- 迁移：`pi-agent-handoff/src/providers/hub.ts`、`pi-peer-agent/src/transports/hub.mjs`（resolver 改薄包装，
  保留 `{url, token, tokenSource}` 形状）、`pi-taskboard/src/boot.mjs`（resolver 走 opts `{port, configDir}`，
  保留 `port` 字段与 `hubConfigDir`/`normalizeHubHost`/`DEFAULT_HUB_PORT` 导出）三处接入并加依赖。
- 保留（有意不迁）：`pi-auto/src/units/lease/index.ts` 的 `resolveLeaseEndpoint` 严格门槛（安全阀）、
  handoff/peer 的 HTTP 层、`pi-hub-status` 的监听面 `resolveHubTarget`。
- 用例 17 例（覆盖 C33 12 组夹具行为 + port 覆盖 + configDir/HOME + tokenSource + 非法 listen.json +
  authHeaders/isLocalEndpoint/hubManaged）。
