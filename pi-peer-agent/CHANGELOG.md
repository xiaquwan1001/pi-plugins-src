# CHANGELOG

## 0.15.1 — 2027-01-01

- 来源白名单与平级会话筛选改由本包实现，不再安装 `pi-source-gate` 和 `pi-session-registry`。名册读面继续由 `pi-presence-contract` 提供，原有来源、复用判据和路径优先级不变。

## 0.15.0 — 2026-12-31

- `spawn_peer_session`、provider、`/spawn` 与 CLI 可选精确 `model`。未确认不发 prompt，重放核实在线模型；不同模型独立去重。模型解析依赖 `pi-plugin-kit@>=0.6.23`。

## 0.14.0 — 2026-12-31

- 使用 Hub sessions 接口；完成通知跟随已核实的交接。

- `notifyOnDone` 订给派发者自己时，发送前用可选的 `pi-agent-handoff/contract` 的 `readHandoffRoute` 解析接手者。只发一次，审计保留原目标和实际目标；第三方收件人不变。

### Mailbox 新会话投递来源契约

- 新增 `test/mailbox-source-contract.test.mjs`：钉住 `--source mailbox` 无 `--allow`/allow.json 时 fail-closed `cwd_not_allowed`
  （零 hub 请求），以及带 `--allow` 时走当前 hub 通用 sessions API 建新会话 + 投 kickoff、stdout 单行 JSON 供
  `mailbox-send --avoid-claimed --spawn-if-missing` 解析 sessionId。无运行时代码变更。


## 0.13.0 — 2026-12-30

- 可选完成通知改为单行目标、观察状态和 worker 会话指针，在线用 steer，离线先排队再尝试恢复原会话。

## 0.12.0 — 2026-12-29

- 记录发起工作区，新增纯 Node `pi-peer-agent/history`；`--list --json` 同步提供来源与完成通知观察，供工作区收件箱只读汇总。

## 0.11.1 — 2026-12-29

- 创建会话和投递 kickoff 共用稳定操作键，分开报告两阶段的去重状态。已建会话但投递失败时返回会话信息；归档按目录与任务隔离。

## 0.11.0 — 2026-12-28（只读查询 peer 任务）

- 新增 `pi-peer-agent --peers [--cwd DIR] [--parent-session ID] [--json]`，与 `/peers` 共用在线名册、任务短预览和 `last_report` 调用提示；`--list` 仍查历史账本。
- 通过 `pi-session-jsonl` 读取活跃分支，跳过 fork 继承与自动提醒，任务最多 64 个码点。仅传递会话 ID，不依赖汇报插件。

## 0.10.5 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.10.4 — 2026-12-27（hub 通用面窄令牌兼容 + 复用投递收敛 pi-notify-core）

- 当前 hub 主路径（0.87.0+ 窄令牌已放行 `GET/POST /v1/sessions` + prompt/abort）保持通用会话面优先：探活 `GET /v1/sessions?live=1` → `POST /v1/sessions` → `POST /v1/sessions/:id/prompt`，不依赖已删除的 `/v1/handoff`；注释/文案/错误提示把它明确标为仅旧 hub 回退，且主端点 403 + legacy 404 时以主端点 403 报错（不掩盖成 `hub_too_old`）。
- 依赖 `pi-notify-core` 下限抬到 `^0.1.1`（复用投递事件/plan/argv 构造）。
- `src/state.mjs#deliverViaMailboxSend` 改走 `pi-notify-core` 的 `buildReuseDeliveryEvent` → `planReuseDelivery` → `dispatchMailboxNotification`，移除直接 `execFileSync("mailbox-send")`；保留 `--id` 幂等、无 `--queue-if-offline`、失败词表 `mailbox_missing`/`mailbox_failed`/`timeout`（`--pin` 由默认值显式输出）。
- 测试：A1 正路改用当前 hub 通用面 + 窄令牌并断言零 `/v1/handoff`；新增当前 hub 403 + legacy 404 报错用例；`test/reuse.test.mjs` 适配统一出口 argv（`--pin`/`--`）；用例 74→75。
- README/CLI help/工具描述/registry 同步：主传输 hub sessions API，legacy `/v1/handoff` 仅旧 hub；复用投递经 pi-notify-core。

