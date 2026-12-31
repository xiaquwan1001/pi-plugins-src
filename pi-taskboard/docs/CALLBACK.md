# pi-taskboard 回调契约（webhook 旁路，v1）

任务状态变更的外部回调出口：`create / claim / progress / done / fail / block / release / reopen / cancel / 租约回收`
等写盘事件在**产生它的写事务内**落入不可变待投递 outbox（正文 + 任务快照），事务提交后只做短时限唤醒，
由脱离的短生命周期投递 worker 在写调用返回路径之外完成网络请求、重试与退避。失败只落审计 event，
**不阻断 taskboard 主流程、不改变 SQLite 状态机语义、不改变 CLI/工具返回值与退出码**。
本包不实现具体第三方集成（Slack/飞书/CI 等由接收端自行适配），也不启动常驻共享服务/daemon。

实现位置：`src/core/callback.mjs`（解析/签名/outbox/投递/审计），接线在 `src/core/tx.mjs`（`runWrite` 写收口）
与 `src/core/tasks-write.mjs`（`createTask` 走同一 `runWrite`）。配置入口只有 env；
schema v10 增量新增 `callback_outbox` 表（旧库写入时自动迁移，只新增表，不改旧表/旧列）。

## 配置入口（env）

### 1) `PI_TASKBOARD_CALLBACKS`（多目标，JSON）

`PI_TASKBOARD_CALLBACKS` 是 JSON 数组（或单个对象；裸 `http(s)://` 字符串等价于单目标 `{url}`）：

```bash
export PI_TASKBOARD_CALLBACKS='[
  {
    "id": "ci-hook",
    "url": "https://hooks.example.com/taskboard-events",
    "events": ["task.created", "task.claimed", "task.done"],
    "board": "lob-1234abcd",
    "secret": "shared-hmac-secret",
    "token": "optional-bearer-token",
    "timeoutMs": 3000,
    "maxAttempts": 2,
    "retryBackoffMs": 100
  }
]'
```

目标字段：

| 字段 | 缺省 | 含义 |
|---|---|---|
| `url`（必填） | — | 只接受 `http://` 或 `https://` |
| `events` | `["*"]` | 订阅的契约事件名数组（或逗号分隔字符串）；`"*"` = 全部 |
| `board` | 不限 | 只投递该 board 的事件 |
| `id` | `url` | 审计里的目标标识（日志/event detail 用；避免把带 query 的 URL 写进审计时可显式给） |
| `secret` | 无 | 提供则加 `X-Taskboard-Signature: sha256=<hmac>`；只从进程 env 读取，不落库 |
| `token` | 无 | 提供则加 `X-Taskboard-Token: <token>`；只从进程 env 读取，不落库 |
| `timeoutMs` | `5000` | **单次** HTTP 请求超时（上限 60000） |
| `maxAttempts` | `2` | 总尝试次数（1 = 不重试；上限 10） |
| `retryBackoffMs` | `100` | 固定重试间隔（worker 等待，上限 10000；不占写调用返回路径） |

### 2) `PI_TASKBOARD_CALLBACK_URL`（单目标快捷方式）

未设置 `PI_TASKBOARD_CALLBACKS` 时读 `PI_TASKBOARD_CALLBACK_URL`，等价于一个 `events:["*"]` 目标：

| 变量 | 缺省 | 说明 |
|---|---|---|
| `PI_TASKBOARD_CALLBACK_URL` | 无 | 单目标 webhook URL；空/未设 = 关闭回调 |
| `PI_TASKBOARD_CALLBACK_SECRET` | 无 | HMAC 共享密钥 |
| `PI_TASKBOARD_CALLBACK_TOKEN` | 无 | 共享 token |
| `PI_TASKBOARD_CALLBACK_TIMEOUT_MS` | `5000` | 单次超时 |
| `PI_TASKBOARD_CALLBACK_MAX_ATTEMPTS` | `2` | 总尝试次数 |
| `PI_TASKBOARD_CALLBACK_RETRY_BACKOFF_MS` | `100` | 重试间隔 |

