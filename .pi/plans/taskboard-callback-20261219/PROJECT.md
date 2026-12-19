# 立项：pi-taskboard 回调通知（lobcorp 规划派发后回传规划会话；参考已退役 pi-orchestrator）

> **立项日期**：2026-12-19｜**状态**：active（立项，未动产品代码）
> **触发口径**：owner 2026-12-19「现在 lobcorp 的任务板规划派发以后没有回调通知，立项，参考之前被取代的 orchestrator 插件」
> **实施仓**：`/home/xuqianhui/pi-plugins`（`pi-taskboard` 包）｜**消费方**：`/home/xuqianhui/lobcorp-remake-rs` 的板 `lobcorp-remake-rs-b6b4b57b`
> **关联既有任务**：pi-plugins 板 `t-20261219-eb8d38`「pi-taskboard 插件补回调通知（任务状态变更回调）」（通用外部回调契约，见 §4 Phase C3；本立项把「会话回调」列为 Phase C1/C2 先落地）
> **写作边界**：只读立项；不改产品源码/配置/DB，不改 lobcorp 文档/门禁。

## 0. 一句话结论

lobcorp 用 taskboard 规划派发后「没有回调通知」的**直接原因不是通道坏了，而是回调目标靠每个任务手工 `--notify-session`**：
- 板 `lobcorp-remake-rs-b6b4b57b` 实测 **143** 个任务全部有 `created_by`（会话 UUID），但只有 **95** 个任务在 `task_notify` 有订阅行；最近一轮 R640 的 5 个任务（`t-20261219-45aeda` 等）**0 个** notify 行 ⇒ 完成后没有通知；R639 的 6 个任务（`t-20261219-086e3f` 等）有 notify 行 ⇒ 有 `notify.sent`。
- 更根本的缺口：当前通知只在**终态/阻塞/取消/租约回收**触发（`tasks-write.mjs:510,574,700`、`pump.mjs:368`），**pump 成功派发（`pump.spawned` / `pump.reused`）不发通知**，也不存在「一批任务都收口后回一条摘要」的聚合。

建议按「**C1 自动订阅创建者会话 + 派发/终态回调 → C2 规划批次 digest（orchestrator 式） → C3 通用外部回调契约**」三步走：
- 复用 `pi-orchestrator` 已验证的回传模式：**规划者 sessionId 在立项时落账**、结果通知 best-effort、批量 digest（≤12 行/行≤140 字符/≤2.5 KiB）、`mailbox-send --follow-up --id` 幂等、失败只审计不阻断；**不**复活 orchestrator 的独立账本/DAG/角色系统。
- taskboard DB 仍是唯一真源；回调仍是事务提交后的可丢旁路，走现有 `mailbox-send` CLI（不新增 mailbox 根读方、不写第二张投递表）；C3 再补外部 HTTP/命令回调契约（对账现有 todo `t-20261219-eb8d38`）。

---

## 1. 现状实测（lobcorp 板 + pi-taskboard 源码）

### 1.1 lobcorp 板实测（快照 2026-12-19 16:55 CST，只读 SQLite）

复算命令：
```bash
python3 - <<'PY'
import sqlite3, os
con = sqlite3.connect(os.path.expanduser("~/.pi/agent/state/taskboard/board.db"))
b = "lobcorp-remake-rs-b6b4b57b"
for q in [
  "select count(*) from tasks where board=?",
  "select count(*) from tasks where board=? and created_by is not null and created_by != ''",
  "select count(*) from task_notify n join tasks t on t.id=n.task_id where t.board=?",
]:
  print(con.execute(q, (b,)).fetchone()[0])
print(con.execute("select event,count(*) from events where board=? group by event order by 2 desc", (b,)).fetchall())
PY
```

| 指标 | 实测 | 说明 |
|---|---:|---|
| 任务总数 | **143** | 其中 done=135 / cancelled=7 / failed=1 |
| `created_by` 非空 | **143**（100%） | 创建会话已落库，但未被用作默认回调目标 |
| `task_notify` 订阅行 | **95** | 仅约 66.4% 任务有显式 `--notify-session`/`--notify-label` |
| 事件：`pump.reserved` / `pump.spawned` / `pump.reused` / `pump.spawn_failed` | **170 / 128 / 12 / 30** | 派发有四类事件，但**无一条触发通知** |
| 事件：`notify.sent` / `notify.failed` | **88 / 7** | 通知只在终态/阻塞/回收发生；失败里 6 条是 `跳过本会话（防自投）`，1 条是目标会话不在线 |
| 最近 R640 任务（`t-20261219-45aeda` / `676c6d` / `12cac1` / `a9e7a9` / `b1688a`） | create 时刻 2026-12-19 08:18 UTC，`created_by=0b1a4145…`，**notify 行=0** | 该轮规划派发后无回调的直接实例 |
| 前一轮 R639 任务（`t-20261219-086e3f` 等 6 条） | `created_by=f358d2a2…`，**notify 行=6**，有 `notify.sent` | 同一工具、同一板，仅因为创建时显式传了 `--notify-session` |

