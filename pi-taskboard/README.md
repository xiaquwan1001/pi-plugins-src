# pi-taskboard

**机械任务队列 + 派发器（项目内事务驱动）**：用 SQLite 单一真源 + push dispatch（预留/租约 fencing token）+ 依赖门 + 命名资源互斥锁来管理当前项目任务。

- 仅作用于当前项目：任务板按 `cwd` 推导 board，不提供跨项目派发/调度，每张卡只支持一个执行者，不安装任何 systemd timer/service。
- 无后台定时器：所有状态变化都由显式事务动作（create/claim/progress/advance/continue/done/update/rotate/reap…）驱动；定时/唤醒交给 pi-auto 与其他插件。
- 状态库 `<agentDir>/state/taskboard/board.db` 当前为 v11。首次**写入**会自动迁移旧库，0.13.0 及更早版本无法再开 v11。升级前暂停派发，核对所有派发方和在途 worker 的 CLI；试验请隔离 `PI_TASKBOARD_STATE`，不要降库。
- 依赖 [pi-workspace-sync 0.5.0](https://github.com/xiaquwan1001/pi-workspace-sync/tree/v0.5.0) 同步任务板的环境应暂缓迁移：该版只读到 v10，遇到 v11 会报告 `unsupported`，不会同步新任务。先确认同步端支持 v11，再启用新版写入。

CLI、扩展工具、`/board` 和核心查询只读打开 v9/v10/v11：`list/show/report/brief/inbox`、`resource list`、`probe list`、不带修改参数的 `config`、`index --check/--dry-run` 以及派发预检。缺库按空板查询，不建目录或表；按 ID 查不到返回 `task-not-found`。其他版本返回 `unsupported-schema`（退出 4，含实际和支持版本），不迁移。**`dispatch --dry-run`、`list --dispatchable`、`check` 仍可运行外部探针**，只读的是任务板，不是探针。`index` 默认写入，`ack` 写回执。

## 从 0.15.x 升级到 0.16.0

**破坏性变更，库仍为 v11，契约仍为 v2。** 暂停派发和自动补槽，先用旧写端处理以下两项，再一起切换 CLI、扩展和 worker。不要在执行期间替换旧 brief 指向的 CLI，也不要混用两版写端。

1. **成员槽只读。** 先用原写端收尾或核销旧多成员任务。新版保留旧槽、事件、锁和并发占用，不自动回收、轮换或转为单人任务。旧卡不进入 ready、领取或派发；指定旧卡写入或传成员参数会报 `members-retired`，`--force` 也不放行。其他单人卡照常工作；需要分工时每个执行者各建一卡，用 `--dep` 和 `--lock` 表达依赖和互斥。
2. **停止外发 Webhook。** 如有订阅，先确认下游不再依赖推送。保留原目标配置并用旧投递端排空或核对未决投递，停掉旧写端后移除 `PI_TASKBOARD_CALLBACKS`、`PI_TASKBOARD_CALLBACK_URL` 和相关配置。任一目标变量非空（包括 `[]`）返回 `webhook-retired`；库里还有 `pending` 或 `sending` 时返回 `webhook-pending`。两者都阻止整库写入（退出 4），不挡只读查询。新版不入队、不重发、不删历史；mailbox 通知和 `inbox/ack` 不依赖 Webhook。

可用只读连接在 v11 库核对，避免输出投递正文、目标或租约值：

```sql
SELECT DISTINCT t.id, t.state FROM tasks t JOIN task_members m ON m.task_id=t.id
 WHERE t.state NOT IN ('done','failed','cancelled') OR m.state IN ('doing','reserved','review-required');
SELECT state, count(*) FROM callback_outbox WHERE state IN ('pending','sending') GROUP BY state;
```

维护范围：主路径是本机 headless，保留手动领取、交接、过期冻结与核销。分轮推进复用原队列，不新增通道；注册探针可覆盖同名内置约束，不能静默忽略。

## 只读契约出口 `pi-taskboard/contract`

纯 Node（零宿主 import）：`inspectTaskboardClaims({ sessionId, pid, procStart }, { env, file, now, includeInactive })` 返回快照
`{ apiVersion, observedAt, available, status, reason, schemaVersion, supportedSchemaVersion, claims }`；
`listTaskboardClaims(...)` 返回 `claims`（默认只含有效项），`readTaskboardClaim(...)` 返回第一条或 `null`。
`readTaskboardClaims(targets, opts)` 按输入顺序返回每个目标的第一条或 `null`，同一批共用一次只读连接、版本检查、快照与观测时间；缺库或不支持的版本逐项返回 `null`。只读打开
`<stateRoot>/board.db`（不建库、不建表、不写库、不触发 reap/续租），来源 `leases` 的 doing/reserved 租约与
`task_members` 的 doing 成员槽。

- **有效性口径**：统一按 `opts.now`（缺省当前时间）判断，与任务板源侧 claim/reap 一致：任务必须存在、未归档、非终态；
  租约要求任务处于 `doing`/`reserved`，旧成员槽要求任务和槽均为 `doing`；源 `expires_at <= now` 视为到期。
- **返回字段**：默认只返回当前有效项；每项带 `observedAt`、`expiresAt`（租约/成员槽源到期时间）、`taskExpiresAt`、
  `ttlSec`、`valid`、`status`、`reason`、`matchedBy`（`sessionId`/`pid`）。诊断可显式传 `includeInactive: true` 获取
  非有效项及原因（`expired`/`released`/`terminal`/`archived`/`deleted`/`unconfirmed`/`pid-reuse`），不会混入默认认领。
- **匹配口径**：给了 `sessionId` 时只按 `session_id` 精确匹配，未命中不回落 PID（不跨会话认领）；仅在未给 `sessionId`
  时才允许按 `pid` 兜底，且两侧 `procStart` 都存在并相符才命中；缺失或 procStart 不符明确标为 `unconfirmed`/
  `pid-reuse`（默认不返回），不猜。`procStart` 相符的 PID 回退可命中数据库里带另一会话的历史租约行。
- **schema**：按源 DB `PRAGMA user_version` 识别，已知版本（含旧 v9 库）只读正常读取，不迁移不写库；未知更高版本返回
  `available:false, status:"unavailable", reason:"unsupported-schema"`，不建表不写库；缺库/坏数据对 list/read 仍
  fail-open 为 `null`/`[]`。
- **版本与消费方**：`TASKBOARD_CONTRACT_API_VERSION = 2`（新增有效性/观测/匹配字段、`includeInactive` 与
  `inspectTaskboardClaims`，并收严 PID 回退需 `procStart`；现有字段名保留，不为旧导出形状保留兼容分支）。供
  `pi-mailbox/tasks` 展示与 `--avoid-claimed` 路由使用。

## 入口

| 入口 | 说明 |
|---|---|
| 工具 `taskboard` | `exposure:"deferred"` + namespace：`create / list / inbox / ack / show / report / dispatch / claim / heartbeat / progress / note / advance / continue / done / fail / block / release / promote / unblock / retry / cancel / resume / dep / resource / probe / check / config / rotate / index / brief / reap / update` |
| 命令 `/board` | 直接把参数转给 CLI（`/board list --ready`、`/board claim ...`） |
| CLI `taskboard` | `pi-taskboard/bin/taskboard.mjs`；`--json` 单行输出。退出码 `0` 成功 / `1` 指针漂移（仅 `index --check`）/ `2` 输入非法 / `3` 前置不满足 / `4` 存储或环境不可用 |

## 分轮推进同一张卡

**本轮有可核验成果，但整单还有工作，用 `advance`，不用 `done` 或 `fail`。** 例如先复现并定位，再修复，最后跑回归。创建时指定可用轮数（含首轮），在规格里写清每轮要交付什么、整体范围和验收条件。

```bash
taskboard create "修复并发写入" --rounds 3 --lock repo \
  --spec "先复现定位，再修复，最后做并发回归。每轮保留日志和未测项。" \
  --acceptance "回归用例和原测试全部通过"
# 手动领取后；派发 worker 用本轮 brief 指定的 CLI 和 --worker REF 替换 <id> --token T
taskboard advance <id> --token T --intent deepen --percent 35 \
  --summary "已复现双写，尚未确认第二个写者" --evidence "logs/trace:42" \
  --next "追踪第二个写者；修复后待测并发提交和重启恢复"
taskboard list --intent deepen
taskboard show <id> --json
```

- `--intent` 是**下一轮的目的**：`continue`（待办）、`test`（待测）、`deepen`（需要深入）。另须给本轮摘要、证据（可重复）和具体下一步。摘要最多 1000 字符，三项合计 JSON 不超过 8 KiB。可选 `--percent 0..99`、`--checkpoints '<JSON array>'`，不传沿用原值。请把仍未解决的工作带入新清单，勿写凭据、旧回报命令或扩展任务范围。
- 先停止本轮写入和子作业。`advance` 原子记录成果，释放租约和锁，原绑定立即失效。**不会放行下游依赖。** 还有轮数时回 `todo`，沿用同一 ID、优先级、模型和验收条件，下一轮重新检查依赖、有效期、资源和并发。下一位从领取结果或派发文件读最新交代和检查点；`show --json` 的 `roundHistory` 单列最近 20 轮，不被日常进度事件挤掉。
- 默认不自动拉人。关闭自动补槽时，回队后通知订阅方，由派发方继续 `dispatch` 或手动领取。要自动接力，先核对**整板**待办和权限，再开启 `config <board> --auto-dispatch on`。之后 `advance` / `continue` 成功会触发一次常规补槽；可能先派别的卡。自动接力的中间轮不发完成通知。没有后台轮询。
- 轮数耗尽（包括未设轮数的单次任务）时，`advance` 转为 **`follow-up` 待确认**，通知订阅方，不再领取或自动派这张卡。派发方用 `inbox` 或 `list --state follow-up` 找回，核对成果、剩余预算和 `task.followup.eventId` 后执行 `taskboard continue <id> --event <事件号> --rounds 2` 再授权两轮。`ack` 只标已读；过时事件和派发 worker 自行加轮均拒绝。建单、加轮每次默认 1，范围 1..20；这是阶段上限，不是模型调用数或时间上限。提前整体验收通过就 `done --gate pass`，不必用满。
- 仍由自己做用 `progress`；仅会话到线但本轮未完，按[会话交接](docs/DISPATCH.md#headless-worker-交接)保留锁和同一 attempt；缺条件用 `block`，真实失败用 `fail`。重试不增加授权轮次。工具与 `/board` 同义，工具字段用 `rounds / intent / summary / evidence / next / event / expectedVersion`。

## 在原工作区找回派出的任务

`/board inbox`（CLI：`taskboard inbox`，工具：`action: "inbox"`）按发起工作区查进度，不要求原 session 仍在线。直接显示任务 ID、实际目录、worker 会话、进度或结果摘要、通知状态和可确认的回执。默认最近 20 条；`--recent 50 --offset 20` 翻页，`--all` 包括已确认和历史。可从其他目录用 `--cwd /原工作区` 查询，包括已经删除的临时工作区。不要用 board 名、目录前缀或最新会话猜归属。

```bash
# 在项目根操作。先确认自动补槽已关，候选任务、探针和本地派发均获授权。
rev=$(git rev-parse --verify HEAD) || exit 1
taskboard create "核对 UI" --scope-dir packages/ui --role reviewer \
  --spec "只读核对提交 $rev 的 UI 变更，不修改文件" --acceptance "报告提交号、核查项和证据"
taskboard dispatch --transport headless --limit 1 --dry-run --json
```

先核对 `wouldDispatch`。`--limit` 不指定 ID，预览不锁定队列。确认候选与授权一致后，才执行 `taskboard dispatch --transport headless --limit 1 --json`，记录实际派发回执。回到原工作区后：

```bash
taskboard inbox
taskboard show <任务ID> --json
taskboard report <任务ID>
# 核对本次 attempt、worker 回执、Git 版本和实际产物后，如有可确认的回执：
taskboard ack <inbox 给出的回执>
```

- `--scope-dir` / `scopeDir` 只向 brief 写入经 realpath 校验的子目录和切目录要求，**不是 chdir 或沙箱**。独立项目、独立 worktree 或需要自身项目配置时仍用 `--cwd`，交给该工作区运行。不改变 `list/claim/dispatch` 作用域，也不改 Pi 原生 `/resume`。独立拉 peer 时同理：默认留在当前工作区，在 kickoff 写清子目录。
- `create` 与显式派发在原事务事件内记来源目录；自动补槽不把上一位 worker 当新发起人。CLI 优先核对 Pi bash 的会话头与 ID，不能核实时退回调用目录。旧记录依靠任务目录、创建/派发/通知目标的完整会话 ID 与默认 bucket 中的头匹配（只读顶层未压缩 JSONL）。来源缺失、自定义存储或迁移后旧 ID 不可见时不猜。旧库已结束且无通知或已归档的任务默认只进历史，发送失败、离线排队除外。
- 可选的 `pi-peer-agent/history` 读独立 peer 和完成通知；缺包/旧版会明确提示仅有任务板。仅依据有记录的新建会话，不把复用投递当新会话。无通知且名册未见的独立 peer 在历史中；名册未见不等于完成。任务和独立完成观察是两种结果，peer idle 不能代替任务验收。用 `last_report` 按会话 ID 查独立 peer；`report` 对手动 claim 也支持查询当前领取会话的最后正式汇报（该会话可能承担多项工作，仍以任务证据为准）。
- `sent` / `queued` / `failed` 是**发送时**的观察，不是已读或当前队列状态。只有终态、阻塞、待确认续做、待核销或通知异常等可确认项带回执；`ack`（工具传 `id`）明示本工作区已核对本次结果，不验收、不改任务、不动 mailbox、不重发，不替其他工作区确认。重试即使复用 attempt 也不能拿旧回执确认新结果。收件箱与确认均不续租。查询不写板，无需通知成功或后台轮询。
- `review-required` 表示任务仍冻结。摘要列出核销事件号（JSON `reviewEventId`）和原因。**`ack` 仅标记本工作区已读，不释放锁或并发槽**。用 `taskboard show <id> --json` 查全部写者，按[核销步骤](docs/DISPATCH.md#44-回收与重试扩展-reap)确认退出后另行 `review`。核销后的 `blocked` 有新回执，不重复通知。
- 不要把 `pi-session-rehome` 放在派发或通知链中：它按目录迁移，会改会话头和恢复目录，不能按单个 worker 精选。仅在确实要整体迁移旧目录、检查 plan 并离线停写时使用；它不会修复任务板或 mailbox 的引用。

## 指定派发模型

用完整的 `provider/id`（ID 可再含斜杠），不要只在正文里指定。多模态任务选支持所需输入的对话模型；模型选择本身不增加附件或能力。**先确认写端已升级**：旧版 taskboard 可能忽略未知参数。旧工单不会从正文自动提取模型。

```bash
# 先确认目标板自动补槽已关闭；update 本身是写操作，启用补槽时可触发派发。
taskboard update <id> --model custom.ustc-pool/deepseek-flash
taskboard show <id> --json
taskboard dispatch --board <board> --transport headless --dry-run --json
```

- `create --model` 逐单保存，`update --model none` 明确清除。可改 `new/todo/follow-up/blocked/failed` 的单方任务；不改在途 worker。自动补槽、重试和已绑定 headless 交接沿用所选模型。
- `dispatch --model` 对本次选中的未指定任务，在预留事务中保存；不同模型的工单跳过并报 `model-conflict`。**它不是按 ID 或已有模型筛选**，也不会修改未预留任务。工具对应 `action: "create" | "update" | "dispatch"` 加 `model`；`/board` 同 CLI。
- `wouldDispatch[].model` 是计划，预览不验证模型目录。实派确认后才发送 kickoff；`dispatched[].model` 和 `task.model` 记录选择。省略时未指定的任务沿用旧行为。`subagent` 无法在投递前确认时跳过，显式选择 `headless` 或 `peer`。详见[通道检查](docs/DISPATCH.md#43-事务外-spawn)。
- 只约束启动模型，不限制手动领取者、会话后续切换、网关重试或上游路由。派发成功不是任务验收。

## 核心语义

- **[headless worker 交接](docs/DISPATCH.md#headless-worker-交接)**：有授权工作未完且预算允许，收到交接提示后单独调用 `session_handoff`。在同一任务和 attempt 内换绑新会话，保留进度、锁和通知目标，不必 `block` 或让主会话重派。验收看最新 `task.report.session`。
- **原会话显式续接**：本机 headless worker 因断流进程消失被 `pid-gone` 冻结、原租约未到期时，由同一 Pi 会话在原工作区执行 `/board resume <id> --event <eventId>`（或工具 `action:"resume"`）换绑新宿主进程；保留 attempt、进度、检查点、锁和通知目标，轮换 token / `--worker` 编号并记录 `dispatch.resumed`。旧 PID 仍存活、其他写者、租约到期、非 `pid-gone` 或发生后续派发/交接/核销/重试均拒绝；续接后先核对断流前副作用再继续。

- **状态机**：`new`（待分拣）→ `todo` → `reserved`（dispatch 预留）→ `doing` → `done` / `failed` / `blocked` / `cancelled`；`advance` → `todo` 或 `follow-up`；`release` / 租约回收 / `block` / `unblock` / `retry` 按表回退（旧库的 `reserved` 行仍可按 legacy 状态读取）。
- **可领取**：任务无成员槽，`state=todo`，所有 `depends_on` 均 `done`，且任务未 stale；`claim --cwd` 按 `(priority DESC, level ASC, seq ASC)` 选第一个满足的。
- **原子与 fencing**：每次 claim / dispatch reservation 在 SQLite `BEGIN IMMEDIATE` 事务内完成「选任务 + 拿锁 + 写 lease」，并发只有一个赢家。任务保留 `attempt` 与 `last_token`（读模型不回显 token/last_token）；旧 attempt/旧 token 拒绝；`done` 同 token 重放幂等。
- **租约**：默认 `30m`（`--ttl`），`heartbeat` 续租；扩展工具仅在普通写操作前自动续本会话租约（查询、`ack` 和建草稿不续租；headless/resumed 租约必须匹配当前绑定的宿主进程 PID/proc_start，不凭相同 session id 续租）；`taskboard run` 按 TTL/3 自心跳。回收判据 = TTL 到期，或本机 pid 已死超过 5s 宽限（`pidAlive` 核 `procStart` 防 PID 复用）；跨 host 只按 TTL。
- **Push 派发（dispatch，主路径）**：`todo` 且 deps 完成、未 stale、无 spawn cooldown、锁可用、约束通过、并发槽可用时，`dispatch` 机械选任务（`priority DESC, level ASC, seq ASC`）→ 事务 reservation（`attempt+1`、随机 token、锁、`dispatch.reserved`）→ 落 brief 到 `<stateRoot>/briefs/<taskId>-a<attempt>-<随机批次>.md` → 事务外拉起 worker：默认 `auto` 优先使用 **headless** 本地独立 `pi -p` 进程（`--session-id` 为 `run_id`、`--name taskboard:<id>:a<n>`、首条消息与 handoff 共用文件指针，不展开正文、detached、日志 `<stateRoot>/logs/<id>-a<n>.log`，注入 `PI_TASKBOARD_TASK_ID/ATTEMPT/RUN_ID/WORKER`，不传原租约值，不依赖 pi-subagents 或 Hub 服务；可用 `PI_TASKBOARD_PI_BIN` 指定 pi），另支持 `peer`（`pi-peer-agent` + hub）与[扩展上下文可选通道](docs/DISPATCH.md#43-事务外-spawn) `subagent` → 成功转 `doing` 并记录 lease `transport/run_id/agent/brief_path/dispatch_state/log_path`；headless 路径同时把 lease `pid/proc_start/host/session_id` 记成 worker 进程（死进程在 5s 宽限后由 reap 按 `pid-gone` 回收）；非重试失败 `failed`（释放锁/lease），可重试失败回 `todo` + `queue_reason=spawn:<reason>@<until>` cooldown，未知/超时保持 `reserved`（`dispatch_state=unknown`）到 TTL 等 reap，绝不重复拉起。worker 在本次 Pi 会话内用 brief 中的 `--worker REF` 执行 `heartbeat/progress/note/advance/done/fail/block`（`progress/note` 顺带续租），**不再 claim / claim --wait**；`claim`/`claim --wait` 保留为手动 fallback。启动前确认未发出的预留可回退；已派发或结果不明的预留到期进入 `review-required`。`show` 展示 `task.dispatch`（无 token，含 log_path）；`list --dispatchable` 输出 `queue_reason`/`constraint_check`；`brief` 提供 `queued` 原因摘要。
- **过期待核对**：过期即失去写板权。派发后失联、未确认退出的手动领取、有锁的领取回收时，保留锁和并发槽，撤销绑定。`show --json` 的 `task.review` 给出事件号、原写者与资源；`--force` 不能解锁。按[核销步骤](docs/DISPATCH.md#44-回收与重试扩展-reap)检查进程和子作业后再处理。升级时暂停派发并统一升级所有写端，旧版不认识此保护。
- **[派发 worker 绑定](docs/DISPATCH.md#5-worker-契约与-brief-模板)**：每次派发生成独立编号，编号本身不是凭据。CLI 在写事务内核对本机 Pi bash 的会话或子代理运行身份、本次派发编号、任务状态、attempt 与原租约。编号、会话或版本不匹配时停手报告，不改用 `--force`。租约值不写进 brief、子代理参数或 headless 环境。需 Pi 提供会话环境、派发方和 worker 共用状态根和兼容的 CLI。用 `taskboard heartbeat --worker REF` 核验绑定，无需抄写任务 ID。旧命令若漏写 ID 中的一个字符，仅当该 ID 不存在且本次运行唯一匹配有效绑定时才纠正。
- **自动补槽**：`auto_dispatch` 默认 **关**；`config <board> --auto-dispatch on` 打开后，**工具与 CLI** 写操作（`create/promote/unblock/retry/release/advance/continue/done/fail/block/cancel/update/run`）成功提交后调用一次 dispatch 补满空闲槽（`create --draft` / `draft:true` 及幂等重放除外）（本机 Pi 可用时优先用 headless，无需 `executeTool`；headless worker 用 CLI `advance/done/fail/block` 收口后按 deps/并发槽自动接力，无需父会话手动 `taskboard dispatch`）。`dispatchProvider` 缺省 `auto`：[启动前选择通道](docs/DISPATCH.md)，本地 Pi 优先；找不到时，有 `executeTool` 选 `subagent`，否则选 `peer`。只允许本机独立进程时，先确认自动补槽已关（单次通道选择不影响后续补槽），工具显式传 `dispatchProvider:"headless"`，CLI 用 `taskboard dispatch --transport headless`。CLI 无 `executeTool`，不能直接派 `subagent`。
- **doing 任务收口（token 丢失/子会话退出）**：`done <id> --force`（仍执行 `--gate pass` 的验收/证据/摘要门禁）与 `fail <id> --force` 可无 token 直接收口 doing 任务并释放 lease/locks（event 记 `forced` + 前 lease owner/session）；`claim <id> --force` 接管 doing 任务并重发 token（旧 token 立即失效，attempt+1，锁原样重绑）；`release <id> --force` 把 doing 退回 todo（保留 attempt）；`retry <id> --force` 重置为 todo（attempt=0，清进度/结果）。无 `--force` 时各动作仍严格拒绝 doing/错 token。
- **资源互斥**：`create --lock key[:amount]`；`resource set <key> <capacity>` 设容量；claim 事务内校验并加锁，正常 release/终态时释放；过期冻结期间保留。
- **资源约束（派发前预检）**：`create/update --require resource[:arg]` 声明可选约束（`cpu:8`、`mem:12G`、`device[:serial]`、`lockfile:PATH` 或按 board 注册的 `probe`）；dispatch/claim 时检测不通过就跳过该任务（自动派发/自动领取，记 `queue_reason=resource-blocked`）或返回 exit 3 `resource-blocked`（显式领取），避免 worker 接到任务后干等。`probe set/list/rm` 注册仓内探针（exit 0=可用、3/75=忙、其余 fail-closed；stdout JSON `{ok,reason}` 可选），`check <id>` 单任务预检，`list --dispatchable` 过滤当前可派发任务；`--force` 可越权。详见 `docs/RESOURCE-CONSTRAINTS.md`。
- **并发上限**：板级 `max_parallel`（缺省 0 = 不限制；`config <board> --max-parallel N`）、全局 `PI_TASKBOARD_MAX_PARALLEL`；有待核销任务或在途旧成员槽时，`--force` 不绕过上限。
- **任务等级**：`p0 > p1 > p2(默认) > p3`；排序 = `priority DESC, level ASC, seq ASC`；`list --level pN` 过滤。
- **时效性**：`due_at` / `expires_at` 支持 ISO 8601 或 `YYYY-MM-DD`（UTC 00:00）；`due_at <= now` ⇒ `overdue`（只标记）；`expires_at <= now` ⇒ `stale`（`ready=false`，自动 claim 跳过；`--force` 可越权）；`update --expires-at` 续期。
- **验收判据与完成门**：`create/update --acceptance TEXT`；`done --gate pass` 必须同时有非空 `acceptance`、`--evidence`、`--summary`，否则 exit 3 `verification-required`；缺省 `gate=unverified`；`gate fail` 把任务置 `failed`。
- **进度与检查点**：`progress --note` / `note` 落 `progress_note`；`progress --checkpoints '<JSON array>'` 替换式写入检查点。
- **轮回归档**：终态任务按保留策略置 `archived_at`；默认每 board 保留最近 10 条且完成 >3 天才归档；`rotate --keep N` / `--older-than DAYS`；无候选零写盘。
- **任务指针**：`index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]` 生成标记块（`<!-- BEGIN/END generated:taskboard-pointer -->`），纯 DB 现算、幂等、块外逐字节不动；`config <board> --pointer-file F` 后状态变更在事务提交后自动刷新（旁路失败不影响板状态），自动刷新只更新已存在文件且只限变更 board，不重建已删除文件；显式 `index --write` / `config --pointer-file` 才新建。
- **指针位置（不写项目 `.pi/`）**：指针数据只存插件运行态：默认全局 `<stateRoot>/POINTER.md`，每 board 迁移位置 `<stateRoot>/pointers/<board>.md`（`stateRoot` = `<agentDir>/state/taskboard`，可由 `PI_TASKBOARD_STATE` 覆盖）。项目原生 `.pi/` 是 pi 配置目录，不再写入/创建；历史 `board_config.pointer_file` 指向 `<project>/.pi/taskboard-pointer.md` 时自动迁移到状态根（旧文件存在则只读复制块外文本，不改写/不删除旧文件），显式 `config --pointer-file` 指到项目 `.pi/` 返回 `invalid-pointer-file`。
- **会话通知**：未显式指定 `--notify-session` / `--notify-label` 时，创建任务会自动把当前调用上下文的可信会话（CLI/扩展的 `PI_SESSION_ID`，或核心调用传入的 `sessionId`）绑定为默认完成通知目标；显式 `--notify-session` 优先于 `--notify-label`，显式目标语义不变。headless worker 的 `PI_SESSION_ID` 不会当作父/派发方目标。没有可信会话时任务仍可创建和完成，不伪造目标，只持久化 `delivery-unbound`（原因 `no-session` / `worker-context`）并在 `show --json`（`notify_delivery`/`notify_unbound_reason`）、`show` 文本、`inbox --json`（`notifyDelivery`/`notifyUnboundReason`）与 `notify.unbound` 事件中可查。配置通知目标后，终态、阻塞和进入待核销时由任务板通知；即使派的是 peer，也不开独立的收尾 watcher。任务板与独立 peer 共用 `pi-notify-core` 的完成通知。
  - 示例：`【pi:taskboard】 goal“复核通知逻辑” blocking · pi --session <worker>`。取标题前 20 个 Unicode 码点，超长加 `…`；状态为 `done`、`failed`、`blocking`（板内 `blocked`）或 `cancelled`。`review-required` 每次冻结仅尝试一次，附事件号和 `taskboard show <id>`，不引导恢复过期写者。其他状态没有本次 worker 会话时改给 `taskboard show <id>`，不把派发者或 subagent 的 run ID 当会话。
  - **创建者订给自己**：创建时保存的收件会话等于发起会话（旧记录按 `created_by`）时，按[交接契约](../pi-agent-handoff/README.md#只读契约出口-pi-agent-handoffcontract) 查原工作区、建单后确认的交接链。只向最后的接手会话投递或排队，不唤醒已交出的会话。`show --json` 保留原 `notify_session`，通知事件的 `target` 和 `handoff` 记录实际目标与路径。链成环时记 `notify.skipped`（`handoff-cycle`）。原工作区仍可从 `/board inbox` 核对结果。等待标记随下次领取或心跳等写操作转移；不转让 worker 租约，不撤回此前邮件。
  - **仅离线**（含交接插件缺失、旧版没有 `readHandoffRoute` 或读不到成功记录）：自订阅只排队，不主动恢复。在线照常 `--steer`。另行指定的第三方和终态动作显式覆盖的精确会话仍默认离线排队并尝试经本机 Hub 恢复。标签离线不排队、不拉起。排队记 `notify.deferred`，不代表已读；投递失败只记 `notify.failed`，不重试、不改变任务结果。

## CLI 速查

并发写入时，先从 `taskboard show <id> --json` 读取 `task.version`。`progress`、`note`、`advance`、`continue`、`done`、`fail`、`block`、`release` 和 `handoff` 可加 `--expected-version N`；收到 `version-conflict` 时重新核对任务，不要直接重放。`reclaim` 必须指定版本，只检查该任务的过期租约，仍遵守待核销和锁保护规则。

```bash
taskboard create "修 X" --cwd . [--rounds N] [--model PROVIDER/ID] --acceptance "npm test rc=0" --spec-file brief.md [--dep t-...] [--lock repo:write] [--require cpu:8] [--require mem:12G] [--draft] [--key K] \
       [--level p0|p1|p2|p3] [--due-at ISO|YYYY-MM-DD] [--expires-at ISO|YYYY-MM-DD] \
       [--notify-session SID | --notify-label lane:L1]
taskboard list [--cwd .] [--ready] [--dispatchable] [--state S] [--intent continue|test|deepen] [--all] [--level pN] [--due|--overdue] [--stale] [--archived] [--json]
taskboard update <id> [--model PROVIDER/ID|none] [--level pN] [--priority N] [--due-at WHEN|none] [--expires-at WHEN|none] [--title T] [--acceptance TEXT] [--require resource[:arg]]...
taskboard show <id> [--json]
taskboard dispatch [--cwd .|--board B] [--model PROVIDER/ID] [--limit N] [--dry-run] [--transport headless|peer|auto] [--json]
taskboard config <board> --auto-dispatch on|off           # 打开写后自动补槽（默认 off）
taskboard claim [<id>] [--board B|--cwd DIR] [--role worker] [--ttl 30m] [--wait 30] [--pid N] [--json]   # 显式 <id> 优先，--board/--cwd 仅校验归属；手动 fallback，worker 不使用
taskboard heartbeat <id> --token T [--ttl 30m]
taskboard handoff <id> --token T [--owner O] [--ttl 30m] [--expected-version N]  # 原令牌失效，保留 attempt、进度和锁
taskboard reclaim <id> --expected-version N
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
taskboard config <board> --max-parallel N | --enabled|--disabled | --auto-dispatch on|off | --pointer-file F|none
taskboard rotate [--board B|--cwd DIR] [--keep N] [--older-than DAYS]
taskboard index [--board B] [--file F] [--recent N] [--write|--check|--dry-run]
taskboard run --cwd . -- <cmd...>                # claim→注入 TASK_ID/TASK_ATTEMPT/TASK_TOKEN→跑→done/fail
taskboard reap ; taskboard brief [--board B]
taskboard review <id> --event <eventId> --owner <reviewer> --evidence "所有写者已退出的核对记录"
# 原会话显式续接（在恢复的同一 Pi 会话里）：/board resume <id> --event <冻结事件号>
```

`--json` 成功 `{ok:true,...}`，失败 `{ok:false,reason,message,exitCode}`；仅手动 `claim` 的人类输出带领取凭据：
`【pi:taskboard:task】 id=... attempt=... token=...`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_TASKBOARD_STATE` | `<agentDir>/state/taskboard` | 状态根（`board.db`） |
| `PI_TASKBOARD_MAX_PARALLEL` | `0`（不限制） | 全局并发上限（含 doing、reserved 和待核销占用；跨板，claim/dispatch 约束） |
| `PI_TASKBOARD_RESERVATION_TTL_MS` | `300000`（5m） | dispatch reservation lease TTL（`dispatch_state=reserved/unknown`） |
| `PI_TASKBOARD_SPAWN_COOLDOWN_MS` | `60000`（60s） | spawn 失败/预留过期回 todo 的 cooldown（`queue_reason=spawn:<reason>@<epochMs>`） |
| `PI_TASKBOARD_DISPATCH_LIMIT` | `0`（剩余并发槽） | 单次 dispatch 最多尝试派发的任务数 |
| `PI_TASKBOARD_SPAWN_TIMEOUT_MS` | `30000` | 单次 transport spawn 超时（超时按未知态保持 reserved） |
| `PI_TASKBOARD_PI_BIN` | `pi`（PATH → `<agentDir>/bin/pi`） | headless transport 启动的 pi 二进制路径（兼容 `PI_PI_BIN`） |
| `PI_TASKBOARD_PEER_AGENT_BIN` | `pi-peer-agent` | peer transport 调用的 CLI 路径（兼容 `PI_ORCH_PEER_AGENT_BIN`） |
| `PI_TASKBOARD_BUILD_SLOT_BIN` / `PI_TASKBOARD_MEM_SLOT_BIN` / `PI_TASKBOARD_DEV_LEASE_BIN` | `build-slot` / `mem-slot` / `dev-lease` | 内置 `cpu:` / `mem:` / `device:` 约束探针调用的二进制路径 |
| `PI_TASKBOARD_MAILBOX_BIN` | `mailbox-send` | 通知出口 CLI |
| `PI_MAILBOX_RESUME_IF_OFFLINE` | 创建者自订阅 `0`，其他精确会话 `1` | `0` 只排队，`1` 允许尝试恢复；均不恢复已确认交出的自订阅 |
| `PI_TASKBOARD_MAILBOX_TIMEOUT_MS` | `15000` | 单次 `mailbox-send` 调用超时 |
| `PI_TASKBOARD_POINTER_FILE` | 无 | 全局指针文件兜底（自动刷新不新建缺失文件；落在项目 `.pi/` 时重定向到 `<stateRoot>/POINTER.md`） |

## 前置与安装

- 需要 Node ≥22.19（`node:sqlite`；WAL 模式）。
- 不依赖 systemd timer、不依赖 pi-subagents、不默认依赖 pi-peer-agent/hub、不跨项目拉起会话；headless worker 只需本机 `pi` CLI（日志与 brief 都在 `<stateRoot>`）。所有调度/定时/唤醒由 pi-auto 与其他插件负责。

## 安全启动检查（launch check）

只想确认 `pi -p` 非交互启动链路可用时，用 `taskboard-launch-check`（`bin/launch-check.mjs`）：

```bash
taskboard-launch-check            # 默认 custom.ustc-pool/deepseek-flash
taskboard-launch-check --model custom.ustc-pool/deepseek-flash
```

- 固定带 `--no-session`（不落会话文件），清掉继承的 `PI_SESSION_*` / `PI_TASKBOARD_*` 变量，临时目录用完即删。
- 默认拒绝 `gpt-6.3-astra` / `gpt-6.2-sol` 等被上游录制的模型，避免 0 轮探测被记录成语料卡片；不要再用默认模型直接跑临时探测。
- 环境变量：`PI_LAUNCH_CHECK_MODEL`、`PI_LAUNCH_CHECK_TIMEOUT_MS`（默认 60000）、`PI_TASKBOARD_PI_BIN` / `PI_PI_BIN`。

## 测试

```bash
npm test -w pi-taskboard
npm run typecheck -w pi-taskboard
```

## 已知限制

- 跨机共享 DB / NFS 上的 SQLite 锁不可靠 ⇒ 仅单机。
- 数据库 token 是协作式 fencing，不是访问控制；本机同用户任意进程可读 `board.db`。
- 会话通知可能丢失；需要确认结果时以 `taskboard show` 和 `inbox` 为准。
- 自动派发默认关闭：必须按 board 显式 `config <board> --auto-dispatch on`；只派发单执行者任务。
- 本包不常驻 dispatcher：headless worker 结束会自行 `advance/done/fail/block`，未收口任务靠租约 TTL/worker pid-gone reap；补槽由发起会话调用 `taskboard dispatch` 或下一次写操作自动触发。
- 任务板不内置任何定时器或后台进程；租约过期/任务归档只在显式事务动作读写时落账。