## 0.10.3 — 2026-12-27（presence 读取改直接消费 pi-presence-contract）

- `src/state.mjs`：名册读面（`registryRoot` / `listLivePresence` / `DEFAULT_STALE_MS`）与 `src/completion.mjs` 的判活（`pidAlive` / `readProcStart`）改为直接 import 零依赖 `pi-presence-contract`；pi 会话语义的 peer 判据仍来自 `pi-session-registry/lib`。
- 新增依赖 `pi-presence-contract@^0.1.0`；行为与导出名不变（`state.mjs` 仍转出 `mailboxRoot` / `listLivePresence` 等）。

## 0.10.2 — 2026-12-27（完成通知迁移到 pi-notify-core）

- 完成通知统一走 `pi-notify-core`：`src/completion.mjs` 的 `sendCompletionNotification()` 改为构造标准化通知事件
  （`source:"pi-peer-agent"` / `kind:"done"` / `from:"pi-peer-agent"` / `target.sessionId` / `deliverAs:"followUp"` /
  `policy:{queueIfOffline:true,pin:true,includeSelf:true}`）并调 `dispatchMailboxNotification()`；参数拼装、queued 回执
  解析与失败词表（`timeout`/`mailbox_missing`/`mailbox_failed`）收敛到 L1 库单一实现。
- 行为不变：仍输出 `--session-id`/`--from`/`--id`/`--pin`/`--follow-up`/`--queue-if-offline`/`--include-self`；
  bin 解析优先级（`opts.bin` → `PI_SESSION_SPAWN_MAILBOX_BIN` → `mailbox-send`）与超时（默认 20000ms）保持不变；
  成功/queued/fail-soft 返回形状与审计状态机不变。`parseQueuedReceipt()` 保留导出并委托 `parseMailboxQueuedReceipt()`。
- `package.json` 依赖新增 `pi-notify-core@^0.1.0`；用例 74 不变（现有断言已覆盖参数/flags/queued/fail-soft）。

## 0.10.1 — 2026-12-27（完成通知显式 `--include-self`，修防自投误判丢件）

- `src/completion.mjs` 的 `sendCompletionNotification()` 调用 `mailbox-send` 时显式加 `--include-self`：
  notify watcher 是派发会话 pi 进程的 detached 子进程，`mailbox-send` 的 `owningPiPid()` 会把派发会话
  （= 通知目标）认成「本会话自己」而触发防自投闸（exit 3，且该分支不走 `--queue-if-offline`），完成通知静默丢件
  （现场 3 条 `notify_failed` 记录：`de5066bc`/`45588c78`/`d27dfe9e`）。点名机器通知不是人工自投，该闸不适用。
- 用例 74 不变（正路 e2e 断言补 `--include-self`）。

## 0.10.0 — 2026-12-26（首轮 kickoff 统一为文件指针，与 handoff 共用 kit 原语）

- 新会话首轮不再把 brief 全文预注入：`spawn()` 在 hub 探测通过后先归档全文到
  `<agentDir>/state/session-spawn/briefs/<sha256前12>-<owner前8>.md`，交给 hub 的 `brief` / prompt 只是
  `【交接进度文件】… <绝对路径>` 指针正文（`pi-plugin-kit@0.6.18` 的 `prepareKickoff` / `kickoffPointerBody`）。
- hub 端点不在本机或写盘失败 ⇒ 自动退回全文（与 handoff 同一退化口径）；原始 brief 的 40 字符/32 KiB 契约照旧先判。
- `reuseLive` 复用投递同样改为文件指针；投递失败回滚刚新建的归档，传输前失败零残留不变。
- 结果/ledger/audit 新增 `kickoffMode` / `briefFile` / `briefBytes` / `kickoffBytes`（成功与复用路径都带）。
- `pi-plugin-kit` 依赖下限抬到 `^0.6.18`；用例 73→74（新增远端 hub 退回全文用例）；README/tool/CLI 文案同步。

