# pi-taskboard

**机械任务领取栏**：用 SQLite 单一真源 + 原子领取租约（fencing token）+ 依赖门 + 命名资源互斥锁来管理任务，
替代 `pi-orchestrator` 的「先由编排 agent 规划整张 DAG 再 tick 派发」模型。

一句话：任务板是宿主机上的机械资源（类似 `build-slot` / `dev-lease`），**任何会话或脚本结算即用**，没有编排者角色。

## 入口

| 入口 | 说明 |
|---|---|
| 工具 `taskboard` | 一个多动作工具：`create / list / show / claim / heartbeat / progress / note / done / fail / block / release / promote / unblock / retry / cancel / dep / resource / config / brief / reap` |
| 命令 `/board` | 直接把参数转给 CLI（`/board list --ready`、`/board claim ...`） |
| CLI `taskboard` | `pi-taskboard/bin/taskboard.mjs`；`--json` 单行输出，退出码 `0` 成功 / `2` 输入非法 / `3` 前置不满足（无 ready/锁被占/token 失效/deps 未满足）/ `4` 存储或环境不可用 |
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
- **并发上限**：板级 `max_parallel`（缺省 2，`taskboard config <board> --max-parallel N`）、全局缺省 3；约束 pump 与 claim，`--force` 可越权并留 event。

## CLI 速查

```bash
taskboard create "修 X" --cwd . --spec-file brief.md [--dep t-...] [--lock repo:write] [--draft] [--key K]
taskboard list [--cwd .] [--ready] [--state S] [--all] [--json]
taskboard show <id> [--json]
taskboard claim [--cwd .] [--role worker] [--ttl 30m] [--wait 30] [--pid N] [--json]
taskboard heartbeat <id> --token T [--ttl 30m]
taskboard progress <id> --token T --percent 40 --note "跑了一半"
taskboard done <id> --token T --gate pass --summary "..." --evidence "..."     # gate fail ⇒ 任务 failed
taskboard fail <id> --token T --error "..."      # 或 block --needs "..." / release
taskboard dep add <id> <depId>                   # 增量加依赖（查环） / dep rm
taskboard resource set <key> <capacity> ; taskboard resource list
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
- 复用同 cwd 空闲会话 / 邮件通知是可选旁路；板状态永远以 DB 为准。跨项目看图：任务上的 `--cwd` 指目标项目，pump 去那里拉 peer。
- 跨机不支持（DB 本机真源、`cwd` 必须本机存在）；跨机只按 TTL 的局限同样适用。

## 环境变量与默认值

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_TASKBOARD_STATE` | `<agentDir>/state/taskboard` | 状态根（`board.db`、`briefs/`） |
| `PI_TASKBOARD_MAX_PARALLEL` | `3` | 全局并发上限（含 reserved/doing） |
| `PI_SPAWN_ALLOW_FILE` / `PI_TASKBOARD_ALLOW_FILE` | `PI_AUTO_AGENT_STATE/takeover/allow.json` > `<agentDir>/state/auto/takeover/allow.json` | pump 的 `--source auto` 允许列表（解析与真实路径比较与 pi-peer-agent 同式、fail-closed；`PI_TASKBOARD_ALLOW_FILE` 仅作本包测试覆盖） |
| `PI_TASKBOARD_PEER_BIN` | `pi-peer-agent` | pump 调用的 spawn CLI |
| `PI_SPAWN_MAX_PER_HOUR` | `4` | pump 预检与 pi-peer-agent 共用的每小时 spawn 上限（read ledger；真实瓶颈，需显式调高） |

`pi-taskboard` 还只读 `<agentDir>/state/session-spawn/spawns/` 统计近 1 小时 spawn 次数（与 `pi-peer-agent` 同口径：ledger 记录 `at` 落在 `[now-1h, now]` 且 `reused !== true`；坏文件跳过）。
`pump` 的允许列表（`allow.json`）不存在或目标 cwd 未启用 ⇒ 不派发（`queueReason=cwd_not_allowed`），但 agent 仍可手动 `claim`。

## 前置与安装

- 需要 Node ≥22.19（`node:sqlite` 在 Node 24 已实测；WAL 模式）。
- `pump` 需要可用的 `pi-peer-agent`（hub 可达、目标 cwd 在 `allow.json` 启用）；工具/CLI 本身不需要 hub。
- systemd user timer 单元模板在 `systemd/taskboard-pump.{service,timer}`；装到 `~/.config/systemd/user/` 后 `systemctl --user daemon-reload && systemctl --user enable --now taskboard-pump.timer`。
- 不依赖 `pi-orchestrator`；与旧插件并存时两者各自独立状态根，建议退役旧包后再启用 pump。

## 测试

```bash
npm test -w pi-taskboard     # 28 用例：并发 claim 唯一赢家、token fencing、租约回收（含 CLI 无 pid 跨宽限不回收）、deps、资源锁、pump 三分支/allow 解析/ledger 配额、CLI/run
npm run typecheck -w pi-taskboard
```

## 已知限制

- 跨机共享 DB / NFS 上的 SQLite 锁不可靠 ⇒ 仅单机。
- 数据库 token 是协作式 fencing，不是访问控制；本机同用户任意进程可读 `board.db`。
- `cancel` 的创建者校验属提示性（`--owner` 可被调用方声明），单用户协作环境够用。
- `pump` 复用已有会话/发 mailbox 通知尚未内置为自动分支（当前只走 `pi-peer-agent` spawn）；需要通知可另调 `mailbox-send`。