（表中变量名与上方表格第一列一致。）

> 配置是**进程环境变量**：对 CLI 调用方/扩展宿主进程各自生效；未配置时写路径零额外查询、零 outbox 写入、零审计、零行为变化。
> 配置非法（坏 JSON / 非 http(s) URL）不抛异常、不阻断写入：在产生事件的同一写事务内记一条
> `callback.failed`（`reason:"invalid-config"`，`attempts:0`），不产生 outbox 投递。
> 投递 worker 继承写进程的 env（签名密钥/token 不写入数据库）；若恢复投递时目标已从 env 配置移除，
> 该条记录按 `callback.failed`（`reason:"config-missing"`）终结，不再重试。
> 测试/离线可设 `PI_TASKBOARD_CALLBACK_WAKE=0` 关闭自动唤醒，由调用方显式调用 `drainCallbackOutbox(db, {env, spawnFn})`。

## 事件名

内部写盘 event 名 → 对外契约事件名（不在表里的 `update` / `rotate` / `dep.*` / `notify.*` / `callback.*` 不投递）：

| 写盘 event | 回调事件 |
|---|---|
| `create` | `task.created`（草稿保留事务内快照，但建草稿及重放不唤醒投递进程；等待下一次普通写入或显式投递） |
| `claim` / `dispatch.spawned` | `task.claimed` |
| `progress` / `checkpoints` / `note` | `task.progressed` |
| `done` | `task.done` |
| `failed`（`fail` 或 `done --gate fail`） | `task.failed` |
| `blocked`（`block` 或租约回收超 `max_attempts`） | `task.blocked` |
| `release` / `lease.reaped` / `reservation.expired` / `dispatch.reservation_expired` | `task.released` |
| `unblock` / `retry` | `task.reopened` |
| `cancelled` | `task.cancelled` |
| `member.reserved` | `task.member.reserved` |
| `member.claim` | `task.member.claimed` |
| `member.progress` / `member.checkpoints` / `member.note` | `task.member.progressed` |
| `member.done` | `task.member.done` |
| `member.failed` | `task.member.failed` |
| `member.blocked` / `member.reaped.blocked` | `task.member.blocked` |
| `member.release` / `member.reaped` / `member.reservation.expired` / `member.cancelled` | `task.member.released` |

（`dispatch.reserved` / `dispatch.spawn_failed` / `dispatch.spawn_unknown` 仅审计不直接投递；spawn 终态失败会另写一条 `failed` → `task.failed` 并可走 `notify_session/notify_label` 通知。`member.add` / `member.rm` / `member.reset` / `member.unblock` / `member.spawn*` 仅审计不投递；单方任务不产生任何 `member.*` 事件。多方任务的 `task.claimed` / `task.done` / `task.failed` / `task.blocked` / `task.cancelled` 只在任务级聚合终态/blocked 发一次，不按槽重复。）

幂等重放（如 `done` 同 token 重放返回 `idempotent_replay:true`）不写新 event ⇒ 不产生 outbox 行 ⇒ **不重复投递**。

## 快照来源与不可变性

- 写事务内（`BEGIN IMMEDIATE` 之后、`COMMIT` 之前）为该事务新增的每个契约 event 落一条/多条 `callback_outbox` 行：
  请求体 `body`（含 `task` 快照）、本地事件身份、投递幂等键、目标地址与超时/尝试上限都随之**原子落库**，与业务状态变更同一事务提交或回滚。
- 快照 `task` 取**同一写事务内**当前任务行（只含核心元数据，不含 `spec`/`acceptance` 全文；需要全文请 `taskboard show <id>`）。
  投递阶段**不再读取可变 `tasks` 行**生成正文/快照/幂等键：A 事务的 `claim` 提交后，即使 B 事务在投递前把任务
  `force-release` 回 `todo`，A 的正文仍是 claim 当时的 `doing` 与版本。
