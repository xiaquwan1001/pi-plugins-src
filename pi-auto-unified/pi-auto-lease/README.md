# pi-auto-lease

**hub 代管会话的等待件心跳实现库**（拆自 `pi-auto` 的 `units/lease`；实现以 `pi-auto-lease/extension` 导出，由 `pi-auto-unattended` 薄入口加载，本包不在 `pi list` 单列）：本会话开关开着
（`keepAlive`）且**有会叫醒本会话的等待件**（own `auto_bg` 命令未结单 / 本会话待响 `auto_timer`）时，
优先向宿主注册会话级后台工作，避免被当作空闲会话回收。有效 `expectWake` 也会保持会话存活，不要求开启 `keepAlive`。

不注册工具/命令、不依赖 `pi-session-inject`；共享运行时（状态根/会话状态/共享槽）来自 `pi-auto-core`。
`pi-auto` 主入口不再内置 lease；只要配置了 `pi-auto-unattended`（已含本包的 lease 薄入口）并装 `pi-auto-timer` / `pi-auto-bg`，等待件心跳即生效。

## 安装

用户只需安装 `pi-auto-unattended`（已含 lease 薄入口）：

```bash
pi install npm:pi-auto-unattended
```

本包 `pi-auto-lease` 作为其依赖自动安装，不需要单独配置。要真正有等待件可续，另装 `pi-auto-timer` / `pi-auto-bg` 等；
本包经 `pi-auto-core` 的进程内共享槽查它们的 waiting port 计数。

## 宿主能力与回退

宿主提供兼容的 `@agegr/pi-web/session-liveness/v1` 注册表时，等待期间注册当前会话，切换会话、等待结束或卸载时释放。不同时发送 HTTP 心跳。没有兼容注册表或注册失败时才回退到以下 HTTP 路径。

## HTTP 心跳环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PI_HUB` | 未设置 | 必须为 `1`（hub spawn 时注入）才启用；非 hub 会话零行为变化 |
| `PI_HUB_URL` | 未设置 | hub 地址，只接受 `http(s)`；空/其它 scheme 当没配 |
| `PI_HUB_TOKEN` | 未设置 | 窄会话令牌（`Authorization: Bearer <token>`）；空 = 不建句柄 |
| `PI_AUTO_LEASE_MS` | `10000` | 心跳间隔；空/非法/≤0 回落默认，过小值（<1000ms）按安全下限 1000ms 算 |

## HTTP 回退边界

- **只给 hub 代管会话**：`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN` 三者齐全且 URL 是 `http(s)` 才建句柄；
  严格门槛安全阀（`resolveLeaseEndpoint`）留在本包 `src/lease.ts`，本阶段保留（不并入 `pi-hub-client`，后续大版本再移除）。
- **什么时候续**：本会话 `keepAlive === true`（读盘 `session-<pid>.json`）且 timer/bg 等待件计数 > 0，或有有效 `expectWake`；
  路径是 `POST ${PI_HUB_URL}/v1/sessions/${sessionId}/lease`（`Authorization: Bearer <PI_HUB_TOKEN>`），
  只刷新 hub 的 `lastActivity`，不 spawn、不产生消息。
- **什么时候停**：等待件结单 / `auto_switch off` / 扩展卸载（`session_shutdown` 退订 + `dispose`）。没有符合条件的等待件时不建句柄。
- **安静**：句柄 `unref()`；单次请求超时 3s；hub 不在 / 401 / 500 / 拒连一律**静默**（不抛、不落审计、不阻断唤醒）。
- **不替代**：会话被 kill / 进程退出时等待件照样丢（心跳拦不住 kill）；那种场景仍用 `auto_bg list` 收货。

## 排障

- **收不到 lease 请求**：先确认是否已注册到宿主（此时无 HTTP 请求属正常）；回退时确认三个 env 齐全且 `PI_HUB=1`；确认 `PI_HUB_URL` 是 http(s) 且无多余尾斜杠问题；
  确认本会话 `auto_switch on` 且 `auto_timer` / `auto_bg` 有活跃等待件；`PI_AUTO_LEASE_MS` 设小（下限 1000ms）观察。
- **等待件结束还在发**：看 `pi-auto` 的 `off`/清场路径是否走过共享槽通知；重启会话或 `auto_switch off/on` 对齐。
- **非 hub 会话**：零请求、零句柄，属预期。
