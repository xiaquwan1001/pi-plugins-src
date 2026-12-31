# Taskboard 派发（push dispatch）设计

> 自动派发默认关闭，按 board 启用。`auto` 在启动前选择一种通道：能找到本地 Pi 就用 `headless`；否则有 `executeTool` 时选 `subagent`，没有时选 `peer`。选中不代表该通道已就绪，启动失败不会在同一次派发中改用另一通道。
> 项目派单和独立复核由获授权的派发方显式选本地 `--transport headless`。先确认自动补槽已关、候选范围和写入边界符合授权；`auto` 不保证只在本地执行。

## 1. 目标与非目标

### 目标
- **push 派发**：任务在 DB 里排队；只有 `todo` 且满足依赖/锁/约束/并发/未过期时才被派发，派发前不创建任何 worker。
- worker 先读派发文件，取得任务 ID、attempt 和本次派发编号；**不再 `claim` / `claim --wait`**。
- 派发是机械动作：`priority DESC, level ASC, seq ASC` 选任务 → 原子 reservation → spawn → 记录 runId/transport。
- 失败/超时/worker 失联能回滚、重试、释放锁，或按 `max_attempts` 终止。
- 与现有 claim 租约/fencing/deps/锁/约束/验收/回调/通知兼容；`claim` 保留为手动 fallback。

### 非目标
- 不做 goal/plan/编排 peer；路线由发任务 agent 自己拆成 tasks + `--dep`。
- 不做常驻 systemd timer / daemon。
- 不改成员槽（`task_members` 内部兼容面）；本批只做单方任务派发。
- 不默认做跨项目 peer 派发；`auto` 优先选择本机 `headless` 进程。

### 历史参考
旧 `pi-orchestrator`（已退役，git `707c37dc^`）只借思路/零件：
- spawn 失败分类与 cooldown；
- `recover` / `reap` 的 reservation/deadline/attempt 处理；
- 单任务 spawn 结果 runId 提取与 brief 落盘思路。

不恢复：goal/plan 文件、orchestrator peer、digest、mailbox 编排、独立 ledger。

## 2. 状态模型

现有手动路径保留：

```
todo --claim(worker 主动)--> doing --done/fail--> 终态
```

新增主路径：

```
todo
  └─ dispatch 事务：reservation
        └─ reserved（attempt+1, token, lease, 资源锁）
              ├─ spawn 成功 → doing（记录 run_id / transport / agent / worker pid / log_path）
              ├─ spawn 失败（non-retryable） → failed（释放 lease/锁）
              ├─ spawn 失败（retryable） → todo（cooldown；attempt 计入 max_attempts）
              └─ spawn 未知/超时 → 保持 reserved（dispatch_state=unknown）到 TTL，绝不重复 spawn
```

- `reserved`：已占位，正在拉起 worker（或拉起结果未知）。
- `doing`：已交给 worker；worker 用本次派发的 `--worker REF` 执行 `progress/heartbeat/done/fail/block`。headless worker 的 lease `pid/proc_start/host` 指向真实 worker 进程，异常退出由 reap `pid-gone` 回收。
- 资源锁在 reservation 事务内占用，终态/回退 `todo`/回收时释放（沿用现有锁语义）。
- worker brief 内不得出现 `claim` / `claim --wait` 指令。

## 3. 数据模型（schema v11，纯增量）

现有 `leases` 表增列（nullable，旧行兼容）：

```sql
ALTER TABLE leases ADD COLUMN transport TEXT;      -- headless | subagent | peer
ALTER TABLE leases ADD COLUMN run_id TEXT;         -- headless/subagent runId 或 peer sessionId
ALTER TABLE leases ADD COLUMN agent TEXT;          -- subagent agent 名（role 映射）
ALTER TABLE leases ADD COLUMN brief_path TEXT;     -- 本次 worker brief 落盘路径
ALTER TABLE leases ADD COLUMN dispatch_state TEXT; -- reserved | spawned | unknown | resumed
ALTER TABLE leases ADD COLUMN spawn_error TEXT;
ALTER TABLE leases ADD COLUMN log_path TEXT;       -- headless worker stdout/stderr 日志
```

