# pi-taskboard

**机械任务领取栏（项目内事务驱动）**：用 SQLite 单一真源 + 原子领取租约（fencing token）+ 依赖门 + 命名资源互斥锁来管理当前项目任务。

- 仅作用于当前项目：任务板按 `cwd` 推导 board，不提供跨项目派发/调度，不提供跨仓库成员槽，不安装任何 systemd timer/service。
- 无后台定时器：所有状态变化都由显式事务动作（create/claim/progress/done/update/rotate/reap…）驱动；定时/唤醒交给 pi-auto 与其他插件。
- 既有状态根（`<agentDir>/state/taskboard/board.db`）与 schema v6 保持兼容。

## 入口

| 入口 | 说明 |
|---|---|
| 工具 `taskboard` | `exposure:"deferred"` + namespace：`create / list / show / claim / heartbeat / progress / note / done / fail / block / release / promote / unblock / retry / cancel / dep / resource / config / rotate / index / brief / reap / update` |
| 命令 `/board` | 直接把参数转给 CLI（`/board list --ready`、`/board claim ...`） |
| CLI `taskboard` | `pi-taskboard/bin/taskboard.mjs`；`--json` 单行输出。退出码 `0` 成功 / `1` 指针漂移（仅 `index --check`）/ `2` 输入非法 / `3` 前置不满足 / `4` 存储或环境不可用 |

## 核心语义

