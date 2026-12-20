# LANE-p4（P-4：taskboard pump opt-in 离线唤醒 + P-2 裁定修订）

**状态**：完成（gate p4 全绿）｜**基线**：`1944a57`（P-1/P-2/P-3/P-5/P-6/P-7 已提交）｜**lane**：P-4（keepalive-align-r2 plugin 侧；接续前两次网关 502/429 中断的同一工单）
**上游依据**：`/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/{DECISIONS-R2.md,IMPL-PLAN.md}`（Q3/Q6 + §3 P-4）+ 本仓 `.pi/plans/keepalive-align-r2/{PLAN.md,expected-paths.txt,LANE-p2.md,LANE-p3.md,LANE-p7.md}`

## 1. 任务 A：P-2 裁定修订（Q6 mailbox waiting deadline = queuedAt + 7d）

接续时核对 `git diff`：`notify.mjs` 与 `offline-queue.test.mjs` 的上一轮部分改动已在盘（未推翻），本 lane 补齐注释一致性并核对测试/报告：

- `pi-taskboard/src/core/notify.mjs`
  - 常量 `MAILBOX_PENDING_GC_MS = 7 * 24 * 60 * 60 * 1000`；
  - `flushNotifications` queued 成功分支 waiting deadline = `iso(now + 7d)`；事件 detail deadline 仍记 outbox.deadline；
  - `retryOutbox#recordDeferred` waiting deadline = `iso(now + 7d)`（outbox 行封存与事件 detail deadline 保留原义，封存行仍 30min）；
  - 主路径失败入 outbox 的 `notify.queued` 分支 waiting deadline 保持 outbox.deadline（尚未真正入 pending）；
  - `syncOutboxDeadline` 只用 lease deadline 延长 outbox 行，**不重写/不缩短**已存在的 mailbox waiting（heartbeat 不动 7d deadline）。
- 测试（`offline-queue.test.mjs`）3 处 deadline 断言 = queuedAt+7d：用例 1 `doneNow+7d`；用例 3 `retryNow+7d` 且封存 outbox 行仍 30min；用例 6 heartbeat 后 mailbox waiting 仍 `queuedAt+7d`（outbox 行随 lease 延长、taskboard lease waiting 仍随 lease）。`outbox.test.mjs` 无需改（其 waiting 断言为 taskboard lease waiting 与 notify.failed/queued 保持 outbox.deadline 路径）。
- `LANE-p2.md` 已追加「接续修订」记录（含依据/改动/复跑）。

## 2. 任务 B：Q3 pump opt-in 离线唤醒

**入口/权限**：`POST /v1/sessions {id, cwd}` resume（不传 `boot`、不注 prompt）；先 `GET /v1/sessions?limit=1000` 预检；插件用主令牌（读 `<hubConfigDir>/token`，同 uid），**绝不**回退 `PI_HUB_TOKEN` 会话窄令牌（会 403 `session_token_forbidden`）。

**`pi-taskboard/src/wake-offline.mjs`（新，导出 `wakeOfflineEnabled` / `wakeOffline` / 常量/事件名）**：

- **opt-in 门**：仅 `PI_TASKBOARD_WAKE_OFFLINE=1` 开启（默认关 ⇒ 0 网络调用短路）。
- **候选 = 仅 taskboard 受管 session 目标**：`task_notify.session`（任务通知）、`notify_outbox`（`target_kind='session'`）、`reservations.worker_session_id` / `leases.session_id`（pump 派发）；不按 label、不唤醒普通 mailbox 会话。候选还须存在 mailbox 离线 pending 等待条目（`readWaitingEntriesForSession(null, sid, {env,now})` 里 `source:"mailbox"` 且 `ref` 非空，读侧已剪过期）。
- **来源 allow/source-gate 白名单**：pump 传入 `allowed(cwd)`（复用 pump 的 `readAllowFile` + `workspaceAllowed` → `pi-source-gate`）；白名单外/`cwd` 不存在在发任何网络请求前硬拒。
- **预检硬拒**（已 live 即停，绝不重复 POST）：
  - 列表查无 ⇒ 单条 `GET /v1/sessions/:id` 区分「子会话（`readOnly:true`）」与「未知」；两者都硬拒（未知 id resume 会在 hub 新建会话，绝不自动创建）；
  - `inactive === true` ⇒ 拒；
  - `handedOffTo` 或 `lineage.handedOffTo` 非空 ⇒ 拒；
  - `live === true` ⇒ 拒（已 live 不重复 POST）；
  - `readOnly === true` 行 ⇒ 子会话拒。
