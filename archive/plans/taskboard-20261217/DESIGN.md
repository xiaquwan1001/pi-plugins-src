# 任务领取栏（pi-taskboard）设计

> 2026-12-17。目标：用「机械任务板 + 领取租约 + 资源互斥锁」替代 pi-orchestrator 的 agent 驱动编排。
> 所有事实出处见本文件末尾「依据」；状态：设计稿（未实现）。
> 评审：researcher×2 事实调研 + reviewer 复核 = PASS_WITH_FIXES；P1/P2 findings 已并入本稿（attempt/last_token、锁归 lease、run 心跳、brief fail-stop、dep 动作、reservation 过期语义、reap 时机等）。

## 1. 为什么替换 orch

现 pi-orchestrator 的问题不是能力不足，而是**调度权绑在编排 agent 身上**：

- `orch_plan`/`orch_tick` 有角色闸门，必须由常驻编排 peer 调用；peer 不在/死了，账本静止（`extensions/pi-orchestrator.ts:308,356`）。
- 强制一次交整张 DAG，任务离开 `proposed` 后不能追加（`src/ops.mjs:51-106`）；worker 不能顺手建后续任务。
- 派发只在工具 execute 上下文里发生，CLI `/orch tick` 写死 `dispatch:false`（`src/cli.mjs:286`，`ops.mjs:340-379`）。
- 锁是 `mkdir` + 5s stale 删除（`ledger.mjs:43-76`），无 fencing token；提交只比 attempt 整数，存在 TOCTOU（`ops.mjs:548-566` vs `ledger.mjs:310-351`）。
- `delivered` 后租约清空，无 heartbeat/pid 判活；worker 死要等满 deadline（`reaper.mjs`）。
- 资源/并发只是扫账本现算，两个 tick 可超卖；writeScope 只 warning；与 build-slot/mem-slot/dev-lease 无接口。
- `agent_end` 从最后一句文本自动判 done（`extensions/pi-orchestrator.ts:512-567`）。

**新原则**：任务板是宿主机上的机械资源，像 `build-slot`/`dev-lease` 一样由任何进程用 CLI/工具直接操作；真源只有一张 SQLite 表；agent 只做「干活」，不再有「编排者」角色，也不需要「先规划整张 DAG 再 tick」。

## 2. 架构分层

```
任意 agent / 脚本 / peer
   │  taskboard CLI（JSON/人类）  或  pi 工具 taskboard
   ▼
[机械核心]  SQLite(WAL) 事务：create / claim / heartbeat / progress / done / release / reap
   │        · 状态机 + deps 门 + token fencing + attempt CAS
   │        · 命名资源互斥锁（capacity 可配）+ 租约(pid/procStart/TTL)
   ▼
[无状态 pump]  systemd user timer 每 15s 调 `taskboard pump --once`（flock 单实例）
   │        · 只读 DB + 复用宿主预算读数；只做「reserved → spawn peer」
   ▼
[通道]  pi-peer-agent（跨/同项目拉起平级会话） + mailbox-send（通知/复用空闲会话）
```

边界：
- **板不重造硬件预算**：CPU/内存/设备分别归 `build-slot`/`mem-slot`/`dev-lease`（`host-budget/BUDGETS.md`）；板只做任务并发上限与命名锁，worker 在用时自己调 slots。
- **板不要求常驻 agent**：pump 是纯脚本；worker 拉起后自己 `claim`。空闲会话可选 mailbox 唤醒，但板状态变化不依赖任何 agent 在线。
- **任务拆解是 agent 工作，但不是前置仪式**：`create` 单条即可入板，任何 worker 可中途加任务/加依赖；先建一条概要任务、再边做边拆也合法。

## 3. 数据模型（`<agentDir>/state/taskboard/board.db`）

`node:sqlite`（本机 Node v24.22.0 / SQLite 3.53.4 已实测）；`journal_mode=WAL, synchronous=NORMAL, busy_timeout=5000, foreign_keys=ON`。所有写命令在 `BEGIN IMMEDIATE` 事务内完成，SQLite 单写者即机械互斥。