- **状态机**：`new`（待分拣）→ `todo` → `doing` → `done` / `failed` / `blocked` / `cancelled`；`release` / 租约回收 / `block` / `unblock` / `retry` 按表回退（旧库的 `reserved` 行仍可按 legacy 状态读取）。
- **可领取**：`state=todo` 且所有 `depends_on` 均 `done` 且未 stale；`claim --cwd` 按 `(priority DESC, level ASC, seq ASC)` 选第一个满足的。
- **原子与 fencing**：每次 claim 在 SQLite `BEGIN IMMEDIATE` 事务内完成「选任务 + 拿锁 + 写 lease」，并发只有一个赢家。任务保留 `attempt` 与 `last_token`；旧 attempt/旧 token 拒绝；`done` 同 token 重放幂等。
- **租约**：默认 `30m`（`--ttl`），`heartbeat` 续租；扩展在当前会话每次调用 `taskboard` 前自动续本会话租约；`taskboard run` 按 TTL/3 自心跳。回收判据 = TTL 到期，或本机 pid 已死超过 5s 宽限（`pidAlive` 核 `procStart` 防 PID 复用）；跨 host 只按 TTL。
- **doing 任务收口（token 丢失/子会话退出）**：`done <id> --force`（仍执行 `--gate pass` 的验收/证据/摘要门禁）与 `fail <id> --force` 可无 token 直接收口 doing 任务并释放 lease/locks（event 记 `forced` + 前 lease owner/session）；`claim <id> --force` 接管 doing 任务并重发 token（旧 token 立即失效，attempt+1，锁原样重绑；成员槽 `--member` 同理）；`release <id> --force` 把 doing 退回 todo（保留 attempt）；`retry <id> --force` 重置为 todo（attempt=0，清进度/结果）。无 `--force` 时各动作仍严格拒绝 doing/错 token。
- **资源互斥**：`create --lock key[:amount]`；`resource set <key> <capacity>` 设容量；claim 事务内校验并加锁，release/终态/回收时随 lease 一起删除。
- **资源约束（派发前预检）**：`create/update --require resource[:arg]` 声明可选约束（`cpu:8`、`mem:12G`、`device[:serial]`、`lockfile:PATH` 或按 board 注册的 `probe`）；claim 时检测不通过就跳过该任务（自动领取）或返回 exit 3 `resource-blocked`（显式领取），避免 worker 接到任务后干等。`probe set/list/rm` 注册仓内探针（exit 0=可用、3/75=忙、其余 fail-closed；stdout JSON `{ok,reason}` 可选），`check <id>` 单任务预检，`list --dispatchable` 过滤当前可派发任务；`--force` 可越权。详见 `docs/RESOURCE-CONSTRAINTS.md`。
- **并发上限**：板级 `max_parallel`（缺省 0 = 不限制；`config <board> --max-parallel N`）、全局 `PI_TASKBOARD_MAX_PARALLEL`；`--force` 可越权并留 event。
- **任务等级**：`p0 > p1 > p2(默认) > p3`；排序 = `priority DESC, level ASC, seq ASC`；`list --level pN` 过滤。
- **时效性**：`due_at` / `expires_at` 支持 ISO 8601 或 `YYYY-MM-DD`（UTC 00:00）；`due_at <= now` ⇒ `overdue`（只标记）；`expires_at <= now` ⇒ `stale`（`ready=false`，自动 claim 跳过；`--force` 可越权）；`update --expires-at` 续期。
- **验收判据与完成门**：`create/update --acceptance TEXT`；`done --gate pass` 必须同时有非空 `acceptance`、`--evidence`、`--summary`，否则 exit 3 `verification-required`；缺省 `gate=unverified`；`gate fail` 把任务置 `failed`。
- **进度与检查点**：`progress --note` / `note` 落 `progress_note`；`progress --checkpoints '<JSON array>'` 替换式写入检查点。
- **轮回归档**：终态任务按保留策略置 `archived_at`；默认每 board 保留最近 10 条且完成 >3 天才归档；`rotate --keep N` / `--older-than DAYS`；无候选零写盘。
- **任务指针**：`index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]` 生成标记块（`<!-- BEGIN/END generated:taskboard-pointer -->`），纯 DB 现算、幂等、块外逐字节不动；`config <board> --pointer-file F` 后状态变更在事务提交后自动刷新（旁路失败不影响板状态），自动刷新只更新已存在文件且只限变更 board，不重建已删除文件；显式 `index --write` / `config --pointer-file` 才新建。
- **指针位置（不写项目 `.pi/`）**：指针数据只存插件运行态：默认全局 `<stateRoot>/POINTER.md`，每 board 迁移位置 `<stateRoot>/pointers/<board>.md`（`stateRoot` = `<agentDir>/state/taskboard`，可由 `PI_TASKBOARD_STATE` 覆盖）。项目原生 `.pi/` 是 pi 配置目录，不再写入/创建；历史 `board_config.pointer_file` 指向 `<project>/.pi/taskboard-pointer.md` 时自动迁移到状态根（旧文件存在则只读复制块外文本，不改写/不删除旧文件），显式 `config --pointer-file` 指到项目 `.pi/` 返回 `invalid-pointer-file`。
- **通知与回调**：终态/blocked 可经 `mailbox-send` 通知 `--notify-session` / `--notify-label`（单次 best-effort 旁路，失败只记 `notify.failed`；无 outbox 重试/pump）；webhook 契约见 `docs/CALLBACK.md`。

## CLI 速查

