# pi-taskboard

**机械任务领取栏**：用 SQLite 单一真源 + 原子领取租约（fencing token）+ 依赖门 + 命名资源互斥锁来管理任务，
替代 `pi-orchestrator` 的「先由编排 agent 规划整张 DAG 再 tick 派发」模型。

一句话：任务板是宿主机上的机械资源（类似 `build-slot` / `dev-lease`），**任何会话或脚本结算即用**，没有编排者角色。

## 入口

| 入口 | 说明 |
|---|---|
| 工具 `taskboard` | 一个多动作工具（`exposure:"deferred"` + namespace：不常驻申明完整 schema，按需由宿主 `tool_search`/`codemode` 发现；扩展不再在 `session_start` 自动改 active 工具面）：`create / list / show / update / claim / heartbeat / progress / note / done / fail / block / release / promote / unblock / retry / cancel / dep / member / resource / config / rotate / index / brief / reap`；完整动词/选项见 `taskboard --help` / `/board` |
| 命令 `/board` | 直接把参数转给 CLI（`/board list --ready`、`/board claim ...`） |
| CLI `taskboard` | `pi-taskboard/bin/taskboard.mjs`；`--json` 单行输出，退出码 `0` 成功 / `1` 指针漂移（仅 `index --check`）/ `2` 输入非法 / `3` 前置不满足（无 ready/锁被占/token 失效/deps 未满足/任务陈旧）/ `4` 存储或环境不可用 |
| `taskboard pump --once` | 无状态机械派发器（systemd user timer 每 15s 调一次，见 `systemd/`）；把 ready 任务预留给 `pi-peer-agent` 拉起的目标项目 worker |

## 核心语义

- **状态机**：`new`（新立项/待分拣）→ `todo`（待办）→ `reserved`（pump 已预留，等 worker ack）→ `doing`（已领取）→
  `done` / `failed` / `blocked` / `cancelled`。`release` / 租约回收 / `block` / `unblock` / `retry` 按表回退。
- **可领取**：`state=todo` 且所有 `depends_on` 均 `done`；`claim --cwd` 按 `(priority DESC, seq ASC)` 选第一个满足的。
- **原子与 fencing**：每次 claim 在 SQLite `BEGIN IMMEDIATE` 事务内完成「选任务 + 拿锁 + 写 lease」，并发只有一个赢家。
  任务保留 `attempt` 与 `last_token`；所有 doing 操作必须带当前 token，旧 attempt/旧 token 拒绝；`done` 同 token 重放幂等。
- **租约**：默认 `30m`（`--ttl`），`heartbeat` 续租；扩展在当前会话每次调用 `taskboard` 前自动续本会话租约；`taskboard run` 按 TTL/3 自心跳。
  回收判据 = TTL 到期，或本机 pid 已死超过 5s 宽限（`pidAlive` 核 `procStart` 防 PID 复用）；跨 host 只按 TTL。超过 `max_attempts` 进 `blocked`。
  **CLI worker 租约语义**：独立 `taskboard claim` 不记录短命 CLI 进程 pid（`lease.pid=NULL`），租约只按 TTL 回收，因此 CLI 进程退出后不会被误判 `pid-gone`；
  长任务需自行 `heartbeat`（或用 `--pid <长驻进程pid>` 显式绑定探活）。`taskboard run` 包装器是长驻到子命令结束的进程，会显式记录自身 pid(+`procStart`) 并自心跳；扩展工具仍传会话进程 pid。
- **资源互斥**：`create --lock key[:amount]`（缺省 capacity=1 即互斥锁；如 `repo:write`、`adb:P40Pro`、`port:8080`、`mem:1024`）。
  `resource set <key> <capacity>` 设容量；claim 事务内校验并加锁，release/终态/回收时随 lease 一起删除（锁无独立 TTL）。
  **不双写** `build-slot` / `mem-slot` / `dev-lease`：硬件额度仍由 worker 自己调 slots，板只管命名互斥与板级并发。
- **并发上限（可设，决定同时跑几个 peer）**：板级 `max_parallel`（缺省 0 = 不限制，`taskboard config <board> --max-parallel N`，存 DB 下一拍即生效）、全局 `PI_TASKBOARD_MAX_PARALLEL`（缺省 0 = 不限制）、单拍批量 `PI_TASKBOARD_PUMP_BATCH`；pump 每拍对每条 ready 任务各拉起/复用一个 peer，同一拍最多派 `max_parallel` 个（`PI_TASKBOARD_MAX_PARALLEL` 为全局跨板上限）；约束 pump 与 claim，`--force` 可越权并留 event。活跃工作单元口径：单方任务恒为 1；多方任务按活跃成员槽（`doing`/`reserved`）计数。

### 多 agent / 多仓库协同任务（成员槽，schema v6）

一个任务可以有 N 个成员槽（`task_members`）：每个槽绑定 `cwd`（本机仓库目录，realpath）/`role`/可选 `acceptance`/`max_attempts`，各有独立的 `attempt`/`token`/租约/进度/`result_json`/事件（`events.member_id`）。
任务行状态在同一 `BEGIN IMMEDIATE` 事务内由槽状态机械聚合；**单方任务（无成员行）100% 走旧路径，JSON 形状不变**。

