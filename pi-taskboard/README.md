# pi-taskboard

**机械任务领取栏**：用 SQLite 单一真源 + 原子领取租约（fencing token）+ 依赖门 + 命名资源互斥锁来管理任务，
替代 `pi-orchestrator` 的「先由编排 agent 规划整张 DAG 再 tick 派发」模型。

一句话：任务板是宿主机上的机械资源（类似 `build-slot` / `dev-lease`），**任何会话或脚本结算即用**，没有编排者角色。

## 入口

| 入口 | 说明 |
|---|---|
| 工具 `taskboard` | 一个多动作工具：`create / list / show / claim / heartbeat / progress / note / done / fail / block / release / promote / unblock / retry / cancel / dep / resource / config / brief / reap` |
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
- **并发上限（可设，决定同时跑几个 peer）**：板级 `max_parallel`（缺省 0 = 不限制，`taskboard config <board> --max-parallel N`，存 DB 下一拍即生效）、全局 `PI_TASKBOARD_MAX_PARALLEL`（缺省 0 = 不限制）、单拍批量 `PI_TASKBOARD_PUMP_BATCH`；pump 每拍对每条 ready 任务各拉起/复用一个 peer，同一拍最多派 `max_parallel` 个（`PI_TASKBOARD_MAX_PARALLEL` 为全局跨板上限）；约束 pump 与 claim，`--force` 可越权并留 event。
- **任务等级（`level`）**：`p0 > p1 > p2(默认) > p3`，与数值 `priority` 正交；可领取排序 = `priority DESC, level ASC, seq ASC`；`list --level pN` 过滤。
- **时效性（`due_at` / `expires_at`）**：创建/更新可给 ISO 8601 或 `YYYY-MM-DD`（按 UTC 00:00 归一；`none` 清空）。
  `due_at <= now` ⇒ `overdue`（只标记、仍可领取）；`expires_at <= now` ⇒ `stale`（**陈旧即失效**：`ready=false`，自动 claim 跳过、按 id claim 报 `task-stale`，`--force` 可越权；`update <id> --expires-at <when>` 续期）。
- **进度描述（`progress_note`）**：`progress --note` / `note` 把最新描述落到任务行（不只事件日志），`list`/`show`/指针文件都能读到。
- **轮回已完成任务（`rotate` / archived）**：终态任务按保留策略移出活跃面 —— 只置 `archived_at`（不删行、不删 events）。默认每 board 保留最近 10 条且完成 >3 天才归档；`rotate --keep N` / `--older-than DAYS` 显式覆盖；`pump --once` 每拍按默认策略自动轮转（无候选零写盘）。默认 `list`/`brief`/`claim` 不含 archived；`show <id>` 仍可读，`list --archived` 才包含。
- **自动更新任务指针（`index` + `board_config.pointer_file`）**：生成块（`<!-- BEGIN generated:taskboard-pointer -->` … `END`）只由 `board.db` 现算（不含生成时间 ⇒ 重复 `--write` 幂等），块外逐字节不动；`index --check` 漂移/文件缺失 exit 1（门禁可用）。`config <board> --pointer-file F` 后，该 board 的每次状态变更（create/claim/progress/done/update/rotate/pump…）都在事务提交后自动刷新该文件（旁路，失败不影响板状态）。`index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]`。

## CLI 速查

```bash
taskboard create "修 X" --cwd . --spec-file brief.md [--dep t-...] [--lock repo:write] [--draft] [--key K] \
       [--level p0|p1|p2|p3] [--due-at ISO|YYYY-MM-DD] [--expires-at ISO|YYYY-MM-DD] \
       [--notify-session SID | --notify-label lane:L1]
taskboard list [--cwd .] [--ready] [--state S] [--all] [--level pN] [--due|--overdue] [--stale] [--archived] [--json]
taskboard update <id> [--level pN] [--priority N] [--due-at WHEN|none] [--expires-at WHEN|none] [--title T]
taskboard rotate [--board B|--cwd DIR] [--keep N] [--older-than DAYS]
taskboard index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]
taskboard show <id> [--json]
taskboard claim [--cwd .] [--role worker] [--ttl 30m] [--wait 30] [--pid N] [--json]
taskboard heartbeat <id> --token T [--ttl 30m]
taskboard progress <id> --token T --percent 40 --note "跑了一半"
taskboard done <id> --token T --gate pass --summary "..." --evidence "..."     # gate fail ⇒ 任务 failed
       [--notify-session SID | --notify-label lane:L1]   # 可覆盖任务上的订阅目标
taskboard fail <id> --token T --error "..."      # 或 block --needs "..." / release
taskboard dep add <id> <depId>                   # 增量加依赖（查环） / dep rm
taskboard resource set <key> <capacity> ; taskboard resource list
taskboard config <board> --max-parallel N | --enabled|--disabled | --pointer-file F|none
taskboard run --cwd . -- <cmd...>                # claim→注入 TASK_ID/TASK_ATTEMPT/TASK_TOKEN→跑→done/fail
taskboard pump --once [--dry-run] ; taskboard reap ; taskboard brief
```

`--json` 成功 `{ok:true,...}`，失败 `{ok:false,reason,message,exitCode}`；人类输出带标签头
`【pi:taskboard:task】 id=... attempt=... token=...`。

## pump（机械派发）与跨项目

