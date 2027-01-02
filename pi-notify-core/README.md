# pi-notify-core

**统一通知事件契约 / 纯策略决策 / `mailbox-send` 出口参数与结果映射（L1 库）**：把
「通知输入标准化、按 presence 选动作（deliver/queue/spawn/wake/reject/drop）、生成 `mailbox-send` argv、
映射 queued/失败结果」收口成一个纯函数库。

本包只有库面：无 `extensions/`、无 `pi.extensions`、不注册 tool / command / 事件、不进 `settings.packages`。
仅依赖零 runtime 依赖的 `pi-plugin-kit`、无 `@earendil-works/*` 导入，纯 `.mjs` + 手写 `.d.mts`。

## 安装

作为本仓 workspace 的库依赖使用（不进 `settings.packages`，不单独安装）：

```bash
npm install -w <consumer-package>
```

## 用法

```js
import {
  normalizeNotificationEvent,
  planNotification,
  buildMailboxSendArgs,
  dispatchMailboxNotification,
} from "pi-notify-core";

const normalized = normalizeNotificationEvent({
  id: "taskboard:t1:1:done:v1",
  source: "taskboard",
  kind: "done",
  text: "任务完成",
  target: { sessionId: "sid-1" },
  policy: { queueIfOffline: true, pin: true },
});
if (normalized.ok) {
  const plan = planNotification(normalized.event, { presence, self, deliveredIds });
  if (plan.action === "deliver" || plan.action === "queue") {
    const args = buildMailboxSendArgs(normalized.event, plan);
    // 或一步走统一出口（含 CLI 调用与回执映射）：
    // const result = dispatchMailboxNotification(input, { ctx: { presence, self } });
  }
}
```

## 导出面（`NOTIFY_CORE_API_VERSION = 1`）

- 常量：`NOTIFY_CORE_API_VERSION = 1`、`NOTIFY_ACTIONS`（deliver/queue/spawn/wake/reject/drop）、
  `NOTIFY_STATUSES`（sent/queued/spawned/woken/failed/rejected/dropped）、`NOTIFY_REASONS`（统一原因词表）。
- `normalizeNotificationEvent(input)`：输出精确 event 形状（不夹带 undefined 键）；非法输入不抛，
  返回 `{ok:false, reason:"invalid", error}`。校验互斥/用法门：`spawnIfMissing` 只配 `target.cwd`、
  `queueIfOffline` 只配 `target.sessionId`、`wake` 不与二者同给；`policy` 拒绝未知键；`spawn` 仅在
  `spawnIfMissing`/`wake` 开启时有效；`wake` 不接受非空 `attachments`。
- `notificationTag(source, kind?)` / `tagNotificationText(text, source, kind?)`：薄包装 pi-plugin-kit 的
  `notifyTag` / `tagMessage`（幂等打标）。
- `planNotification(event, ctx?)`：纯函数决策（不碰盘）。ctx 支持 `presence` / `self` / `deliveredIds` / `now`；
  规则：过期 → drop expired；幂等键命中 → drop duplicate；wake 优先（目标在线也返回 wake，无 cwd/歧义分别
  `wake-needs-cwd`/`wake-ambiguous`）；session/pid/label/cwd 按 presence 解析，歧义先于自投判定；
  label 匹配两侧大小写归一；boot 过滤只作用于无身份选择器的 `target.cwd` 范围（`includeBoot: true` 放开），
  sessionId/label/pid 身份选择器（含 wake+身份）不过滤 boot；label 离线绝不排队（`label-offline`）；
  cwd 离线且 `spawnIfMissing` → spawn，否则 reject offline。
- `buildMailboxSendArgs(event, planOrContext?)`：生成 `mailbox-send` argv（`--` 分隔后正文永远在末尾，正文以
  `-` 开头也不会被当选项）；身份参数在最前，`--from` 解析为空时省略，`pin === false` 输出 `--no-pin`；
  label 目标绝不会带 `--queue-if-offline`，所有出口统一带 `--steer`（绝不发 `--follow-up`）。
- `buildReuseDeliveryEvent(input)` / `planReuseDelivery(event)` / `buildReuseDeliveryArgs(event, plan?)`：
  复用投递（`pi-peer-agent` 复用已有会话投 kickoff）的事件/计划/argv 构造。固定 `source:"pi-peer-agent"`、
  `kind:"reuse"`、`from` 默认 `"pi-peer-agent"`，目标优先 `sessionId` 否则 `pid`；`id` 由调用方传入
  （`--id` 幂等键）；policy 固定 `queueIfOffline:false`（绝不输出 `--queue-if-offline`）与 `pin:true`；
  plan 固定 `deliver`（不查 presence、不 queue/spawn/wake）。
