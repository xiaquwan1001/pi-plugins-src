# pi-taskboard 回调契约（webhook 旁路，v1）

任务状态变更的外部回调出口：`create / claim / progress / done / fail / block / release / reopen / cancel / 租约回收`
等写盘事件在**事务提交后**按新增 event 投递到外部 HTTP(S) webhook。失败只落审计 event，
**不阻断 taskboard 主流程、不改变 SQLite 状态机语义、不改变 CLI/工具返回值与退出码**。
本包不实现具体第三方集成（Slack/飞书/CI 等由接收端自行适配）。

实现位置：`src/core/callback.mjs`（解析/签名/投递/审计），接线在 `src/core/tx.mjs`（`runWrite` 写收口）
与 `src/core/tasks-write.mjs`（`createTask` 包装）。配置入口只有 env（不新增 SQLite 表/列/迁移）。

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
| `secret` | 无 | 提供则加 `X-Taskboard-Signature: sha256=<hmac>` |
| `token` | 无 | 提供则加 `X-Taskboard-Token: <token>`（简单共享 token） |
| `timeoutMs` | `5000` | **单次** HTTP 请求超时（上限 60000） |
| `maxAttempts` | `2` | 总尝试次数（1 = 不重试；上限 10） |
| `retryBackoffMs` | `100` | 重试间隔（同步 sleep；上限 10000） |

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

> 配置是**进程环境变量**：对 CLI 调用方/扩展宿主进程/`pump` 各自生效；未配置时写路径零额外查询、零审计、零行为变化。
> 配置非法（坏 JSON / 非 http(s) URL）不抛异常、不阻断写入：只记一条 `callback.failed`（`reason:"invalid-config"`）。

## 事件名

内部写盘 event 名 → 对外契约事件名（不在表里的 `update` / `rotate` / `dep.*` / `notify.*` / `callback.*` 不投递）：

| 写盘 event | 回调事件 |
|---|---|
| `create` | `task.created` |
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

幂等重放（如 `done` 同 token 重放返回 `idempotent_replay:true`）不写新 event ⇒ **不重复投递**。

## 载荷（`schema: "taskboard.callback.v1"`）

`POST <url>`，`Content-Type: application/json`，请求体为单行 JSON：

```json
{
  "schema": "taskboard.callback.v1",
  "id": "tb:t-20261220-abc123:done:1:v5:e42",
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

- `id` 与请求头 `X-Taskboard-Delivery` 相同，是**投递幂等键**（同一写盘事件的多次重试/重放恒定不变；新事件/新 version 会变化）；
- `detail` 是原写盘 event 的 detail JSON（不同事件字段不同），`actor` 是原 event 的 actor；
- 快照 `task` 取提交后的任务行，只含核心元数据（不含 `spec`/`acceptance` 全文；需要全文请 `taskboard show <id>`）。

## 请求头、签名与 token

| 头 | 值 |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `taskboard-callback/1` |
| `X-Taskboard-Event` | 契约事件名（如 `task.done`） |
| `X-Taskboard-Delivery` | 投递幂等键（`tb:<taskId>:<rawEvent>:<attempt>:v<version>:e<eventId>`） |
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

## 超时、重试与幂等

- **单次超时** `timeoutMs`（默认 5s）：到点中止请求，记 `callback.retry`（若还会重试）或 `callback.failed`。
- **有界重试**：`maxAttempts`（默认 2，含首次）。仅**可重试失败**触发重试：网络错误/超时/HTTP `408`/`429`/`5xx`；
  HTTP `4xx`（除 408/429）视为不可重试，立即 `callback.failed`。重试间隔 `retryBackoffMs`（同步 sleep，默认 100ms）。
- **幂等**：重试复用同一 `X-Taskboard-Delivery` 与同一请求体（仅 timestamp/signature 随尝试刷新）；
  重复写事件（幂等重放）不产生新 event ⇒ 不投递；接收端再按 delivery 去重形成双保险。
- **同步可丢旁路**：投递在写事务提交之后同步执行（不阻塞 SQLite 事务，但会延长单次 CLI/工具调用耗时）；
  最坏额外耗时 ≈ `maxAttempts × (timeoutMs + ~100ms 子进程启动) + (maxAttempts-1) × retryBackoffMs`。
  不落持久 outbox（无 schema 改动）；对投递保证有强需求的消费方以 `taskboard show` / DB 为准。

## 失败隔离与审计

主流程唯一真相是 SQLite：回调任何阶段（配置解析、HTTP 失败/超时、审计写失败）异常都被吞掉，
写操作结果与退出码不变（`create`/`claim`/`done` 等仍 `ok:true` / exit 0）。审计写入 `events` 表：

| event | 何时 | detail 关键字段 |
|---|---|---|
| `callback.sent` | 某目标投递成功（2xx） | `{id, event, target, attempts, status}` |
| `callback.retry` | 一次可重试失败且还有下一次尝试 | `{id, event, target, attempt, reason, status?, message}` |
| `callback.failed` | 最终失败（或配置非法，`attempts:0`） | `{id, event, target?, attempts, reason, status?, message}` |

`reason ∈ timeout | network | transport | http-status | invalid-config | internal-error | unknown`。
审计可经 `taskboard show <id>` 的 events 读取；未配置回调或无目标匹配（事件过滤/board 过滤）时零请求、零 `callback.*` 审计。

## 边界与非目标

- 回调配置本身不新增任何表/列（`events.member_id` 列属于成员槽 schema v6，见 `README.md`）；不改状态机语义；不改 `package.json`/registry。
- 不实现具体第三方集成（消息格式转换由接收端处理）。
- 不做异步队列/持久化重试（同步 + 有界重试 + delivery 幂等）；不对投递顺序做跨进程保证，但同一事务内按 event id 顺序投递。
- 配置按进程环境变量注入；board 级差量用目标的 `board` 过滤字段表达，不写 `board_config`。