- **退避 / 冷却 / 上限 / 重试**（跨拍状态直接由 taskboard `events` 近期唤醒事件推导，pump 仍无状态、不新增表/文件）：
  - 每会话冷却 `PI_TASKBOARD_WAKE_COOLDOWN_MS`（默认 60s）；
  - 429/409 退避：响应带 `retryAfterMs`（顶层或 `error.retryAfterMs`）则 `max(cooldown, retryAfterMs)`，否则 `max(cooldown, PI_TASKBOARD_WAKE_BACKOFF_MS)`（默认 60s）；409 `read_only_session` 归子会话硬拒；
  - 重试上限 `PI_TASKBOARD_WAKE_MAX_ATTEMPTS`（默认 3 次失败后 `retry-cap` 停）；
  - 每小时上限：先看 spawn 预算（pump `countSpawnsThisHour(env, now)` vs `PI_SPAWN_MAX_PER_HOUR`，`spawn-hour-cap`），再看唤醒尝试次数 `PI_TASKBOARD_WAKE_MAX_PER_HOUR`（默认 6，`hourly-cap`）。
- **审计事件**（写 taskboard `events`，actor `pump`）：`pump.wake_resumed`（成功，detail 含 `sessionId/cwd/status/boot`）、`pump.wake_deferred`（429/409，含 `retryAfterMs/attempts`）、`pump.wake_failed`（其它失败/不可达）、`pump.wake_rejected`（硬拒/上限，含 `reason`；同 session+reason 1h 内去重防刷屏）。

**`pi-taskboard/src/pump.mjs` 接线**：

- `pumpOnce` 保持同步返回（既有 CLI/测试调用面不变）；仅当 `env.PI_TASKBOARD_WAKE_OFFLINE === "1"` 时在派发/指针刷新后调用 `wakeOffline(db, {env, now}, { allowed, spawnsThisHour, spawnLimit, fetchImpl: opts.wakeFetchImpl, timeoutMs: opts.wakeTimeoutMs })`。
- 异步唤醒 Promise 挂在返回对象的不可枚举 `wake` 属性（`JSON.stringify` 不泄漏；测试/CLI 可等它）；启用时 db 关闭推迟到唤醒 Promise settle 的 `finally`，未启用路径不变。dry-run 不触发唤醒。

## 3. 改动文件（均在文件边界内）

| 文件 | 改动 |
|---|---|
| `pi-taskboard/src/wake-offline.mjs`（新） | Q3 离线唤醒核心（opt-in/受管候选/allow 白名单/GET 预检硬拒/主令牌 POST resume/冷却+退避+上限+重试/审计事件） |
| `pi-taskboard/src/pump.mjs` | 接线 opt-in 唤醒分支（同步返回 + 非枚举 `wake` Promise；启用时延迟关 db；-opts `wakeFetchImpl/wakeTimeoutMs`） |
| `pi-taskboard/src/core/notify.mjs` | Q6 修订：`MAILBOX_PENDING_GC_MS` + queued/recordDeferred waiting=queuedAt+7d + syncOutboxDeadline 不动 waiting（含注释口径校正） |
| `pi-taskboard/test/wake-offline.test.mjs`（新） | Q3 正控/阴控 16 条（见下） |
| `pi-taskboard/test/offline-queue.test.mjs` | P-2 裁定修订：3 处 deadline 断言改 queuedAt+7d（已在盘，本 lane 核对确认） |
| `.pi/plans/keepalive-align-r2/LANE-p2.md` | 追加「接续修订」记录 |
| `.pi/plans/keepalive-align-r2/LANE-p4.md` | 本报告 |

未改：`pi-taskboard/package.json`、其他包/docs、hub 仓；未 commit/tag/push、未 `git add`；未发真实 HTTP（测试全用假 fetch/gateway）、未动生产状态。

## 4. 测试（正控 + 阴控）

`node --test pi-taskboard/test/*.test.mjs`：**tests 147 / pass 147 / fail 0**（原 131 + 新 `wake-offline.test.mjs` 16）。
`pi-taskboard/test/wake-offline.test.mjs` 用例（16 条，含 9 个子用例）：

1. 正控：opt-in 开 + 离线 pending 目标 ⇒ GET `/v1/sessions?limit=1000` 预检 1 次 + 主令牌 `Bearer primary-token`（非窄令牌）POST `/v1/sessions` 1 次、body 精确 `{id, cwd}`（无 `boot`/无 `prompt`）、`pump.wake_resumed` 审计事件；目标已 live 后再拍只预检、不重复 POST（`already-live` 拒绝事件）。
2. 阴控：opt-in 关（未设）⇒ `pumpOnce` 无 `wake`、0 网络调用；直接 `wakeOffline` 也短路 `{enabled:false}`。
3. 阴控（6 子用例）：`inactive:true` ⇒ `inactive`；`handedOffTo` 平铺/`lineage.handedOffTo` ⇒ `handed-off`；未知（列表缺+详情 404）⇒ `unknown`；子会话（列表缺+详情 `readOnly:true`）⇒ `child-session`；白名单外 ⇒ `cwd_not_allowed`（且 0 网络调用）——全部 0 POST + `pump.wake_rejected` 审计。
4. 正控/阴控：429（`retryAfterMs=120000`）⇒ `pump.wake_deferred`；`retryAfterMs` 内不重试；过退避后第 2/3 次尝试；达到重试上限（3 次失败）后即使过退避/小时窗也 `retry-cap` 停（POST 恒 3 次）。
5. 正控：409（无 `retryAfterMs`）走默认退避 60s + 每会话冷却（冷却内 0 POST，退避内 0 POST，过退避重试第 2 次）。
6. 正控/阴控（3 子用例）：`countSpawnsThisHour` spawn 预算（`PI_SPAWN_MAX_PER_HOUR=1` + ledger 1 条）⇒ `spawn-hour-cap`、0 网络调用；唤醒每小时上限（`PI_TASKBOARD_WAKE_MAX_PER_HOUR=1`）⇒ `hourly-cap`；主令牌缺失（仅窄令牌 `PI_HUB_TOKEN`）⇒ `no-primary-token`、0 网络调用（绝不回退窄令牌）。
7. 正控/阴控：普通 mailbox waiting 会话（非 taskboard 受管）不唤醒（candidates 0、0 调用）；受管目标有 waiting ⇒ 唤醒 1 次。