- `tasks`
  - `id TEXT PK`：`t-YYYYMMDD-<6hex>`（CLI 接受唯一前缀）
  - `board TEXT`（缺省由 `realpath(cwd)` 派生 `<basename>-<sha8>`，可显式指定）
  - `cwd TEXT`（目标项目绝对路径；跨项目任务填目标项目）
  - `title TEXT`、`spec TEXT`（brief 全文，或 `spec_path` 指向落盘文件；封顶 12KiB 便于直接进 brief）
  - `role TEXT`（`worker|researcher|reviewer`，仅路由/提示，不做工具面裁剪）
  - `state TEXT`：`new|todo|reserved|doing|blocked|done|failed|cancelled`
  - `priority INTEGER DEFAULT 0`、`seq INTEGER`（自增，先到先得次序）
  - `progress INTEGER 0..100`（缺省 0，仅展示/汇总）
  - `deps`（`task_deps(task_id, depends_on)` 表，创建时校验存在、无环）
  - `max_attempts INTEGER DEFAULT 3`
  - `attempt INTEGER NOT NULL DEFAULT 0`（每次 claim +1，租约删除后仍保留，用于 max_attempts 与旧 attempt 拒绝）
  - `last_token TEXT`（最后一次成功 claim 的 token；lease 删除后仍保留，用于完成幂等重放与旧 token 拒绝）
  - `version INTEGER`（每次状态写 +1，用于 CAS）
  - `idem_key TEXT UNIQUE`（可空；同 key 重放返回既有行）
  - `result_summary TEXT`、`result_json TEXT`、`last_error TEXT`、`needs TEXT`（blocked 原因）
  - `created_by` / `created_at` / `updated_at` / `finished_at`
- `leases`（每任务最多一条活跃租约）
  - `task_id PK`、`attempt INTEGER`、`token TEXT UNIQUE`（128-bit 随机，fencing token）
  - `owner TEXT`、`session_id`、`pid`、`proc_start`（`pi-plugin-kit.procStart`）、`host`
  - `claimed_at`、`heartbeat_at`、`expires_at`、`ttl_sec`
- `reservations`（pump 专用，防重复派发）
  - `task_id PK`、`token TEXT UNIQUE`、`attempt INTEGER`、`worker_session_id`、`worker_pid`、`reserved_at`、`expires_at`
  - 短租约，默认 5 min；只允许 worker 用该 token `claim`，过期回 `todo`。
- `resource_caps(resource TEXT PK, capacity INTEGER DEFAULT 1)`
- `resource_locks(resource TEXT, task_id, token, amount INTEGER DEFAULT 1, PRIMARY KEY(resource, task_id))`
  - **锁无独立 TTL，生命周期严格等于活跃 lease**：release/complete/fail/block/reap 时与 lease 同事务删除；heartbeat 只续 lease，锁随 lease 一起有效，不存在「任务还在跑、锁先过期」的窗口。
  - 任务可声明 `--lock key[:amount]`（缺省 capacity=1 即互斥锁）；claim 事务内校验 `SUM(active amount)+请求 <= capacity`；失败整笔回滚。
  - 只做板内命名互斥（如 `repo:foo:write`、`adb:P40Pro`、`port:8080`）；硬件额度仍归 slots。
- `events(id INTEGER PK AUTOINCREMENT, ts, board, task_id, attempt, event, actor, detail_json)`：append-only；替代 audit.log，`show`/`status` 读它。
- `board_config(board TEXT PK, max_parallel INTEGER DEFAULT 2, enabled INTEGER DEFAULT 1)`
- reap 时机：**写命令**在 `BEGIN IMMEDIATE` 事务内先 reap（同 dev-lease），`pump` 每拍显式 reap；只读 `list/show` 不写库、不抢写锁，只按 `expires_at` 现算展示（避免 15s pump 与高频 list 抢锁 exit 4）；`taskboard reap` 可显式调用。

## 4. 状态机与动作

```
new ──promote──▶ todo ──claim──▶ doing ──complete──▶ done
                  │  ▲              ├─fail────────▶ failed
                  │  │              ├─block───────▶ blocked ──unblock──▶ todo
                  │  └─release/reap─┘
                  └─reserve(pump)──▶ reserved ──claim(token)──▶ doing
                                        └─expire──▶ todo
任意非终态 ──cancel──▶ cancelled；failed ──retry──▶ todo（attempt 不清零）
```

