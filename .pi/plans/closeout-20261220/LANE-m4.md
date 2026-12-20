# LANE-m4 —— pi-taskboard 任务状态变更回调（t-20261219-eb8d38）

**状态**：完成（回调契约 + 配置入口 + create/claim/done 等事件回调 + 失败隔离/审计 + 重试幂等 + 单测）
**只改写面**：`pi-taskboard/src/core/callback.mjs`（新）、`pi-taskboard/src/core/{tx,tasks-write}.mjs`（仅接线）、
`pi-taskboard/docs/CALLBACK.md`（新）、`pi-taskboard/test/callback.test.mjs`（新）、`pi-taskboard/README.md`、`pi-taskboard/CHANGELOG.md`、本报告。
**未改**：`package.json`/`registry.tsv`/`package-lock.json`/`db.mjs` schema/扩展 TS/`tasks-write/*.mjs` 子模块/`lifecycle.mjs`（barrel 自动透传包装后的 `createTask`，无需改）；未 commit/tag/push；未动生产状态；未实现第三方集成。

## 回调契约（摘要；完整版见 `pi-taskboard/docs/CALLBACK.md`）

- **配置入口（仅 env，无 SQLite schema/列改动）**：
  - `PI_TASKBOARD_CALLBACKS`：JSON 数组/对象/裸 URL。目标字段 `url`（必填，http/https）、`events`（缺省 `["*"]`）、`board`、`id`、`secret`、`token`、`timeoutMs`（缺省 5000）、`maxAttempts`（缺省 2，含首次，上限 10）、`retryBackoffMs`（缺省 100）。
  - 单目标快捷方式：`PI_TASKBOARD_CALLBACK_URL` + `PI_TASKBOARD_CALLBACK_SECRET` / `PI_TASKBOARD_CALLBACK_TOKEN` / `PI_TASKBOARD_CALLBACK_TIMEOUT_MS` / `PI_TASKBOARD_CALLBACK_MAX_ATTEMPTS` / `PI_TASKBOARD_CALLBACK_RETRY_BACKOFF_MS`。
  - 未配置 = 关：写路径零额外查询、零审计、零行为变化；非法配置不抛错不阻断，审计 `callback.failed`（`reason:"invalid-config"`）。
- **事件映射**（事务提交后按新增 `events` 行投递；`update`/`rotate`/`dep.*`/`notify.*`/`callback.*` 不投递）：
  `create→task.created`、`claim→task.claimed`、`progress|checkpoints|note→task.progressed`、`done→task.done`、`failed→task.failed`、
  `blocked→task.blocked`、`release|lease.reaped|reservation.expired→task.released`、`unblock|retry→task.reopened`、`cancelled→task.cancelled`。
- **载荷**：`POST` JSON `{schema:"taskboard.callback.v1", id, event, rawEvent, emittedAt, board, task, actor, detail}`；`task` 为提交后任务行核心元数据快照。
- **头/签名/token**：`X-Taskboard-Event`、`X-Taskboard-Delivery`（幂等键 `tb:<taskId>:<rawEvent>:<attempt>:v<version>:e<eventId>`）、`X-Taskboard-Timestamp`（epoch ms）；`secret` 时 `X-Taskboard-Signature: sha256=HMAC-SHA256(secret, "${timestamp}.${rawBody}")`；`token` 时 `X-Taskboard-Token`。
- **超时/重试/幂等**：单次超时 `timeoutMs`；仅网络/超时/`408`/`429`/`5xx` 重试（`4xx` 不重试），间隔 `retryBackoffMs`，总次数 `maxAttempts`；重试复用同一 delivery id 与请求体；幂等重放不写新 event ⇒ 不重复投递；接收端可按 delivery 去重（双保险）。
- **失败隔离与审计**：写事务提交之后同步投递（不包在事务内），配置解析/HTTP/超时/审计写失败全被吞掉，taskboard 状态、结果与退出码不变。审计 event：`callback.sent` / `callback.retry` / `callback.failed`（detail 含 id/event/target/attempts/reason/status/message）。不落持久 outbox（无 schema 改动）。
- **接线**：`src/core/tx.mjs#runWrite` 在 `BEGIN IMMEDIATE` 内记 `MAX(events.id)` 水位、提交后（notifications/waiting/pointer 之后）投递新增契约 event；`src/core/tasks-write.mjs` 包装 `createTask`（其独立走 `withTx`），提交后按新 `create` event 投递，`idempotent_replay` 不投递。`claim/done/fail/block/progress/release/reopen/cancel/reap` 经 `runWrite` 自动覆盖。

