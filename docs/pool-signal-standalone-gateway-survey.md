# pi-pool-signal → 独立轻量本地调度网关：现状盘点与同类调研

日期：2026-12-27
范围：pi-pool-signal（`pi-plugins-src/pi-pool-signal`）重构前的现状盘点、同类项目调研、方向与命名候选。
状态：**已落地并完成生产蓝绿切换（2026-12-27）**；实现见 `agent-tools/published-npm-packages/pool-gate`。

## 1 重构目标（用户口径）

- 不再是 pi 插件，改为**独立 npm 包**。
- 定位：**本地调度网关**，比 LiteLLM 轻巧，尽可能轻量，内核**往纯函数方向靠**（决策与 IO 分离）。
- 需要为**自定义逻辑留接口**（策略、适配器、钩子）。
- 可能需要**重命名**（去掉 `pi-` 前缀）。

## 2 现状盘点（2026-12-27）

### 2.1 npm 包 `pi-pool-signal`

- 版本：npm `latest` = `0.2.0`（2026-12-26 22:44 CST 发布）；历史 `0.0.0-stage` / `0.1.0` / `0.2.0`。
- 仓库：`xiaquwan1001/pi-plugins-src`，`directory: pi-pool-signal`；本地 `pi-plugins-src/pi-pool-signal`。
- HEAD `cb70f349 feat(pi-pool-signal): 泛化命名去专有名称，发布 0.2.0`，工作区干净，已推 `origin/main`、`ustc/main`。
- git tag 只有 `pi-pool-signal@0.1.0`，**缺 `pi-pool-signal@0.2.0` 标签**（待补）。
- 结构：`extensions/pi-pool-signal.ts`（薄 pi 宿主适配，注册 deferred 只读工具 `pool_signal`，namespace `pool`）、
  `src/signal.ts`（业务：exec CLI 为主、契约文件兜底、fail-open unknown、60s 过期降级）、`test/signal.test.mjs`。
- 依赖：`peerDependencies` `@earendil-works/pi-coding-agent >=1.8.0`；`dependencies` `pi-plugin-kit ^0.6.11`。
- 本机安装：`~/.pi/agent/npm/package.json` 声明 `"pi-pool-signal": "^0.2.0"`，装于 `node_modules/pi-pool-signal@0.2.0`（2026-12-26 22:46）。

### 2.2 与 CLI `ustc-pool` 的关系（易混点）

- `ustc-pool` **不是**上述 npm 包提供的。`/home/xuqianhui/bin/ustc-pool` → 软链到
  `/home/xuqianhui/agent-utility/agent-tools/local-scripts/pool-signal/pool-signal`（属 `agent-tools` 仓库，
  同目录有 `pool-signal-gateway.service`、`tests/`）。
- 职责划分：`pool-signal` CLI = 采集/判定池信号并输出 `pool-signal/1` JSON（真源）；`pi-pool-signal` = pi 侧只读消费端。
- 因此“CLI 端”与“pi 扩展端”是同一体系的两个产物；本次重构对象是 **`pi-pool-signal` npm 包**。

## 3 同类项目调研

搜索日期 2026-12-27。结论：**形态相近的有，精确同定位的没有**——主流替代都是 OpenAI 兼容 API 代理，
而我们的核心是“选 key / 上游可用性 / 多窗口额度（3h·12h·24h 滑动预算 + rpm + reset）/ 信号可信度”的调度与信号层。

### 3.1 本地配额池 + 自动选号（最接近思路）