### 1.2 lobcorp 文档侧为何会漏传入

- 只有 `.pi/plans/r600/PLAN.md:32`（`--notify-session` = 本会话）与 `.pi/plans/r601/PLAN.md:36`（`--notify-session bf91f015-…`）把回调目标写进建板步骤；后续轮次的 taskboard-product 计划（如 `.pi/plans/taskboard-product-2026-12-17c/PLAN.md`、`taskboard-product-2026-12-18/PLAN.md`）只写 `--spec-file/--cwd/--role`，没有 `--notify-session` ⇒ 规划派发链路天然漏订阅。
- `docs/TASK_BOOK.md:46-56` 的板口径也只在「派发」行写「pump 按 max_parallel 派 ready 任务…任务归来后由父会话做整轮收口」，未写「回调订阅」；即当前靠父会话人工轮询/等待。

### 1.3 pi-taskboard 当前通知实现逐点

| 环节 | 现状 | 证据锚点 |
|---|---|---|
| 订阅存储 | `task_notify(task_id, session, label)`；只有显式传 `notifySession`/`notifyLabel` 才写入 | `pi-taskboard/src/db.mjs:111`、`pi-taskboard/src/core/tasks-write.mjs:84-85,167-168`、`pi-taskboard/extensions/pi-taskboard.ts:115` |
| 创建者身份 | 工具侧 `owner = sessionId` 落入 `created_by`（CLI 需 `--owner` 或 env `PI_SESSION_ID`，否则 `cli`/`pid:N`） | `pi-taskboard/extensions/pi-taskboard.ts:27-32`、`pi-taskboard/src/cli.mjs:109-124`、`pi-taskboard/src/db.mjs:34` |
| 触发事件 | 仅 done/fail（`:510`）、blocked（`:574`）、cancelled（`:700`）与租约回收（`pump.mjs:368` 调 `flushNotifications`） | `pi-taskboard/src/core/tasks-write.mjs:510,574,700`、`pi-taskboard/src/pump.mjs:368` |
| 派发事件 | `pump.reserved`（`:280`）、`pump.reused`（`:421`）、`pump.spawned`（`:497`）、`pump.spawn_failed`（`:520`）只写 `events`，**不调** `flushNotifications` | `pi-taskboard/src/pump.mjs:280,421,497,520` |
| 投递 | `mailbox-send --session-id/--to --from taskboard --id taskboard:<task>:<attempt>:<event>:v<version> --pin --follow-up <≤200字>`；失败只记 `notify.failed`，不重试不阻断 | `pi-taskboard/src/mailbox.mjs:120-149`、`pi-taskboard/src/core/notify.mjs:22-61` |
| 幂等/去重 | 通知 id 由 task/attempt/event/version 拼成；投递读方去重依赖 mailbox `--id` 台账；无批次聚合 | `pi-taskboard/src/mailbox.mjs:131-132`、`pi-taskboard/README.md:89-98` |
| 事务边界 | 通知在写事务提交后由 `runWrite`/`flushNotifications` 执行（可丢旁路） | `pi-taskboard/src/core/tx.mjs:4-15`、`pi-taskboard/src/core/notify.mjs:22-61` |
| 文档口径 | 只描述终态/blocked 通知，不描述创建者自动订阅、派发通知、批次 digest | `pi-taskboard/README.md:89-98` |

**已有能力可直接复用**：`task_notify` 表、`parseNotifyInput`、`flushNotifications`、`sendTaskNotification`、mailbox `--id/--pin/--follow-up` 幂等语义、事件审计 `events`（含 `notify.sent`/`notify.failed`）。**缺的不是通道，是「默认目标 + 派发触发 + 批量聚合」三件事。**

---

## 2. 参考：已退役 pi-orchestrator 的回传设计（只取模式，不复活实现）

旧插件 `pi-orchestrator` 已由 `pi-taskboard` 取代（删除提交 `d70d26c`；最初实现提交 `9a3db39`），其设计稿仍留档在 `archive/plans/peer-orchestration-20261215/DESIGN.md`：