## 5. 阴控记录（真实改坏实现 → 测试红 → 恢复；`/tmp/p4-*.bak` + `sha256sum -c` 校验）

备份 `cp pi-taskboard/src/pump.mjs /tmp/p4-pump.bak`、`cp pi-taskboard/src/wake-offline.mjs /tmp/p4-wake.bak`；原 sha256：
`pump.mjs de14686c049a985882f203e07f5ed009a50942a971799da16e3a2d0c8dc2d922`、`wake-offline.mjs 24ddad3e75c2a5c85815513859a15bb263579e1b7a30c2442d38ce06ea0762fb`。

1. **M1 = pump 去掉 opt-in 门**（`if (String(env.PI_TASKBOARD_WAKE_OFFLINE ?? "").trim() === "1")` 改为 `if (true)`）：
   `node --test pi-taskboard/test/wake-offline.test.mjs` **红**：fail 1 / pass 15（`Q3 阴控：opt-in 关` 断言 `r.wake === undefined` 失败），exit 1；恢复后 16/16 绿。
2. **M2 = wake-offline 去掉 `inactive:true` 预检**（删除 `if (row.inactive === true) { recordRejected(target, "inactive"); continue; }`）：
   **红**：fail 2 / pass 14（`reject inactive ⇒ inactive` 失败 + 父用例失败），exit 1；恢复后 16/16 绿。
3. **M3 = wake-offline 去掉 `live === true` 短路**（删除 already-live 硬拒分支）：
   **红**：fail 1 / pass 15（正控用例「目标已 live 后不重复 POST」失败），exit 1；恢复后 16/16 绿。

恢复校验：`sha256sum -c /tmp/p4-sha.txt` → `pi-taskboard/src/pump.mjs: OK`、`pi-taskboard/src/wake-offline.mjs: OK`；恢复后复跑全包 147/147 绿。

## 6. gate

- 命令：`bash .pi/plans/keepalive-align-r2/gate.sh --lane p4`
- **gate 退出码：0**（leg 内 `PASS wake-file / optin-env / lane-report / taskboard-test / contract-check / g5`）
- 附：`node --test pi-taskboard/test/*.test.mjs` → tests 147 / pass 147 / fail 0；`node tests/contracts/contract-check.mjs` → `SUMMARY pass=34 fail=0`；`node tools/boundary-gates.mjs g5` → `G5 capabilities=27 violations=0`；`node tools/boundary-gates.mjs g2` → `G2 roots=9 violations=0`。

## 7. 待裁定 / 交接

1. **child 识别路径**：hub 子会话（pi-subagents `childSessions`）不进 `GET /v1/sessions` 全量扫描，只有 `GET /v1/sessions/:id` 回 `readOnly:true`。本实现列表查无时追加一次单条 GET 区分 `child-session` 与 `unknown`（两者都硬拒不 POST）；若父会话要求严格只发一次 `GET /v1/sessions`，可去掉该详情探测并把两者合并为 `unknown`（改 `wake-offline.mjs#classifyMissingSession` 一处 + 对应用例）。
2. **`pumpOnce` 同步面与异步唤醒**：`pumpOnce` 既有同步返回契约不能破（`cli.mjs` 不在本 lane 文件边界）；本实现把唤醒 Promise 挂在不可枚举 `wake` 上（CLI 进程靠事件循环等待其完成，测试/调用方可 `await r.wake`）。若父会话要求 CLI 输出/退出码显式包含唤醒汇总，需要把 `cli.mjs` 纳入写面 `await` 该 Promise。
3. **每小时上限口径**：本实现同时用 `countSpawnsThisHour`（spawn 预算）与事件口径的唤醒次数上限（`PI_TASKBOARD_WAKE_MAX_PER_HOUR`，默认 6）；若只要求单一 `countSpawnsThisHour` 上限，可去后者。
4. 未做：跨仓受控演练 D-1（需用户授权）、发版/push（父会话收口）。
