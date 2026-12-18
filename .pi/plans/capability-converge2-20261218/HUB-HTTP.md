# HUB-HTTP —— hub HTTP 层合并的规划记录（本批只记不做）

**状态**：deferred（按用户 2026-12-18 口径：hub 服务端协议与内部实现都还在变动，此时不宜动）
**触发条件（满足其一再开新计划）**：
1. hub 服务端 `/v1/*` 协议冻结（至少一个大版本无破坏性变更），或
2. 用户显式点名合并 hub 客户端 HTTP 层。

## 现状盘点（实测，2026-12-18）

端点解析/鉴权头/常量已统一到 `pi-hub-client`（G5 `hub-endpoint`，legacy 仅剩 `pi-auto/src/units/lease/index.ts` 的严格门槛安全阀）。
**HTTP 请求层仍是 3 份独立实现**（有意保留各自失败语义，不是漏改）：

| 消费方 | 实现位置 | 独有语义（合并时必须保留） |
|---|---|---|
| `pi-agent-handoff` | `src/providers/hub.ts#hubSubmit` | `POST /v1/handoff`；`AbortSignal.timeout(60s)`；`from_not_found`/`old_busy` 时掉 `from` 重试（保留血缘失败路径）；`readBody` 非 JSON → `hub_unreachable`；401 词表；返回 `{ok, ...}` 形状 |
| `pi-peer-agent` | `src/transports/hub.mjs#hubSpawn`/`hubProbe` | 独立 `HUB_TIMEOUT_MS`；自身超时/重试/401 词表与 `kindForSource`；返回 spawn 结果形状（`persisted:false`、reason 词表） |
| `pi-taskboard` | `src/boot.mjs#hubRequest` | 多接口薄请求（`/v1/health`、`/v1/sessions`、`/v1/workspaces`、`/v1/usage`、`POST /v1/sessions`）；5s 默认超时；调用方显式 `try/catch`；未解析 endpoint 守卫 |

明确**不合并**（与 HTTP 合并无关）：
- `pi-hub-status/src/status.ts#resolveHubTarget`：监听面口径（`PI_HUB_HOST`/`PI_HUB_PORT`），不是客户端端点解析。
- `pi-auto/src/units/lease/index.ts#resolveLeaseEndpoint`：严格门槛安全阀，保留在 `hub-endpoint.legacy`。

## 规划方向（稳定后再细化，不在本批实现）

- 在 `pi-hub-client` 增加**可选 HTTP 传输面**（`requestJson` 一类），但**只抽「同形搬运」部分**：拼 URL、鉴权头、fetch、超时、文本→JSON 解析、通用错误分类；**不抽业务语义**。
- 失败语义参数化（由调用方注入，不写进库默认值）：
  - `timeoutMs` 与信号构造；
  - 重试策略（回调/谓词，如 handoff 的 `from_not_found` 掉 `from` 重试；peer 的 401 词表）；
  - 错误词表映射（`hub_unreachable` / `hub_too_old` / 401 文案由各消费方映射）；
  - 响应解析器（非 JSON 的处理由调用方决定）。
- 验收必须包含：
  1. `pi-mailbox/bin/contract-check.mjs` 扩 C33 或新增对拍夹具，覆盖 timeout/非 JSON/401/重试分支；
  2. 三包既有测试（handoff 139+6skip、peer 61、taskboard 103）用例数不减且全绿；
  3. 阴性控制：人为改错重试谓词/超时，消费方测试必红；
  4. G5 新增 `hub-http` capability 并清零 legacy（lease 严格门槛仍按 hub-endpoint 单独登记）。

## 本批（capability-converge2-20261218）边界

- **不动**上述 3 个 HTTP 实现文件（及其对应 `pi-hub-client/index.mjs` 的 HTTP 相关新增）。
- 本文件是唯一产物；后续开题时以本文件 §现状 为起点。