| 项目 | 语言/许可/形态 | 亮点 | 差距 |
|---|---|---|---|
| [freellmpool](https://github.com/0xzr/freellmpool) | Python，MIT，`pip install freellmpool`（唯一依赖 httpx）；CLI + 库 + 本地 proxy | 多提供方 key/路由池化；429/Retry-After/日配额/每路由熔断冷却；`on_event` 钩子、`register_provider/register_adapter` 插件口 | 面向“免费模型档位”；状态落文件计数；非纯函数内核 |
| [DeepakSilaych/free-api-gateway](https://github.com/DeepakSilaych/free-api-gateway) | Python，FastAPI + Postgres + Redis | 多 key 权重轮询、rpm/rpd 滑动窗口、429 冷却、failover；分层清晰（`key_pool.py` / `ratelimit.py` / `routing/chain.py` / `dispatch.py`） | 依赖 Postgres + Redis，远不够轻 |

### 3.2 轻量本地/单二进制 AI 网关（性能与部署取向）

| 项目 | 语言/许可/形态 | 亮点 | 差距 |
|---|---|---|---|
| [Bifrost](https://github.com/maximhq/bifrost) | Go，Apache-2.0，`npx -y @maximhq/bifrost` 或 Docker | 内存热路径、无 DB 依赖、key 轮换/failover/虚拟 key/预算/MCP；自报 5k RPS 下 <200µs | 功能面与代码量远大；目标是 LiteLLM drop-in |
| [agentgateway](https://agentgateway.dev/) | Rust，Apache-2.0，单二进制，可脱离 K8s | 无 DB；p99 增量 0.02ms、约 40MB；虚拟模型、key 预算/限流；声明式配置 | 架构取向值得抄（无 DB + 全内存），但非配额池调度 |
| [Portkey Gateway](https://github.com/Portkey-AI/gateway) | TS，MIT，`npx @portkey-ai/gateway` | 配置驱动路由/fallback/guardrail；可上 Workers | 开源仓更新偏慢、2.0 预发布 |
| [GoModel](https://api7.ai/litellm-alternative) | Go，MIT，单二进制 | 双协议（OpenAI/Anthropic）最小代理 | 无配额池语义 |
| MLflow AI Gateway / LLM Gateway(theopenco) / Kong / Higress / Envoy(Plano) | 多为平台或依赖 PG/Redis | 治理/可观测 | 与“轻量本地”相反 |

### 3.3 库形态（纯函数/进程内，不启服务）

| 项目 | 语言/许可 | 亮点 | 差距 |
|---|---|---|---|
| [any-llm](https://github.com/mozilla-ai/any-llm) | Python，Apache-2.0 | 官方 SDK 适配面广；同门 [Otari](https://github.com/mozilla-ai/otari) 补网关特性 | 库不是代理，无池调度 |
| [RouteHub](https://swarms.ai/blog/best-litellm-alternative) | Python，Apache-2.0 | 可 drop-in 替换 LiteLLM SDK；3 依赖、导入 3.2ms、调用开销 µs 级 | 库，无路由池与网关外壳 |

### 3.4 可借鉴的模式（摘录）

- freellmpool：`register_provider(...)` / `register_adapter(name, fn)` / `on_event` 钩子；`route_health.json` 只存聚合状态不存 prompt/凭据。
- free-api-gateway：`NormalizedRequest` 单一内部形状 + 中间件链（auth → rate_limit → routing → dispatch → usage）+ `try_acquire` 非阻塞失败快速下跳。
- Bifrost/agentgateway：热路径全内存、无数据库、单配置文件、异步落盘。

## 4 关键差异（为什么不能直接套用）

- 主流网关解决“**转发与治理**”；我们要解决“**调度决策与信号契约**”（该用哪个 key/组、还能撑多久、何时可重试、读数可信度），
  输出应是可机判的 `decision`/`signal`（现有 `pool-signal/1` 契约），而不是必须充当 OpenAI API 代理。
- 现有 `pi-pool-signal` 已具备好骨架：只读、fail-open unknown、契约文件兜底、60s 过期降级——重构应保留这些语义，
  把 `src/signal.ts` 中的决策部分抽成纯函数，把 exec/读文件/读时钟等 IO 抽成注入层。

## 5 拟定方向（待确认后细化）

- **内核纯函数**：`decide(req, state, cfg) -> decision`、`classify(upstreamReading, now) -> verdict`；
  时钟、IO、探测结果全部参数注入。
- **扩展接口**：upstream/provider 适配器、选择策略（算法/预算窗口）、事件钩子（观测/审计）、state 持久化后端。
- **薄外壳**：CLI（保持 `signal --json` 兼容输出）+ 可选 HTTP 服务；不引 DB，默认单 JSON 状态文件。
- **契约兼容**：继续输出 `pool-signal/1`，pi 侧旧扩展可暂时作为外部消费者存在（或降级为可选薄适配，不进核心包）。

## 6 命名候选（2026-12-27 查 npm 均未被占用）

`pool-signal`、`pool-gate`、`selectpool`、`pool-selector`、`quota-pool`、`llm-pool-gateway`、`model-pool-signal`、`pool-scheduler`

倾向：`quota-pool` 或 `pool-gate` / `selectpool`；非 pi 插件，名字不带 `pi-`。

## 7 决策与落地（2026-12-27）

- **定名**：`pool-gate`（npm 包与 CLI 主名）；同时保留 `pool-signal` bin 别名、旧配置/状态路径与 `POOL_SIGNAL_*` 环境变量、契约 schema `pool-signal/1`，兼容 `pi-pool-signal` 消费端。
- **选型**：独立 TypeScript npm 包（Node >= 22.19，源码擦类型运行，无构建步骤，零运行时依赖），允许 daemon 外壳。
- **实现**（`agent-tools/published-npm-packages/pool-gate`，本地 git 仓）：
  - `src/core.ts` 纯函数内核（解析额度桶 / 12h→24h 推导 / 失败分类 / 选 key / 信号聚合，时间与 IO 注入）；
  - `src/pool.ts`（状态/刷新）、`src/server.ts`（OpenAI 兼容反代，SSE 透传 + 失败轮换）、`src/cli.ts`（serve/budget/keys/signal）；
  - 单测 11 项与 false-upstream e2e 通过；`typecheck`、`check`、`pack --dry-run` 通过。
- **上线（蓝绿）**：候选先在 `127.0.0.1:4100` + 隔离 state/cache 验证（health/status/models/真实流式与非流式请求、`budget --json` 与旧版 0 差异），再切换 `pool-signal-gateway.service` 到 `pool-gate serve`（监听 4000，unit 名保留），失败自动回滚；旧 Python 单文件与 unit 模板留在 `agent-tools/local-scripts/pool-signal/` 作回滚。
- **收尾**：已补打 `pi-pool-signal@0.2.0` 标签（指向 `cb70f349`）。
- **未做**：创建 GitHub/npm 远端并发布（当前仅本地 git 仓与全局安装）。