- **声明**：`create ... --members '<JSON array>'`（每项 `{id,cwd?,role?,acceptance?,maxAttempts?,locks?}`；`cwd` 缺省=任务 cwd），或未激活时 `member add|rm|list`。
  id 形状 `[a-z0-9][a-z0-9_.-]{0,31}`；单任务最多 8 槽；重复 id / 坏 JSON / cwd 不存在或非目录 / 非法 role ⇒ exit 2 `invalid-member`；一旦任一槽被激活（`attempt>0` 或非 `todo`），`member add/rm` 一律 exit 3 `member-locked`。
  成员声明的 `locks` 会并入任务级 `locks_json`（锁是任务级契约；首个槽 claim 时一次拿齐，后续槽不重复加锁）。
- **领取**：`claim --cwd <repoDir> [--role R]` 按 `task_members.cwd` 机械发现本仓 `todo` 槽（排序 `priority DESC, level, seq, member_id`；任务需 `todo|doing`、deps 全 done、未 stale/archived、board enabled）；`claim <taskId> --member <id>` 显式领取槽；并发只有一个赢家。
  多方任务没有任务级 lease/token：`claim <id>` / `done <id>` 等不带 `--member` ⇒ exit 3 `member-required`；旧单方任务带 `--member` ⇒ exit 2 `member-unknown`。
- **槽级生命周期**：`heartbeat/progress/note/done/fail/block/release <id> --member <id> --token T`；token 按槽 fencing（跨槽/旧 token 拒绝；槽 `done` 同 token 重放幂等）。
  **停手规则（硬规则）**：worker 收到 `claim` 或 `claim --member` exit 3 ⇒ 立即停手，不做任何文件修改（不要继续执行、也不要向别人 handoff 同仓任务）。
  槽 `release`/回收：TTL 到期或本机 pid 已死超 5s 宽限（CLI 默认 `pid=NULL` 只按 TTL）⇒ 槽回 `todo`（保留 `attempt`）；仍有其它活跃槽则任务 `doing`，否则任务回 `todo` 并释放任务级锁。槽 `attempt >= max_attempts` ⇒ 槽/任务 `blocked`（`needs=member:<id> max-attempts:<n>`，通知一次）。
- **聚合门（部分完成不算 done）**：至少一个槽未 `done`/`failed` ⇒ 任务保持 `doing`，不通知、不发 `task.done`；全部槽 `done` ⇒ 任务 `done`，聚合 `gate=pass` 当且仅当任务 `acceptance` 非空且每槽 `gate=pass` 且每槽 `evidence` 非空，否则 `unverified`；终态通知/回调只在任务级聚合终态发一次。
- **fail-fast**：任一槽 `failed`（`fail` 或 `done --gate fail`）⇒ 任务 `failed`，其余活跃槽 `cancelled`（事件 `member.cancelled`），释放锁，通知一次。槽 `block` ⇒ 任务 `blocked`（`needs=member:<id>: <needs>`），其余活跃槽回 `todo` 并清 token；`unblock` 把 blocked 槽放回 `todo`；`retry` 重置全部槽（归档旧结果进 `retry` 事件 `detail.archivedResults`）；`cancel` 也接受 `--member <id> --token T` 命中槽 token。
- **读模型/发现**：`show/list/brief/指针` 仅对多方任务增量注入 `is_multi`/`members_total`/`members_done`/`members_open`/`members`（`members[]` 永不回显 token）；旧任务输出零变化。`list --cwd DIR` 返回「该 cwd 推导 board 的任务 + 在 DIR 有成员槽的任务」；`brief --cwd DIR` 计入本仓可领取的槽并展示 `members` 计数（`ready`/`next` 因此计入成员槽，但 **pump 暂不派发多方任务**，需手动 `claim --cwd` / `claim --member`）；指针在多方任务行追加 `members=done/total open=N`。
- **手动多仓流程与派发前预检（硬规则）**：多方任务用各仓 `claim --cwd <repoDir>`（机械发现本仓 `todo` 槽）或 `claim <id> --member <id>` 手动领取；worker 按停手规则处理 exit 3。任何人工/agent 派发（含 handoff/spawn 新会话）前，必须先 `taskboard show <id> --json` 确认 `state=todo` 且无活 lease/活跃槽（旧任务 `lease` 为空或已过期；多方任务所有槽均为 `todo`）；`doing` 任务只能复用原会话继续，不得 handoff/spawn 第二个 worker。
- **pump 边界**：**pump 暂只派发单方任务，多方任务用各仓手动 `claim --cwd` / `claim --member`**（`pump --once` 跳过带成员行的任务，不写 reservation）。
- **任务等级（`level`）**：`p0 > p1 > p2(默认) > p3`，与数值 `priority` 正交；可领取排序 = `priority DESC, level ASC, seq ASC`；`list --level pN` 过滤。
- **时效性（`due_at` / `expires_at`）**：创建/更新可给 ISO 8601 或 `YYYY-MM-DD`（按 UTC 00:00 归一；`none` 清空）。
  `due_at <= now` ⇒ `overdue`（只标记、仍可领取）；`expires_at <= now` ⇒ `stale`（**陈旧即失效**：`ready=false`，自动 claim 跳过、按 id claim 报 `task-stale`，`--force` 可越权；`update <id> --expires-at <when>` 续期）。