## 0.8.0 — 2026-12-26（编排完成通知 notifyOnDone）

- 新增 opt-in 编排完成通知：`spawn` / provider 输入 `notifyOnDone:boolean`（默认 `false`）+ `notifySession:string`；CLI `--notify-on-done [--notify-session ID]`；tool/命令 `/spawn` 同名参数。缺省目标：tool/命令取 `sessionIdentity(ctx).sessionId`，provider/CLI 回落 `parentSessionId`；开启但无合法目标 ⇒ `invalid_input`（零请求零写盘）。
- 语义：spawn 成功后登记 `<stateRoot>/notify/<sessionId>.json` 并拉起脱离进程 watcher（`bin/pi-peer-agent-notify-watch.mjs`），只读名册/会话文件；子会话忙过回到空闲 ⇒ `idle`，名册消失或 pid 退出 ⇒ `exit`，会话尾 `stopReason=error|aborted` ⇒ `error`；随后经 `mailbox-send --session-id <target> --from pi-peer-agent --id peer-agent:done:<sid>:<target> --pin --follow-up --queue-if-offline` 投递一次通知，正文含 `goal/session/cwd/elapsed/ended/lastReport(last_report 指针)/sessionFile?`。
- 幂等/重放：状态机 `pending→watching→sending→sent|failed|expired`，watcher 文件锁；同 sessionId 已有记录（含 hub dedupe 重放）不再覆盖/不再拉 watcher；投递 id 稳定，读方按 id 去重；重启不重发。
- fail-soft：watcher 拉起失败、`mailbox-send` 缺失/超时/非 0 都只记 audit（`notify_schedule_failed`/`notify_failed`/`notify_expired`），不改 spawn 结果；目标离线由 `--queue-if-offline` 落 pending（`notify_deferred`）；`PI_RUNTIME_QUIET`/无 UI (-p/json) 会话无 presence 时按 pid 退出兜底、无 pid 无 presence 则超时过期，不阻塞。
- 边界：`reuseLive:true` 复用路径不登记完成通知（结果 `notify:{enabled:true,scheduled:false,reason:"reused"}`）；v1 仍无 hub env 注入通道，完成判定来自名册/pid 观察而非子进程回调。
- 用例 62→70（新增 `test/completion.test.mjs`：默认关零副作用、dry-run/非法输入阴性控制、正路 e2e busy→idle 恰一次+重放不重发、失败 fail-soft、离线 queued、reuseLive 阴性控制、pollCompletion idle/exit/error 判定、CLI `--notify-on-done` + pid 退出兜底 e2e）；README 同步。

## 0.7.4 — 2026-12-24（peer-notice 注释校正）

- `src/peer-notice.mjs` 注释：名册唯一写者/维护方由 pi-mailbox 更正为 pi-session-registry；无行为变化，用例 62 未变。

## 0.7.3 — 2026-12-23（补发已合并但未进 npm 的源码/README 改动）

- 补发 0.7.2 之后已合并的本地改动（README 与 `src/spawn/orchestrate.mjs`）；无新增接口变化，用例 62 未变。

## 0.7.2 — 2026-12-21（日志轮转阈值走 pi-plugin-kit）

- `src/state.mjs` 本地 `LOG_MAX_BYTES = 2*1024*1024` 改调 `pi-plugin-kit#DEFAULT_LOG_MAX_BYTES`（同值 2 MiB）；无行为变化；用例 62 未变。

## 0.7.1 — 2026-12-20（版本漂移修复：补发已合并的 spawn 拆分内容）

- 补发内容：`src/spawn.mjs` / `src/spawn-api.mjs` 等 592e83c 已合并改动随本版进入 npm tarball；无新增行为变化。

## 0.7.0 — 2026-12-20（Q2：hub transport 传 relation=spawn）

- `src/transports/hub.mjs` POST /v1/handoff payload 增 `relation:"spawn"`（`stopOld:false` 保持；hub 侧不再把父会话误写 `handedOffTo`/强制 inactive，保留血缘）。
- 用例 62 不变（A1 增 relation=spawn 断言）。