```bash
taskboard create "修 X" --cwd . --acceptance "npm test rc=0" --spec-file brief.md [--dep t-...] [--lock repo:write] [--require cpu:8] [--require mem:12G] [--draft] [--key K] \
       [--level p0|p1|p2|p3] [--due-at ISO|YYYY-MM-DD] [--expires-at ISO|YYYY-MM-DD] \
       [--notify-session SID | --notify-label lane:L1]
taskboard list [--cwd .] [--ready] [--dispatchable] [--state S] [--all] [--level pN] [--due|--overdue] [--stale] [--archived] [--json]
taskboard update <id> [--level pN] [--priority N] [--due-at WHEN|none] [--expires-at WHEN|none] [--title T] [--acceptance TEXT] [--require resource[:arg]]...
taskboard show <id> [--json]
taskboard claim [--cwd .] [--role worker] [--ttl 30m] [--wait 30] [--pid N] [--json]
taskboard heartbeat <id> --token T [--ttl 30m]
taskboard progress <id> --token T --percent 40 --note "跑了一半"
taskboard progress <id> --token T --checkpoints '[{"id":"k0","title":"读规格","status":"done"}]'
taskboard done <id> --token T --gate pass --summary "..." --evidence "..." [--notify-session SID | --notify-label L]
taskboard done <id> --force --gate pass --summary "..." --evidence "..."   # 父会话收口子会话遗留 doing（无需 token）
taskboard fail <id> --token T --error "..." | block <id> --token T --needs "..." | release <id> --token T
taskboard claim <id> --force | release <id> --force | retry <id> --force   # doing 接管/退租/重置
taskboard dep add|rm <id> <depId>
taskboard resource set <key> <capacity> ; taskboard resource list
taskboard probe set <name> --cmd '<shell>' [--timeout 3s] ; taskboard probe list ; taskboard probe rm <name>
taskboard check <id>
taskboard config <board> --max-parallel N | --enabled|--disabled | --pointer-file F|none
taskboard rotate [--board B|--cwd DIR] [--keep N] [--older-than DAYS]
taskboard index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]
taskboard run --cwd . -- <cmd...>                # claim→注入 TASK_ID/TASK_ATTEMPT/TASK_TOKEN→跑→done/fail
taskboard reap ; taskboard brief [--board B]
```

`--json` 成功 `{ok:true,...}`，失败 `{ok:false,reason,message,exitCode}`；人类输出带标签头
`【pi:taskboard:task】 id=... attempt=... token=...`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_TASKBOARD_STATE` | `<agentDir>/state/taskboard` | 状态根（`board.db`） |
| `PI_TASKBOARD_MAX_PARALLEL` | `0`（不限制） | 全局并发上限（含 doing；跨板，claim 约束） |
| `PI_TASKBOARD_BUILD_SLOT_BIN` / `PI_TASKBOARD_MEM_SLOT_BIN` / `PI_TASKBOARD_DEV_LEASE_BIN` | `build-slot` / `mem-slot` / `dev-lease` | 内置 `cpu:` / `mem:` / `device:` 约束探针调用的二进制路径 |
| `PI_TASKBOARD_MAILBOX_BIN` | `mailbox-send` | 通知出口 CLI |
| `PI_TASKBOARD_MAILBOX_TIMEOUT_MS` | `15000` | 单次 `mailbox-send` 调用超时 |
| `PI_TASKBOARD_CALLBACKS` | 无 | 回调目标 JSON 数组/对象（契约见 `docs/CALLBACK.md`）；空 = 关 |
| `PI_TASKBOARD_CALLBACK_URL` | 无 | 回调单目标快捷 URL |
| `PI_TASKBOARD_CALLBACK_SECRET` / `PI_TASKBOARD_CALLBACK_TOKEN` | 无 | 回调 HMAC 签名密钥 / 共享 token |
| `PI_TASKBOARD_POINTER_FILE` | 无 | 全局指针文件兜底（自动刷新不新建缺失文件；落在项目 `.pi/` 时重定向到 `<stateRoot>/POINTER.md`） |

## 前置与安装

- 需要 Node ≥22.19（`node:sqlite`；WAL 模式）。
- 不依赖 systemd timer、不依赖 pi-peer-agent、不跨项目拉起会话；所有调度/定时/唤醒由 pi-auto 与其他插件负责。

## 测试

```bash
npm test -w pi-taskboard
npm run typecheck -w pi-taskboard
```

## 已知限制

- 跨机共享 DB / NFS 上的 SQLite 锁不可靠 ⇒ 仅单机。
- 数据库 token 是协作式 fencing，不是访问控制；本机同用户任意进程可读 `board.db`。
- 通知/回调都是可丢旁路；需要强投递保证时以 `taskboard show`/DB 为准。
- 任务板不内置任何定时器或后台进程；租约过期/任务归档只在显式事务动作读写时落账。