- **验收判据（`acceptance`）与完成门**：`create`/`update --acceptance TEXT` 写可执行验收判据（命令 + 期望，或可核实指针；≤4KiB）。
  `done` 的 `gate` 取值 `pass | fail | unverified`，**缺省 `unverified`**（未核实完成，`list`/`show`/指针/`brief` 都显式标记）；
  `--gate pass` 必须同时满足：任务有非空 `acceptance`、`--evidence` 非空、`--summary` 非空，否则 exit 3 `verification-required`；
  `done --gate fail` 仍把任务置 `failed`。`taskboard run` 在任务有 acceptance 时用 exit 0 作 evidence 记 `pass`，否则记 `unverified`。
- **进度与检查点（`progress_note` / `checkpoints_json`，schema v4）**：`progress --note` / `note` 把最新描述落到任务行（不只事件日志），`list`/`show`/指针文件都能读到。
  `progress <id> --token T --checkpoints '<JSON array>'` 替换式写入阶段检查点（元素至少 `id`/`title`/`status`，`status ∈ pending|doing|done|failed|unverified`，可选字符串 `evidence`/`commit`/`verifiedBy`/`at`；坏输入 exit 2 `invalid-checkpoints`）；事件审计记 `checkpoints`/`progress`/`note`。
- **交接可读事实（`brief`）**：`active[]` 除 `id/state/title/level/priority/acceptance` 外增量暴露 `progress`、`progress_note`、`attempt`、`last_error`、`needs`、`checkpoints`（解析后的数组；旧行/坏 JSON 回退 `[]`），`line`/计数保持兼容。
- **轮回已完成任务（`rotate` / archived）**：终态任务按保留策略移出活跃面 —— 只置 `archived_at`（不删行、不删 events）。默认每 board 保留最近 10 条且完成 >3 天才归档；`rotate --keep N` / `--older-than DAYS` 显式覆盖；`pump --once` 每拍按默认策略自动轮转（无候选零写盘）。默认 `list`/`brief`/`claim` 不含 archived；`show <id>` 仍可读，`list --archived` 才包含。
- **自动更新任务指针（`index` + `board_config.pointer_file`）**：生成块（`<!-- BEGIN generated:taskboard-pointer -->` … `END`）只由 `board.db` 现算（不含生成时间 ⇒ 重复 `--write` 幂等），块外逐字节不动；`index --check` 漂移/文件缺失 exit 1（门禁可用）。`config <board> --pointer-file F` 后，该 board 的每次状态变更（create/claim/progress/done/update/rotate/pump…）都在事务提交后自动刷新该文件（旁路，失败不影响板状态）。`index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]`。

## CLI 速查

```bash
taskboard create "修 X" --cwd . --acceptance "npm test rc=0" --spec-file brief.md [--dep t-...] [--lock repo:write] [--draft] [--key K] \
       [--level p0|p1|p2|p3] [--due-at ISO|YYYY-MM-DD] [--expires-at ISO|YYYY-MM-DD] \
       [--notify-session SID | --notify-label lane:L1]
taskboard list [--cwd .] [--ready] [--state S] [--all] [--level pN] [--due|--overdue] [--stale] [--archived] [--json]
taskboard update <id> [--level pN] [--priority N] [--due-at WHEN|none] [--expires-at WHEN|none] [--title T] [--acceptance TEXT]
taskboard rotate [--board B|--cwd DIR] [--keep N] [--older-than DAYS]
taskboard index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]
taskboard show <id> [--json]
taskboard claim [--cwd .] [--role worker] [--ttl 30m] [--wait 30] [--pid N] [--json]
taskboard heartbeat <id> --token T [--ttl 30m]
taskboard progress <id> --token T --percent 40 --note "跑了一半"
taskboard progress <id> --token T --checkpoints '[{"id":"k0","title":"读规格","status":"done","evidence":"report.md"},{"id":"k1","title":"移植","status":"doing"}]' 
taskboard done <id> --token T --gate pass --summary "..." --evidence "..."     # 缺 acceptance/evidence/summary ⇒ 拒收；gate fail ⇒ 任务 failed；缺省 gate=unverified
       [--notify-session SID | --notify-label lane:L1]   # 可覆盖任务上的订阅目标
taskboard fail <id> --token T --error "..."      # 或 block --needs "..." / release
taskboard dep add <id> <depId>                   # 增量加依赖（查环） / dep rm
taskboard resource set <key> <capacity> ; taskboard resource list
taskboard config <board> --max-parallel N | --enabled|--disabled | --pointer-file F|none
taskboard create "跨仓任务" --cwd /repoA --acceptance "两侧测试全绿" \
       --members '[{"id":"a","cwd":"/repoA"},{"id":"b","cwd":"/repoB","role":"worker","acceptance":"npm test rc=0"}]' \
       --lock repo:write:a --lock repo:write:b
taskboard member add <id> <memberId> --cwd DIR [--role R] [--acceptance TEXT] [--lock K]... [--max-attempts N]
taskboard member rm <id> <memberId> ; taskboard member list <id>
taskboard claim --cwd /repoB --json              # 本仓机械发现槽；或 claim <id> --member <memberId>（exit 3 ⇒ 立即停手，不做任何文件修改）
taskboard progress <id> --member <memberId> --token T --percent 40 --note "..."
taskboard done <id> --member <memberId> --token T --gate pass --summary "..." --evidence "..."
taskboard fail|block|release <id> --member <memberId> --token T ...
taskboard cancel <id> [--member <memberId>] --token T | --owner O | --force
taskboard run --cwd . -- <cmd...>                # claim→注入 TASK_ID/TASK_ATTEMPT/TASK_TOKEN→跑→done/fail
taskboard pump --once [--dry-run] ; taskboard reap ; taskboard brief
taskboard boot [--tick boot|schedule|all] [--dry-run] [--json] [--config F] [--state F] [--wait-ready 60s] [--desktop-grace 5m] [--port N]
```