## 0.6.10 — 2026-12-19（剥离预注入提示字段 + spawn-api 拆子模块 + digest 走 kit）

- `spawn_peer_session` 工具注册对象删除 `promptSnippet` / `promptGuidelines`（预注入提示字段已剥离）；`description` / `parameters` / 执行行为不变。
- `src/spawn-api.mjs` 拆 `src/{spawn,api-contract}.mjs`（导出集与行为不变）；`reuseDeliveryId` 摘要改走 kit `sha256Hex`；用例 62 未变。

## 0.6.9 — 2026-12-19（注释与旧路径引用清理）

- 清理 `src/spawn-api.mjs` / `src/state.mjs` / `src/transports/hub.mjs` 注释与旧路径引用；无代码/行为变化；用例 62 未变。

## 0.6.8 — 2026-12-19（可复用判据迁 pi-session-registry + 分词/clampGoal 迁 kit）

- `pickReusablePeer` 改调 `pi-session-registry`（registry 下限 ^0.1.5）；extension 分词改 kit `tokenizeCommandArgs`；`clampGoal` 委托 kit `clampText`；kit 下限 ^0.6.9；用例 62 未变。

## 0.6.7 — 2026-12-19（spawn 每小时计数判据下沉 pi-plugin-kit）

- `countSpawnsThisHour(records, now)` 改 thin 转出 kit（过滤判据只在 kit 一份）；kit 依赖下限抬到 `^0.6.8`；用例 62 未变。

## 0.6.6 — 2026-12-18（capability-converge3 lane H + 依赖改 caret 范围）

- capability-converge3 lane H：`hubProbe`/`hubSpawn` 的 HTTP 搬运改走 `pi-hub-client#hubFetchJson`（`HUB_TIMEOUT_MS`、掉 `from` 重试、401/404/405 词表、`kindForSource` 保持）。
- 内部依赖改 caret 范围（`pi-hub-client ^0.1.4` 等；仅内部 API 不兼容变更时抬下限，不再精确 pin）；用例 61→62。

## 0.6.5 — 2026-12-18（描述/README 刷新）

- kit pin 0.6.7 / hub-client 0.1.3 / registry 0.1.3 / source-gate 0.1.3（无代码/行为变化）；用例 61 未变。

## 0.6.4 — 2026-12-18（capability-converge3 收口）

- repin kit 0.6.6 / hub-client 0.1.2 / registry 0.1.2 / source-gate 0.1.2（无代码/行为变化）；用例 61 未变。

## 0.6.3 — 2026-12-18（repin）

- 依赖 pin 同步：`pi-plugin-kit` 0.6.3→0.6.5、`pi-hub-client` 0.1.0→0.1.1、`pi-source-gate` 0.1.0→0.1.1、`pi-session-registry` 0.1.0→0.1.1（无代码/行为变化）。
- 用例 61（未变）。

## 0.6.2 — 2026-12-18

- hub 端点解析迁 L1 `pi-hub-client` 0.1.0（保留本包超时/重试/401 词表，HTTP 层留原包；新增依赖 `pi-hub-client`）。
- allow.json 判据（`policy.mjs` 转出 + `spawn-api.mjs` 的 `resolveAllowFile` 委托）迁 L1 `pi-source-gate` 0.1.0（`taskboardEnv:false` 保持 peer 旧口径；新增依赖 `pi-source-gate`）。
- 用例 61（未变）。

## 0.6.1 — 2026-12-18（名册读面转出 registry + kit 0.6.3 repin）

- 名册读写判据（`listPresence` / `listLivePresence` / `peerSessionPresence` / `peersInCwd` 等）统一来自 `pi-session-registry/lib`，`src/state.mjs` 不再自带第二份实现；新增依赖 `pi-session-registry` 0.1.0。
- 审计追加改走 `pi-plugin-kit` 的 `appendAuditLine`（对外字段不变）；`pi-plugin-kit` pin 0.6.1 → 0.6.3。
- 用例 61（未变）。

## 0.6.0 — 2026-12-18