## 改动文件

- 新增 `pi-taskboard/src/core/callback.mjs`（配置解析/签名/同步 HTTP 子进程客户端/重试/审计/`dispatchEventsSince`/`dispatchCreateEvent`/纯函数）
- 新增 `pi-taskboard/docs/CALLBACK.md`（完整契约文档）
- 新增 `pi-taskboard/test/callback.test.mjs`（5 个用例，含独立进程假 HTTP 接收端）
- 改 `pi-taskboard/src/core/tx.mjs`（`runWrite` 回调旁路接线，未配置时零开销）
- 改 `pi-taskboard/src/core/tasks-write.mjs`（`createTask` 薄包装接线 + 原 barrel re-export 保持）
- 改 `pi-taskboard/README.md`（回调章节、env 表、已知限制、测试读数 163）
- 改 `pi-taskboard/CHANGELOG.md`（未发布段落新增回调条目）

## 正控（positive controls）

1. **契约/纯函数**（`callback: pure contract helpers`）：事件映射（create/claim/progress/done/failed/blocked/cancelled/lease.reaped.blocked）、
   `parseCallbacks`（JSON 数组、逗号分隔 events、env URL 快捷方式、缺省 timeout=5000/maxAttempts=2、坏 JSON 报错、ftp URL 报错、空配置零目标）、
   `signPayload` 与 Node crypto 独立计算对拍、`deliveryIdFor` 格式 `tb:t-1:done:2:v5:e9`。
2. **端到端签名投递 + 审计**（`create/claim/progress/done/fail/block ...`）：真实 CLI 子进程 + 独立进程假 HTTP 接收端；
   create→claim→progress→done 依次收到 4 个 POST，事件序 `task.created/task.claimed/task.progressed/task.done`；
   每个请求均校验 `method=POST`、`/hook`、`X-Taskboard-Token`、`X-Taskboard-Event` 与 body.event 一致、`X-Taskboard-Delivery` 存在、
   `X-Taskboard-Signature` 用独立 HMAC 复算一致；body 校验 `schema=taskboard.callback.v1`、`id==delivery`、`task.id`、`emittedAt`；
   done 快照 `task.state=done`/`detail.summary="all green"`；审计 `callback.sent` 4 条、`callback.failed` 0 条；
   随后 fail/block 两任务分别收到 `task.failed`/`task.blocked`（总请求 10 条）。
3. **重试 + 幂等**（`failure isolation + retry reuses delivery id + receiver-side idempotent dedupe`）：接收端首请求回 500、次请求 200；
   create 仍 exit 0、state=todo；实际 2 次尝试且 `X-Taskboard-Delivery` 与 body 字节一致（仅 timestamp 刷新）；审计 `callback.retry`(attempt=1,status=500) 1 条 + `callback.sent`(attempts=2) 1 条、`callback.failed` 0；
   再以同一 delivery 头重放 POST → 接收端返回 `{duplicate:true}` 并按 delivery 去重（第 3 条日志 duplicate=true）。
4. **超时不阻断**（`timeout is fail-soft ...`）：接收端 delay 800ms，客户端 `timeoutMs=150`；create/claim/done 全部 exit 0、最终 state=done、总耗时 <5s 有界；
   三个任务审计各 1 条 `callback.failed`（`reason:"timeout"`, `attempts:1`），无 `callback.sent`。