`--json` 成功 `{ok:true,...}`，失败 `{ok:false,reason,message,exitCode}`；人类输出带标签头
`【pi:taskboard:task】 id=... attempt=... token=...`。

## pump（机械派发）与跨项目

- `taskboard pump --once` 是纯脚本，不常驻；systemd user timer 每 15s 调一次（`Type=oneshot`；单实例用 `flock`）。
- **多方任务不在 pump 派发范围内（Phase 3 前）**：pump 暂只派发单方任务（无 `task_members` 行），多方任务由各仓用 `claim --cwd` / `claim --member` 手动领取（`brief --cwd` 的 `ready` 会计入成员槽，但 pump 不派发它们；`ready` 非零时需手动 claim）。
- 流程：reap → 选 ready 任务并检查允许列表/板级/全局/每小时 spawn 配额 → 事务内写 `reserved` + reservation token（TTL 5 min）→
  调 `pi-peer-agent --cwd <目标项目> --source auto --kickoff-file <brief> --goal ... --json`。
- **失败三分支**：成功保留 `reserved` 等 worker 携带 token `claim --reserve <token>`；可重试/不可重试失败都删 reservation 回 `todo` 并写 `queue_reason`（不丢任务）；
  其中可重试/容量类失败写 `queue_reason=spawn:<reason>@<epochMs>`（60s 冷却窗内 pump 跳过且零写盘/零 event，到期后重派；手工 `claim` 不受冷却影响）；
  调用超时按未知处理、保留 reservation 到 TTL，不立刻重投。
- 完整 brief 落盘 `briefs/<task>-a<attempt>.md`（含任务说明/验收判据/执行约定/心跳截止时间）；派发给 worker 的 kickoff 只发短指针（`【pi:taskboard:task】 id/attempt/reservation` + `先读 <briefFile>（或 taskboard show <id>）` + `claim <id> --reserve <token>` 等必要指令，保留 **「claim 返回 exit 3 ⇒ 立即停手，不做任何文件修改」**；fencing 只护 DB 写盘，不护工作区副作用）。spawn 走 `--kickoff-file briefs/<task>-a<attempt>.kickoff.md`，复用走 `--follow-up` 同一个 kickoff 文本。
- **复用同 cwd 空闲真·平级会话（优先于新建）**：pump 先经 `mailbox-send --list --json` 看名册；同 cwd 且有 `sessionId`、非 `self`、非子代理 run 归档、**非自动化托管会话**（`boot:true` / `bootSession` 非空）、**未在 taskboard 历史里出现过**（不曾创建任务、不曾被派发/claim/占用租约，即“已发过一次的不活跃会话/专门调度的 agent”一律不复用）、**未在 spawn ledger 记录里**（`<agentDir>/state/session-spawn/spawns/` 的 `sessionId`：`spawn_peer_session` 拉起的常驻 planner/peer、交接与其他专门拉起的会话一律不复用）、
  且 **`busy === false`（缺失/未知不当作空闲）** 的会话优先投递 `mailbox-send --session-id <sid> --id taskboard:dispatch:<task>:<attempt>:<token8> --pin --follow-up <brief>`。
  成功则 reservation 只填 `worker_session_id`（`worker_pid=NULL`，回收只靠 TTL），同拍一个空闲会话只接一条任务（复用投递失败也会标记该会话本拍不再重试）；投递超时按未知保留 reservation、不回落 spawn；
  投递失败记 `pump.reuse_failed` 并回落到 `pi-peer-agent` spawn。`--dry-run` 不读名册、零副作用。
  幂等 id 的 `<token8>` 是本次 reservation token 前 8 位：同一 reservation 重放幂等不变，新 reservation 换新 id，避免读方 24h duplicate-id 静默扣件。
  独立会话判据只覆盖 `self` 与子代理 run 归档 `sessionFile`，不依赖进程后代探测（不可移植）。
- 复用/通知都是可丢旁路；板状态永远以 DB 为准。跨项目看图：任务上的 `--cwd` 指目标项目，pump 去那里拉 peer。
- 跨机不支持（DB 本机真源、`cwd` 必须本机存在）；跨机只按 TTL 的局限同样适用。

## 通知（可丢旁路）

- 订阅目标：`create --notify-session SID`（`mailbox-send --session-id`）或 `--notify-label lane:L1`（`--to`，形状按小写 `<ns>:<value>` 校验、原样透传）；
  二者都存进 `task_notify` 表（SQLite）；同时给时 session 优先。终态/blocked 动作（`done`/`fail`/`block`/`cancel`/`done --gate fail`/超 `max_attempts` 的租约回收）
  也接受同名 `--notify-session`/`--notify-label` 覆盖。
- 发送：`mailbox-send --session-id|--to <target> --from taskboard --id taskboard:<task>:<attempt>:<event>:v<version> --pin --follow-up <≤200 字摘要>`，
  事件名取 `done`/`failed`/`blocked`/`cancelled`；`<version>` 是写盘后任务的 `version`（retry/unblock 等会递增，避免同一 attempt 重复命中读方 24h duplicate-id 去重）。
  幂等 id 由读方去重，不重试。通知是同步调用：单次超时默认 `PI_TASKBOARD_MAILBOX_TIMEOUT_MS=15000`，最坏阻塞 = 该值（不累计重试）。