**后来者通报默认关闭（opt-in）+ 新增只读 `/peers` 查询 + 压缩 `spawn_peer_session` 描述**

- **`PI_SESSION_SPAWN_PEER_NOTICE` 改为默认关**：显式 `on`/`1`/`true` 才开启（写侧点名件与读侧观察器同时生效）；
  缺省/`off`/`0`/`false`/其他值都是关。`extensions/pi-peer-agent.ts` 的 `session_start` 观察器先过该开关再装，
  默认既不写 `state/session-spawn/peer-notices/`，也不建 5 s 轮询 timer。`/mailbox`、`--list`、`/spawn` 行为不变。
- **新增 `/peers` 命令**（`inChildProcess()` 早退之后注册，子进程里不注册）：只读列出当前 cwd 的活平级会话，
  每行 `pid / 忙闲 / sessionId / startedAt / cwd`，同 sessionId 命中 spawn ledger 时附 `spawned <source> <at> goal=<goal>`。
  复用 `src/state.mjs` 的 `listLivePresence` / `peerSessionPresence` / `peersInCwd` + `readLedger`（新增
  `peerSessionsInCwd()` 纯读数据面）；不写盘、不装观察器、不消费点名件。
- **压缩 `spawn_peer_session` description**（约 620 → 约 480 字符）：不改成 `exposure:"deferred"`（保留
  `promptSnippet` / `promptGuidelines` 的跨仓派活指引）；参数与执行行为不变。
- 用例 59 → 61：`test/peer-notice.test.mjs` 8 条默认-on 用例改为显式 `PI_SESSION_SPAWN_PEER_NOTICE=on` 并补默认关断言；
  `test/extension.test.mjs` 新增 `/peers` 只读查询输出断言与「默认关不装观察器、不起 timer」用例。
- README 同步：通报章节（默认关闭 / opt-in 开关 / `/peers` 查询）、env 表、state 布局、排障与结果字段说明。

## 0.5.1 — 2026-12-18

- README 补「排障（失败看哪里）」章节：失败返回形状与 CLI 退出码、先诊断命令（`--capability` / `--dry-run` / `--list`）、零写盘阴性控制与成功落盘位置、常见 `reason` 对应关系、后来者通报观察器条件与已知限制。无代码/行为变化，用例数未变（59）。

## 0.5.0 — 2026-12-18

- **默认不限制配额/深度**：`PI_SPAWN_MAX_DEPTH` / `PI_SPAWN_MAX_PEERS_PER_CWD` / `PI_SPAWN_MAX_PER_HOUR` 默认
  2/2/4 → 0（0 = 不限制，坏 env 仍回落 0）；`evaluateSpawn` 只在阈值 >0 时才拦。README 同步。
- **复用判据对齐 taskboard `reusableSessionFor`**：`pickReusablePeer` 只认 `busy === false`（缺失/`undefined` 不算）
  + 排除 `self`、无有效 pid、子代理 run 归档、`boot:true` / 非空 `bootSession` 的自动化托管会话 + 同 cwd realpath
  + `excludeSessionIds`（父会话）；`spawn()` 传入 cwd 与父会话排除集。
- **复用投递带幂等键**：`deliverViaMailboxSend` 优先 `--session-id`（回退 `--pid`）并带 `--id <reuseDeliveryId>`
  （目标 + 正文 sha256 前 16 位），重试/双投只投一次。
- 用例 59（未变）。

## 0.4.2 — 2026-12-16

- 文档：README provenance 段明确 `--source` **参与来源闸**（`tool`/`cli` 放行；`mailbox`/`auto`/`handoff` 无 `--allow`/
  allow.json 默认 `cwd_not_allowed`，fail-closed），并提示调用方按真实来源传（orchestrator 现从 spawn ledger 反查）。
  代码无变化；用例 56（未变）。

## 0.4.0 — 2026-12-14

**修「提醒了自己」+ 通报不再迟到（不兼容：忙时不再进宿主的 `nextTurn` 队列）**

