# CHANGELOG

## 0.1.0 — 2026-12-27

- 首发：统一通知核心库 `pi-notify-core`（L1 库；无扩展、无 `pi.extensions`、不进 `settings.packages`）。
- 导出面（`NOTIFY_CORE_API_VERSION = 1`）：
  - 常量 `NOTIFY_ACTIONS` / `NOTIFY_STATUSES` / `NOTIFY_REASONS`；
  - `normalizeNotificationEvent(input)`：事件标准化与互斥校验（`spawnIfMissing` 只配 cwd、`queueIfOffline` 只配 sessionId、wake 与两者互斥）；
  - `notificationTag` / `tagNotificationText`：薄包装 pi-plugin-kit 打标原语；
  - `planNotification(event, ctx?)`：纯策略决策（deliver/queue/spawn/wake/reject/drop；歧义先于自投、label 不排队、boot 过滤、幂等/过期 drop）；
  - `buildMailboxSendArgs(event, planOrContext?)` / `parseMailboxQueuedReceipt(stdout)` / `runMailboxSend(args, deps?)`；
  - `dispatchMailboxNotification(input, deps?)`：统一出口（有 ctx/plan 才本地决策，无 ctx 直投 CLI 的 legacy 口径）；
  - `buildNotificationAudit(event, result)`：统一审计对象。
- 仅依赖 `pi-plugin-kit`（caret 范围），纯 `.mjs` + 手写 `.d.mts`；用例 33。