- `parseMailboxQueuedReceipt(stdout)`：解析 `queued id=… session=… file=…` 回执。
- `runMailboxSend(args, deps?)`：调 `mailbox-send`（bin 优先级 `PI_NOTIFY_MAILBOX_BIN` >
  `PI_TASKBOARD_MAILBOX_BIN` > `PI_SESSION_SPAWN_MAILBOX_BIN` > `mailbox-send`；超时取 `deps.timeoutMs` >
  `PI_NOTIFY_MAILBOX_TIMEOUT_MS` > 默认 15s，支持 `runFn` 注入）；失败原因 `mailbox_missing` /
  `mailbox_failed` / `timeout`。
- `dispatchMailboxNotification(input, deps?)`：统一出口。有 `deps.plan` 或 `deps.ctx` 才做本地决策；
  两者都没有时走 legacy「只经 CLI」口径（由 CLI 判在线/离线）。plan 为 spawn/wake 且带 `target.cwd` 时，
  实际投递事件改用 `{cwd}` 构造 argv（`-C <cwd>`），不再用旧身份让 CLI 重解名册。
  **仅 session 目标（`target.sessionId`）解析 queued 回执；label/pid/cwd 不解析**
  （`deps.allowQueueReceipt === true` 才显式放开）。
- `dispatchCompletionNotification({source, id, target, goal, status, sessionId, taskId}, deps?)`：
  独立 peer 和任务板的共用完成回调。调用方负责判定状态、收件目标 `target` 和稳定投递 `id`，`sessionId` 是被汇报的 worker。
  标题折成单行，取前 20 个 Unicode 码点，超长加 `…`；没有可用 worker 时回退 `taskboard show <taskId>`。
  统一走 `dispatchMailboxNotification`，显式 `--steer`、`--pin` 和 `--include-self`，避免点名回调被调用方的进程树自投过滤。只有 session 目标离线可排队；
  调用 CLI 时缺省设置 `PI_MAILBOX_RESUME_IF_OFFLINE=1`，可显式设 `0`。
  恢复由新版 `mailbox-send` 负责，不额外投 prompt。
- `buildNotificationAudit(event, result)`：统一审计对象。

## 排障 / 已知限制

- `normalizeNotificationEvent` 返回 `invalid`：按 `error` 修输入；`spawnIfMissing` 只支持 `target.cwd`，
  `queueIfOffline` 只支持 `target.sessionId`，`wake` 与两者互斥。
- `planNotification` 拒绝 `self`：目标命中当前会话（`ctx.self.pid` 或 `ctx.self.sessionId`）；确需自投
  设置 `policy.includeSelf: true`。
- label 目标离线或被要求排队：label 永远不进 pending；返回 `label-offline`（或 `label-queue-unsupported`）。
- `dispatchMailboxNotification` 返回 `mailbox_missing`：本机没有 `mailbox-send` 或 bin env 指错；
  可用 `PI_NOTIFY_MAILBOX_BIN` / `PI_TASKBOARD_MAILBOX_BIN` / `PI_SESSION_SPAWN_MAILBOX_BIN` 覆盖。
  调用超时可用 `PI_NOTIFY_MAILBOX_TIMEOUT_MS`（毫秒，正数；`deps.timeoutMs` 优先）覆盖默认 15s。
- 无 `ctx` 直投时不读 presence：由 `mailbox-send` 自己判在线/离线/歧义（保持旧调用方行为）。

## 边界与豁免（通知出口单一面 C39）

契约 `C39` 锁定通知出口只能经本库调用 `mailbox-send`：出口文件里不得手拼 `--*` 选项字面量、
不得用 `spawnSync`/`execFileSync`/`execFile` 自己调 CLI（允许保留默认 bin 名 `"mailbox-send"` 回退字面量）。
**不再有复用投递豁免**：`pi-peer-agent/src/state.mjs#deliverViaMailboxSend` 已改为消费
`buildReuseDeliveryEvent` → `planReuseDelivery` → `dispatchMailboxNotification`（保留 `--id` 幂等、
无 `--queue-if-offline`、失败词表 `mailbox_missing`/`mailbox_failed`/`timeout`）。C39 扫描三个出口文件
（peer completion / peer state 复用投递 / taskboard mailbox），两个完成出口必须调用 `dispatchCompletionNotification`。