事故（2026-12-14，21:07 复现记录）：用户 `/tree` 回退同一会话再发消息时，会话里冒出一条
`【pi:peer-agent:peer】 peer joined 2026-12-14T12:07:52.719Z pid 3770643` —— 一个 12 分钟前、早就不是
「后来者」的进程（同 cwd 的辅助 pi 进程），看起来像它提醒了自己。两个根因：

- **误把「自己这边」当平级会话**：名册扫描只要同 cwd + 新 pid 就报，于是本会话自己拉起的子代理 runner
  （`node … subagent-runner-bootstrap.ts`，同 cwd、独立 pid）和子代理 run 归档会话都会被当成「后来者」。
  新增 `src/state.mjs:peerSessionPresence()`：排除自己、**自己拉起的后代进程**（`/proc/<pid>/stat` ppid 链，
  读不到就按平级处理，不猜）、以及 `…/subagent-artifacts/<runId>/run-0/session.jsonl` /
  `…/<uuid>/run-<n>/session.jsonl` 这类 run 归档会话。写侧（`spawn()` 的 `peers` / 复用目标 / `capability`
  的 `live.cwdPeers`）用同一份判据。
- **迟到的通报被回退动作冲出来**：忙时原本交给 pi 的 `deliverAs:"nextTurn"`，那条队列**没有保质期**；
  `/tree` 回退后重发一条用户消息，积压的 tidings 才落地，于是「12 分钟前的加入」变成「刚发生的事」。
  现在忙时只攒在本进程的 `pending`，等空闲的下一拍再发；超过 `PI_SESSION_SPAWN_PEER_NOTICE_TTL_MS`
  （默认 2 min）直接丢并计数（`watcher.dropped()`）。`stop()` 会清空 `pending`（不跨会话补报）。
- 用例 53 → 58：观察器忙/闲两档改成「本地攒 + 过期丢」，新增「提醒自己」的阴性控制（真实后代进程 +
  两种 run 归档路径）与「12 分钟后不许再投」的时效用例；`spawn` 用例改用**已 reparent 的活进程**当平级
  会话（直接 spawn 的进程按新判据算后代，正是这条判据要排除的东西）。

## 0.3.0 — 2026-12-14

**改名强调「对等」+ 后来者加入的轻量通报（不兼容：包名/CLI 名 `pi-session-spawn` → `pi-peer-agent`）**

- **改名**：`pi-session-spawn` → **`pi-peer-agent`**（包名、目录、CLI `pi-peer-agent`、bin 文件名、扩展入口
  `extensions/pi-peer-agent.ts`）。理由：本包拉起的会话是**完全对等**的另一个 pi 进程（自己跑、自己收工、
  可 `pi --resume` / hub attach），不是调用方的子会话；`session-spawn` 这个名字把重点放在了「生」上。
  **运行期契约名不改**（改名不改契约，别跟着改）：provider 符号 `pi.session.spawn.provider`、env
  `PI_SESSION_SPAWN_*` / `PI_SPAWN_*`、状态目录 `<agentDir>/state/session-spawn/**`、工具名
  `spawn_peer_session`、命令 `/spawn`、`SPAWN_API_VERSION=1` —— 外部消费方（`mailbox-send
  --spawn-if-missing`、handoff-watch、别的插件）与已有配额账本都按这些名字走路。