- `new` = 新立项/待分拣（`create --draft`）；缺省 `create` 直接 `todo`，减少仪式。
- 可领取（ready）是**查询派生**：`state='todo'` 且所有 deps 均 `done` 且无活跃 reservation 冲突；deps 未满足仍留在 `todo`，`list --ready` 不显示，`show` 给 `waiting_on`。
- 终态 `done/failed/cancelled` 不可逆；续作请建新任务 `--deps <旧id>`。
- fencing 判据 = 任务当前 `(attempt, last_token)` 与活跃 lease 双匹配；只有 `doing` 才要求 token，`done` 的重放用 `(last_token, attempt)` 识别。
- 所有 `doing`/`reserved` 的变更必须带正确 token：
  - `claim` 前检查 `max_parallel`（见 §6），板内 `doing+reserved >= max_parallel` 时 exit 3 `max_parallel`（`--force` 可越权并在 event 记审计，缺省不启用）；reservation 过期/被替换时 `claim --reserve` 一律 exit 3，不退回普通 claim。
  - `heartbeat` 续租（TTL 缺省 30m，同时仅更新 lease）；扩展在当前会话每次调用 taskboard 工具时自动续本会话全部租约；`run` 内起 `ttl/3` 定时心跳并在退出/信号时自动 done/release。**纯 CLI worker 必须自行 heartbeat**。
  - `progress` 写 0..100 + note（落 event）。
  - `complete`：`--gate pass|fail`（沿用「gate fail ⇒ 任务 failed」口径），`--summary` ≤600 字符/6 行，`--evidence/--artifact`，`--result-file`；同 `(attempt, last_token)` 重放幂等返回既有结果；旧 attempt/旧 token 拒绝；`last_token` 是完成态唯一凭据。
  - `release` 回 `todo`（attempt 保留，last_token 保留直到下次 claim）；`block` 置 `blocked` 并释放租约与资源锁；`fail` 置 `failed`；`cancel` 可带 token 或由创建者 `--owner` 发起——单用户协作环境，**属提示性校验而非鉴权**。
  - 依赖可增量维护：`taskboard dep add <id> <dep>`（同事务查环/查存在）、`taskboard dep rm <id> <dep>`；worker 可中途给后续任务补依赖。
- 租约失效判据（唯一实现，照 `slot-core.bash:63-74`）：`expires_at<=now`；或本机 `pid` 已死超过 5s 宽限（`pidAlive(pid, proc_start)` 防 PID 复用）；无 pid/跨 host 只按 TTL。回收：释放锁→删 lease→任务回 `todo`→attempt 已增；超过 `max_attempts` 进 `blocked`（needs=`lease-expired:N`），不静默丢弃。

## 5. 机械接口（CLI 与 pi 工具同源）

包：`pi-taskboard`（新包，复用 `pi-plugin-kit`；CLI `bin/taskboard.mjs`，本机入口 `~/.pi/agent/bin/taskboard`）。动词与退出码与 `pi-orch`/slots 同风格：`0` 成功、`2` 输入非法、`3` 前置不满足（无 ready/锁被占/token 失效/deps 未满足）、`4` 存储/环境不可用；`--json` 单行 `{ok:true,...}` / `{ok:false,reason,message,exitCode}`，人类输出用于交互。