- **失败不影响板状态与退出码**：只记 `notify.failed` event（带 reason/exitCode/message）；成功记 `notify.sent`；无订阅目标则不调用 `mailbox-send`、不记 event。
- 边界：只经 `mailbox-send` CLI，不自己解析 mailbox 根 / 不读 presence。

## 回调（webhook 旁路，契约见 `docs/CALLBACK.md`）

- **配置入口（仅 env，不新增 SQLite schema/列）**：`PI_TASKBOARD_CALLBACKS`（JSON 数组/对象：`url` 必填，可选 `events`/`board`/`id`/`secret`/`token`/`timeoutMs`/`maxAttempts`/`retryBackoffMs`）或 `PI_TASKBOARD_CALLBACK_URL` 单目标快捷方式（配 `PI_TASKBOARD_CALLBACK_{SECRET,TOKEN,TIMEOUT_MS,MAX_ATTEMPTS,RETRY_BACKOFF_MS}`）。空/未设 = 关（写路径零额外查询、零审计）。
- **事件**：`create→task.created`、`claim→task.claimed`、`progress/checkpoints/note→task.progressed`、`done→task.done`、
  `failed→task.failed`、`blocked→task.blocked`、`release/lease.reaped/reservation.expired→task.released`、
  `unblock/retry→task.reopened`、`cancelled→task.cancelled`；`update/rotate/dep.*` 不投递；幂等重放不写新 event ⇒ 不重复投递。
- **载荷**：`POST` JSON `{schema:"taskboard.callback.v1", id, event, rawEvent, emittedAt, board, task, actor, detail}`；
  头 `X-Taskboard-Event`、`X-Taskboard-Delivery`（幂等键）、`X-Taskboard-Timestamp`；有 `secret` 时 `X-Taskboard-Signature: sha256=<HMAC(${timestamp}.${body})>`；有 `token` 时 `X-Taskboard-Token`。
- **超时/重试/幂等**：单次超时 `timeoutMs`（缺省 5000）；有界重试 `maxAttempts`（缺省 2，含首次），仅网络/超时/`408`/`429`/`5xx` 重试，
  间隔 `retryBackoffMs`（缺省 100）；重试复用同一 delivery id 与载荷（接收端按 delivery 去重）。
- **失败隔离**：写事务提交后同步投递；任何配置/网络/超时/审计异常都被吞掉，不改主流程状态/退出码。审计 event：
  `callback.sent`（成功）/ `callback.retry`（可重试失败且还有下次）/ `callback.failed`（最终失败或 `invalid-config`）；
  无配置/事件过滤/board 过滤不匹配 ⇒ 零请求零审计。**不落持久 outbox**（同步 + 有界重试 + delivery 幂等；强保证消费方以 DB/show 为准），不实现具体第三方集成。

## boot（开机/预约拉起会话；调度判定归本包）

`taskboard boot` 把「开机/预约按白名单拉起 hub 会话」的调度/判定从 hub 侧下沉到 pi-taskboard：
判定链、去重/配额状态、桌面闸门都在本包；hub 只留薄 HTTP 接口（`/v1/health`、`/v1/sessions`、
`/v1/workspaces`、`/v1/usage`、`POST /v1/sessions`）。

- **名单（boot-minimal，可选）**：`boot-list.txt`（默认与 `boot-sessions.json` 同目录；`PI_TASKBOARD_BOOT_LIST` 或 `--list-file FILE` 覆盖，`--no-list` 关闭）——日常只写项目别名：
  ```
  @at 2026-12-19T09:00          # 可选；缺省 = 下一个本地 09:00
  lob y700 pi-hub plugin cross-gate
  ```
  别名表 `boot-aliases.tsv`（同目录；`PI_TASKBOARD_BOOT_ALIASES` / `--aliases-file FILE` 覆盖）：每行 `<alias> <绝对路径>`；未在别名表时回退 `~/<name>`（须含 `.pi/boot/pointers` 或 `INBOX.md`）。
  名单是**运行期叠加**（不写回 `boot-sessions.json`）：`parseBootList` 展开成 `at` 项（带 `source:"list"`/`alias`，`maxAgeHours` 默认 720、`limits.kickoffsPerDay` 默认 20），与常驻条目合并后走同一判定链；
  同一 cwd 已有常驻 schedule 项时名单项标 `coveredBy:"permanent"` 并 `skip reason=covered`；同一 cwd 重复出现只留第一条（warn `list_duplicate`）。未知别名/坏时间/坏别名行/重复 `@at` ⇒ 退 2 并报 `boot-list.txt line N: …`（fail-closed，不静默跳过）。
  名单文件不存在 = 空（向后兼容）。`--dry-run` 输出 `list` 信息与每项 `source`；对无可读 `pointers`/`INBOX.md` 的待拉起项打 `BOOT warn no-brief cwd=…`。