- **新增「后来者通报」**（`src/peer-notice.mjs` + `createPeerWatcher()`）：同一个 cwd 里又有平级会话起来时，
  **先起的那个会话**收到一条 pi **自定义消息**（`customType:"pi-peer-agent:peer"`、不带 `triggerTurn`），
  正文只有两样事实：后来者的**加入时间**与**进程 pid**。按对端忙闲分两档：空闲 ⇒ 不传 `deliverAs`
  （默认 `steer`，当场落进会话/当场显示，不起一轮）；忙 ⇒ `deliverAs:"nextTurn"`（排到下一条真实用户输入，
  不插进当前这轮的工具链）。真机冒烟（`pi --mode rpc`，2026-12-14）：A 空闲时收到 `role:"custom"` 的
  `message_start/message_end`，`agent_start`=0、`role:user`=0 —— 既没起一轮，也没冒充用户输入。
  两条发现路径按 pid 去重：spawn 成功时写方直接给该 cwd 的先起会话落一件点名件（hub 回的 pid + 时间，
  比等名册刷新快），以及 `presence` 名册里同 cwd 的新条目（人手开的第二个 TUI 也走这条）。
  **不走 `pi.sendUserMessage`**：那是「用户敲了一句话」（会起一轮、会被 input 钩子/命令派发看到），语义也不对。
  阴性控制：会话启动时的基线邻居不报、自己不报、别的 cwd 不报、hub dedupe（重放同一会话）不报。
  开关 `PI_SESSION_SPAWN_PEER_NOTICE=off`；扫描间隔 `PI_SESSION_SPAWN_PEER_POLL_MS`（默认 5 s，
  夹在 0.5–60 s）。状态根新增 `state/session-spawn/peer-notices/<pid>/`（一次性件，读完即删；
  存活窗口 10 min）。
- `SpawnResult` 成功时另带可选的 `peersNotified`（本包给几个先起会话落了通报）；
  ledger / audit 同样记 `peerNotices`（只在 >0 时出现）。
- 用例 48 → 53（新增 `test/peer-notice.test.mjs` 5 条：点名件生命周期、基线/去重/阴性控制、
  两条路径按 pid 去重、spawn 成功落点名件、dedupe 与开关关闭时不落）。

## 0.2.0 — 2026-12-14

**发布面收窄 + provider 版本失配可诊断（不兼容：`pi-peer-agent/api` 出口移除）**

- **`./api` 从 `package.json` 的 `exports` 摘掉**（`src/spawn-api.mjs` 保留，extension/CLI 走相对路径）：
  外部零 import 命中；跨进程消费方本来就走 `globalThis[Symbol.for("pi.session.spawn.provider")]` 或 CLI。
- 新增 `SPAWN_API_VERSION = 1`（规范名，统一口径 `<面>_API_VERSION`）；`SPAWN_PROVIDER_VERSION` 保留为
  同值 alias（兼容窗一个 minor）。
- 新增 `resolveSpawnProvider()`：返回 `{ok:true, provider}` 或 `{ok:false, reason:"no-provider"|
  "version-mismatch:<got>:<want>", message}`。旧 `lookupSpawnProvider()` 保留（返回 provider|undefined）。
  阴性控制：registry 里放 `version: 2` 必须报 `version-mismatch:2:1`，不许退化成 `no-provider`。

## 0.1.3 — 2026-12-14

- **派活面口径写进代码与 README**：跨仓/跨项目的活一律走 `spawn_peer_session`，不要退化成
  `subagent` + 外部 `cwd`。子代理会话永远归档在父项目的 `sessions/<父项目>/<父会话>/<runId>/run-0/session.jsonl`
  （带 `parentSession` 链接），`cwd` 只改子进程工作目录 —— 目标项目拿不到可 resume 的 agent。
  新增 `promptGuidelines` 一条 + README 首段一段；无行为变更。

## 0.1.2 — 2026-12-14

- **修 `409 old_busy` 把「平级 spawn」堵死**：hub 的 `from` 同时是「要被换手的旧会话」，而工具是在
  本会话**这一轮里**调的 ⇒ 调用方自己正忙 ⇒ hub 回 `409 old_busy`，v1 又恒 `stopOld:false`，导致
  hub 代管会话永远拉不起平级会话（实测 P40pro 会话 @ 2026-12-13 因此回退到 `subagent`，产物落在
  父项目的会话目录下）。现在带 `from` 遇到 `old_busy` 会**不带 `from` 重投一次**（与 `from_not_found`
  同一处理），成功时结果带 `lineage:"dropped:old_busy"` 明说血缘丢失（`handoffs.json` 少一条 `parentId`），
  不静默。重试上限 2 次，`old_busy` 持续时仍是可重试的 `old_busy`，不无限重试。
- 用例：`test/hub-spawn.test.mjs` A1d（重试成功 + `lineage` 字段）、A1e（对端真忙 ⇒ 不循环）。

## 0.1.1 — 2026-12-13

