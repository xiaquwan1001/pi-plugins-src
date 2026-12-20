# CHANGELOG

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