| 动作 | CLI | 说明 |
|---|---|---|
| 立项 | `taskboard create "<title>" --cwd . [--board B] [--spec-file f] [--role worker] [--deps id,..] [--lock key[:n]] [--priority N] [--draft] [--key K]` | 返回 id/state；幂等 key |
| 板面 | `taskboard list [--board B|--cwd .] [--state S] [--ready] [--all] [--json]`；`taskboard brief` | 一行/表；brief 写 logs 快照供 agent |
| 详情 | `taskboard show <id> [--json]` | 任务+deps+租约+锁+近期 events |
| 分拣 | `taskboard promote <id>` | `new → todo` |
| 领取 | `taskboard claim [<id>] [--board B|--cwd .] [--role R] [--ttl 30m] [--wait S] [--json]`；`--reserve <token>` | 无 id 时按 `(priority DESC, seq ASC)` 选第一个 ready 且锁可满足的任务；同事务拿锁；成功输出/注入 `TASK_ID/TASK_ATTEMPT/TASK_TOKEN` 与带标签头 `【pi:taskboard:task】 id=… attempt=… token=…`；无活 exit 3 |
| 进度 | `taskboard heartbeat <id> --token T [--ttl 30m]`；`taskboard progress <id> --token T --percent N [--note "..."]`；`taskboard note <id> --token T "..."` | 心跳/进度/备注 |
| 完成 | `taskboard done <id> --token T [--gate pass|fail] [--summary …] [--evidence …] [--result-file f]`；`taskboard fail <id> --token T --error …`；`taskboard block <id> --token T --needs …`；`taskboard release <id> --token T` | 状态收尾；token+attempt fencing |
| 依赖 | `taskboard dep add <id> <dep>` / `taskboard dep rm <id> <dep>` | 增量加/去依赖（查环） |
| 重开 | `taskboard unblock <id>` / `taskboard retry <id>` / `taskboard cancel <id> [--token T]` | 终态/阻塞重开与取消（创建者校验属协作提示非鉴权） |
| 包装执行 | `taskboard run --board B -- <cmd...>` | claim→注入 env→跑→按退出码 done/fail；适合脚本型 worker |
| 资源 | `taskboard resource set <key> <capacity>`；`taskboard resource list` | 命名互斥容量 |
| 机械清理 | `taskboard reap [--json]`；`taskboard pump --once [--dry-run] [--json]` | reap 自动前置；pump 见 §6 |
| 迁移 | `taskboard import-orch [--dry-run]` | 可选：把未终态 orch task 以 todo 导入；旧账本只读保留 |

pi 扩展只注册**一个**工具 `taskboard`（`action` 枚举覆盖上表；execute 直接调同一 core，**无任何角色闸门**）+ `/board` 命令。worker 也可完全不加载工具，用 CLI（peer/hub 拉起的会话无 env 注入也可用）。
会话身份缺省取 `pi-plugin-kit.sessionIdentity` + `process.pid` + `procStart`；声明 owner/session 可覆盖（外部脚本）。`session_start` 不自动 claim，只在有本 cwd ready 任务时给一行只读提示（可关）。

## 6. 机械 pump：唯一需要「派发」的地方

参考现成 `~/.pi/agent/bin/handoff-watch`（systemd timer + `--once` + flock + claim 文件 + 三态回滚）改成无状态 **`taskboard pump --once`**，timer 每 15s（`Type=oneshot`、`OnUnitActiveSec=15s`、`RandomizedDelaySec=5`、`Persistent=false`、`Nice=19`）。

每拍流程（全部幂等，状态落 DB）：
1. `flock` 单实例，非阻塞拿不到即退出 0。
2. reap；reap 过期 reservations。
3. 按 board 优先处理 ready 任务（deps done、无活跃 reservation、板/全局并发未满）：
   - **板级上限**：`board_config.max_parallel`（缺省 2），总上限缺省 3；读宿主事实时复用 orch 的 `budget.mjs` 口径（hub `maxLive` 以 settings 为准、同 cwd 活 peer ≤ `PI_SPAWN_MAX_PEERS_PER_CWD`、近 1h spawn ledger ≤ `PI_SPAWN_MAX_PER_HOUR`——**注意默认 4/h 是真实瓶颈**，需显式配置并在 `status` 暴露 `budget:*` 原因）。不做独占判断的硬件预算。
   - 事务内写 `reservations`（token + 5min TTL）；同一任务同一 attempt 的 brief 内容保持稳定（缓存原文）以便 hub 10min 内同 brief 可 dedupe；不同任务/不同 attempt 的 brief 必须含 taskId+attempt 以区分。
   - 调 `pi-peer-agent --cwd <realpath> --source auto --kickoff-file <tmp> --goal <≤200字> --json`（pump 不传 `from`，避免 `old_busy`/丢血缘）；brief 固定模板必含：`taskId + attempt + reservation token + heartbeat 截止时刻（now+TTL） + 先 claim 后干活的命令`，并写死失败约定：**「claim 返回 exit 3（含 reservation 已过期/被替换）⇒ 立即停手，不做任何文件修改，直接退出」**；长度 ≥40 字符 ≤32KiB（hub 硬闸）。fencing token 只护 DB 写盘，不保护旧 worker 的工作区副作用，所以 fail-stop 句是必须项。
   - 结果三分支：
     - 成功：写 `reserved`（worker sessionId/pid），等待 worker ack；
     - `retryable`（hub_unreachable/too_many_live 等）：删 reservation，任务回 `todo` + `queueReason`，退避重试；
     - 非 retryable（`quota`/`too_many_peer`/`cwd_not_allowed`/`invalid_input`）：删 reservation，保留 `todo` + `queueReason`，不丢任务；`--source auto` 需目标 cwd 在 `state/auto/takeover/allow.json` 白名单内（现网仅 lobcorp-remake-rs / y700-elden）。
     - 调用超时按**未知**处理：保留 reservation 到 TTL，不立即重投（CLI 可能已拉会话）；reservation token 每次随机，超时后重派 brief 会变化、**不会**命中 hub dedupe，只能靠「旧 worker claim 时 reservation 已过期 ⇒ exit 3 + fail-stop」拦住双跑；所以 reservation TTL 必须覆盖 spawn 的最坏耗时。