- 依赖 `pi-plugin-kit` 0.6.1（纯 repin，代码与行为无变化）。

## 0.1.0 — 2026-12-13

首个版本：把「拉起一个平级会话」收敛成一个共享调用点（PLAN `peer-session-spawn-20261213` lane A）。

- **进程内 provider** `globalThis[Symbol.for("pi.session.spawn.provider")]`（version 1）：
  `capability()`（无副作用、含 `envInjection:false`）与 `spawn()`；与 `pi.handoff.provider` 同形，
  调用方不需要硬依赖本包。
- **CLI** `pi-peer-agent`（纯 node，无 TS strip loader）：`--json` 时 stdout 只有一行 `SpawnResult`；
  退出码 0/2/3/4 沿用 `mailbox-send` 的分层；`--capability` / `--list` / `--dry-run` 只读。
  provenance 参数 `--depth` / `--parent-goal` / `--parent-session` / `--from` 给进程外调用方用。
- **扩展**：tool `spawn_peer_session`、命令 `/spawn`；子进程里只注册 provider、不注册 tool。
- **判定链**（纯函数，`src/policy.mjs`）：入参闸 → 来源闸（handoff-watch 的 `allow.json` 只读，
  fail-closed）→ 复用（`reuseLive`，投递只经 `mailbox-send` CLI：mailbox 根的唯一写者是 pi-mailbox）→ 配额（同 cwd 2 / 每小时 4）→ 传输闸。
  所有阈值 env 可覆盖，非法值回落默认。
- **传输**：v1 只有 hub 的 **`POST /v1/handoff`**（hub owner 2026-12-13 定稿：不新开 `/v1/spawn`）。
  一次调用 `{cwd, brief, goal?, kind, stopOld:false, from?}`：`201` 新建、`200` 命中 hub 幂等；
  `429 too_many_live` ⇒ 可重试、`409 session_locked` ⇒ 不重试、`400 brief_too_short` ⇒ `invalid_input`、
  `404 from_not_found` ⇒ 不带 `from` 重试一次、`404/405` 端点 ⇒ `hub_too_old`、连不上/`401`/坏 JSON ⇒
  `hub_unreachable`。hub 不可达 ⇒ 明确失败且**零写盘**。没有两步回退、没有回滚 `DELETE`。
- **幂等归 hub**（`(from, sha256(brief))` 10 min）：本包不建第二张表，也没有 `--dedupe-key` /
  `--accept-dedupe`；本地 ledger 命中不能当成功凭证（hub 不可达时照样失败）。
- **kickoff = brief 原文**：`【pi:handoff:kickoff】 # <goal>` 头由 hub 拼，本包不拼标签、不拼工作域；
  hub 的 40 字符下限在传输层先查（不满足 ⇒ `invalid_input`，指回 hub 契约）。
- **v1 不支持的输入显式拒收**：`name`/`model`/`boot`/`role`/`labels`/`workScope` ⇒ `invalid_input`
  / CLI exit 2，文案「v1 不支持（hub handoff 无此通道），见 PLAN §10 P2」。
- **不注入子进程 env**：hub 拉起的进程不接受调用方 env，`PI_SESSION_SPAWN_*` / `PI_MAILBOX_LABELS`
  只保留在 `src/env.mjs:buildChildEnv()`（P2 用，v1 不调用）；provenance 只进审计与 ledger。
  本地传输是 P2 占位（`capability()` 报 `not-implemented`），v1 不 spawn 裸 `pi --mode rpc`。
- **落账**：`state/session-spawn/spawns/<sessionId>.json` + `audit.log`（JSONL），只在成功路径写。
- **测试**：40 条（假 hub 只实现 `GET/POST /v1/handoff`），含 4 条阴性控制：hub 不可达零写盘、
  `cwd_missing` 零请求、allow fail-closed、depth 超限不触发传输。

P2（等 hub 契约只增字段，见 PLAN §10）：本地传输、`reuseLive` 上 hub、`boot-sessions.json` 的
`labels`/`role`、`name`/`model`/`prefix`、子进程 env 注入。
