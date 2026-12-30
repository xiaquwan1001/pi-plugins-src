# CHANGELOG

## 0.2.0 — 2026-12-30

- 任务板与 peer 一样显式允许点名完成回投，不因调用进程是收件人的子进程而误报离线。

- 新增 `dispatchCompletionNotification`，为独立 peer 和任务板统一单行文案、显式 steer、精确 session 离线排队及恢复策略。

## 0.1.2 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.1.1 — 2026-12-27（复用投递事件/plan/argv 构造 + pi-peer-agent 消费）

- 新增导出：`buildReuseDeliveryEvent(input)`（固定 source/kind/from、sessionId 优先 pid、policy 无 queue/pin 开、id 幂等透传）、`planReuseDelivery(event)`（固定 deliver，不查 presence）、`buildReuseDeliveryArgs(event, plan?)`（复用 create 参数构造但固定 deliver；无 `--queue-if-offline`）。
- `pi-peer-agent/src/state.mjs#deliverViaMailboxSend` 改为消费上述事件/plan 并经 `dispatchMailboxNotification` 投递；移除直接 `execFileSync("mailbox-send")` 与 C39 复用投递豁免；保留 `--id` 幂等、无 `--queue-if-offline`、失败词表 `mailbox_missing`/`mailbox_failed`/`timeout`。
- 用例 34→36（新增复用投递事件/argv/失败词表映射用例）；README 导出面与 C39 边界同步。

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