4. 同 cwd 已有空闲真·平级会话时：优先 `mailbox-send --session-id <sid> --id taskboard:dispatch:<task>:<attempt> --pin --follow-up <brief>`（不要依赖 `--reuse-live` 的复用路径，它不带幂等 id；`presence.busy` 缺失按未知不当空闲）；若希望自动新建，配置走 `pi-peer-agent`。复用路径可能拿不到 worker pid：reservation 只填 `worker_session_id`，其回收只靠 TTL（与 §4 一致）。目标项目若有人订阅，可另发 `--to <label>`，但 hub 拉起的会话无 env 注入，label 只能来自 `<cwd>/.pi/mailbox-target`。
5. 不自动做「任务拆解」；pump 只服务已存在任务。若无 peer 通道/白名单未开，pump 只写 `queueReason`，agent 仍可手动 claim（pull 模式）；`max_parallel`/全局上限同样约束 pull claim（`--force` 才可越过，见 §4）。

跨项目：任务可在 A 项目创建、`--cwd /path/to/B`，pump 去 B 项目拉 peer；完成写回同一全局 DB，创建者通过 `taskboard show` 或 mailbox 通知得知。跨机 v1 明确不支持（cwd 必须本机可 stat；DB 本机真源；跨机只按 TTL 的局限写进文档）。

## 7. 进度闭环与通知

- 真源 = DB；通知是可丢旁路：状态变化默认不通知；创建/订阅者可 `--notify-session <sid>` / `--notify-label <label>`，pump 或 CLI 在终态/blocked 时发
  `mailbox-send --session-id <sid> --id taskboard:<id>:<attempt>:<event> --pin --follow-up <≤200字摘要>`；
  失败/目标已换实例（`wrong-instance`）只记 event，不重试、不影响板状态。
- `taskboard list/show` 永远可现查；`brief` 一行摘要给 agent 做开场提示。无 digest 自动生成/无 `agent_end` 判 done（避免误报）。

## 8. 机械正确性：必须有的门禁与负向测试

- **并发 claim 唯一赢家**：30 个并发进程抢同一任务/同一资源锁 → 恰好 1 个 exit 0，其余 3；不同资源可并行。
- **token fencing**：错 token / 旧 attempt / 已 release / 已过期 → 零写盘 exit 3；完成同 token 重放幂等。
- **租约回收**：过期、死 pid（含 procStart 不匹配防 PID 复用）、跨 host 只按 TTL；回收后旧 token 失效；超 max_attempts 转 blocked 不消失。
- **deps**：未 done 不可 claim；环/未知 dep/自依赖创建拒绝；上游 failed 时下游 `show` 报 waiting_on。
- **资源锁**：多锁任务部分冲突时整笔回滚不泄漏；锁随 release/reap 自动释放；capacity>1 并行数正确。
- **幂等 create**：并发同 key 只 1 行；重放返回同 id；同 key 不同 payload 明确冲突（选定先写者胜 + exit 3）。
- **事务/溃点**：事务中途崩溃 SQLite 回滚；DB busy 超时 exit 4；损坏 schema 版本拒绝。
- **pump**：双 pump 并发只派一次；hub 不可达/429/quota/brief 过短过长的三态回滚；reservation 过期回 todo；worker 不 ack 不重复拉第二个；跨项目 cwd 不存在明确失败；`--dry-run` 零副作用。
- **判据自证**：每条判据在故意注入坏值/空夹具时必红（按 `criterion-self-proof`），空板/无 ready 必须 exit 3 而非假成功。
- 用 `pi-plugin-kit` 的 `pidAlive/procStart/sessionIdentity`、`agentDir`；不新增第二套路径/进程口径。