- 纯解析校验（供 hub boot-GUI 调）：`taskboard boot --validate [--json]` 只读 `boot-list.txt`/`boot-aliases.tsv`，不读 `boot-sessions.json`、不触网、不写状态；`--json` 输出 `{ok, errors:[{file,line,message}], warnings, sessions}`，坏名单退 2（errors 带行号），空/缺失名单退 0（不假红）。
- 配置（与 hub `boot-sessions.json` v1 完全兼容）：
  `{version:1, limits:{kickoffsPerDay?, costPerDayUsd?}, sessions:[{cwd, name?, model?, enabled?, maxAgeHours?, at?, every?, windowMinutes?, quota?/limits?}]}`；
  `enabled` **缺省为 `false`（默认关）**，只有显式 `"enabled": true` 才会被 boot 拉起；`boot-list.txt` 名单项是显式条目，按启用处理。
  `prompt` 字段 **deprecated**：仍可被解析（不报错），归一化为 `prompt:null` 并收集 `warnings:[{code:"prompt_deprecated", index, cwd, field:"prompt", message}]`，忽略不执行。
  路径：`PI_TASKBOARD_BOOT_CONFIG` > `PI_HUB_CONFIG_DIR/boot-sessions.json` > `~/.config/pi-hub/boot-sessions.json`；
  `--config FILE` 覆盖；坏配置/字段非法退出码 2 并报字段名。
- 状态（与 hub `boot-state.json` v2 完全兼容，可读 v1）：
  `{version:2, runs:{"<realCwd>|<tick>":ISO}, days:{"YYYY-MM-DD":{realCwd:{kickoffs:N}}}}`，只留最近 7 天。
  路径 `--state` >（`--config` 时同目录的 `boot-state.json`）> `PI_TASKBOARD_BOOT_STATE` > `<agentDir>/state/taskboard/boot-state.json`。
- tick 分工：`--tick boot` 只跑无 `at/every` 条目（带桌面闸门）；`--tick schedule` 只跑有 `at/every` 的条目（不过闸门）；`--tick all`（默认）都跑。
- 判定顺序与 skip reason（与 hub 一致）：schedule（`not_due` / `ran_recently` / `expired_at`）→ `covered`（名单项被常驻 schedule 覆盖）→ `disabled` → `inactive`
  → `missing_dir` → `live` → `expired`（`maxAgeHours`，默认 24h）→ `quota_kickoffs` / `quota_cost` → `too_many_live`。
  `at` 补跑上界 23h（闭区间），`windowMinutes` 默认 10（范围 1–120）；`every` 为 5 段 cron（本地时区）。
- 桌面闸门：只对 `boot` tick 生效；`--desktop-grace 5m` 时若 `systemctl --user is-active graphical-session.target` 在 boot+grace 前变为
  active ⇒ 整批 skip `desktop_present`；读不到 `/proc/stat btime` 只 warn（grace 从此刻起算）；`schedule/all` 带该参数只 warn 忽略；`--dry-run` 不等待。
- hub 端点：`PI_HUB_URL` 优先（原样去尾斜杠保留，不再经 URL 重写/补默认端口）；否则 `PI_HUB_CONFIG_DIR/listen.json`（`0.0.0.0`/`::` 归一回环）或 `http://127.0.0.1:6768`；`--port N` 覆盖端口；畸形 `listen.json` 端口且无覆盖时端点解析为未解析（fail-closed，不再回退 6768）。
  token：`PI_HUB_TOKEN` > `<configDir>/token`，请求带 `Authorization: Bearer <token>`。`--wait-ready 60s` 轮询 `/v1/health` 到超时。
- 建会话（单通道注入）：`POST /v1/sessions` **一律带 `boot:true`**，首轮由 pi-auto boot-brief 从项目 `.pi/boot/INBOX.md`/pointers 注入；
  不再调 `POST /prompt`、不 `DELETE` 会话、无 prompt 重试/promptFailed 分支（`prompt` 字段已废弃，只 warn+忽略）；
  响应 `boot` 回显缺失/`false` 只 warn（`boot_env=unsupported` / `boot_env=attached`）不 skip。
- 状态只在成功 `BOOT ok` 后写（dry-run / skip 不写）；写失败只 warn 不改退出码。
- 输出：非 JSON 一行一条 `BOOT ok id=... cwd=...` / `BOOT skip cwd=... reason=...` / `BOOT quota ...` / `BOOT warn ...`
  （含 `BOOT warn prompt_deprecated cwd=... index=... field=prompt ...`）；
  `--json` stdout 只有一个 JSON（含 `file/missing/dryRun/warnings/list/sessionsTotal/gate/liveBefore/willOpen/liveAfter/quota/opened/skipped`，`opened` 项 `prompt:null`，名单项带 `source:"list"`/`alias`），warn 走 stderr。
- 退出码：配置读不了 / JSON 坏 / 字段非法 / 用法错 = 2；其余（含全 skip）= 0。
- systemd user 单元模板：`systemd/taskboard-boot.{service,timer}`（`OnBootSec=90s`、`Persistent=false`、带 `--desktop-grace 5m`）与
  `systemd/taskboard-boot-schedule.{service,timer}`（`OnCalendar=*:0/5`、`Persistent=true`），替代旧的 `pi-hub-boot*.{service,timer}`。
  安装（本包不自动装/不停服务；模板与 timer **默认不启用**，`[Install]` 只是显式 enable 的目标）：
  `cp systemd/taskboard-boot*.{service,timer} ~/.config/systemd/user/` → `systemctl --user daemon-reload`；确认需要自动拉起后再显式执行
  `systemctl --user enable --now taskboard-boot.timer taskboard-boot-schedule.timer`。两单元 `Requires=pi-hub.service` / `After=pi-hub.service`。