5. **总测试**：`node --test pi-taskboard/test/*.test.mjs` → **163 tests / 163 pass / 0 fail**（含 `callback.test.mjs` 5 例）。

## 阴控（negative controls）

1. **done 幂等重放不重复投递**：同 token 再次 `done` 返回 `idempotent_replay:true`，接收端请求数仍 4（不新增 POST），`callback.sent` 仍 4 条。
2. **4xx 不重试**：接收端回 400、`maxAttempts=3` ⇒ 仅 1 次请求、`callback.retry` 0 条、`callback.failed`（`reason:"http-status"`, `status:400`, `attempts:1`）。
3. **非法配置不阻断**：`PI_TASKBOARD_CALLBACKS="{not-json"` ⇒ create exit 0、state=todo，审计 1 条 `callback.failed`（`reason:"invalid-config"`）。
4. **未配置零副作用**：置空回调 env 后 create/claim/done 正常，接收端 0 请求，events 中 `callback.*` 0 条。
5. **事件过滤**：目标 `events:["task.done"]` ⇒ create/claim 0 请求，done 仅 1 条 `task.done`。
6. **board 过滤**：目标 `board:"other-board"` ⇒ create/claim/done 0 请求。
7. **回调失败不改变板语义**：上述 500/超时/400/非法配置场景中任务状态、CLI 退出码与事件语义均与未配置回调时一致（无 `callback.*` 以外的额外写盘）。

## 门禁与命令读数

- `bash .pi/plans/closeout-20261220/legs/m4-callback.sh`（报告落盘前）：callback-doc PASS / callback-test PASS / taskboard-tests PASS（m4-report 等待本文件）。
- `bash .pi/plans/closeout-20261220/gate.sh --lane m4` → **gate 退出码：0**（见末尾追加读数）。
- `node --test pi-taskboard/test/*.test.mjs` → tests 163 / pass 163 / fail 0（duration ~8.5s）。
- `bash tools/verify.sh`（仓根 14 腿 fast 模式）：pass=10 / fail=4，**失败全部来自其他 lane 的进行中改动，不在本 lane 写面**：
  - `G5`：`pi-taskboard/src/wake-offline.mjs` 命中 `hash-canonical-json`（m2 写面，本 lane 未改该文件）；
  - `release-face` / `catalog` / `install-surface`：m3 版本抬升进行中（`pi-taskboard/package.json` 等 0.4.1 vs `catalog.json` 0.4.0 漂移、registry 待发布项），不在本 lane 写面（本 lane 明确禁止改 package.json/registry/锁文件）。
  - 本 lane 相关腿：`contract` PASS（pass=34 fail=0）、`docs-gate` PASS、`prepublish-scan` PASS（block=0）、`portability` PASS（28/28）、`typecheck` PASS、`registration-matrix` PASS。
  - 说明：`tools/verify.sh --tests` 未跑（耗时 3-5min 且用例数↔registry 对账受 m3 版本漂移影响）；m3 收口 catalog/registry 后应复跑仓根 verify。

## 未做项 / 残留

- 不落持久 outbox（无 schema 改动；同步 + 有界重试 + delivery 幂等为设计口径，已在文档/README 的已知限制写明）。
- 未实现具体第三方集成（按任务口径不做）。
- `promote`（new→todo）与 `update`/`rotate`/`dep.*` 未纳入回调事件（任务只要求 create/claim/done 及必要 progress/fail/block；文档明确列出支持事件）。
- 仓根 `tools/verify.sh` 当前因 m2/m3 在途改动非全绿（见上），非本 lane 文件导致，本 lane 未越界修改。
- 未 commit/tag/push；未改 `package.json`/`registry.tsv`/`package-lock.json`。

gate 退出码：0