| 机制 | orchestrator 做法 | 留档锚点 | 迁到 taskboard 的等价物 |
|---|---|---|---|
| 目标会话**在立项时**落账 | goal 记录 `main.sessionId/pid/cwd`（主会话只写一次 goal packet） | `archive/plans/peer-orchestration-20261215/DESIGN.md:17-19`、`:76` | taskboard 每个任务已有 `created_by`；创建时自动把创建者会话写入 `task_notify`，无需每个任务手传 |
| 结果通知 best-effort | worker result 提交后 `mailbox-send --id result:<taskId>:<attempt> --follow-up` 唤醒编排者；失败只记审计 | `archive/plans/peer-orchestration-20261215/DESIGN.md:76,218`、`DESIGN.md:81`（不裸 steer） | 现有 `flushNotifications` 已同构；补派发事件与默认目标即可 |
| 防丢兜底 | 通知失败靠编排 peer `tick`（`auto_timer` 每 5 分钟或下一条消息触发）扫盘兜底 | `archive/plans/peer-orchestration-20261215/DESIGN.md:218` | taskboard 以 DB 为真源：失败记 `notify.failed` event，规划者仍可用 `taskboard brief/list/show` 拉真相；无需新轮询线程 |
| 聚合 digest 回主会话 | 一批终态（或距上次 ≥5 分钟，或出现 blocked/failed）才发一条 ≤12 行 / 行 ≤140 字符 / 总 ≤2.5 KiB 的 digest，`--id digest:<goalId>:<seq>` 幂等 | `archive/plans/peer-orchestration-20261215/DESIGN.md:220-236`、`:225` | C2 的规划批次 digest：用 `plan/group` 或创建者+时间窗归组，一个批次一条，避免逐任务起轮 |
| 通道纪律 | 只走 `mailbox-send` CLI/既有通道，不造第二套投递；幂等由 mailbox `--id` 负责，不另造去重表 | `archive/plans/peer-orchestration-20261215/DESIGN.md:76,236` | 保持现有 `pi-taskboard/src/mailbox.mjs` 边界（`docs/ownership.md` 不新增 mailbox 根读方） |
| 不该继承的 | 独立 `state/orchestrator/**` 账本、goal/task 双状态机、编排 peer 角色、`delegate_goal/orch_*` 工具面、独立 tick 轮询 | 旧包已退役（`d70d26c`），由 taskboard 的 SQLite 板 + pump 取代 | **不复活**：taskboard DB 是唯一任务真源；回调只是旁路，不引入第二状态根 |

---

## 3. 目标方案（三阶段，可独立落地）

### 3.0 不变量（三阶段都守）

1. **DB 唯一真源**：回调失败/超时/目标离线不影响任务状态、`done` 退出码与事务提交；失败只追加 `notify.failed`（或 C3 的 `callback.failed`）event。
2. **只走现有通道**：会话回调用 `mailbox-send` CLI（`--session-id|--to --id --pin --follow-up`）；不新增 mailbox 根读方、不写第二份 presence、不绕过 `docs/ownership.md`。
3. **不引入轮询**：触发点是事务提交后/事件写入后；失败不重试轮询（C3 如需重试走有界退避且由写路径/显式 `taskboard dispatch` 触发，不新增常驻 timer）。
4. **可关闭**：保留显式 `--notify-session`/`--notify-label` 覆盖；新增自动订阅必须有 opt-out（任务级 `--notify none` 或板配置）。
5. **幂等**：沿用 mailbox `--id`（terminal id 已有：`taskboard:<task>:<attempt>:<event>:v<version>`）；dispatch/digest 使用新前缀，避免与派发 brief 的 `taskboard:dispatch:<task>:<attempt>:<token8>` 冲突。

### 3.1 Phase C1（lobcorp 立即可用）：创建者自动订阅 + 派发/终态回调