## 环境变量与默认值

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_TASKBOARD_STATE` | `<agentDir>/state/taskboard` | 状态根（`board.db`、`briefs/`） |
| `PI_TASKBOARD_MAX_PARALLEL` | `0`（不限制） | 全局并发上限（含 reserved/doing；跨板，pump 与 claim 共用） |
| `PI_TASKBOARD_PUMP_BATCH` | `0`（不限制） | 单拍 pump 最多派发条数 |
| `PI_SPAWN_ALLOW_FILE` / `PI_TASKBOARD_ALLOW_FILE` | `PI_AUTO_AGENT_STATE/takeover/allow.json` > `<agentDir>/state/auto/takeover/allow.json` | pump 的 `--source auto` 允许列表（解析与真实路径比较与 pi-peer-agent 同式、fail-closed；`PI_TASKBOARD_ALLOW_FILE` 仅作本包测试覆盖） |
| `PI_TASKBOARD_PEER_BIN` | `pi-peer-agent` | pump 调用的 spawn CLI |
| `PI_SPAWN_MAX_PER_HOUR` | `0`（不限制） | pump 预检与 pi-peer-agent 共用的每小时 spawn 上限（read ledger） |
| `PI_TASKBOARD_MAILBOX_BIN` | `mailbox-send` | 通知与 pump 复用路径调用的 mailbox CLI（测试/覆盖用） |
| `PI_TASKBOARD_MAILBOX_TIMEOUT_MS` | `15000` | 单次 `mailbox-send` 调用超时（超时按未知/失败软处理） |
| `PI_TASKBOARD_CALLBACKS` | 无 | 回调目标 JSON 数组/对象（契约见 `docs/CALLBACK.md`）；空 = 关 |
| `PI_TASKBOARD_CALLBACK_URL` | 无 | 回调单目标快捷 URL（未设 `PI_TASKBOARD_CALLBACKS` 时生效） |
| `PI_TASKBOARD_CALLBACK_SECRET` / `PI_TASKBOARD_CALLBACK_TOKEN` | 无 | 回调 HMAC 签名密钥 / 共享 token |
| `PI_TASKBOARD_CALLBACK_TIMEOUT_MS` / `PI_TASKBOARD_CALLBACK_MAX_ATTEMPTS` / `PI_TASKBOARD_CALLBACK_RETRY_BACKOFF_MS` | `5000` / `2` / `100` | 单次回调超时 / 总尝试次数 / 重试间隔 |
| `PI_TASKBOARD_BOOT_CONFIG` | 无 | boot 配置覆盖（否则 `PI_HUB_CONFIG_DIR/boot-sessions.json` 或 `~/.config/pi-hub/boot-sessions.json`） |
| `PI_TASKBOARD_BOOT_STATE` | `<agentDir>/state/taskboard/boot-state.json` | boot 去重/日计数状态覆盖（`--state` 优先；`--config` 时默认跟随配置目录） |
| `PI_TASKBOARD_BOOT_LIST` | `<config 同目录>/boot-list.txt` | 名单文件覆盖（`--list-file` 同；`--no-list` 关闭） |
| `PI_TASKBOARD_BOOT_ALIASES` | `<config 同目录>/boot-aliases.tsv` | 名单别名表覆盖（`--aliases-file` 同） |
| `PI_HUB_CONFIG_DIR` / `PI_HUB_URL` / `PI_HUB_TOKEN` | `~/.config/pi-hub` / — | boot 读取 hub 端点与 token（`PI_HUB_URL` 优先于 `listen.json`；token 优先 `PI_HUB_TOKEN` 否则 `token` 文件） |
| `PI_HUB_MAX_LIVE` | `0`（不限制） | boot 的 `too_many_live` 上限（`<configDir>/settings.json` 的 `maxLive` 优先） |
| `PI_TASKBOARD_POINTER_FILE` | 无 | 全局指针文件覆盖：没有任何 board 配 `pointer_file` 时用它做自动刷新；`index` 未给 `--file` 时的兜底 |

`pi-taskboard` 还只读 `<agentDir>/state/session-spawn/spawns/` 统计近 1 小时 spawn 次数（与 `pi-peer-agent` 同口径：ledger 记录 `at` 落在 `[now-1h, now]` 且 `reused !== true`；坏文件跳过）。
`pump` 的允许列表（`allow.json`）不存在或目标 cwd 未启用 ⇒ 不派发（`queueReason=cwd_not_allowed`），但 agent 仍可手动 `claim`。

## 前置与安装

- 需要 Node ≥22.19（`node:sqlite` 在 Node 24 已实测；WAL 模式）。
- `pump` 需要可用的 `pi-peer-agent`（hub 可达、目标 cwd 在 `allow.json` 启用）；工具/CLI 本身不需要 hub。
- systemd user timer 单元模板在 `systemd/taskboard-pump.{service,timer}`；模板默认不启用（本包不自动 enable）：装到 `~/.config/systemd/user/` 后 `systemctl --user daemon-reload`，确认要自动派发再显式 `systemctl --user enable --now taskboard-pump.timer`。
- boot systemd user 单元模板：`systemd/taskboard-boot.{service,timer}` 与 `systemd/taskboard-boot-schedule.{service,timer}`（需 hub 在跑；替代 `pi-hub-boot*.{service,timer}`；模板默认不启用，安装方式同上，确认需要再显式 `enable --now taskboard-boot.timer taskboard-boot-schedule.timer`）。
- 不依赖 `pi-orchestrator`；与旧插件并存时两者各自独立状态根，建议退役旧包后再启用 pump。

## 测试

```bash
npm test -w pi-taskboard     # 184 用例：新增 members.test.mjs 17 组（schema v6 迁移/v5→v6 幂等/v7 拒开、成员声明 fail-closed、槽 claim 并发唯一赢家、槽 token fencing/跨槽拒绝、部分完成不算 done、聚合门、fail-fast/block/unblock/retry/cancel（含 done 槽旧 token 拒收）、槽回收 TTL/pid-gone/max_attempts、任务级锁获取与释放、deps/并发上限按槽计、pump 跳过多方任务、通知/回调 member_id 与 task.member.*、扩展 member action、show/list/brief/指针只增量注入、touchSessionLeases 续租 doing 成员槽与非 doing 阴控、claim --board 忽略不可解析 cwd）；旧用例：验收判据/完成门（缺 acceptance/evidence/summary 拒 gate pass、缺省 unverified）、taskboard brief 暴露 acceptance/active/next marker 与 progress/progress_note/attempt/last_error/needs/checkpoints、progress --checkpoints 正负样例/替换式写入/事件审计、并发 claim 唯一赢家、token fencing、租约回收（含 CLI 无 pid 跨宽限不回收）、deps、资源锁、pump 三分支/allow 解析/ledger 配额、CLI/run、终态通知（假 mailbox-send 成功/失败/缺失/无目标/截断/重放/回收阻塞）、pump 复用空闲会话（假名册阴性控制/失败回落/超时未知/每拍单会话/失败会话同拍去重/幂等 id 去歧义/boot 与已派发调度会话不复用），pump 同拍并发分派（board max_parallel=N 同拍 N peer、global cap、dry-run 同口径），以及等级/时效（stale 不可领 + 续期）/progress_note/update/rotate（keep/older-than/幂等/archived 不可改）/pointer（生成块块外不变、--check 漂移与缺文件、dry-run 零写、自动刷新、幂等）/brief 计数/schema v1→v4 迁移（含 checkpoints_json 与幂等重开）；boot 调度（cron/at/23h 补跑、配额/状态 v1/v2、tick 分工/判定链/桌面闸门、enabled 缺省 false、假 hub fetch 与 CLI 接线）；扩展暴露契约（deferred/namespace、非 direct、action/参数集与 CLI 动词对齐、子进程早退、无 session_start 自动激活 tool_search/taskboard）与 pump kickoff 短指针 + 完整 brief 落盘可读；回调（假 HTTP 接收端：create/claim/progress/done/fail/block 签名投递与审计、done 重放不重发、失败隔离+重试复用 delivery id+接收端去重、超时不阻断主流程、4xx 不重试、非法配置/无配置/事件过滤/board 过滤阴控）
npm run typecheck -w pi-taskboard
```

## 已知限制

- **扩展不自动激活 `tool_search` / `taskboard`**：`taskboard` 工具是 `exposure:"deferred"`，扩展不再在
  `session_start` 调用 `setActiveTools`——工具面完全由用户/宿主决定（`--tools` 的收窄不会被本包覆盖）。
  需要发现该工具时由宿主 `tool_search`/`codemode` 按需加载，或由用户显式启用；`/board` 命令始终可用。
- 跨机共享 DB / NFS 上的 SQLite 锁不可靠 ⇒ 仅单机。
- 数据库 token 是协作式 fencing，不是访问控制；本机同用户任意进程可读 `board.db`。
- `cancel` 的创建者校验属提示性（`--owner` 可被调用方声明），单用户协作环境够用。
- `pump` 复用空闲会话只认名册里 `busy === false` 的会话（`busy` 缺失按未知，不当作空闲），并排除自动化 boot 会话、taskboard 历史里已参与过（创建/派发/claim/租约）的会话与 spawn ledger 记录的专门拉起会话（`spawn_peer_session` 的 planner/peer 等永不复用）；名册/投递均经 `mailbox-send` CLI，不自己读 presence 目录。
- 通知是可丢旁路：`mailbox-send` 失败/缺失/目标已换实例只记 event，不重试；最坏同步阻塞为 `PI_TASKBOARD_MAILBOX_TIMEOUT_MS`；需要投递保证请以 `taskboard show`/DB 为准。
- 回调（webhook）同样是同步可丢旁路：无持久 outbox，最坏同步阻塞 ≈ `maxAttempts × (timeoutMs + 子进程启动) + (maxAttempts-1) × retryBackoffMs`；需强投递保证时由接收端按 `X-Taskboard-Delivery` 去重并以 DB/`show` 为准。
- 平级会话判据不可移植：不探测进程后代关系，靠名册 `self` 标记 + 子代理 run 归档 `sessionFile` 覆盖。
- **多方任务成员槽（schema v6）限制**：任务级锁合并各槽 `locks`（不做成员级独立锁）；`retry` 重置全部槽（不支持只重试失败槽）；`run --member` 未实现；`pump` 暂只派发单方任务；多方任务 `claim --cwd` 只发现本机存在目录的槽（跨机不支持）；`member list`/`show`/`list`/`brief` 的 `members[]` 永不回显 token。