## 9. 迁移与退场

1. 新建 `pi-taskboard` 包（`src/{db,leases,resources,ops,cli,paths}.mjs` + `extensions/pi-taskboard.ts` + `bin/taskboard.mjs` + tests + README/CHANGELOG）。
2. 从 `settings.packages` 摘 `pi-orchestrator`（当前是 `npm:pi-orchestrator-plugin@0.2.0` 非本地包）；`pi-orchestrator` 仓保留只读/归档标注，不再作为调度入口。修改后 `pi -p --no-session` 冒烟（规则 29）。
3. systemd user unit：`taskboard-pump.service` + `.timer`（15s），默认 `--dry-run` 或 `enabled=0` 起步，白名单/配额确认后再开。
4. 文档/记忆更新：`registry.tsv`、本机 `README.md`、相关 skill（`subagent-dispatch` 里「多 lane 编排」提示改指 taskboard；`pi-orchestrator` 标注退役）。
5. 旧 orch 未终态任务可一次性 `import-orch` 成 todo；旧 goal 文件不删。

## 10. 已拍板（按评审修订后推荐值）与实现待定

已定：
- 包名/CLI：`pi-taskboard` / `taskboard`。
- `create` 缺省 `todo`（`--draft` 才 `new`）。
- 默认 TTL：doing 30m（扩展/`run` 自动续租，CLI worker 明文要求 heartbeat）；reserved 5m。
- fencing：任务保留 `attempt` + `last_token`；完成幂等按 `(attempt, last_token)`；锁 TTL 归 lease，不独立过期。
- 资源锁不镜像写 `build-slot/dev-lease`（板只做命名互斥，硬件额度由 worker 调 slots）；不做双写，后续若需强绑做单向适配器。
- 并发：板级 2 / 全局 3，约束 pump 与 claim（`--force` 可越权并审计）；`PI_SPAWN_MAX_PER_HOUR` 默认 4 是真实吞吐上限，需显式配置；pump 初期只对白名单 cwd 启用。
- 只读命令不 reap；reap 归写命令事务与 pump。

实现阶段再定：
- 板级 `max_parallel` 默认值按首次真机流量调；`--source auto` allow.json 白名单扩到哪些项目。
- `import-orch` 是否保留一次性命令（默认先只做只读 dry-run）。
- 是否给 `taskboard` 加 `--notify-label` 订阅（依赖各项目落 `.pi/mailbox-target`）。

## 依据

- `/home/xuqianhui/pi-plugins/pi-orchestrator/{README.md,src/*.mjs,extensions/pi-orchestrator.ts,test/*}`（失败模式行号见 §1）
- `/home/xuqianhui/pi-plugins/pi-orchestrator/src/{dispatch,budget,ops,ledger,protocol,reaper}.mjs`
- `/home/xuqianhui/host-budget/{BUDGETS.md,lib/slot-core.bash,dev-lease}`（锁/判活/退出码/预算边界）
- `/home/xuqianhui/pi-plugins/pi-peer-agent/README.md`、`src/{policy,state,spawn-api}.mjs`（spawn/复用/allow/配额/brief 硬闸）
- `/home/xuqianhui/pi-plugins/pi-mailbox/contract.md`、`bin/mailbox-send`（寻址/幂等/--pin/--follow-up）
- `~/.pi/agent/bin/handoff-watch` + `~/.config/systemd/user/pi-handoff-watch.{service,timer}`（pump 骨架）
- `~/pi-hub/pi-hub-server/src/{handoff,boot}.mjs`、`~/.config/pi-hub/settings.json`（hub 幂等/配额/maxLive）
- 本机实测：`node -v` = v24.22.0，`node:sqlite` 可用，SQLite 3.53.4。
- 调研记录：`.pi/agent/sessions/--home-xuqianhui-pi-plugins--/subagent-artifacts/outputs/call_e0a4c039131b5b90291ba4db/task-{1,2}.md`