- **C1-1 自动订阅创建者**：`create` 时若未显式给 `--notify-session/--notify-label`，且 `created_by` 是会话 UUID（非 `cli`/`pid:N`）且板配置未关闭（如 `board_config.notify_creator` 默认开；或 env `PI_TASKBOARD_NOTIFY_CREATOR=off`），自动写入 `task_notify(task_id, session=created_by, label=NULL)`；显式 `--notify-session none` 表示本次不订阅（与「未传」区分）。
- **C1-2 派发回调**：pump 在 `pump.spawned`（`pump.mjs:497`）与 `pump.reused`（`:421`）事务提交后，对订阅目标发一条短通知（event=`dispatched`，正文含 taskId/attempt/worker sessionId/reused 标记，≤200 字），id 形如 `taskboard:<task>:<attempt>:dispatched:v<version>`；`pump.spawn_failed` 可选同类失败通知（默认只审计 event，避免噪声）。
- **C1-3 终态覆盖**：沿用现有 `done/fail/blocked/cancelled` + 租约回收触发；自动订阅后无需规划者逐任务手传 `--notify-session`。同一任务的 dispatcher 通知与终态通知分别幂等。
- **C1-4 自投/离线边界**：`mailbox-send` 的防自投返回 exit 3 时记 `notify.failed(reason=mailbox-failed, exitCode=3)`（历史 7 条失败中 6 条即此）；若目标是同一会话正在做的任务且工具返回已直达，可在 C1 明确「同会话自做不重复呼叫」的判定，避免噪声。目标会话已换实例/离线时不做猜测投递，只留审计 + 事实指针。
- **主要改动面**：`pi-taskboard/src/core/tasks-write.mjs`（create 自动写 `task_notify`）、`pi-taskboard/src/core/notify.mjs`（dispatch 通知类型/目标解析）、`pi-taskboard/src/pump.mjs`（成功派发事务后收集 pending）、`pi-taskboard/src/mailbox.mjs`（事件正文/新前缀 id）、`pi-taskboard/extensions/pi-taskboard.ts`/`cli.mjs`（opt-out 参数）、`pi-taskboard/src/db.mjs`（board_config 如需加列/默认值）、README + 单测。

### 3.2 Phase C2（降噪/聚合）：规划批次 digest（orchestrator 式）

- **分组键**：优先沿用规划轮命名——新增可选 `--plan <id>`（如 `r641`；或复用 `idem_key` 前缀不可靠，建议独立列 `plan_id`，schema v3→v4 additive migration）；未给 `--plan` 时按 `created_by + 时间窗` 退化分组或逐任务通知。
- **发送时机**：同 plan 仍有 `todo/reserved/doing` ⇒ 不逐条起轮；当「全部终态」或「出现 blocked/failed」或「距上次 digest ≥5 分钟且有新终态」时发一条 digest（与 orchestrator `:222-236` 同形）：
  ```
  【pi:taskboard:digest】 board=<board> plan=<plan> state=done(5/5)
  - <taskId> done: <≤80 字摘要> [gate: pass]
  - <taskId> blocked: <needs> | evidence: <cmd>
  - <taskId> failed: <error 首行>
  next: <一句话或 无>
  detail: taskboard brief <taskId> / taskboard list --plan <plan>
  ```
- **硬上限**：≤12 行、单行 ≤140 字符、总 ≤2.5 KiB；id = `taskboard:digest:<plan>:<seq>`（幂等）；`--follow-up`（不打断当前轮）、`--pin`。
- **收益**：lobcorp 历史 88 条 `notify.sent` 中大量是逐任务 done 通知；按 5 任务/批可把规划会话被唤醒次数从 O(任务数) 降到 O(批次数)，且保留 blocked/failed 即时性。
- **不做的**：不在 taskboard 里写 orchestrator 式 goal DAG/预算状态机；`plan_id` 只是可选分组/摘要键，不改变任务状态机。

### 3.3 Phase C3（通用外部回调契约，对账 todo `t-20261219-eb8d38`）

- **配置入口**：`board_config.callbacks`（JSON 数组）或 env `PI_TASKBOARD_CALLBACKS`；每项 `{id, url|command, events:[...], timeoutMs, retry:{max,backoffMs}, secretEnv}`；默认空（零侵入）。
- **事件面**：`create` / `claim` / `progress` / `done` / `fail` / `block` / `cancel` / `pump.spawned` / `pump.reused`（可事件白名单过滤）；载荷信封 `{schemaVersion:1, event, ts, board, taskId, attempt, version, actor, state, summary, detail}`；HTTP 用 HMAC/token，命令走 argv + env（不拼 shell）。
- **重试/幂等/隔离**：通知走事务提交后旁路；单次超时、有界重试（如 max=2 退避）、`Idempotency-Key` = 事件 id；失败只记 `callback.failed` event，不阻断板状态；命令/HTTP 副作用只由 sink 自己保证幂等。
- **边界**：不实现具体第三方集成、不内置凭据（secret 走 env/keyring，遵规则 2）；C3 可与 C1/C2 并行做契约/单测，不影响 C1 先用。

---

## 4. 交付拆分与验收（后续实施轮）

