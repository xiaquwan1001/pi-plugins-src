# CHANGELOG

## 0.2.6 — 2026-12-29

- 优先按会话向宿主注册后台工作，等待结束、切换会话或卸载时释放。宿主不支持注册时仍用原 HTTP lease。

## 0.2.5 — 2026-12-29（心跳间隔夹紧）

- `leaseIntervalMs` 夹紧到 `MAX_TIMEOUT_MS`（2^31-1 ms）。用例 10。

## 0.2.4 — 2026-12-28（hub 端点/鉴权/HTTP 复用 pi-hub-client + 内部依赖改宽松范围）

- `src/lease.ts` 的端点归一、Bearer 鉴权头与 HTTP 搬运改用 `pi-hub-client`（`hubManaged` / `resolveHubEndpoint` / `hubFetchJson`）；严格门槛（`PI_HUB=1` + 显式 `PI_HUB_URL`/`PI_HUB_TOKEN`、不回退 `listen.json`/token 文件）仍留本包，只把已校验的两项传进 resolver；新增依赖 `pi-hub-client`。
- 新增严格门槛回归用例（配置目录有 `listen.json`/`token` 也不回退）；内部依赖范围由 `^` 改为宽松下限 `>=`（不锁大版本）；用例 9 → 10。

## 0.2.3 — 2026-12-26（宿主 peer 标 optional）

- `peerDependenciesMeta["@earendil-works/pi-coding-agent"].optional = true`：只作库/扩展入口被 pi 宿主加载，作为依赖安装时不再自动拉入 pi-coding-agent；代码/测试行为不变（用例 9）。

## 0.2.2 — 2026-12-24（改为内部库：不再自带 pi.extensions）

- 移除 `pi.extensions` 与 `exports["."]`，新增 `exports["./extension"]`；由 `pi-auto-unattended` 的薄入口加载，避免单独安装双载。
- 代码/测试/行为不变；用例 9 不变。
## 0.2.1 — 2026-12-20（P-5：跟随 pi-auto-core 0.4.0；版本漂移修复）

- 依赖 `pi-auto-core` 由 `^0.3.0` 抬到 `^0.4.0`（全部消费方统一，消除 0.2.0/0.3.0 混装；无代码/行为变化）。
- 版本 `0.2.0 → 0.2.1`：patch 抬版以携带 `^0.4.0` 依赖（旧版已发布包仍挂旧依赖）；发布由父会话收口（npm 仍 `0.2.0`，待父会话发布）。

## 0.2.0 — 2026-12-20（Q5：waiting 也续 lease）

- `hasWaiting()` 扩为 `keepAlive && timer+bg>0` **或** 有效 `expectWake` 条数 >0（`keepAlive=false` 也续租；过期/撤回即停）；仍守 10s 默认心跳/三门槛（`PI_HUB=1`+URL+TOKEN+http(s)）/≤3s 超时/静默失败。
- 依赖 `pi-auto-core ^0.3.0`；`turn_end`/`agent_settled` 追加 `lease.refresh()` 对齐外部写入的 waiting 文件。
- 用例 8 → 9（keepAlive=false + 有效 waiting 续租、撤回即停阴控）。

## 0.1.0 — 2026-12-19

- 首发：从 `pi-auto` 拆出的等待件心跳独立 L2 插件包（无工具/命令，仅 `session_start` / `session_shutdown` 事件）。
- 迁移：`pi-auto/src/units/lease/index.ts` 的 `DEFAULT_LEASE_MS` / `MIN_LEASE_MS` / `LEASE_TIMEOUT_MS` /
  `leaseIntervalMs` / `resolveLeaseEndpoint` / `leaseUrl` / `createLeaseUnit`（严格门槛安全阀语义逐字保持：
  `PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN` + `http(s)`，不读 `listen.json`、不回退 token 文件）；文件落在 `src/lease.ts`，仍登记为 G5 `hub-endpoint` 唯一 legacy（本阶段保留，不并入 `pi-hub-client`，后续大版本再移除）。
- 新入口 `extensions/pi-auto-lease.ts`：`session_start` refresh；`session_shutdown` 退订 + `dispose`；
  经 `pi-auto-core@0.2.0` 的共享槽 `addWaitingChangeListener(refresh)` 订阅、`getWaitingUnit("timer"|"bg")` 查等待件计数；
  读盘 `readState(process.pid)?.keepAlive` / `sessionId`（无等待件不建句柄、off 撤句柄、on 恢复）；不依赖 `pi-session-inject`。
- 依赖方向：`pi-auto-lease` → `pi-auto-core`；`pi-auto` 不再依赖/内含 lease，两包无回边。
- 迁移用例：`pi-auto/test/lease-heartbeat.test.mjs` → `pi-auto-lease/test/lease-heartbeat.test.mjs`（8 例，含 fake hub 与阴性控制）。