- `taskboard pump --once` 是纯脚本，不常驻；systemd user timer 每 15s 调一次（`Type=oneshot`；单实例用 `flock`）。
- 流程：reap → 选 ready 任务并检查允许列表/板级/全局/每小时 spawn 配额 → 事务内写 `reserved` + reservation token（TTL 5 min）→
  调 `pi-peer-agent --cwd <目标项目> --source auto --kickoff-file <brief> --goal ... --json`。
- **失败三分支**：成功保留 `reserved` 等 worker 携带 token `claim --reserve <token>`；可重试/不可重试失败都删 reservation 回 `todo` 并写 `queue_reason`（不丢任务）；
  其中可重试/容量类失败写 `queue_reason=spawn:<reason>@<epochMs>`（60s 冷却窗内 pump 跳过且零写盘/零 event，到期后重派；手工 `claim` 不受冷却影响）；
  调用超时按未知处理、保留 reservation 到 TTL，不立刻重投。
- brief 固定包含 `taskId + attempt + reservation token + 心跳截止时间`，并写明**「claim 返回 exit 3 ⇒ 立即停手，不做任何文件修改」**（fencing 只护 DB 写盘，不护工作区副作用）。
- **复用同 cwd 空闲真·平级会话（优先于新建）**：pump 先经 `mailbox-send --list --json` 看名册；同 cwd 且有 `sessionId`、非 `self`、非子代理 run 归档、**非自动化托管会话**（`boot:true` / `bootSession` 非空）、**未在 taskboard 历史里出现过**（不曾创建任务、不曾被派发/claim/占用租约，即“已发过一次的不活跃会话/专门调度的 agent”一律不复用）、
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
- 边界：只经 `mailbox-send` CLI，不自己解析 mailbox 根 / 不读 presence（不新增 mailbox 根读方，`docs/ownership.md` 读者表不变）。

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
| `PI_TASKBOARD_POINTER_FILE` | 无 | 全局指针文件覆盖：没有任何 board 配 `pointer_file` 时用它做自动刷新；`index` 未给 `--file` 时的兜底 |

`pi-taskboard` 还只读 `<agentDir>/state/session-spawn/spawns/` 统计近 1 小时 spawn 次数（与 `pi-peer-agent` 同口径：ledger 记录 `at` 落在 `[now-1h, now]` 且 `reused !== true`；坏文件跳过）。
`pump` 的允许列表（`allow.json`）不存在或目标 cwd 未启用 ⇒ 不派发（`queueReason=cwd_not_allowed`），但 agent 仍可手动 `claim`。

## 前置与安装

- 需要 Node ≥22.19（`node:sqlite` 在 Node 24 已实测；WAL 模式）。
- `pump` 需要可用的 `pi-peer-agent`（hub 可达、目标 cwd 在 `allow.json` 启用）；工具/CLI 本身不需要 hub。
- systemd user timer 单元模板在 `systemd/taskboard-pump.{service,timer}`；装到 `~/.config/systemd/user/` 后 `systemctl --user daemon-reload && systemctl --user enable --now taskboard-pump.timer`。
- 不依赖 `pi-orchestrator`；与旧插件并存时两者各自独立状态根，建议退役旧包后再启用 pump。

## 测试

```bash
npm test -w pi-taskboard     # 68 用例：并发 claim 唯一赢家、token fencing、租约回收（含 CLI 无 pid 跨宽限不回收）、deps、资源锁、pump 三分支/allow 解析/ledger 配额、CLI/run、终态通知（假 mailbox-send 成功/失败/缺失/无目标/截断/重放/回收阻塞）、pump 复用空闲会话（假名册阴性控制/失败回落/超时未知/每拍单会话/失败会话同拍去重/幂等 id 去歧义/boot 与已派发调度会话不复用），pump 同拍并发分派（board max_parallel=N 同拍 N peer、global cap、dry-run 同口径），以及等级/时效（stale 不可领 + 续期）/progress_note/update/rotate（keep/older-than/幂等/archived 不可改）/pointer（生成块块外不变、--check 漂移与缺文件、dry-run 零写、自动刷新、幂等）/brief 计数/schema v1→v2 迁移
npm run typecheck -w pi-taskboard
```

## 已知限制

- 跨机共享 DB / NFS 上的 SQLite 锁不可靠 ⇒ 仅单机。
- 数据库 token 是协作式 fencing，不是访问控制；本机同用户任意进程可读 `board.db`。
- `cancel` 的创建者校验属提示性（`--owner` 可被调用方声明），单用户协作环境够用。
- `pump` 复用空闲会话只认名册里 `busy === false` 的会话（`busy` 缺失按未知，不当作空闲），并排除自动化 boot 会话以及 taskboard 历史里已参与过（创建/派发/claim/租约）的会话（“已发过一次的不活跃会话/专门调度的 agent”永不复用）；名册/投递均经 `mailbox-send` CLI，不自己读 presence 目录。
- 通知是可丢旁路：`mailbox-send` 失败/缺失/目标已换实例只记 event，不重试；最坏同步阻塞为 `PI_TASKBOARD_MAILBOX_TIMEOUT_MS`；需要投递保证请以 `taskboard show`/DB 为准。
- 平级会话判据不可移植：不探测进程后代关系，靠名册 `self` 标记 + 子代理 run 归档 `sessionFile` 覆盖。