- 投递幂等键 `id` 只由**不可变事件身份与尝试代数**生成：`tb:<taskId>:<rawEvent>:<attempt>:e<eventId>`，
  其中 `eventId` 是 `events.id`、`attempt` 是事件记录的任务/成员 attempt 代数；**不再使用之后才读取的 `tasks.version`**。
  不同写事件（如 claim 与 release）拿到不同 ID；同一事件的每次重试/进程重启重投沿用完全相同的 ID 与正文。

## 载荷（`schema: "taskboard.callback.v1"`）

`POST <url>`，`Content-Type: application/json`，请求体为单行 JSON：

```json
{
  "schema": "taskboard.callback.v1",
  "id": "tb:t-20261220-abc123:done:1:e42",
  "event": "task.done",
  "rawEvent": "done",
  "emittedAt": "2026-12-20T03:04:05.006Z",
  "board": "pi-plugins-bd3390e5",
  "task": {
    "id": "t-20261220-abc123",
    "board": "pi-plugins-bd3390e5",
    "cwd": "/home/me/project",
    "title": "示例任务",
    "state": "done",
    "role": "worker",
    "level": "p2",
    "priority": 0,
    "attempt": 1,
    "version": 5,
    "progress": 100,
    "archived": false,
    "created_by": "sess-1",
    "created_at": "2026-12-20T03:00:00.000Z",
    "updated_at": "2026-12-20T03:04:05.000Z",
    "finished_at": "2026-12-20T03:04:05.000Z",
    "result_summary": "all green",
    "last_error": null,
    "needs": null
  },
  "actor": "sess-1",
  "detail": { "gate": "unverified", "summary": "all green" }
}
```

成员槽事件（`rawEvent` 以 `member.` 开头）额外带顶层 `memberId`（取 `events.member_id`，schema v6 增量列）；
任务级事件（旧单方任务与多方任务聚合终态）不带 `memberId`。

- `id` 与请求头 `X-Taskboard-Delivery` 相同，是**投递幂等键**（同一写盘事件的多次重试/重启重投恒定不变；不同事件不同）；
- `detail` 是原写盘 event 的 detail JSON（不同事件字段不同），`actor` 是原 event 的 actor。

## 请求头、签名与 token

| 头 | 值 |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `taskboard-callback/1` |
| `X-Taskboard-Event` | 契约事件名（如 `task.done`） |
| `X-Taskboard-Delivery` | 投递幂等键（`tb:<taskId>:<rawEvent>:<attempt>:e<eventId>`） |
| `X-Taskboard-Timestamp` | 发送时刻 epoch 毫秒字符串 |
| `X-Taskboard-Token` | 仅目标配置了 `token` |
| `X-Taskboard-Signature` | 仅目标配置了 `secret`：`sha256=<hex>`，HMAC-SHA256 key=`secret`，message=`${timestamp}.<raw body>` |

接收端验签（Node 示例）：

```js
const expected = "sha256=" + crypto.createHmac("sha256", secret)
  .update(`${req.headers["x-taskboard-timestamp"]}.${rawBody}`).digest("hex");
if (req.headers["x-taskboard-signature"] !== expected) return res.writeHead(401).end();
```

幂等建议：接收端按 `X-Taskboard-Delivery` 去重（同一 delivery 只处理一次；重复仍应回 2xx 让发送方停止重试）。

## 异步投递、超时、重试与最坏阻塞

- **事务提交后只唤醒、不等待网络**：`runWrite`/`createTask` 在提交后仅检查待投递并 `spawn` 一个脱离的短生命周期
  worker（`detached` + `unref`，继承 env；不写文件、不是常驻 daemon）。若唤醒失败或进程在投递前退出，
  `callback_outbox` 记录仍在；下次配置了回调的写操作会再次唤醒，或可显式 `drainCallbackOutbox` 恢复投递。