`board_config` 增列：

```sql
ALTER TABLE board_config ADD COLUMN auto_dispatch INTEGER NOT NULL DEFAULT 0;
```

`tasks.model TEXT`（v11，可空）保存[显式启动模型](../README.md#指定派发模型)。`dispatch --model` 在预留时一并写入空值任务，预检后版本变化则取消本次预留。具体运行记录保存在 lease 和 events。

worker brief 落盘：

```
<stateRoot>/briefs/<taskId>-a<attempt>-<随机批次>.md
```

内容：task id/attempt/派发编号（不含租约值）、标题、目标/spec/acceptance/cwd、执行约定（不 claim、不等待、heartbeat/progress/done/fail/block 命令、禁止再派发子任务）。

新增事件：
- `dispatch.reserved`
- `dispatch.spawned`（同时映射 callback `task.claimed`；detail 带 transport/runId/agent/attempt）
- `dispatch.spawn_failed`
- `dispatch.spawn_unknown`
- `dispatch.reservation_expired`
- 现有 `claim` 留给手动 claim；`done/fail/block/release` 事件不变。

## 4. 派发判定与流程

### 4.1 可派发条件（全部满足才进入候选）
1. `state = 'todo'`，未 archived，board enabled。
2. 所有 `deps` 均 `done`。
3. 未 stale（`expires_at` 未到；stale 只标记不自动派发）。
4. 没有未到期的 spawn cooldown（`queue_reason` 形如 `spawn:<reason>@<epochMs>` 且 `now < until` 时跳过）。
5. `--lock` 资源容量可用（`locksAvailable`）。
6. `--require` 在写事务外经 `checkTaskConstraints` 预检通过。注册探针优先于同名内置项，按任务求值，不跨任务或调用复用。仅内置 `cpu`、`mem`、`device`（按名称和规格）、`lockfile`（按解析后的路径）在同批内共享观测，默认有效 5 秒。见[资源约束](RESOURCE-CONSTRAINTS.md#5-准入一致性缓存与时钟)。
7. 并发槽可用：
   - 板级 `max_parallel`（缺省 0 不限）；
   - 全局 `PI_TASKBOARD_MAX_PARALLEL`；
   - 活跃计数 = `doing + reserved`。
8. 本次 dispatch 预算未用尽（`--limit` / `PI_TASKBOARD_DISPATCH_LIMIT`，缺省 = 剩余槽）。

排序：`priority DESC, level ASC, seq ASC`。

### 4.2 单事务 reservation

对每个候选（`BEGIN IMMEDIATE` 内逐个）：

1. 重读候选，复核任务版本、约束内容、探针配置指纹、状态、依赖、期限、锁和并发槽。探针不在事务内重跑；任务或探针配置有变时跳过本次候选。
2. `attempt = attempt + 1`；生成随机 `token`。
3. task → `state='reserved'`, `last_token=token`, `queue_reason=NULL`, `version+1`。
4. 写入/更新 `leases`：
   - `owner = dispatcher identity`，`session_id = 派发者 sessionId`，`pid = 派发者 pid`
   - `claimed_at=now`，`heartbeat_at=now`，`expires_at=now + RESERVATION_TTL`（默认 5m）
   - `ttl_sec=RESERVATION_TTL`
   - `transport`（实际选定的 `headless`、`subagent` 或 `peer`）
   - `dispatch_state='reserved'`
5. 写入 `resource_locks`（沿用 claim 事务逻辑）。
6. 写 `dispatch.reserved` event。
7. 事务外以独占创建方式写入本次 brief（0600；写入失败按 spawn 失败回滚）。

一次 dispatch 最多选到剩余并发槽 / limit。

### 4.3 事务外 spawn

**headless transport（本地优先，不依赖 pi-subagents）**

- 本机 `pi` 二进制解析：`PI_TASKBOARD_PI_BIN` / `PI_PI_BIN` → PATH 中 `pi` → `<agentDir>/bin/pi`；找不到在 reservation 前报 `transport-unavailable`。
- 指定模型：显式加载随包的 [输入检查](../src/core/worker-model.js)，用 `--provider`、`--model` 分开传递，不把指针放进 argv。Pi 可能模糊匹配或临时生成未登记的 ID；worker 核对可用目录，派发方经一次性 IPC 核对实际 provider、ID、会话号。未确认（含超时或不兼容的启动器）不发指针，报 `model-not-applied`。确认后先提交绑定再交付；交付不明保留 doing 并报 `kickoff-unconfirmed`，不要重派。交接按同一规则先核验再换绑。
- 未指定模型时 detached 启动：`pi -p --session-id <runId> --name taskboard:<taskId>:a<attempt> "<指针消息>"`，cwd = `task.cwd`；`runId` 兼作 worker 可恢复 session id。
- 环境注入：`PI_TASKBOARD_WORKER=1`、`PI_TASKBOARD_TASK_ID/BOARD/ATTEMPT/RUN_ID`；清掉旧版 `PI_TASKBOARD_TOKEN`、继承的 `PI_SESSION_ID/FILE` 与 `PI_SUBAGENT_*` 子代理壳变量。
- 日志：`<stateRoot>/logs/<taskId>-a<attempt>.log`（追加，写 lease `log_path`）。
- 生命周期：spawn 成功即记 lease `pid/proc_start/host/session_id` 为 worker 进程；worker 正常用 CLI `done/fail/block` 收口；异常退出在 5s 宽限后由 reap 的 `pid-gone` 分支撤销绑定、保留锁待核对（不必等 30m TTL）。
- 失败三分支：启动失败（ENOENT/EACCES 等 non-retryable；其他 retryable）沿用统一分类；不会出现 subagent 工具面缺失。
- 启动检查/临时探测：用 `taskboard-launch-check`（固定 `--no-session`，默认 `custom.ustc-pool/deepseek-flash`，拒绝 gpt-6.3-astra/gpt-6.2-sol 录制模型），不要用默认模型直接 `pi -p --session-id tb-...` 跑探测——会被上游录成 0 轮卡片。

**其他可选通道（产品接口，不是项目派单指引）**

- `peer` 通过 [pi-peer-agent](../../pi-peer-agent/README.md#指定新会话模型) 和 Hub 启动平级会话，worker 同样使用本次派发编号，不再 claim。选择模型时传 `--model`，要求新版 CLI 及 Hub 确认。旧 CLI 拒绝参数不回退；声称成功却缺模型证据时按未知处理。
- `subagent` 无法在投递前核实模型，指定模型时在预留前跳过（`model-unsupported`）；仅在有 `ctx.executeTool` 和相应工具的扩展上下文中可实派。每单独立绑定 runner 的 run ID；缺 ID 时结果未知。该 ID 不是 Pi 会话 ID，后续新 run 也不继承旧租约。旧调用示例仅供追溯：在本仓查看 `git show e06e2c7a:pi-taskboard/docs/DISPATCH.md`。

**各通道的启动结果**

- spawn 成功：
  - 事务：task `reserved → doing`；lease `dispatch_state='spawned'`, `run_id`, `agent`；TTL 更新为 worker TTL（默认 30m）并重算 `expires_at`；写 `dispatch.spawned`。
  - `dispatched` 每项含 `taskId`、`attempt`、`transport`、`runId` 等。headless 的 `runId` 是 worker 会话 ID；`dispatch.spawned` 事件的 `detail.sessionId` 是派发者，`detail.reportSessionId` 才指向可查汇报的 worker。
- spawn 失败分类：
  - **non-retryable**（validation / unknown agent / bad args / task too large 等）→ task `failed`，写 `last_error`，释放锁/lease，event `dispatch.spawn_failed`。
  - **retryable**（并发上限 / runner 暂不可用 / 可重试错误）→ task 回 `todo`，`queue_reason='spawn:<reason>@<now+cooldown>'`（默认 60s），释放锁/lease；若 `attempt >= max_attempts` → `failed`；event `dispatch.spawn_failed`。
  - **未知/超时**：保持 `reserved` + lease `dispatch_state='unknown'`，等 reservation TTL 到期由 reap 处理（防重复拉起），event `dispatch.spawn_unknown`。

**验收**：保存实际回执。对 headless / peer，用 `taskboard show <id> --json` 对照本次 attempt、`task.report.session` 和工单结果（`events` 只列最近 20 条，租约释放后 `task.dispatch` 不再显示）。用 `taskboard report <id>` 查对应 worker 的正式汇报，按约定的 Git 版本、差异和验证结果验收；重试可能复用 attempt，不能沿用旧回执。

### 4.4 回收与重试（扩展 `reap`）
- 启动前确定没有发出请求，才允许回退预留。已经派发、启动结果未知、成功响应太迟、进程异常退出均不自动重发。`reap` 将过期或失联的派发记为 `review-required`，删除租约、保留资源锁和并发槽；即使没有用尽 attempt 也不重派。`reap --force` 对未知启动也只能冻结。
- 多方任务任一在途成员到期，会冻结同一锁组的全部在途成员。仅本机已退出且无共享锁的手动单人领取沿用自动重试或用尽后阻塞。v10 的 `lease.review_required` 事件记录代次，普通写入、轮换和强制操作均不能核销。请先统一所有写端版本，禁止混跑旧 CLI。
- 核销：用 `taskboard show <id> --json` 查 `task.review.eventId`、写者、进度、产物和原报告。核实原会话、本机进程及独立子作业均已退出；远端或未知结果不能仅凭 TTL、PID 消失或名册缺席放行。不能确定则保持冻结。
- 经授权的核对人在 CLI 执行 `taskboard review <id> --event <eventId> --owner <核对人> --evidence "退出证据"`。本机写者仍存活、旧事件、缺证据均拒绝。成功只解锁至 `blocked`，不补槽。再根据已有交付明确选择复验、`unblock` 或 `retry`。
- 原会话显式续接：`review-required` 且冻结原因为 `pid-gone`、原租约未到期时，同一 Pi 会话可在原工作区执行 `/board resume <id> --event <eventId>`（CLI `resume` 仅接受宿主内进程身份，独立 CLI 报 `host-required`）。写事务核对冻结事件号、attempt、无后续派发/交接/核销/取消/重试事件（通知事件除外）、唯一本机 headless 写者、原 PID 已退出、完整 session id 与会话文件头（id/cwd）一致、当前 cwd 一致、没有其他本地进程以写方式打开会话文件。成功后原子换绑新宿主 PID/proc_start，轮换 token 与 `--worker` 编号、同步资源锁 token，恢复 `doing` 并记录 `dispatch.resumed`；保留 attempt、进度、检查点、锁和通知目标，不新增派发、不重置预算。旧 PID 仍存活、租约到期、并发第二人、非 `pid-gone` 冻结或其他会话/目录一律拒绝，维持冻结走核销或重试。续接只恢复写入权，worker 仍须先核对断流前副作用，不能重放未确认操作。
- worker 正常 `done/fail/block` 校验绑定后：释放锁/lease，终态通知/回调沿现有逻辑。
- `progress` / `note` 成功且 token 匹配时顺带续租（刷新 `heartbeat_at/expires_at`）；`heartbeat` 仍保留。

### 4.5 配置与默认值
- `auto_dispatch` 默认 **0（关）**，按 board 用 `config --auto-dispatch on` 打开。
- env 可调：
  - `PI_TASKBOARD_RESERVATION_TTL_MS`（默认 300000）
  - `PI_TASKBOARD_SPAWN_COOLDOWN_MS`（默认 60000）
  - `PI_TASKBOARD_DISPATCH_LIMIT`（默认 0 = 剩余并发槽）
- 可重试的 provider 限流错误写 board 级短退避，避免同拍每个候选都撞一次。

## 5. Worker 契约与 brief 模板

本地 `headless` 和 `subagent` 的首条消息只给 `【pi:taskboard:task】` 阅读提示和 [handoff 共用的文件指针](../../pi-plugin-kit/src/kickoff.mjs)。不要用 `@文件`，Pi 会把正文直接展开。文件写入失败不启动；worker 读不到文件时停手报告。`peer` 仍把原文件交给 `pi-peer-agent --kickoff-file`，由它决定发指针还是全文，避免指针再指向指针。

[派发文件](../src/core/dispatch.mjs) 保留标题、角色、attempt、cwd、原始任务与验收判据。任务已绑定，无需等锁或依赖，不重领、不派单或启动子代理。绑定失效或非 `doing`，立即停手停止业务操作并报告；仅原会话因 `pid-gone` 冻结时可先 `show` 取 `review.eventId`，再在同一会话执行 `/board resume <任务ID> --event <冻结事件号>` 申请一次续接，成功后用新绑定 heartbeat 核验再继续，且先检查断流前副作用、不重放。

只在本次 Pi 会话的 bash 回报。文件在开头保留任务 ID，回报命令只列一次 `taskboard <动作> --worker <ref> [参数]`，无需再抄 ID。以下按动作代入：

- 进度兼续租：`progress` 加 `--percent N --note "..."`，仅续租用 `heartbeat`。只写备注可用 `note --worker <ref> "正文"`；若正文可能与任务 ID 混淆，用 `--note "正文"`。
- 通过验收：`done` 加 `--gate pass --summary "..." --evidence "..."`，可附 `--artifact`。
- 失败：`fail` 加 `--error "..."`；缺条件：`block` 加 `--needs "..."`。

**绑定校验**

- `--worker` 只接受上述动作和 `note`，不能与 `--token`、`--force`、成员或会话覆盖参数混用。`ref` 是公开编号 `a<attempt>-<随机批次>`，对应 `leases.brief_path`，不接受文件路径，不读外部文件。即使 `retry` 重置 attempt，新旧 brief 也不共用编号或路径。
- 兼容旧命令 `<动作> <id> --worker <ref> [参数]`。显式 ID 已存在时只检查该任务，绝不改投。省略 ID 或输入的 ID 不存在且恰好漏了一个字符时，CLI 用只读快照查找与派发编号、会话和运行环境完整匹配的唯一有效租约。无匹配、歧义、过期或无法读取时拒绝恢复。解析结果只用于定位任务，不代替写事务校验。
- 在写事务回收过期租约后，CLI 要求本次派发编号匹配，另核对 Pi bash 环境：`spawned` 的 headless / peer 的 `PI_SESSION_ID` 必须匹配 worker session 与 run，headless 还核对启动环境中的任务、attempt、run；使用 pi-subagents 时，单任务 `fresh` 后台运行要求子进程标记、会话 ID 与 `PI_SESSION_FILE` 的 `<runId>/run-0/session.jsonl` 布局；`resumed` 使用新编号，核对 `PI_SESSION_ID`/`PI_SESSION_FILE` 头与原会话及工作区一致，且当前进程祖先链包含续接事务绑定的宿主 PID（`/proc` 不可用或宿主不匹配即拒绝）。缺会话环境、不同布局或不同状态根均拒绝，不靠 task id 自动取用新租约。
- 绑定通过后仍校验 `tasks.last_token` 与活动 lease、doing 和 attempt。租约释放即解除绑定，无额外凭据文件需清理；手动 `claim` / `--token` 和同 token 完成重放保持原语义。此机制防旧 worker 误写，不防同用户篡改环境或数据库。
- `role` 是 brief 中的角色，不是权限隔离。仅可选的 `subagent` 通道映射 agent：`worker`→`worker`，`researcher`→`researcher`，`reviewer`→`reviewer`；未知 role 校验失败或 non-retryable 失败。
- brief 路径写入 lease/event，`show` 可查。
- worker 必须自行 `done/fail/block`；未收口由 lease TTL reap。

### Headless worker 交接

独立的 `pi -p` worker 到线、有授权的工作未完成且预算允许时，按 Auto 提示单独调用 `session_handoff({goal, brief, acceptance})`，不指定新模型。brief 交代实测、未提交改动、下一步、范围和剩余预算，不复制旧回报命令。已完成按原约定验收回报；不能把到线本身当作阻塞，也不允许再派单。需同一 Pi 中加载兼容的 Taskboard、Agent Handoff 和 Auto，且工具可用。手动认领、成员槽、peer、普通 print 和子代理没有此通道。

- [交接实现](../src/core/worker-handoff.mjs) 核对当前本机进程、cwd、Pi 会话、运行标记、派发编号、任务和有效租约。从数据库重建原指令和验收，附本次交接内容与新编号（不叠加历次 brief）。只给接班进程写一个文件指针，接手先按新命令 heartbeat，失败停手。自定义 Pi 启动器须保留 PID、接受 stdin 提示，且不能在空输入时自行执行任务。
- 旧会话在 `BEGIN IMMEDIATE` 内复核原绑定、任务版本和时限，原子换掉会话、PID、编号及内部租约值，按原 TTL 续租，记录 `dispatch.handoff`。不改变 attempt、进度、资源占用、派发方或回调目标，不产生另一次领取通知。日志仍按 attempt 追加。旧会话失去回报权限，只有最终接手者收口；`show`、`report` 和 `inbox` 跟随最新 worker。
- 事务提交后才经 stdin 写入指针。失败或竞争落败的进程收到空输入；提交后投递不明则旧会话也不得再写或重派。写入管道不证明接班模型执行成功；核查任务板、日志与实际产物，异常退出沿用 PID / TTL 回收规则。换手审计、标题或父会话关系均不是领取凭据。
- 与换手不同，`pid-gone` 冻结后的显式续接用 `/board resume` 原地恢复同一会话（见 §4.4），不启动新进程、不再派发；`touchSessionLeases` 对 headless/resumed 租约也只按已绑定的当前宿主进程 PID/proc_start 续租，不凭相同 session id 自动续租。

## 6. 触发面

1. **`taskboard` 工具新增 `action:"dispatch"`**（第一版机械入口，在 `execute(ctx)` 内取 `ctx.executeTool`）。
   - `dryRun` 返回 `wouldDispatch` 预览，不预留、不启动，但会执行约束探针。`dispatchLimit` / `--limit` 只限数量，不指定工单；实际结果看 `dispatched`、`queued`、`failed`、`skipped`。
2. **写后自动补槽**：
   - taskboard **工具写操作与 CLI 写操作共用同一入口**（`autoDispatchAfterWrite`）：`create/promote/unblock/retry/release/done/fail/block/cancel/update/run` 事务提交后，若该 board `auto_dispatch=1`，自动调用一次 dispatch 补满空闲槽（`auto` 优先 headless；headless 无需 `ctx.executeTool`）。
   - `create --draft`（工具 `draft:true`）只登记，不续租、不回收、不执行探针、不补槽，幂等重放亦然；即使有别的 ready 单也不触发预留或启动。显式 `promote` 后按普通写入处理。
   - 单次 `dispatch` 的通道不约束后续写入触发的补槽。`--dep` 只检查前置单是否 `done`，不检查 gate 和证据；需要复核后放行的后续工单不要提前进入可派队列。
3. **worker 完成后**：
   - headless worker 自行用 CLI `done/fail/block` 收口；完成后由同一 `autoDispatchAfterWrite` 机制按 deps/并发槽自动接力下一任务（`auto_dispatch=1` 时；无需父会话手动 dispatch），通知仍走现有 notify/callback 通道。
   - 本批不引入常驻 dispatcher / 独立 peer；worker 异常退出靠 lease TTL/pid-gone reap。
4. **CLI**：
   - `taskboard dispatch [--board B|--cwd DIR] [--model PROVIDER/ID] [--limit N] [--dry-run] [--transport headless|peer|auto] [--json]`
   - CLI 默认 `auto`，找不到本机 Pi 时选 `peer`。CLI 无 `executeTool`，不能实派扩展专属通道；预览不验证启动能力。
5. **配置**：
   - `taskboard config <board> --auto-dispatch on|off`（默认 off）。
   - `claim/claim --wait` 保留手动 fallback，文档标注新 worker 不使用。

## 7. 工具 / CLI / 读模型

- 工具 `taskboard`：
  - actions 增 `dispatch`；
  - 参数增 `dispatchLimit`、`dispatchProvider`（`headless|peer|subagent|auto`，缺省 `auto`）、`autoDispatch`（覆盖/读取配置）；
  - 描述改为“task queue + dispatcher”，明确正常路径是 dispatch、claim 是 fallback、worker 不 wait。
  - 扩展参数 schema 预算需同步上调并更新契约测试。
- CLI：
  - 新增 `dispatch`；
  - `list --dispatchable` 输出 `queue_reason` / 约束明细；
  - `show` 增 dispatch 读模型（transport/run_id/agent/brief_path/dispatch_state/spawn_error/log_path；不泄露 token）；
  - `brief` 增 queued 原因摘要；
  - `config --auto-dispatch on|off`。
- 回调/通知：
  - `dispatch.spawned` 映射 `task.claimed`；
  - 终态沿用 `notify_session/notify_label` 与 webhook 契约，更新 `docs/CALLBACK.md`。

## 8. 分阶段实施

### M1（最小闭环）
- schema v8 增量迁移（leases 列 + board_config.auto_dispatch）。
- dispatch 核心：候选选择、事务 reservation、brief 落盘、单任务 spawn（auto 优先 headless；subagent/peer 可选）、成功/失败/未知三分支、lease 更新。
- 工具 `action:"dispatch"` + board `auto-dispatch` 写后自动补槽。
- brief 模板；`progress/note` 续租；`reap` 补 `reserved` 过期处理。
- 文档修正：README / `docs/RESOURCE-CONSTRAINTS.md` / 工具描述明确 claim fallback + dispatch 主路径。

### M2（健壮性）
- spawn 失败分类/cooldown 表、board 级退避、attempt/max_attempts 终态化。
- `done/fail` 通知、callback 映射、`show/list` 读模型扩展。
- `peer` transport 接口与 CLI dispatch（CLI 实派 `subagent` 时明确拒绝）。
- 测试覆盖并发/竞态/未知态不重派。

### M3（headless 已完成；其余可选）
- ✅ headless/本地 runner transport：本机 `pi -p` detached worker（本地优先，无 pi-subagents / 无 hub 依赖），lease 记 worker pid/proc_start/run_id(session)/log_path，`pid-gone` reap。
- ⏳ 批量 `tasks[]` / 并行拉起优化（若需要）。
- ⏳ 常驻 dispatcher（如需）。
- ⏳ 更细的 timeout 重试/副作用判定；worker 退出码自动收口（当前靠 CLI done/fail 或 reap）。

## 9. 验收测试清单

1. deps 未满足 / lock 忙 / 约束不满足 / stale / 并发满：dispatch 不 spawn，任务留 todo 且 queue_reason 正确。
2. 两个并发 dispatch：同一任务只有一个 reservation / 一个 spawn。
3. 成功派发：本机 Pi 可用时 `auto` 选 headless 启动 `pi -p`（普通消息仅含阅读提示和指针，参数/env/brief 不含原租约值，brief 不含 `claim`/`--wait`），lease 记 runId/worker pid/log_path；可选的扩展通道另验角色映射、任务标签和 run ID 绑定。
4. worker 不 claim，在原运行内用 `--worker` 执行 progress/done/fail/block 成功；串单、旧编号、错运行、过期和旧 token 被拒。
5. spawn 非 retryable → failed + last_error + 锁释放；retryable → todo + cooldown 不立即重派；attempt>=max_attempts → failed。
6. 未知或迟到的启动结果到期后不允许重复派发。
7. `reap` 撤销过期绑定，保留锁与并发占用；按事件核销后才能放行。
8. `progress/note` 续租生效；heartbeat 仍可用。
9. CLI 实派扩展专属通道应报 `transport-unavailable`；`--transport peer` 用假 peer-agent 测成功/失败回滚；`--transport headless`/`auto` 用假 pi 测启动/env/日志/pid-gone。
10. schema v7→v9 幂等迁移（含 `leases.log_path`），旧任务/旧 lease 可读；typecheck 与扩展 schema 预算测试通过。

## 10. 决策记录
- 自动派发默认关：兼容现有手动 claim 流程，按 board opt-in。
- 可选的 `subagent` 通道每单独立绑定 run ID 和租约。手动领取可用 `claim --wait`。
- 规划路线由发任务 agent 自己用 `create --dep` 完成，不单开 orchestrator peer。