| 批次 | 交付 | 文件域（建议） | 验收 |
|---|---|---|---|
| **C1** | 创建者自动订阅 + 派发通知 + 终态沿用 + opt-out | `pi-taskboard/src/{core/tasks-write,core/notify,pump,mailbox,cli}.mjs`、`extensions/pi-taskboard.ts`、`README.md`、`test/*` | 单测：无显式 notify 时自动订阅 created_by；显式 notify 覆盖；`--notify-session none` 不订阅；fake `mailbox-send` 成功/失败/超时/ENOENT/自投 exit3 均不阻断 `pump --once`/`done`；`pump.spawned`/`pump.reused` 各产生 1 条 dispatched 通知且 id 幂等；`npm test -w pi-taskboard` 全绿；lobcorp 真板 smoke：规划会话不传 `--notify-session` 建 1 任务→pump 派发→收到 dispatched→done→收到 done 通知（mailbox ledger 2 条） |
| **C2** | `--plan` 分组 + 批次 digest（≤12 行） | `pi-taskboard/src/db.mjs`（additive migration）、`core/tasks-write.mjs`、`core/notify.mjs`、`cli.mjs`、`extensions/pi-taskboard.ts`、`test/*` | 单测：同 plan 3 任务只在全终态/5min/blocked 时刻各发 1 条 digest；行数/字符/字节硬上限；id 幂等重发不重复起轮；逐任务模式仍可显式开启；`npm test -w pi-taskboard` 全绿 |
| **C3** | 通用外部回调契约（HTTP/命令） | `pi-taskboard/src/callbacks.mjs`（新）、`db.mjs`/`cli.mjs`/`extensions/pi-taskboard.ts`、`docs` 契约片段、`test/*` | 单测：成功/失败/超时/重试上限/签名或 token/事件白名单/事件 id 幂等键/失败不阻断；阴性控制：默认空配置零调用；无凭据泄漏 |

**回归门（实施轮必跑）**：`npm test -w pi-taskboard`、`npm run typecheck -w pi-taskboard`、`bash tools/verify.sh`（pi-plugins 根）、`node tests/contracts/contract-check.mjs`（若触及契约）、`docs/ownership.md` 不新增读/写根则不改读者表、lobcorp 侧只读回归（`taskboard index --check` 仍绿，`.pi/taskboard-pointer.md` 生成块不漂移）。

---

## 5. 风险与待裁

| # | 风险/待裁 | 现状依据 | 处理建议 |
|---|---|---|---|
| R1 | 自动订阅依赖 `created_by` 是会话 UUID；CLI 无 `--owner`/无 `PI_SESSION_ID` 时是 `cli`/`pid:N`，无法自动订阅 | `pi-taskboard/src/cli.mjs:109-124` | C1 仅对 UUID 风格 owner 自动订阅；其余仍可显式 `--notify-session`；lobcorp 规划会话走 tool/带 session 的 CLI |
| R2 | 规划会话 `/new` 或交接后旧 sessionId 失效 | 历史 `notify.failed` 中 1 条「身份选择器没有命中任何在线会话」 | 不做猜测投递；失败留 `notify.failed`；后续可加 board 级 `notify_label` 兜底（需另裁，不默认） |
| R3 | 防自投：`mailbox-send` 跳过同 pid/同会话 | 历史 7 条失败中 6 条为「跳过本会话（防自投）」 | 同会话自做任务本就能从工具返回看到结果；C1 明确自投失败只审计、不重试；不同进程 planner/worker 正常收到 |
| R4 | 逐任务通知噪声（历史 88 条 `notify.sent`） | §1.1 事件计数 | 默认 C1 逐任务（低延迟）；规划批次用 C2 digest 降噪；提供开关按板选 |
| R5 | 外部回调安全/重试风暴 | todo `t-20261219-eb8d38` 要求 | C3 强制有界重试 + 超时 + 事件 id 幂等键 + 失败隔离；凭据只走 env/keyring，不写库不写日志 |
| R6 | 不复活 orchestrator 造成两套真源 | 旧包已删（`d70d26c`） | C1-C3 全部只扩展 pi-taskboard 的 DB 旁路；不建第二状态根、不加 `orch_*` 工具面 |

## 6. 关联与下一步

- 本立项书 = 架构/契约立项；**未实施代码**。
- 实施建议先派 **C1**（lobcorp 立即止血：不手传 notify 也能收到派发/终态回调），同时把 C2/C3 作为后续两条并行任务；现有 todo `t-20261219-eb8d38` 的验收（通用外部回调 + 失败隔离 + 单测）由 C3 承接，C1/C2 的会话回调作为其前置/同族批次，建议把该 todo 的 spec 指向本文件并补 `--plan/digest` 口径。
- 下次实作轮起手检查：`pi-taskboard` 当前 HEAD 的 `db.mjs` schema v3、`tests` 118 用例基线（本立项只读，不锁定未来用例数）。