- **写调用返回路径最坏阻塞**：只包含 SQLite 写事务（含同事务内 outbox 插入，行数与匹配目标数成正比）
  与一次非阻塞 `spawn` 调用；**不包含** HTTP 子进程、单目标超时、退避 sleep 或重试。目标端点再慢/再失败也不延长写操作耗时。
- **有界抢占的 worker**：每条待投递记录按 `(delivery_id, target_index)` 独立入队；worker 用短事务把记录租约为
  `sending`（带 `lease_until`，至少 `timeoutMs + 10s`）后发送。worker 崩溃/退出后，租约到期的 `sending` 记录可被后续
  worker 抢占；`attempt_count` 持久化，总尝试次数不会因重启放大。
- **单次超时** `timeoutMs`（默认 5s，上限 60s）：到点中止请求，记 `callback.retry`（若还会重试）或 `callback.failed`。
- **有界重试**：`maxAttempts`（默认 2，含首次，上限 10）。仅**可重试失败**触发重试：网络错误/超时/传输错误/HTTP `408`/`429`/`5xx`；
  HTTP `4xx`（除 408/429）视为不可重试，立即 `callback.failed`。重试间隔为固定 `retryBackoffMs`（默认 100ms，上限 10s，worker 内等待）。
- **至少一次语义**：崩溃恢复/超时重投可能让接收端收到同一 delivery 的重复请求；重试/重启复用同一
  `X-Taskboard-Delivery` 与同一请求体（仅 timestamp/signature 随尝试刷新），接收端按 delivery 去重即可幂等。
- **丢弃/终结口径**：记录达到 `maxAttempts`、遇到不可重试 `4xx`、或恢复时目标配置已不存在（`config-missing`）
  即置为 `failed` 终态并写一条 `callback.failed` 审计，之后不再重试；`sent`/`failed` 行留在 outbox 表中作为有界审计依据，
  不自动重发也不改变任务状态。未配置回调时不会写任何 outbox 行。

## 失败隔离与审计

主流程唯一真相是 SQLite：回调任何阶段（配置解析、投递失败/超时、审计写失败、worker 启动失败）异常都被吞掉，
写操作结果与退出码不变（`create`/`claim`/`done` 等仍 `ok:true` / exit 0）。审计写入 `events` 表：

| event | 何时 | detail 关键字段 |
|---|---|---|
| `callback.sent` | 某目标投递成功（2xx） | `{id, event, target, attempts, status}` |
| `callback.retry` | 一次可重试失败且还有下一次尝试 | `{id, event, target, attempt, reason, status?, message}` |
| `callback.failed` | 最终失败（或配置非法，`attempts:0`） | `{id, event, target?, attempts, reason, status?, message}` |

`reason ∈ timeout | network | transport | http-status | invalid-config | config-missing | internal-error | unknown`。
单条 outbox 记录每次尝试至多写一条 `callback.retry`/`callback.sent`/`callback.failed` 审计，写入次数受
`maxAttempts`（≤10）和租约抢占次数上界约束；重复唤醒已终结记录不会再写审计。
审计可经 `taskboard show <id>` 的 events 读取；未配置回调或无目标匹配（事件过滤/board 过滤）时零请求、零 outbox 行、零 `callback.*` 审计。

## 边界与非目标

- schema v10 只增量新增 `callback_outbox` 表（旧库写入时自动迁移；旧表/旧行保持可读）；不改状态机语义、不改 `package.json`/registry。
- 不实现具体第三方集成（消息格式转换由接收端处理）。
- 不做跨进程顺序保证，同一事务内按 event id 顺序入队；不要求恰好一次（接收端按稳定投递 ID 去重）。
- 配置按进程环境变量注入；board 级差量用目标的 `board` 过滤字段表达，不写 `board_config`。
