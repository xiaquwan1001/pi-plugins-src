# CHANGELOG

## 0.16.0 — 待发布

- [分轮推进](README.md#分轮推进同一张卡)：`create --rounds` 限定阶段数，`advance` 携成果、证据、下一步和 `continue/test/deepen` 意图结束本轮。额度内复用原队列与自动补槽；用完转 `follow-up` 等派发方按事件 `continue`。`show`、`inbox`、领取结果和派发文件保留进度，`list --intent` 可筛选。旧卡默认一轮，不自动增加授权，数据库版本不变。

- **破坏性变更**：移除成员槽写入和独立 Webhook。升级前请按[迁移说明](README.md#从-015x-升级到-0160)用原写端收尾旧槽、核销冻结并处理积压，再移除目标配置、统一切换写端。旧槽继续只读，不参与 ready、领取、派发、回收或轮换；锁和并发占用保留，强制写入也会拒绝。
- 有旧目标配置或未决投递时拒绝写入，不自动删除、重放或转投。保留 SQLite v11、历史投递与事件、只读契约 v2，以及 mailbox、等待标记和工作区回执。

## 0.15.0 — 2027-01-01

- `progress`、`note`、`done`、`fail`、`block`、`release`、`handoff` 可带 `--expected-version` 在写事务内校验任务版本；版本不符返回 `version-conflict`。新增 `handoff` 原子轮换租约令牌并保留 attempt、进度和资源锁，`reclaim` 按指定版本只回收单个任务的过期租约。
- 派发 worker 回报只需 `--worker REF`，无需重复任务 ID。兼容旧命令，仅当 ID 不存在、漏一个字符且唯一匹配当前有效绑定时纠正。

- 未显式传通知参数时，`create` 自动把当前可信交互会话（`PI_SESSION_ID` / 调用方 `sessionId`）绑定为默认完成通知目标；显式 session 优先于 label，headless worker 会话不会泄漏为父目标。
- 无可信会话时不再静默：任务仍可创建与完成，创建事件与终态 `notify.unbound` 持久化 `delivery-unbound` 及原因，`show`/`show --json`/`inbox --json` 可查；不改任务终态、不伪造目标、无 schema 迁移。测试隔离掉当前 worker 环境标记。

## 0.14.1 — 2026-12-31

- 新增原会话显式续接 `/board resume <id> --event <冻结事件号>`（CLI `resume` 仅由宿主身份调用）。仅允许本机 headless worker 在 `review-required` 且原因 `pid-gone`、原租约未到期时，由同一 Pi 会话（完整 session id、会话文件头、cwd 一致）原子换绑到新宿主进程：轮换 token 与 worker ref、同步资源锁 token、恢复 `doing`，保留 attempt、进度、检查点、锁与通知目标，记录 `dispatch.resumed`。旧 PID 仍存活、其他写者打开会话文件、事件不匹配、租约已过期或发生后续派发/交接/核销/重试均拒绝。
- `touchSessionLeases` 不再仅凭 session id 为 headless/resumed 租约隐式续租，必须匹配当前绑定的宿主进程 PID/proc_start。`--worker` 绑定新增 resumed 模式，按原会话文件头与宿主进程祖先链核验。
- worker brief 指引原会话在 `pid-gone` 冻结后申请一次续接，并提醒先核对断流前副作用、不要重放。无 schema 变更。


## 0.14.0 — 2026-12-31

- `review-required` 按冻结事件生成收件箱摘要和回执，并向已订阅目标尝试一次通知。确认已读不代替核销。
- `/contract` 新增 `readTaskboardClaims`，按输入顺序返回同一只读快照上的认领结果。
- `create/update/dispatch` 新增 `model`。headless 仅在核对 Pi 的实际可用模型、提交绑定后发送指针；peer 需支持 `--model` 和回执。依赖 `pi-plugin-kit@>=0.6.23`；使用 peer 通道请升级到 `pi-peer-agent@>=0.15.0`。
- 写入迁移至 v11（`tasks.model`），读兼容 v9/v10；使用前统一升级所有写端。

## 0.13.0 — 2026-12-31

- 过期不再自动续租。未核实退出的写者进入 `review-required`，保留资源锁与并发槽，CLI 按事件和证据核销。升级前统一所有写端。
- 支持 headless worker 原地交接。回报使用派发方 CLI，先核验绑定，不再依赖 PATH。
- 写入采用 v10 回调发件箱；准入探针在事务外，事务内重查任务和时钟。

### 查询与草稿隔离

- CLI、工具和 `/board` 查询只读打开 v9/v10，缺库不创建，其他版本返回 `unsupported-schema`。查询不续租；派发预览、`list --dispatchable` 和 `check` 仍可能运行探针。
- `create --draft` / `draft:true` 和草稿重放不触发补槽、续租或回调进程；创建事件仍在事务内登记。

### 交接后的回调归属

- 创建者自订阅的回调与等待标记跟随确认的交接链，回执仍留在原工作区的 `inbox`。需可选的 `pi-agent-handoff/contract` 提供 `readHandoffRoute`；仅离线默认排队不自动恢复。显式覆盖、第三方、标签和 webhook 不变。

### 精简派发

- 本地派发首条消息改用 handoff 的文件指针，不再预载任务全文。派发文件保留任务和验收原文，回报命令共用一份任务 ID 与 `--worker` 编号。需 `pi-plugin-kit` ≥0.6.18。

### `pi-taskboard/contract` 认领有效性

- 只读契约按 `opts.now` 判断认领有效性，与源侧 claim/reap 同口径：终态/归档/已释放/删除任务、非 doing 成员槽、
  缺失/到期租约（`expires_at <= now`）默认不再返回；读取仍不写库、不建表、不触发回收或续租。
- 返回项新增 `observedAt`、`expiresAt`/`taskExpiresAt`/`ttlSec`、`valid`/`status`/`reason`、`matchedBy`；新增
  `inspectTaskboardClaims` 返回可用性/schema 快照，`includeInactive: true` 可显式诊断非有效项及原因。
- 收严匹配：给定 `sessionId` 未命中时不再回落 PID 跨会话命中；仅未提供 `sessionId` 时允许 PID 回退且要求两侧
  `procStart` 相符，缺失/不符明确标为 `unconfirmed`/`pid-reuse`，不猜。
- 读取 `PRAGMA user_version` 识别 schema：已知版本（含旧 v9）正常只读，未知更高版本返回 `unavailable`/
  `unsupported-schema` 且不写库；契约版本递增为 `TASKBOARD_CONTRACT_API_VERSION = 2`。
- 新增 `test/contract-liveness.test.mjs`，更新 `test/contract.test.mjs`、README 与类型声明。


## 0.12.0 — 2026-12-30（只读契约出口 `pi-taskboard/contract`；设备预检按目标 serial）

- 设备预检改为按目标 serial 查询，尊重排队状态与设备别名，避免被其他设备的占用误拦。
- 新增纯 Node 只读出口 `pi-taskboard/contract`：`readTaskboardClaim` / `listTaskboardClaims` 以只读方式打开
  `<stateRoot>/board.db`，返回会话当前持有（doing/reserved 租约或 doing 成员槽）的未终态任务；
  sessionId 精确优先，未命中才按 pid+procStart 兜底（防 pid 复用）；缺库/坏数据 fail-open `[]`/`null`。
  导出 `taskboardStateRoot` / `taskboardDbFile` 与 `TASKBOARD_CONTRACT_API_VERSION = 1`。
- `package.json` 新增 exports `./contract`；新增 `test/contract.test.mjs`。


## 0.11.0 — 2026-12-30

- 修复 `brief` 丢失下一批任务 ID、尝试次数、阶段与检查点证据的问题。与 Auto 共用 marker 字段定义，仍严格校验写入。

- 终态与阻塞通知只给短标题、状态及本次 worker 或任务指针，与独立 peer 共用完成回调。离线恢复和排队等待条目由 mailbox 统一管理。

## 0.10.0 — 2026-12-29

- `inbox` / `ack` 按来源工作区查派发、进度与回报，独立 peer 历史可选；`create --scope-dir` 保持 Pi 在项目根。标记核对不消费 mailbox、不改任务。
- `report` 支持手动 claim，排除自己及过期派发；peer 成功启动后不再因派发方进程退出提前回收租约。

## 0.9.0 — 2026-12-29

- **派发约定变更**：自动派发改用 `--worker REF`，校验派发批次和 Pi 运行身份；不向 worker brief 或子进程环境提供租约值。手动领取接口不变。
- 新增 `taskboard-launch-check` 启动预检。

- 修复任务完成/失败/阻塞通知使用 `followUp` 排在当前整轮之后，改为 `steer`，使调用方能在目标会话下一个窗口及时收到通知并调用 `last_report`，避免退化为轮询。

## 0.8.5 — 2026-12-29（任务↔最后汇报联动 report）

- 新增 `src/core/report.mjs`（`reportRefForDispatch` / `taskReportRef` / `reportForTask` / `readTaskReport`）：只保存 worker sessionId 引用，正文由 `pi-last-report/service` 按需读取；CLI 新增 `report <id> [--pick N] [--max-bytes N] [--truncate head|tail] [--strict] [--allow-degraded]`，扩展提供同口径动作。
- 语义：只认最新一条 `dispatch.spawned`，若其 transport 不支持汇报（subagent）返回 null 不回退更早 peer；`reportForTask` 指定 `attempt` 时按行内 attempt 精确匹配（历史 attempt 仍可取）；`show`/`dispatch` 新增 `report:` 行并保留 `notify:` 行；`decorate` 按当前 attempt 附 `report`。
- `dispatch.mjs` 记录 `reportSessionId`，peer 成功结果带 `workerSessionId`；新增依赖 `pi-last-report >=0.3.4` 并写入 catalog requires；新增 `test/report.test.mjs`；修复 `state.mjs` 引用。用例 100 → 103。

## 0.8.4 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.8.3 — 2026-12-27（fix: CLI/headless worker 收口后也自动补槽，串行依赖链自动接力）

- 根因：`auto_dispatch=1` 的写后补槽此前只在 `pi-taskboard` 扩展工具路径执行；headless worker 按 brief 用 CLI `taskboard done/fail/block` 收口，CLI 路径不触发 dispatch，导致串行依赖链（P0→P1→…）完成后停在 todo，需要父会话手动 `taskboard dispatch`。
- 修复：新增共享入口 `AUTO_DISPATCH_ACTIONS` / `autoDispatchAfterWrite`（`src/core/dispatch.mjs`，经 `core.mjs` 导出），扩展工具与 CLI `main` 共用；`done/fail/block/release/cancel/retry/unblock/promote/update/create/run` 写成功后按 board `auto_dispatch` 机械补槽（`block`/`run` 同步纳入；幂等重放与 `auto_dispatch=0` 零副作用）。
- CLI 结果在触发时附带 `autoDispatch` 摘要（与工具路径同形）；被自动派发的本任务若状态变化会刷新 `result.task`。
- 文档同步：README / `docs/DISPATCH.md` 明确工具与 CLI 写操作都自动补槽，headless worker 收口后自动按 deps/并发槽接力。
- 测试：新增串行依赖链 CLI `done` 自动派发下一任务（且第二跳仍等依赖）与 `auto_dispatch=0` 阴性控制；`npm test -w pi-taskboard`（96 pass）与 `npm run typecheck -w pi-taskboard` 通过。

## 0.8.2 — 2026-12-27（终态/阻塞通知迁移到 pi-notify-core）

- `src/mailbox.mjs` 的通知出口改为构造统一事件并委托 `pi-notify-core#dispatchMailboxNotification`：参数拼装、`mailbox-send` 执行、stdout `queued ...` 回执解析与失败词表统一由 L1 库收口（`package.json` 新增 `pi-notify-core ^0.1.0`）；本包只保留事件正文、稳定 message id、目标校验与 `waiting`/`notify.deferred`/`notify.sent`/`notify.failed` 事件映射。
- 行为不变：session 目标照旧带 `--queue-if-offline`，label 目标不排队（即使 stdout 打 queued 回执也不映射 `queued/offline`）；queued 回执映射 `notify.deferred`，失败只记 `notify.failed` 且不重试；失败 reason 映射回现有 token（`mailbox_missing`→`mailbox-missing`、`mailbox_failed`→`mailbox-failed`、`timeout`→`timeout`）。
- 测试：新增失败词表映射回归用例；`npm test -w pi-taskboard`（94 pass）与 `npm run typecheck` 通过。
## 0.8.1 — 2026-12-26（fix: claim 显式 <id> 与 --board/--cwd 联合）

- 修复 CLI `taskboard claim <id> --board B` 忽略显式 `<id>`、退化成自动领取首个 ready 任务的问题；显式 `<id>`（positional `t-*` 或 `--task`）始终优先，`--board`/`--cwd` 只做归属校验。
- 显式领取时不再隐式叠加 `cwdDefault`；`--board` 与任务所属板不符返回 `board-mismatch`（exit 2），`--board` 与 `--cwd` 推导板冲突返回 `scope-mismatch`（exit 2），成员槽显式领取同样生效，失败不改变任务状态。
- README/usage 同步 `claim <id> [--board B]` 语义；新增回归用例（同板多 ready 任务指定领取、board/cwd 冲突 fail-closed）；`npm test -w pi-taskboard`（93 pass）与 `npm run typecheck -w pi-taskboard` 通过。
## 0.8.0 — 2026-12-26（push dispatch + headless 本地 worker transport）

- **headless transport（新默认）**：新增 `src/core/dispatch.mjs:spawnHeadless`；`dispatch` 默认 `auto` 优先用本机 `pi` CLI 启动 detached `pi -p --session-id <runId> --name taskboard:<id>:a<n> @<brief>` worker（不依赖 `pi-subagents`，也不依赖 `pi-peer-agent`/hub；可用 `PI_TASKBOARD_PI_BIN`/`PI_PI_BIN` 覆盖，回退 PATH 与 `<agentDir>/bin/pi`）。worker 环境注入 `PI_TASKBOARD_WORKER/TASK_ID/BOARD/ATTEMPT/TOKEN/RUN_ID`，清掉父会话 `PI_SESSION_ID/FILE` 与 subagent 壳变量；stdout/stderr 追加到 `<stateRoot>/logs/<taskId>-a<attempt>.log`；`run_id` 即 worker session id，可 `pi --resume`/`--session` 找回。
- **worker 生命周期**：`finalizeSuccess` 把 lease 的 `session_id/pid/proc_start/host` 更新为 headless worker 进程并写 `log_path`（schema v8→v9 增量加列 `leases.log_path`）；`show` 读模型含 `dispatch.log_path`；worker 进程异常退出后由既有 reap 的 `pid-gone` 路径（5s 宽限、核 procStart）提前回收/重试，无需等 30m TTL。
- **自动派发去工具面依赖**：扩展 `auto_dispatch=1` 的写后补槽不再要求 `ctx.executeTool`，默认走 headless（`dispatchProvider` 缺省 `auto`，显式指定 `subagent` 时仍走工具面）；CLI/工具 `--transport` 增 `headless`（别名 `local/pi/cli`），`--transport subagent` 在无 `executeTool` 仍明确报错；headless 缺 pi 二进制在 reservation 前返回 `transport-unavailable`，不消耗 attempt。
- **测试**：新增 3 组 headless 用例（detached 启动参数/env token/brief @file/log_path/worker pid+procStart/父会话 env 隔离/pid-gone reap；auto 无 executeTool 选 headless 与缺 pi 预检；扩展无 executeTool 自动补槽）；既有 dispatch 用例显式指定 `transport:"subagent"` 保持覆盖工具面路径；迁移断言 v7→v9（含 `leases.log_path`）；`npm test -w pi-taskboard`（92 pass）与 `npm run typecheck -w pi-taskboard` 通过。
- **schema v8 纯增量迁移**：`SCHEMA_VERSION 7 → 8`；`leases` 增列 `transport/run_id/agent/brief_path/dispatch_state/spawn_error`，`board_config` 增列 `auto_dispatch INTEGER NOT NULL DEFAULT 0`（旧库幂等 `addColumnIfMissing`，旧任务/旧 lease 可读；v7→v8 迁移有回归用例）。
- **dispatch 核心（M1）**：新增 `src/core/dispatch.mjs`（导出于 `src/core.mjs`）。按 `priority DESC, level ASC, seq ASC` 选 `todo` 候选，判定 deps/stale/spawn cooldown/locks/constraints/board+global 并发槽/limit；SQLite `BEGIN IMMEDIATE` 内 reservation（`attempt+1`、随机 token、锁、`dispatch.reserved`）；brief 落盘 `<stateRoot>/briefs/<taskId>-a<attempt>.md`（含 token/attempt/spec/acceptance/执行约定；不出现手动领取或等待指令）；事务外按任务单独调用 `ctx.executeTool("subagent", {agent, task, label, cwd, async:true})`，解析 `details.runIds[0]` / `details.runId` / 文本 `Run <id>`；成功转 `doing`（lease `dispatch_state=spawned`、`run_id/agent/brief_path`、30m worker TTL、`dispatch.spawned`）；失败三分支：non-retryable `failed`（释放锁/lease+`last_error`）、retryable 回 `todo` + `queue_reason=spawn:<reason>@<until>` cooldown（`attempt >= max_attempts` 则 `failed`）、未知/超时保持 `reserved` + `dispatch_state=unknown` 到 TTL 绝不重复 spawn（`dispatch.spawn_unknown`）；支持 `dryRun`。
- **工具与自动补槽**：`taskboard` 工具新增 `action:"dispatch"` 与 `dispatchLimit/dispatchProvider/dryRun/autoDispatch` 参数（schema 预算 6400→7600，扩展契约测试同步）；`config --auto-dispatch on|off`（默认 off）；`auto_dispatch=1` 且 ctx 有 `executeTool` 时，`create/promote/unblock/retry/release/done/fail/cancel/update` 提交后自动补槽。
- **租约/回收扩展**：`progress`/`note` 带有效 token 时顺带续租；`reap` 新增 `reserved` 过期处理（回 `todo` + `spawn:reservation-expired@…`，attempt 用尽或 unknown 同按 TTL → `failed`，释放锁/lease，`dispatch.reservation_expired`）；派发产生的 `doing` 租约过期按 `lease-expired` 重试/终态 `failed`（旧手动 claim lease 保持 legacy blocked/needs 语义兼容）；事件 detail 记前 owner/run_id/transport。
- **M2 健壮性**：spawn 失败分类/coldown、board 级同拍 provider 限流退避（`boardBackoffUntil` 写 event detail，同拍剩余候选记 `spawn:board-backoff@…`）、attempt/max_attempts 终态化；回调映射 `dispatch.spawned → task.claimed`、`dispatch.reservation_expired → task.released`；spawn 终态失败写 `failed` 事件并沿用 `notify_session/notify_label`/webhook 契约；`show` 增 `task.dispatch` 读模型且不回显 token/last_token；`list --dispatchable` 输出 `queue_reason`/约束明细并过滤 active cooldown/lock busy；`brief` 增 `queued` 原因摘要；CLI 新增 `dispatch`（`--transport subagent` 明确报错，`--transport peer|auto` 经 `pi-peer-agent` CLI，失败按分类回滚）；`--limit`/`--dry-run`/`--json` 全通。
- **文档**：`README.md`、`docs/RESOURCE-CONSTRAINTS.md`、`docs/CALLBACK.md`、扩展工具描述同步 dispatch 主路径与 claim fallback；`docs/DISPATCH.md` 保留为设计真源。
- **测试**：新增 `test/dispatch.test.mjs` 11 组（deps/lock/constraint/stale/并发满跳过与 `queue_reason`、dry-run、成功派发/brief 不含 claim|--wait/worker 直接用 token+progress/note 续租、非重试/可重试/上限/未知 TTL 分支、reserved 与 doing 过期 reap 无锁泄漏、并发双 dispatch 单次 spawn、board 级同拍退避、扩展 create 自动补槽、CLI subagent 拒绝 + peer 成功/失败回滚、读模型/brief queued、v7→v8 幂等迁移）；现有 78 例全绿（仅迁移版本断言 7→8 与扩展 action/参数/预算契约随增量同步）；`npm test -w pi-taskboard` 与 `npm run typecheck -w pi-taskboard` 通过。

## 未发布 — 2026-12-25（doing 任务收口：force 接管/无 token 完成/释放重开）

- 现象（r675 实测）：子会话 worker `claim` 后退出，父会话拿不到 32 位 token，`done/fail/release` 被 `invalid-token` 拒绝，`claim/retry` 对 `doing` 报 `invalid-state`，任务永久卡 doing、下游 deps 无法推进。
- `claim <id> --force`（及成员槽 `claim <id> --member M --force`）：允许接管 `doing` 任务，递增 attempt 并重发新 token；删除旧 lease/锁后重绑任务锁，旧 token 立即失效；event `claim`/`member.claim` detail 记 `takeover.previousOwner/previousSessionId/previousExpiresAt`。非 force 仍拒绝 doing。
- `done <id> --force` / `fail <id> --force`：`--force` 可无 token 收口非终态任务（含 doing/lease 已回收后的 todo/blocked），仍执行 `done --gate pass` 的 acceptance+evidence+summary 门禁；event detail 记 `forced` + 前 lease owner/session/expires；终态任务仍拒绝重复收口（done 同 token 幂等重放保留）。
- `release <id> --force`：把 doing/reserved/todo 退回 todo（保留 attempt、释放 lease/locks，event 记 forced）；`retry <id> --force`：任意非归档状态重置为 todo（attempt=0、清进度/结果，多槽一并重置，event 记 `{forced, previousState}`）。CLI/扩展工具面 `done/fail/release/retry` 均支持 `--force`。
- 测试：新增 `test/takeover.test.mjs` 7 组（done/fail --force 门禁与审计、claim --force 重发 token/锁重绑/旧 token fencing、release/retry --force、成员槽接管、CLI 全链路）；`README.md` 补充 doing 收口语义；用例 71→78。

## 0.7.0 — 2026-12-25（资源约束：派发前可用性预检）

- **抽象意图**：任务新增可选 `constraints_json`（读模型 `task.constraints`），CLI `create/update --require resource[:arg]`，扩展 `constraints[]`；支持 `cpu:N`（build-slot free）、`mem:N/G`（mem-slot avail）、`device[:serial]`（dev-lease status --json）、`lockfile:PATH`（flock -n）四个内置适配器，以及按 board 注册的 shell 探针 `probe set/list/rm`（exit 0=可用、3/75=忙、其余/超时 fail-closed；stdout JSON `{ok,reason,detail}` 可选；注入 `TASKBOARD_RESOURCE*`/`TASKBOARD_TASK_*` 环境变量）。schema v6→v7（仅加列/加表 `resource_probes`，旧库幂等迁移）。
- **派发前检测**：`claim --cwd/--board` 自动跳过约束不满足的候选（不写 lease/lock），全被挡返回 `resource-blocked` + 明细；显式 `claim <id>`/`--member` 返回 exit 3 `resource-blocked`；成员槽自动发现同样检查任务级约束；`--force` 可越权。新增 `check <id>` 与 `list --dispatchable`（附 `constraint_check`）；上文 `--lock`/`resource set` 板内互斥语义不变。
- **集成**：`extensions/pi-taskboard.ts` 新增 `probe`/`check` action 与 `constraints/dispatchable/probeAction/probeName/probeCmd/probeTimeout` 参数（schema 预算 5100→6400）；`src/core/constraints.mjs` 独立实现，`README.md` 与 `docs/RESOURCE-CONSTRAINTS.md`（跨项目阻塞点调研 + 接口协议 + 示例）同步。
- **测试**：新增 `test/constraints.test.mjs` 7 组（声明/幂等/更新、cpu 自动跳过与显式阻塞、mem/device/lockfile、probes 协议/环境变量/超时/未知与删除 fail-closed、成员槽、CLI 全链路）；既有迁移/扩展契约用例随 schema v7 与参数面同步；总用例 64→71，`npm run typecheck` 通过。

## 0.6.4 — 2026-12-25（任务指针迁出项目 `.pi/`）

- `src/pointer.mjs`：新增 `isPiNativePointerTarget` / `statePointerFile` / `migrateLegacyPointers`；指针只写插件运行态（默认全局 `<stateRoot>/POINTER.md`，每 board `<stateRoot>/pointers/<board>.md`），不再在项目原生 `.pi/` 目录创建/刷新任何 taskboard 文件；`resolvePointerFile` 把显式 `--file` / `board_config.pointer_file` / `PI_TASKBOARD_POINTER_FILE` 中指向项目 `.pi/` 的目标重定向到状态根。
- 向后兼容：历史 `board_config.pointer_file` 指向 `<project>/.pi/taskboard-pointer.md` 时，写路径/自动刷新自动迁移配置到状态根；旧文件存在且新位置缺失时只读复制旧内容作为新文件初始内容（保留块外文本），不改写/不删除旧文件。
- `src/core/board.mjs`：`config --pointer-file` 指向项目 `.pi/` 目录返回 `invalid-pointer-file`（不落盘）。
- 测试：新增 2 例（项目 `.pi` 不被创建、legacy 指针配置迁移/旧文件原样保留、显式 config 拒绝、`--file`/env 重定向到状态根）；用例 62→64。`README.md` / 扩展参数描述同步。

## 0.6.3 — 2026-12-24（claim --wait 心跳 + 死代码清理）

- `claim --wait` 每 60s 向 stderr 写一行等待心跳（`taskboard: waiting for a ready task (Ns/Ms)`），避免 pi-bash-timeout 的 600s 无输出 idle 看门狗误杀静默等待；`--json` stdout 不被污染；新增回归用例（用例 62）。
- 删除 3d1a038 后零引用的 `src/core/members.mjs` 死代码（`addTaskMember` / `removeTaskMember` / `listTaskMembers` 及专用 helper）；0.6.0 条目补齐能力移除记账。

## 0.6.2 — 2026-12-24（跨项目任务泄露修复）

- CLI `main` 缺省作用域钉在当前 `process.cwd()`：`taskboard brief/list/claim` 直跑不再落到全库各板。
- core 防御跨项目泄露：`listTasks`/`brief`/`claimTask`/`rotateTasks` 缺 `board` 且缺 `cwd` 时返回 `invalid-scope`（显式 task id claim 不受限）；新增回归用例证明 A/B 项目互相看不见。

## 0.6.1 — 2026-12-24（next marker 根委托 pi-auto-core）

- `src/paths.mjs#nextMarkerDir` 改为委托 pi-auto-core 的 `nextMarkerRoot`（默认） / `autoRoot({env})+/next`（显式 env），不再手拼 `state/auto/next`，认 `PI_AUTO_AGENT_STATE`。
- 新增 `test/paths.test.mjs` 回归用例；用例 59→60。

## 0.6.0 — 2026-12-23（事务驱动、项目内：移除计时器/跨项目派发/成员槽）

- **能力移除记账（提交 `3d1a038`，混合发布，历史提交不改写）**：该提交除发布外含本包能力移除——删除 `src/boot/*`、`src/pump.mjs`（600 行）、`src/wake-offline.mjs`（521 行）、`systemd/` 6 个 unit 及对应 `pump`/`boot` CLI 与依赖；相关测试净删约 4400 行（审计口径；本包该提交合计删除 7118 行，其中 `test/` 删除 3838 行，含 `boot.test.mjs` 1092、`boot-list.test.mjs` 469、`members.test.mjs` 935、`pump.test.mjs` 344、`reuse.test.mjs` 444、`wake-offline.test.mjs` 488 等）。
- **彻底移除计时器**：删除 `systemd/` 全部 service/timer 模板与文档安装说明；本机已 disable/移除 taskboard user units。任务板不再提供任何定时/轮询入口。
- **移除跨项目调度与开机拉起**：删除 `pump`/`wake-offline`/`boot`/`boot-list` 及对应 CLI（`pump`、`boot`）、依赖（`pi-hub-client`、`pi-source-gate`、`pi-session-registry`）和测试；任务板只保留项目内事务动作，定时/时间/会话调度交给 pi-auto 与其他插件。
- **移除跨仓库成员槽公开面**：移除 CLI `member`、扩展 `member` action 与 `member/members/memberAction` 参数；内部 `validateMembers` 强制成员 `cwd` 等于任务所在项目 cwd（不再支持多仓库槽）。schema 保持 v6 兼容旧库。
- **指针自动刷新收紧**（延续上一未发布修复）：自动刷新只为变更 board 更新已存在指针文件，不重建已删除文件；显式 `index --write` / `config --pointer-file` 才新建。
- **测试**：移除按时钟/跨项目/多成员槽用例，保留 64 个项目内事务/租约/依赖/锁/验收/回调/通知/指针/迁移用例全绿；`npm run typecheck` 通过。
- **死代码清理（后续）**：3d1a038 移除再导出后零引用的 `src/core/members.mjs` 中 `addTaskMember`/`removeTaskMember`/`listTaskMembers` 一并删除（及其专用 helper）。

## 0.5.0 — 2026-12-22（多 agent / 多仓库协同任务：成员槽，schema v6；含 0.4.3 boot --validate）

- **schema v6 纯增量迁移**：`SCHEMA_VERSION 5 → 6`；新建 `task_members` 表（每槽独立 `cwd/role/acceptance/state/attempt/max_attempts/token/last_token/reserve_token/owner/session_id/pid/proc_start/host/claimed_at/heartbeat_at/expires_at/ttl_sec/progress/checkpoints_json/needs/result_json/finished_at/version` + `idx_task_members_state`/`idx_task_members_cwd`）；`events` 增量列 `member_id`（`addColumnIfMissing`，幂等）；旧表不重建、旧行不动；旧二进制打开 v6 库仍走 `unsupported schema version` 守卫拒开。
- **成员声明**：`create --members '<JSON>'`、`member add|rm|list`；id 形状 `[a-z0-9][a-z0-9_.-]{0,31}`、上限 8 槽、cwd realpath 且须本机存在目录、role ∈ worker|researcher|reviewer、重复 id / 坏 JSON 等 fail-closed（exit 2 `invalid-member`）；仅任务未激活（无 `attempt>0`/非 `todo` 槽）可增删，否则 exit 3 `member-locked`；成员 `locks` 并入任务级 `locks_json`。
- **槽级生命周期 + 事务内聚合**：`claim --cwd` 按 `task_members.cwd` 机械发现槽、`claim <id> --member` 显式领取（并发唯一赢家）；`heartbeat/progress/note/done/fail/block/release` 支持 `--member` 与槽级 token fencing（跨槽/旧 token 拒绝、done 同 token 重放幂等）；`fail/block/cancel/unblock/retry` 成员分支（任一槽 failed ⇒ fail-fast 任务 failed + 其余活跃槽 cancelled + 通知一次；block ⇒ 任务 blocked needs=`member:<id>: …` + 其余活跃槽回 todo；retry 重置全槽并归档旧结果；cancel 接受槽 token）；槽级 reap（TTL/pid-gone/max_attempts）；部分完成保持 doing/todo 不算 done；全槽 done 聚合 gate（任务 acceptance 非空 + 每槽 gate=pass + evidence 非空才 pass，否则 unverified）；任务级锁在首个槽 claim 获取、终态/回收/回 todo 时释放；容量按活跃槽计数。
- **读模型与工具面**：`show/list/brief/指针` 仅对多方任务增量注入 `is_multi/members_total/members_done/members_open/members`（`members[]` 永不回显 token）；旧任务 JSON 形状不变；`list --cwd DIR` 命中「本仓有槽」的任务；`brief --cwd DIR` 计入本仓可领取槽；`extensions/pi-taskboard.ts` 新增 `member` action 与 `member/members/memberAction` 参数（`/board` 自动可用）。
- **事件/回调/通知**：`events.member_id` 写入；`CALLBACK_EVENT_MAP` 增 `member.* → task.member.*`（载荷带 `memberId`）；通知只在任务级聚合终态/blocked 发一次；`docs/CALLBACK.md`/`README.md` 同步。
- **pump 边界**：`pump --once` 暂只派发单方任务，跳过带 `task_members` 行的任务（多方任务由各仓 `claim --cwd` / `claim --member` 手动领取）；旧单方 pump 行为不变。
- **验收复核修复（P1-1/P2）**：`touchSessionLeases` 除旧 `leases` 外同时续租同会话 `state='doing'` 成员槽（刷新 `heartbeat_at`/`expires_at`，按槽 `ttl_sec` 缺省 1800，计入 `renewed`），补上扩展自动续租对成员槽的兜底；多方任务 `cancel` 的 token 匹配收紧为仅匹配当前 `doing` 槽 token（不再接受 `last_token`，`last_token` 仅留作 `done` 幂等重放；`--owner`/`--force` 不变）；`claim` 在给了 `--board` 且 `--cwd` 不可解析时忽略 cwd（仅无 `--board` 才报 `invalid-cwd`，无 ready 时 exit 3 `no-ready`）；`extensions/pi-taskboard.ts` 恢复 `acceptance`/`expiresAt`/`notifySession`/`notifyLabel` 4 条参数描述原文（保留新增 `member/members/memberAction`，参数 schema 体积断言预算 4900→5100）；`README.md` 补「worker 收到 `claim`/`claim --member` exit 3 ⇒ 立即停手，不做任何文件修改」、「`brief --cwd` 的 `ready` 计入成员槽但 pump 暂不派发（需手动 claim）」、以及「派发前预检」硬规则（派发前以 `show --json` 确认 `state=todo` 且无活 lease/活跃槽；`doing` 任务只能复用原会话，不得 handoff/spawn 第二 worker）。
- **测试**：新增 `test/members.test.mjs` 17 组（覆盖设计 §7.1 用例 1–11、13–15，含正负对照/并发唯一赢家/旧 token 与跨槽 token 拒绝/迁移幂等/v7 拒开/回调 memberId/扩展契约/读模型；追加 `touchSessionLeases` 续租 doing 槽正控/非 doing 阴控、`cancel` 拒收 done 槽旧 token、`claim --board` 忽略坏 cwd 兼容）；旧 167 例仅在 schema 版本断言（5→6）与扩展 action/参数枚举两处同步调整，其余断言零改动全绿；总用例 184。

## 0.4.3 — 2026-12-22（boot --validate：纯解析校验入口，供 hub boot-GUI 调）

- `taskboard boot --validate [--json]`：复用 `src/boot-list.mjs` 的 `parseBootList`/`parseAliases`，只校验 `boot-list.txt` + `boot-aliases.tsv`；
  **不读 `boot-sessions.json`、不触网、不写状态、不建会话**（新 `src/boot/validate.mjs`，从 `src/boot.mjs` 导出 `validateBootSources`）。
- 稳定 JSON 输出 `{ok, errors:[{file,line,message}], warnings:[{file,line,message}], sessions:[...]}`（`sessions` 为名单展开项）；
  坏名单（未知别名/坏 `@at`/坏别名行/重复 `@at`/读盘失败）退 2 且 `errors` 带行号；空名单/缺失名单/重复 cwd（warning）退 0 不假红。
- 用例 164 → 167（三类：合法名单+零网络零写盘+不读坏配置；坏名单四态矩阵；空/缺失/重复 cwd 不假红）。

## 0.4.2 — 2026-12-21（R5：boot/run、cli、pump、wake-offline 大函数拆分）

- `src/boot/run.mjs:runBoot` 422→231 行（名单解析/hub 快照/会话开启/汇总 helper 抽取，保留空配置/空名单击 hub 零请求）；`src/cli.mjs:main` 巨型 switch 改命令 handler 表 + `formatCommandResult`。
- `src/pump.mjs:pumpOnce` 279→86 行（拆 `planDryRun`/`pickReservations`/`dispatchOne`，保留每拍单次 spawn ledger 快照）；`src/wake-offline.mjs:wakeOffline` 拆候选收集/预检/POST 落账三段（逐目标顺序与 events 即时可见语义不变）；`src/boot-list.mjs` 同步收口。
- 无行为变化；用例 163→164（boot 追加用例）。

## 未发布 — 2026-12-20（wake Phase 1 硬化：P-4 跟随项）

- **任务状态变更回调（webhook 旁路，t-20261219-eb8d38）**：新增 `src/core/callback.mjs` 与契约文档 `docs/CALLBACK.md`；
  env 配置入口 `PI_TASKBOARD_CALLBACKS`（多目标 JSON：`url`/`events`/`board`/`id`/`secret`/`token`/`timeoutMs`/`maxAttempts`/`retryBackoffMs`）或
  `PI_TASKBOARD_CALLBACK_URL` + `PI_TASKBOARD_CALLBACK_{SECRET,TOKEN,TIMEOUT_MS,MAX_ATTEMPTS,RETRY_BACKOFF_MS}`（不新增 SQLite schema/列）。
  写事务提交后按新增 event 投递：`create→task.created`、`claim→task.claimed`、`progress/checkpoints/note→task.progressed`、`done→task.done`、
  `failed→task.failed`、`blocked→task.blocked`、`release/lease.reaped/reservation.expired→task.released`、`unblock/retry→task.reopened`、`cancelled→task.cancelled`；
  `update/rotate/dep.*/notify.*/callback.*` 不投递；幂等重放不写新 event ⇒ 不重复投递。载荷 `schema:"taskboard.callback.v1"`（`id/event/rawEvent/emittedAt/board/task/actor/detail`），
  头 `X-Taskboard-Event`/`X-Taskboard-Delivery`（幂等键 `tb:<task>:<rawEvent>:<attempt>:v<version>:e<eventId>`）/`X-Taskboard-Timestamp`，可选 `X-Taskboard-Signature: sha256=HMAC-SHA256(secret, timestamp.body)` 与 `X-Taskboard-Token`。
  同步可丢旁路：单次超时 `timeoutMs`（5000），有界重试 `maxAttempts`（2，含首次；网络/超时/408/429/5xx 才重试，4xx 不重试）+ `retryBackoffMs`（100）；
  重试复用同一 delivery id/载荷，接收端可按 delivery 去重；任何配置/网络/超时/审计异常都只记审计不阻断主流程（`callback.sent`/`callback.retry`/`callback.failed`，非法配置 `invalid-config`）；
  无配置/事件过滤/board 过滤不匹配 ⇒ 零请求零审计。接线：`src/core/tx.mjs#runWrite`（事务内记 event 水位，提交后投递新增契约 event）+ `src/core/tasks-write.mjs` 包装 `createTask`（幂等重放不投递）；不改 SQLite 状态机。
  测试新增 `test/callback.test.mjs` 5 例（独立进程假 HTTP 接收端：正控 create/claim/progress/done/fail/block 签名与审计、done 重放不重发；重试复用 delivery id + 接收端幂等去重；超时/400 不重试/失败隔离；非法配置、无配置、事件过滤、board 过滤阴控）；总用例 163。

- `wake-offline`：hub 行 `cwd` 作为真源——预检 `GET /v1/sessions` 命中后校验 `row.cwd` 与 taskboard DB cwd 一致，不一致/缺失硬拒 `cwd_mismatch`（0 POST）；白名单校验与 `POST /v1/sessions {id,cwd}` 的 `cwd` 均取 hub 行 `cwd`。
- `wake-offline`：新增 `no-drain-progress` 防循环闸——`pump.wake_resumed` 事件记 `refsHash`（mailbox waiting refs 指纹），同一 refs 连续 resume 2 次（`PI_TASKBOARD_WAKE_MAX_STALE_RESUMES` 可调）仍无 drain 进展则硬拒停止并审计 `refsHash/staleResumes`；refs 变化后自动清零恢复。
- `wake-offline`：`truncated` 按简化保守口径写死——列表截断时不翻页，单条详情探测仅用于识别 `readOnly` 子会话，200 非 readOnly（窗口外会话）一律按 `unknown` 硬拒，绝不误 POST（拒绝审计带 `truncated:true`）。
- `pump.mjs`/`cli.mjs`：`result.wake` 可写可配置；CLI `pump --once` 结单前 `await` 唤醒并写回汇总（`--json` 含 `wake` 对象、文本输出追加 `wake ...` 行；opt-in 关时无 `wake` 字段，退出码仍以派发为准）。
- 测试 16 → 27 条（新增 `cwd_mismatch` 正/阴控、`no-drain-progress` 正控/恢复、`truncated` 保守硬拒/命中正控、CLI await/输出、opt-in 关无 wake 字段）。

## 0.4.1 — 2026-12-20（P-5：跟随 pi-auto-core 0.4.0；版本漂移修复）

- 依赖 `pi-auto-core` 由 `^0.3.0` 抬到 `^0.4.0`（全部消费方统一，消除 0.2.0/0.3.0 混装；无代码/行为变化）。
- 版本 `0.4.0 → 0.4.1`：patch 抬版以携带 `^0.4.0` 依赖（旧版已发布包仍挂旧依赖）；发布由父会话收口（npm 仍 `0.4.0`，待父会话发布）。

## 0.4.0 — 2026-12-20（C1 notify_outbox 重试 + Q4 waiting 联动）

- DB `SCHEMA_VERSION` 4→5：新增 `notify_outbox` 表（message_id/task/board/attempt/event/target/payload/attempts/next_retry_at/deadline/created_at/last_error，`message_id` UNIQUE）。
- `notify.failed` 不再只记 event：写持久 outbox 并记 `notify.queued`；`pump --once` 每拍先重试到期的 outbox 行（退避 15s→1min→5min，封顶 5min，直到 30min deadline 可 `PI_TASKBOARD_NOTIFY_DEADLINE_MS` 覆盖）；成功删行记 `notify.sent`（`retried:true`），到 deadline 删行记 `notify.expired`；dry-run 零写盘。
- Q4 waiting 联动：任务 claim 时对 `notify_session` 写 `taskboard` expectWake（`deadline` = lease `expires_at`），heartbeat 续 deadline，release/done/fail/block/cancel/reopen 撤条目；新增依赖 `pi-auto-core ^0.3.0`。
- 用例 121 → 124（outbox 入队/重试成功、退避序列与 deadline、waiting 写续撤）。

## 0.3.12 — 2026-12-19（schema v4 检查点 + brief 暴露进度事实）

- `src/db.mjs`：`SCHEMA_VERSION` 3→4；`tasks` 新增 `checkpoints_json TEXT NOT NULL DEFAULT '[]'`，`migrateSchema` 增量加列（旧库/重复打开幂等，新库建表即含列）。
- `taskboard progress <id> --token T` 新增可选 `--checkpoints '<JSON array>'`（替换式写 `checkpoints_json`）：校验 JSON 数组、元素为对象且至少含 `id`/`title`/`status`，`status ∈ pending|doing|done|failed|unverified`，`evidence/commit/verifiedBy/at` 仅接受字符串；坏输入 exit 2 `invalid-checkpoints`。原 `--percent`/`--note` 行为与事件审计保留，检查点写入记 `checkpoints` 事件（带完整检查点数组）。
- `brief()` 的 `active[]` 增量返回 `progress`、`progress_note`、`attempt`、`last_error`、`needs`、`checkpoints`（解析后数组；旧行/坏数据回退 `[]`）；`line`/计数与既有消费方保持兼容。`decorate`/`show` 同样解析 `checkpoints` 数组。
- 测试 118→121：旧库 v1→v4 迁移与幂等重开、`progress --checkpoints` 正/负样例与替换/审计、`brief` 字段暴露（含坏 JSON 回退与 CLI `--cwd --json`）。

## 0.3.11 — 2026-12-19（boot enabled 默认关 + 扩展不再自动激活工具面 + tasks 拆子模块）

- `src/boot/config.mjs`：`sessions[].enabled` 缺省 `true` → **`false`**（只有显式 `enabled: true` 才允许 boot 拉起）；
  `boot-list.txt` 名单项在解析时显式标 `enabled: true`（显式条目，不因缺省变更被误关）。测试/README 同步。
- `extensions/pi-taskboard.ts`：删除 `session_start` 无条件 `setActiveTools` 钩子（不再每次会话自动激活
  `tool_search` / `taskboard` 工具面；`exposure:"deferred"` 与 `/board` 不变）。
- 文档：README 标注 `enabled` 默认关、systemd timer 模板默认不启用（本包不自动 enable，需显式 `enable --now`）；
  删除「`session_start` 兜底激活」条目。测试更新（扩展 7 → 5 例、总用例 120 → 118；boot/boot-list 夹具显式 `enabled:true`）。

## 0.3.10 — 2026-12-19（core/lifecycle 拆子模块）

- `src/core/lifecycle.mjs` 拆 `src/core/{state,tx,tasks,board}.mjs` + 41 导出 barrel（core 47 名不变），notify/reap/format import 改新模块消除循环依赖；`pump.mjs` 动态 import `reapForPump` 改静态；无行为变化；用例 120 未变。

## 0.3.9 — 2026-12-19（core/boot 拆子模块 barrel 兼容）

- `src/core.mjs` → `src/core/{lifecycle,notify,reap,format}.mjs` + barrel；`src/boot.mjs` → `src/boot/{config,decide,hub,ledger,run,schedule}.mjs` + barrel；导出集逐名不变（core 47 / boot 64），无行为变化；用例 120 未变。

## 0.3.8 — 2026-12-19（可复用判据迁 pi-session-registry + 命令分词迁 kit）

- 删本地 `isSubagentRunSessionFile` 与 `reusableSessionFor` 判据体，改调 `pi-session-registry#pickReusablePeer`（新增依赖 pi-session-registry ^0.1.5）；extension 命令分词改 kit `tokenizeCommandArgs`；kit 依赖下限 ^0.6.9；用例 120 未变。

## 0.3.7 — 2026-12-19（sha256 与 spawn 计数判据下沉 pi-plugin-kit）

- `sha256` 改 import kit `sha256Hex`；`countSpawnsThisHour` 保留读目录、计数委托 kit `countSpawnsThisHour(records, now)`（跳过 reused / 窗口 [now-1h, now]）；kit 依赖下限抬到 `^0.6.8`；用例 120 未变。

## 0.3.6 — 2026-12-19（boot-minimal：boot 名单）

- `taskboard boot` 新增运行期名单叠加：`boot-list.txt`（`@at <ISO>` / `@always` 等）+ `boot-aliases.tsv`，与常驻 `boot-sessions.json` 合并（`covered`/`no-brief` 警告/`--list-file`/`--no-list`）；常驻项 `enabled:false` 不被名单同名吞掉。
- 名单缺失时既有常驻项原样保留；`--dry-run` 不落盘/不消费名单；用例 107→120。

## 0.3.5 — 2026-12-18（capability-converge3 lane H + 依赖改 caret 范围）

- capability-converge3 lane H：`hubRequest` 的 HTTP 搬运改走 `pi-hub-client#hubFetchJson`（`{ok,status,data}`、调用方 5s/1.5s/60s 超时、未解析端点守卫保持）。
- 内部依赖改 caret 范围（`pi-hub-client ^0.1.4` 等；仅内部 API 不兼容变更时抬下限，不再精确 pin）；用例 106→107。

## 0.3.4 — 2026-12-18（描述/README 刷新）

- 描述刷新（POINTER 索引）+ kit pin 0.6.7 / hub-client 0.1.3 / source-gate 0.1.3；用例 106 未变。

## 0.3.3 — 2026-12-18（capability-converge3 收口）

- capability-converge3 lane I + mailbox API 收敛：pointer resolvePointerFile 走 kit agentDir(env)，reusableSessionFor env 透传并用 kit canonPath；kit pin 0.6.6 / hub-client 0.1.2 / source-gate 0.1.2；用例 103→106。

## 0.3.2 — 2026-12-18（capability-converge2）

- `src/paths.mjs#expandHome` 改转出 `pi-plugin-kit` 0.6.5。
- 依赖 pin 同步：`pi-plugin-kit` 0.6.4→0.6.5、`pi-hub-client` 0.1.0→0.1.1、`pi-source-gate` 0.1.0→0.1.1。
- 用例 103（未变）。

## 0.3.1 — 2026-12-18

- 能力归属收口：hub 端点解析迁 L1 `pi-hub-client` 0.1.0（boot 保留 options 薄适配与 `port` 字段，HTTP 层留原包）；allow 判据迁 L1 `pi-source-gate` 0.1.0（pump 保留剥 `problem` / 内部 realpath / `PI_TASKBOARD_ALLOW_FILE` 优先级 3 处差异）；`parseDurationMs` 与 `pointer` 原子写迁 `pi-plugin-kit` 0.6.4（显式 0644/0700，失败 throw 行为不变）；新增依赖 `pi-hub-client` / `pi-source-gate`，`pi-plugin-kit` pin 0.6.3 → 0.6.4。
- 已知边界：显式 `PI_HUB_URL` 原样去尾斜杠保留（不再经 URL 重写/补默认端口）；畸形 `listen.json` 端口且无 `--port` 时端点未解析（fail-closed，不再回退 6768，boot 的 `--wait-ready` 文案已守卫）。
- 用例 103（未变）。

## 0.3.0 — 2026-12-18

- **工具降载（按需暴露）**：`taskboard` 工具改为 `exposure:"deferred"` + `namespace`（一行 `机械任务领取栏` 描述，完整动词见 `taskboard --help` / `/board`），不再每会话常驻申明 5,807 字符 schema；`session_start` 在宿主注册了 `tool_search` 且未激活时激活它（由 `tool_search` 按需加载完整 schema），没有 `tool_search` 时直接激活 `taskboard` 本身兜底；`inChildProcess()` 早退不变、`session_start` 只激活不重复注册；description 686→418 字符（action enum 与 51 个参数契约完整保留）；CLI/bin/`/board` 能力零变化。
- **pump kickoff 改短指针（C-1）**：完整 brief 仍落盘 `briefs/<task>-a<attempt>.md`（含 spec/acceptance/执行约定），派发 kickoff（spawn `--kickoff-file briefs/<task>-a<attempt>.kickoff.md` 与复用 `--follow-up`）只保留 `【pi:taskboard:task】` 头 + `先读 <briefFile>（或 taskboard show <id>）` + `claim <id> --reserve <token>` + exit 3 停手指令，不再内联 task.spec/acceptance 全文（单条约 3,600 → 约 500 字符）。
- 测试增至 103 用例：新增 `test/extension.test.mjs` 7 例（deferred/namespace/非 direct、action/参数契约与 CLI 动词对齐、子进程早退、session_start 激活/已激活不重复设置/无 tool_search 兜底/无工具列表 stand-in），`test/pump.test.mjs` 新增 kickoff 短指针 + 完整 brief 落盘可读断言，`test/reuse.test.mjs` 同步新增长度上限与 briefFile 可读断言。
- **修复 pump 复用目标仍可能误指派专门拉起的会话（planner/peer）**：复用排除集合再并入 spawn ledger（`<agentDir>/state/session-spawn/spawns/*.json` 的 `sessionId`）记录的全部会话——这些会话都带特定 goal 被专门拉起（`spawn_peer_session` 拉起的常驻 planner/peer、交接、其他 worker），不是可复用空闲 worker 池；R610/R611 常驻并行度 planner（source=tool、只读未碰任务板）两次被 `pump.reused` 错派新任务 reservation 即此缺口。坏 JSON/坏条目跳过、不影响其它排除源；测试增至 95 用例（ledger 命中跳过 + 坏记录/无关 sessionId 阴控）。

## 0.2.0 — 2026-12-18

- **默认不限制并发/配额/批次**：板级 `max_parallel` 缺省 2→0、全局 `PI_TASKBOARD_MAX_PARALLEL` 3→0、
  pump 预检配额 `PI_SPAWN_MAX_PER_HOUR` 4→0、单拍批次上限 4→`PI_TASKBOARD_PUMP_BATCH`（默认 0 = 不限制）；
  全部在阈值 >0 时才拦，`taskboard config --max-parallel` 接受 0。README 同步。
- **新增 `taskboard boot`（boot 调度下发到 pi-taskboard）**：`--tick boot|schedule|all`、`--dry-run`、`--json`、`--config`、`--state`、`--wait-ready`、`--desktop-grace`、`--port`；判定链/skip reason 与 hub boot 对齐（schedule→disabled→inactive→missing_dir→live→expired→quota_kickoffs/quota_cost→too_many_live；at 23h 闭区间补跑、window 1–120、cron 5 段），v1 `boot-sessions.json` 与 v2 `boot-state.json` 兼容（可读 v1、只留 7 天），桌面闸门只对 boot tick 生效，hub 只走薄 HTTP（`/v1/health`、`/v1/sessions?live=1`、`/v1/workspaces?limit=2000`、`/v1/usage`、`POST /prompt`、`DELETE /v1/sessions/:id`），无 prompt 才带 `boot:true`；新增 `systemd/taskboard-boot{,-schedule}.{service,timer}` 替代 `pi-hub-boot*`；新增 `test/boot.test.mjs` 23 例（纯函数 + 假 fetch/假时钟，不联网不 sleep）。**follow-up（单通道注入）**：`prompt` 字段 deprecated——解析不报错、归一化 `prompt:null`、收 `warnings:[{code:"prompt_deprecated",index,cwd,field:"prompt",message}]` 并打 `BOOT warn prompt_deprecated cwd=... index=... ...`；执行路径不再发任何 prompt（无 `POST /prompt`、无 `DELETE` stop、无重试/promptFailed 分支），`POST /v1/sessions` 一律带 `boot:true`（首轮由 pi-auto boot-brief 从 `.pi/boot/INBOX.md`/pointers 单通道注入）；`--json` 顶层新增 `warnings`，`opened` 项 `prompt:null`，`BOOT ok`/`BOOT dry-run` 行不再带 prompt 后缀。
- 测试增至 91 用例：新增 `test/boot.test.mjs` 23 例（cron/at/23h 补跑边界、坏配置字段、配额与「量不到不拦」阴控、state v1/v2 跨天/7 天 prune、tick 分工与判定链每个 skip reason、桌面闸门假时钟、dry-run 零写盘、prompt 废弃警告阳/阴用例、无条件 `boot:true` 源码阴控、boot 回显 warn 不 skip、live!==true→hub_too_old、inactive/usage 降级、CLI 接线退出码）。
- **修复 pump 同拍并发双计**：事务内 `reserveOne` 已把任务置 `reserved`，旧 picks 循环又叠加 `usedBoards`/`chosen.length`，导致板/全局 `max_parallel=N` 实际同拍只派 N-1 个；现改为只读当前 `activeCounts`（dry-run 单独模拟 planned 占用，与真实一致）。板级 `max_parallel=N`（`taskboard config <board> --max-parallel N`）或全局 `PI_TASKBOARD_MAX_PARALLEL=N` 现在真能同拍自动拉起/复用最多 N 个 peer 各负责一条任务。
- 测试增至 68 用例：新增 board max_parallel=3 同拍 3 peer + dry-run 同口径、global cap=2 跨板/单板同拍封顶阴性控制。
- **修复 pump 复用目标误派**：`reusableSessionFor` 增加排除自动化托管会话（`boot:true` / `bootSession` 非空，专门调度的 boot/值班会话）与 taskboard 历史会话（`tasks.created_by`、`reservations.worker_session_id`、`leases.session_id`、events 的 actor 与 `detail.sessionId`，涵盖已派发但未 claim / 已 claim 过 / 创建过任务的调度会话）——不再把任务派给“已经发过一次的不活跃 agent”或“专门调度的 agent”，回落 `pi-peer-agent` 新建 worker；`createTask`/幂等重放返回的任务改用注入的 `now` 计算 overdue/stale（测试时钟确定性）。
- 测试增至 66 用例：新增 boot/bootSession、任务创建者、历史已派发（未 claim）、历史已 claim worker、跨拍不再复用同会话等阴性控制。

## 0.1.0 — 2026-12-17

- 首个版本（M0/M1）：SQLite 任务板（`<agentDir>/state/taskboard/board.db`），状态机
  `new/todo/reserved/doing/blocked/done/failed/cancelled`，deps 门、attempt/last_token fencing、
  lease + heartbeat/reap（TTL / 本机死 pid 宽限 / 跨 host 只按 TTL）、命名资源互斥锁（容量可配，随 lease 释放）。
- `taskboard` CLI（`--json` 单行；退出码 0/2/3/4）与单个 agent 工具 `taskboard` + `/board` 命令，无角色闸门。
- `taskboard pump --once`：无状态机械派发（reservation token → `pi-peer-agent --source auto`），
  成功/可重试失败/不可重试失败/超时四分支回滚，写 `queue_reason` 不丢任务。
- pump 配额/白名单与 `pi-peer-agent` 同口径：ledger 按 `at ∈ [now-1h, now]` 且排除 `reused`；
  allow.json 走 `PI_SPAWN_ALLOW_FILE`/`PI_AUTO_AGENT_STATE` 优先级 + strict fail-closed 解析 + realpath cwd 比较。
- pump 瞬时/容量失败（`too_many_peer` / `too_many_live` / retryable）写 `queue_reason=spawn:<reason>@<epochMs>` 冷却 60s；冷却内跳过该任务且零写盘/零 event，到期重派，手工 claim 不受冷却影响。
- reservation claim 在 CLI 无 sessionId 时回填 `worker_session_id` 到 `lease.session_id`，保证同会话工具自动续租命中。
- 工具 `taskboard` 补 `config` action（改 board `max_parallel` / `enabled`，与 CLI 同源；缺省 `board` 取当前 cwd 派生板）。
- 初始测试 22 用例：并发 claim 唯一赢家（12 进程 / 9 进程锁冲突）、token/attempt 失效、租约回收、
  deps/环拒绝、资源锁容量与回滚、pump dry-run/reserve/spawn/失败/超时/配额/allow 解析/ledger 配额对拍、CLI 与 `run` 包装。
- 修复：独立 CLI `claim` 默认不再把短命 CLI 进程 `process.pid` 写进 `lease.pid`（改为 `NULL`，只按 TTL 回收，避免进程退出 5s 后被 `pid-gone` 误回收导致 `done` 报 invalid-token）；
  保留显式 `--pid` 覆盖（按该 pid 探活，`procStart` 仅 `pid=当前进程` 时取）；`taskboard run` 包装器显式传自身 pid(+`procStart`) 保持 pid 探活与自心跳；
  `core.claimTask` 区分 `pid===null`（不写 pid）与未提供（保持 `process.pid` 默认）；CLI `pid=null` 时 owner 回落非空 `"cli"`（`created_by`/事件 actor/`cancel --owner` 不再失效），非整数 `--pid` 不回落短命 pid。
- 测试增至 28 用例：新增 CLI `claim` 默认 `pid=NULL` 跨 5s 宽限不被 reap 且原 token 可 `done`、显式死 `--pid` 阴性控制仍被 reap、`run` 包装器记录存活 pid 且不被宽限回收、`run` 自心跳（ttl 3s 观察到 heartbeat_at > claimed_at）、`claimTask` pid 默认/`null` 语义、pump `too_many_peer`/`too_many_live` 冷却与零写盘零 event、`cancel --owner` 与坏 `--pid` 阴性控制。
- **终态/blocked 的 mailbox 通知（可丢旁路）**：`create`/终态动作支持 `--notify-session <sid>` / `--notify-label <label>`（存 `task_notify` 表，label 按小写 `<ns>:<value>` 形状校验并原样透传，session 优先；`done`/`fail`/`block`/`cancel` 可用同名参数覆盖）。
  终态/blocked（含 `done --gate fail` 与超 `max_attempts` 的租约回收）后调 `mailbox-send --session-id|--to <target> --from taskboard --id taskboard:<id>:<attempt>:<event>:v<version> --pin --follow-up <≤200 字摘要>`；
  成功/失败只记 `notify.sent`/`notify.failed` event，失败不影响板状态/退出码、不重试；无订阅目标零调用零 event；`done` 幂等重放不重发。工具 `taskboard` 同步新增 `notifySession`/`notifyLabel` 参数。
- **pump 优先复用同 cwd 空闲真·平级会话**：先经 `mailbox-send --list --json`（不自己解析 mailbox 根/不读 presence，不新增 mailbox 根读方）找 `busy === false` 且同 realpath cwd、有 `sessionId`、非 `self`/子代理归档的会话，
  投递 `mailbox-send --session-id <sid> --id taskboard:dispatch:<task>:<attempt>:<token8>（<token8>=本次 reservation token 前 8 位：同 reservation 幂等、新 reservation 换 id） --pin --follow-up <brief>`；成功则 reservation 只填 `worker_session_id`（`worker_pid=NULL`，仅按 TTL 回收），同拍一个空闲会话只复用一条；
  `busy` 缺失按未知不当空闲；投递超时按未知保留 reservation（不回落 spawn）；投递失败记 `pump.reuse_failed` 后回落 `pi-peer-agent` spawn；`--dry-run` 不读名册、零副作用。
- 测试增至 51 用例：新增 `notify.test.mjs`（fake `mailbox-send` 的成功/失败/缺失/无目标/200 字截断/重放不重发/回收阻塞/覆盖参数与非法 label/同 attempt 新 version 换 id 阴性控制）与 `reuse.test.mjs`（fake `mailbox-send --list/--session-id`：优先复用、busy 缺失或 true/self/异 cwd/子代理/missing-sessionId 阴性控制、失败回落、超时未知、每拍单会话、复用失败会话同拍去重、幂等 dispatch id 去歧义、claim 回填 session 且 pid=NULL）。
- **任务等级/时效/进度描述/轮回/自动指针（59 用例）**：
  - 新列 `level`（`p0..p3`，默认 `p2`）、`due_at`、`expires_at`、`progress_note`、`archived_at` 与 `board_config.pointer_file`；schema v1→v2 增量迁移（只加列，旧行 `level=p2`）。
  - 排序/过滤：`priority DESC, level ASC, seq ASC`；`list --level --due/--overdue --stale --archived`；`update <id> --level --priority --due-at --expires-at --title`（无 token，记 `update` event，`none` 清空）。
  - 时效性：`due_at<=now` ⇒ `overdue`（仅标记）；`expires_at<=now` ⇒ `stale`/陈旧即失效（`ready=false`，自动 claim 跳过、按 id claim 报 `task-stale`，`--force` 可越权；`update --expires-at` 续期；pointer/brief 均出 stale 清单）。
  - 进度描述：`progress --note`/`note` 落 `progress_note`（不只在事件流），`show`/`list`/指针块可读。
  - 轮回已完成任务：`rotate [--keep N] [--older-than DAYS]` 给终态任务置 `archived_at`（不删行/事件；默认 keep=10 + older=3d 同时满足），`pump --once` 每拍自动轮转（无候选零写盘）；默认视图隐藏 archived，`show` 仍可读，`list --archived` 包含。
  - 自动更新任务指针：新 `src/pointer.mjs` 生成 `<!-- BEGIN/END generated:taskboard-pointer -->` 标记块（纯 DB 现算、无时间戳 ⇒ 幂等），块外逐字节不动；`index`（default write / `--check` 漂移或缺失 exit 1 / `--dry-run` diff）；`config <board> --pointer-file F` 后任意写路径/pump 收口自动刷新（旁路失败不影响板状态）；文件可反查 board 归属。
  - 工具 `taskboard` 新增 action `update`/`rotate`/`index` 与参数 `level`/`dueAt`/`expiresAt`/`archived`/`due`/`stale`/`file`/`recent`/`mode`/`keep`/`olderThan`/`pointerFile`；CLI 同步（`update`/`rotate`/`index` 与 create/list/brief/config 新参数）。
  - 测试 51→59：`test/features.test.mjs` 覆盖 level 排序/校验与过滤、due/expires 解析与 stale 拒领/续期、progress_note、update 清空、rotate（keep/older-than/幂等/archived 不可改）、pointer（块外保留/漂移与缺文件 exit 1/dry-run 零写/自动刷新/块幂等）、brief 计数、v1→v2 迁移。
