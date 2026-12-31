# pi-peer-agent

**把「在一个项目里拉起一个平级 pi 会话」做成一个共享调用点**：一个进程内 provider
（`globalThis[Symbol.for("pi.session.spawn.provider")]`，version 1）、一个 JSON CLI
（`pi-peer-agent`）、一个 agent 工具（`spawn_peer_session`）、两个命令（`/spawn` 与只读查询 `/peers`）。

平级会话是**另一个 pi 进程**，不是 subagent：它自己跑、自己收工，可被 `pi --resume` / hub attach 找到，
也不把「need a decision」推回调用方。它是**完全对等**的会话，不是本会话的「子会话」——包名
（`pi-session-spawn` → `pi-peer-agent`，0.3.0）就是为强调这点改的。本包只管「谁、在哪、什么时候、怎么拉」。
运行期契约名（provider 符号、`PI_SESSION_SPAWN_*` / `PI_SPAWN_*`、状态目录、工具名 `spawn_peer_session`、
命令 `/spawn`、`/peers`）**不跟包名走**：外部消费方与已有配额账本都按它们走路。

**新建会话需要 pi-hub 0.87.0+**。用 `pi-peer-agent --capability --json` 检查可用性。只读 `--peers` 和 `--list` 不需要 Hub。

**跨仓派活用它，别用 `subagent` 带外部 `cwd`**：子代理的会话永远归档在**父项目**的会话目录下
（`sessions/<父项目>/<父会话>/<runId>/run-0/session.jsonl`，带 `parentSession` 链接），`cwd` 只改子进程
工作目录、不改归档位置 —— 目标项目拿不到可 resume 的 agent（2026-12-13 P40pro → kirin-tool 就是这么丢的）。

```bash
pi-peer-agent --cwd ~/some/project --kickoff-file brief.md --goal "一句话目标" --json
pi-peer-agent --capability --json
pi-peer-agent --list --json
pi-peer-agent --peers              # 同目录在线会话 + 最近任务短预览
pi-peer-agent --peers --cwd ~/some/project --json
```

## 指定新会话模型

```bash
pi-peer-agent --cwd . --kickoff-file brief.md --model custom.ustc-pool/deepseek-flash --dry-run --json
```

工具和进程内 provider 传 `model: "provider/id"`；`/spawn` 与 CLI 用 `--model`。省略沿用 Hub 默认。ID 可含斜杠；多模态任务需选支持相应输入的对话模型。这里只选启动模型，不改默认值、网关路由或重试次数。

- 预览只校验格式与策略，不联网。不能和 `reuseLive` 同用：已有会话的 mailbox 投递不能验证模型。
- 实派要求 Hub 创建响应中 `session.model` 为精确字符串或匹配的 `{provider,id}`；创建重放和带模型的 `existingSessionId` 重试还须在在线列表确认目录和模型。重试要保留原 `model`。未确认返回 `model_not_applied` 并附会话 ID，不发 prompt、不回退、不会关闭已建会话。
- 成功回执、账本和审计记录显式模型。不保证其他操作者不会在确认后切换模型。

## 后来者通报（默认关闭，opt-in）与 `/peers` 查询

同一个 cwd 里起来第二个/第三个会话时，可以给**先起的那个**发一条「有人来了」的通报，且**不打断**它。
该功能**默认关闭**：不设 `PI_SESSION_SPAWN_PEER_NOTICE` 时既不写点名件，也不在会话里装观察器
（因此默认没有 5 s 轮询 timer）。需要时显式设 `PI_SESSION_SPAWN_PEER_NOTICE=on`（`1`/`true` 等价），
开关同时守写侧（点名件）与读侧（观察器 / `tick()`）。

开启后，本包只在 `tui`/`rpc` 会话里装一个观察器（`src/peer-notice.mjs:createPeerWatcher()`）：

- 交付面是 pi 的**自定义消息** `pi.sendMessage({customType:"pi-peer-agent:peer", display:true})`：**不自起一轮**
  （没有 `triggerTurn`），也**不走 `pi.sendUserMessage`**（那是「用户敲了一句话」：会起一轮、会被 input 钩子/
  命令派发看到，语义也不对）。**空闲**时不传 `deliverAs`（默认 `steer`）⇒ 当场落进会话、当场显示，下一轮
  LLM 调用自然带上它。**忙时不进宿主的 `deliverAs:"nextTurn"` 队列**：那条队列没有保质期 —— 2026-12-14 事故
  就是这么来的（一条 12:07 的通报在 12:19 才随用户 `/tree` 回退重发被冲出来，用户看到的是「它提醒了自己」）。
  现在忙时只攒在本进程的 `pending` 里，等自己空闲的下一拍再发；超过 `PI_SESSION_SPAWN_PEER_NOTICE_TTL_MS`
  （默认 2 min）就**丢**（迟到的「某人上线了」没有价值，还会误导）。
- 正文只有两样事实：后来者的**加入时间** + **进程 pid**：`【pi:peer-agent:peer】 peer joined <ISO> pid <pid>`。
- 两条发现路径，按 **pid** 去重：
  1. **点名件**：`spawn()` 成功后，写方直接给该 cwd 的先起会话落一件
     `<agentDir>/state/session-spawn/peer-notices/<目标 pid>/<ts>-<pid>-<rand>.json`
     （hub 回的 pid/时间比等名册刷新快；`pi -p`/`json` 模式的会话根本不留名册）；
  2. **名册扫描**：`<mailboxRoot>/presence/*.json` 里同 cwd 的新条目（人手开的第二个 TUI 走这条），
     加入时间取 `startedAt`，老名册没有就退回 `heartbeatAt`。
     只认**真·平级会话**（[peerSessionPresence](src/peer-selection.mjs)）：排除自己、**自己拉起的后代进程**
     （子代理 runner、临时 `pi --mode rpc` 探针 —— 它们同 cwd、独立 pid、也会进名册）、以及
     **子代理 run 归档会话**（`…/subagent-artifacts/<runId>/run-0/session.jsonl` 或 `…/<uuid>/run-<n>/session.jsonl`）。
     判据同样用在写侧：`spawn()` 的 `peers`（谁收通报、谁是复用目标）走同一份过滤，避免「提醒自己」。
- 基线：会话启动的第一次扫描只把「当时已在场」的邻居记成已知（**不报**），只有之后出现的 pid 才算后来者。
- 阴性控制：自己不报、别的 cwd（`realpath` 精确匹配，不做前缀）不报、hub dedupe（重放同一个会话）不报、
  `PI_SESSION_SPAWN_PEER_NOTICE` 未显式开启（缺省/`off`/`0`/`false`，写方与读方一起关）不报。
- 点名件是一次性的（读完即删）、存活窗口 10 min（进程重启后不会把老邻居补报一遍）。
- 结果里成功路径会带可选的 `peersNotified`（仅在通报开启且给至少一个先起会话落了通报时出现）。

### 先看任务，再按需读汇报

在 bash 里运行 `pi-peer-agent --peers`（默认当前目录；可加 `--cwd DIR`），或在 Pi 里运行 `/peers`。
两者按名册列出同目录在线 peer，包括手动启动、没有 spawn 账本的会话。**不需要 Hub，也不要求开启通报。**
`--list` 仍是历史 spawn 账本，不能用来判断当前有哪些同目录 peer。

1. 文本输出显示 pid、忙闲、启动时间、任务短预览和可复制的 `tools.last_report({session:"…"})` 提示。
   `--peers --json` 输出单行数组；取行里的 `sessionId`、`busy`、`taskPreview` 和 `taskSource` 即可。没人时为 `[]`。
2. 需要**上一次正式汇报**时，装有 [pi-last-report](../pi-last-report/README.md) 的 agent 在 codemode 里调用
   `return await tools.last_report({session: "<完整 sessionId>"})`。不要省略 ID 猜最近会话。汇报可能早于当前任务；
   对方还没交过正式汇报时可能返回 `no_report` 或 `only_degraded`。对方下线后，只要会话仍在，已记下的 ID 仍可查询。

预览是**最近输入的开头，不是工作进度推断**。每条折为单行，最多 64 个 Unicode 码点（含省略号）。
`user` 取活跃分支上本会话最近的非空用户文本（含信箱投递，跳过定时器、完成通知等）；`goal` 是交接标题或
spawn 账本目标；没有目标的文件指针可回退到本包账本对应的本地 `brief` 开头。不打开消息里给的路径。
只读名册指向且头部 ID 匹配的会话；大于 8 MiB 的普通文件只查尾窗，大压缩包跳过。找不到预览则为 `null`。

复用名册的存活、同目录及自进程/后代/子代理过滤；CLI 在 Linux 上按进程祖先识别调用者，无法识别时可传
`--parent-session ID` 排除自己。仅显式查询时经 `pi-session-jsonl` 读会话，不写盘、不轮询、不消费点名件。
两个插件之间只传会话 ID；本包不依赖汇报插件，也不代读或输出汇报正文。

## 从发起工作区查历史

同仓子目录任务优先沿用当前 Pi 工作区，把目标路径写进 kickoff；需要另一仓的项目配置、上下文或工具基准路径时再指定该仓 cwd。后者不会出现在原目录的原生 `/resume` 或 `/peers` 中。

搭配新版任务板，用 `/board inbox` 查本工作区派出的跨目录 peer、结果通知与会话 ID，`/board inbox --all` 看历史。纯 Node 只读入口 `pi-peer-agent/history` 导出 `listSpawned({env?})`，与 `pi-peer-agent --list --json` 同口径：除在线观察外返回 parentCwd、parentSession 和 notify（目标、发送状态、结束原因和更新时间）。工具和 /spawn 记来源目录，Pi bash CLI 记调用会话 ID；这些归属信息不改变实际目标、来源闸或通知目标。queued 只代表曾排队；sent 也不证明已处理。不复制正文、不轮询 Hub。

## 编排完成通知（opt-in：`notifyOnDone`）

想问「我拉起的那个平级会话什么时候收尾」时，给本次 spawn 显式开 `notifyOnDone:true`（CLI `--notify-on-done`）。
**默认关闭**：不传时零通知状态写盘、不拉起 watcher、不调 `mailbox-send`，与旧行为完全一致。

- 目标：`notifySession` / `--notify-session` 显式给；tool 与 `/spawn` 缺省取本会话 `sessionIdentity(ctx).sessionId`；
  provider / CLI 没有宿主身份，缺省回落 `parentSessionId`（`--parent-session`）。开启但目标为空/过长/带控制字符 ⇒
  `invalid_input`（在探测传输前拒收，零请求零写盘）。
- 观察面：spawn 成功后写 `<stateRoot>/notify/<sessionId>.json`，并拉起脱离进程
  `bin/pi-peer-agent-notify-watch.mjs`（只读 `presence/` 名册与会话文件，只写本包自己的 notify 状态与 audit）。
  - `idle`：名册里看见子会话忙过（`busy:true`）→ 回到空闲（`busy:false`）；没见到忙态的会话有启动宽限
    `PI_SESSION_SPAWN_NOTIFY_IDLE_GRACE_MS`（默认 30s），避免刚启动还没开始干活就误报；
  - `exit`：名册里消失或 pid 已退出（含 `session_shutdown` / `-p` 跑完退出）；
  - `error`：会话文件尾最后一个 assistant 消息的 `stopReason` 是 `error`/`aborted`。
- 正文示例：`【pi:peer-agent】 goal“复核通知逻辑” done · pi --session <child>`。目标只取前 20 个 Unicode 码点，超长加 `…`。
  `idle` / `exit` 显示 `done`，只表示观察到收尾，不代表任务验收通过；`error` / `aborted` 显示 `failed`。详情用 `last_report` 查。
- 和任务板共用 `pi-notify-core` 的完成回调。任务板派发 peer 时不再额外开 watcher，只按板上状态通知。
  当收件人是派发者自己时，watcher 在发送前按**发起工作区**和派发时间查[交接链](../pi-agent-handoff/README.md#只读契约出口-pi-agent-handoffcontract)。已确认交接则只通知最后的接手会话，即使原会话仍在线。第三方不改投；未安装支持 `readHandoffRoute` 的交接插件或没有确认记录时沿用原目标。成环记失败，不回投。
  `mailbox-send` 钉住所选 session，在线用 `--steer`；离线先排队，再尝试经本机 Hub 恢复该会话。
  改投时状态和审计中的 `targetSession` 是实际收件人，`originalTargetSession` 与 `handoff` 记录来源和交接路径；投递 ID、正文里的 worker ID 不变。不会搬迁先前已排队的邮件。
  需新版 `mailbox-send`、可定位的原 JSONL 和已启用的收件插件。旧 CLI 或恢复失败仍保留排队件；
  `sent` + `delivery.queued:true`（audit `notify_deferred`）只表示曾排队，不代表已唤醒或已读。
- 恰一次：状态机 `pending → watching → sending → sent|failed|expired` + watcher 文件锁；同一 `sessionId`
  已有记录（包括 hub dedupe 重放）不再覆盖、不再拉第二个 watcher；投递 id 稳定，读方按 id 去重；
  `sending` 之后崩溃/重启停在终态不重发。失败不重试（单次 best-effort）。
- fail-soft：watcher 拉起失败 / `mailbox-send` 缺失/超时/非 0 只落 audit（`notify_schedule_failed` /
  `notify_failed` / `notify_expired`），不改 spawn 结果、不打断子会话。
- 结果：开启时结果带 `notify:{enabled:true, scheduled:boolean, targetSession, reason?}`；`reuseLive:true` 复用路径
  **不登记完成通知**（`scheduled:false, reason:"reused"`，因为不是新拉起的会话）。
- 诚实边界：v1 仍没有 hub env 注入/子进程完成回调通道，本功能是插件侧对名册/pid 的观察；`PI_RUNTIME_QUIET` 或无 UI
  的 `-p`/`json` 会话不写名册时：hub 给了 pid 就按 pid 退出兜底，既无 pid 又无名册条目则等
  `PI_SESSION_SPAWN_NOTIFY_TIMEOUT_MS` 到期记 `expired`（不发假完成通知）。

## v1 的传输面（pi-hub 0.87.0+）

只用通用会话 API：探活 `GET /v1/sessions?live=1` → 建会话 `POST /v1/sessions {cwd, clientRequestId, model?}`
→ 投 kickoff `POST /v1/sessions/:id/prompt {text, clientMessageId}`。平级 spawn 不会 abort 别人的会话。
任何一步返回 403、404 或 405 都直接报错，不发第二次请求。

- 本包在 `text` 开头写入 `【pi:handoff:kickoff】 # <goal>` 和来源信息。`from` 用于标识来源、计算操作键和记账，不作为建会话参数传给 Hub。
- **幂等归 Hub**：`clientRequestId` 和 `clientMessageId` 复用包含版本、来源、真实目录、目标、显式模型与 kickoff 正文的操作键。创建窗口为 **60 秒**，消息窗口为 **同一会话内 10 分钟**，都是进程内缓存；重启、过期或淘汰后不能保证去重。`createDedupe` 与 `promptDedupe` 分别报告两阶段命中；通用接口缺字段不猜命中。
- 若返回 `sessionCreated:true, promptFailed:true`，请先核对已建会话，不要重新发起创建。程序调用 `spawn()` 时可在**同一操作**上用返回的 `sessionId` 作为 `existingSessionId` 只重投 prompt；不要拿它改投其他目标。CLI 和工具没有这个参数。本地 ledger 不作幂等表。
- **brief 至少 40 字符**、至多 32 KiB（本包校验）。短于 40 字符 ⇒ `invalid_input`，不偷偷 padding。
- **首轮 kickoff 统一为文件指针**（与 `pi-agent-handoff` 共用 `pi-plugin-kit` 的 `prepareKickoff`）：
  brief 全文归档到 `<agentDir>/state/session-spawn/briefs/<操作键前24>-<owner前8>.md`，投给 hub / 复用会话的
  只是「文件在哪」的指针正文（首个 `【交接进度文件】` 行 + 绝对路径），远端 Hub 或归档失败时改发全文。

## v1 明确**没有**的能力（别当成漏了，这是冻结口径）

| 能力 | v1 | 原因 |
|---|---|---|
| `name` | ❌ ⇒ `invalid_input` | 本包不向 Hub 传该字段 |
| `boot`（`PI_HUB_BOOT=1`） | ❌ ⇒ `invalid_input` | 同上：没有 env/位通道 |
| `labels` / `role`（`PI_MAILBOX_LABELS`） | ❌ ⇒ `invalid_input` | 同上 |
| `workScope`（kickoff 尾注） | ❌ ⇒ `invalid_input` | 本包不添加工作域尾注；请把工作域写进 brief 正文 |
| 子进程 env 注入（`PI_SESSION_SPAWN_*`） | ❌ `capability().envInjection === false` | hub 拉起的子进程不接受调用方 env（真话，不是假绿） |
| 本地传输（tmux / 自养 rpc supervisor） | ❌ `not-implemented` | 退役方案不复活；P2 |
| 本地幂等闸（`--dedupe-key` / `--accept-dedupe`） | ❌ 已删 | 幂等归 hub，插件不做第二层判据 |

给了被禁参数就是**用法错**（exit 2），提示「v1 不支持，见 PLAN §10 P2」。
不做静默忽略——静默忽略会让调用方以为 `name`/`labels` 生效了。

## 判定链（一次 `spawn` 的固定顺序，纯函数）

1. **入参闸**：`cwd` realpath 存在（否则 `cwd_missing`）、brief 非空且 ≤32 KiB、
   depth = `max(env 继承, 显式 --depth) + 1` ≤ `PI_SPAWN_MAX_DEPTH`（默认 0 = 不限制）。
2. **来源闸**：无值守来源（`mailbox`/`auto`/`handoff`）要 `--allow` 或该 realpath 在 handoff-watch 的
   `allow.json` 里 `enabled`（缺文件 = 全关，fail-closed）；`tool`/`cli` 默认放行。
   [来源闸](src/spawn/allow.mjs) 优先读 `PI_SPAWN_ALLOW_FILE`，否则用 Auto 根下的 `takeover/allow.json`，不读 Taskboard 的路径覆盖。
3. **复用闸**：`reuseLive:true` 且该 cwd 有**不忙**的活会话 ⇒ 先把 brief 归档成文件，再经
   `pi-notify-core` 复用投递出口（`buildReuseDeliveryEvent` → `planReuseDelivery` → `dispatchMailboxNotification`，
   目标优先 `--session-id` 否则 `--pid`，带 `--id` 幂等、绝不 `--queue-if-offline`）把**文件指针**投给它
   （mailbox 根的唯一写者是 pi-mailbox，本包不写 inbox），返回 `reused:true, kickoff:"delivered"`（不建会话）。
   投递失败 ⇒ `mailbox_missing`/`mailbox_failed`/`timeout`，**不**退化成新建（且回滚刚写的归档文件，失败路径零残留）。
4. **配额闸**：同 cwd 活 peer ≥ `PI_SPAWN_MAX_PEERS_PER_CWD`（默认 0 = 不限制）⇒ `too_many_peer`；
   本小时全局 spawn ≥ `PI_SPAWN_MAX_PER_HOUR`（默认 0 = 不限制）⇒ `quota`。
5. **传输闸**：探活成功后建会话、投 prompt。不可达、权限拒绝和缺少端点分别报错，见下表。
6. **落账**：成功才写 `state/session-spawn/spawns/<sessionId>.json` + `audit.log` 一行。
   **失败路径零写盘**（阴性控制：hub 不可达时连状态目录都不出现）。

所有阈值都有 env 覆盖，读不到 / 非法值回落默认（不会 fail-open 到无限，也不会静默变 0）。

## hub 错误 → 本包 `reason`

| hub | reason | `retryable` |
|---|---|---|
| `429 too_many_live`（`MAX_LIVE` 满额） | `too_many_live` | `true` |
| `409 session_locked` | `session_locked` | `false`（「别抢」） |
| `409 old_busy` / `409 prompt_rejected` | 原码保留 | `true`（对端暂时忙） |
| `400 brief_too_short` / `brief_too_large` | `invalid_input` | `false` |
| `400 cwd_missing` | `cwd_missing` | `false` |
| `403`（会话令牌权限不足） | `session_token_forbidden` | `false` |
| `404` / `405`（缺少通用端点） | `hub_too_old` | `false` |
| 连不上 / `401` / 创建响应不是 JSON | `hub_unreachable` | `true` |

## CLI

```
pi-peer-agent --cwd DIR --kickoff TEXT | --kickoff-file PATH [--goal G] [--model PROVIDER/ID]
                 [--source tool|cli|mailbox|auto|handoff] [--reuse-live] [--allow]
                 [--depth N] [--parent-goal G] [--parent-session ID] [--from ID]
                 [--notify-on-done [--notify-session ID]]
                 [--dry-run] [--json]
pi-peer-agent --capability [--cwd DIR] [--json]
pi-peer-agent --list [--json]
pi-peer-agent --peers [--cwd DIR] [--parent-session ID] [--json]
```

- `--json` 时 stdout **只有一行** `JSON.stringify(result)`，其余日志进 stderr。
- `--dry-run` 只跑判定链，返回 `{ok:true, dryRun:true, plan, depth}`，不探测传输、不建会话、不写盘。
- 退出码：`0` 成功（含 hub 幂等命中）/ `2` 用法 / `3` 前置不满足（白名单、配额、深度、令牌权限）/
  `4` 环境不可用（hub 不可达、hub 太老、internal）。
- `--list` 的 `live` 是「presence 里还能看到这个 sessionId」的只读读数，不额外发请求。

**provenance 参数**（进程外调用方是 python，拿不到被拉起会话的 env）：`--depth` 传的是**调用链当前深度**
（本次 spawn 再 +1，与 env `PI_SESSION_SPAWN_DEPTH` 取较大者）；`--parent-goal` / `--parent-session`
只进审计与 ledger，不参与判据；`--source` 按**本服务被谁调用**报，且**参与来源闸**：`tool`/`cli` 直接放行，
`mailbox`/`auto`/`handoff` 无值守来源必须 `--allow` 或命中 allow.json（默认无文件 ⇒ `cwd_not_allowed`，fail-closed）。
调用方若能继承被拉起会话的 provenance，请按真实来源传 `--source`（例如 `pi-orchestrator` 从 spawn ledger 反查自身会话 source）。
depth 只在真的 spawn 一次时 +1。

`SpawnResult`：

```jsonc
{ "ok": true, "sessionId": "…", "transport": "hub", "reused": false, "dedupe": false,
  "kickoff": "posted", "kickoffMode": "pointer", "briefFile": "…/state/session-spawn/briefs/…md",
  "pid": 1234, "url": "…", "depth": 1, "peersNotified": 1,
  "notify": { "enabled": true, "scheduled": true, "targetSession": "parent-id" } }
// peersNotified 只在 >0 时出现（需显式 PI_SESSION_SPAWN_PEER_NOTICE=on；给几个同 cwd 的先起会话落了加入通报）
// notify 只在显式 notifyOnDone:true 时出现；复用路径为 {enabled:true,scheduled:false,targetSession,reason:"reused"}
// 失败
{ "ok": false, "reason": "hub_unreachable", "message": "…", "retryable": true }
```

`reason` 词表冻结（调用方只写日志、不按字符串分支）：`invalid_input` / `model_not_applied` / `cwd_missing` /
`cwd_not_allowed` / `no-transport` / `too_many_peer` / `quota` / `depth_exceeded` / `dedupe` /
`too_many_live` / `prompt_rejected` / `session_locked` / `session_token_forbidden` / `hub_unreachable` / `hub_too_old` / `internal`。
（`dedupe` 留在词表里兼容旧调用方，v1 不再产生它：幂等命中是 `ok:true, dedupe:true`。）

## 进程内 provider

```ts
const KEY = Symbol.for("pi.session.spawn.provider");
interface SpawnProvider {
  version: 1;
  capability(input?: { cwd?: string; source?: string }): Promise<SpawnCapability>;
  spawn(input: SpawnInput): Promise<SpawnResult>;
}
```

`capability()` **不产生副作用**（不 spawn、不写盘；只允许探 hub），返回
`{available, transport, envInjection, transports:[{id,available,reason?}], reasons, limits, live:{cwdPeers,hubsessions}}`。
`envInjection:false` 是 v1 的实话：hub 拉起的子进程不接受调用方 env。
`version` 的常量是 `SPAWN_API_VERSION`（旧名 `SPAWN_PROVIDER_VERSION` 是同值 alias）。
查找失败分两种：`no-provider`（没装/已注销）与 `version-mismatch:<got>:<want>`（装了但版本不认）——
`resolveSpawnProvider()` 返回结构化原因，`lookupSpawnProvider()` 只是兼容封装（都返回 `undefined`）。
没装本包 = 没有这个能力，调用方退化成自己的路径。

扩展入口是 `.`；纯 Node 查询历史用 `pi-peer-agent/history`。跨进程拉起会话用 CLI
（`pi-peer-agent --json`），进程内用 provider 符号，不需要 import 本包源码。

## 输入 / 输出

`SpawnInput` 的必填只有 `cwd` 与 `kickoff`（brief 原文，内部归档后发指针）；可选 `goal`、`model`、`source`、`reuseLive`、`allow`、
`dryRun`、`notifyOnDone` / `notifySession`，以及 provenance 的 `depth` / `parentGoal` / `parentSessionId` / `from`。
`depth` **不是**「子会话深度」：它是调用链当前深度，服务 +1 后判上限。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `PI_SESSION_SPAWN_DEPTH` | `0` | 调用链当前深度（服务 +1 后判上限；坏值当 0） |
| `PI_SPAWN_MAX_DEPTH` | `0`（不限制） | 递归拉起上限 |
| `PI_SPAWN_MAX_PEERS_PER_CWD` | `0`（不限制） | 同 cwd 活平级会话上限（不含调用方） |
| `PI_SPAWN_MAX_PER_HOUR` | `0`（不限制） | 全局每小时 spawn 次数上限（读 ledger） |
| `PI_SPAWN_ALLOW_FILE` | — | 差路：直接指定 `allow.json` |
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | allow.json 的根（与 handoff-watch 同口径） |
| `PI_HUB_URL` / `PI_HUB_TOKEN` / `PI_HUB_CONFIG_DIR` | — | 与 `pi-agent-handoff` 的 hub provider 同口径 |
| `PI_HUB` | — | `=1` 表示本会话由 hub 代管 ⇒ 工具面才会带 `from` |
| `PI_MAILBOX_DIR` | `<home>/.pi/agent/mailbox` | presence 只读（与 pi-mailbox 契约 D1 同口径）；投递不直接写根 |
| `PI_SESSION_SPAWN_MAILBOX_BIN` | `mailbox-send`（PATH） | 复用投递与完成通知用的 CLI（测试/换路径） |
| `PI_MAILBOX_RESUME_IF_OFFLINE` | 完成通知默认 `1` | `0` 只排队，不尝试恢复收件会话 |
| `PI_SESSION_SPAWN_MAILBOX_TIMEOUT_MS` | `20000` | 完成通知单次 `mailbox-send` 调用超时 |
| `PI_SESSION_SPAWN_NOTIFY_POLL_MS` | `2000` | 完成通知 watcher 轮询间隔（20–60000；坏值回落默认） |
| `PI_SESSION_SPAWN_NOTIFY_TIMEOUT_MS` | `86400000`（24h） | watcher 最长观察窗口（20ms–7d），到期记 `expired` |
| `PI_SESSION_SPAWN_NOTIFY_IDLE_GRACE_MS` | `30000` | 未观察到忙态时空闲多久算 `idle`（20ms–10min） |
| `PI_SESSION_SPAWN_PEER_NOTICE` | 关 | 后来者通报开关：显式 `on`/`1`/`true` 才开（写方读方一起）；缺省/`off`/`0`/`false` 关 |
| `PI_SESSION_SPAWN_PEER_POLL_MS` | `5000` | 通报观察器的扫描间隔（夹在 500–60000；坏值回落默认） |
| `PI_SESSION_SPAWN_PEER_NOTICE_TTL_MS` | `120000` | 通报的**投递时效**：攒下的通报超过它就丢（夹在 500–600000） |

## 状态与所有权

本包是 `<agentDir>/state/session-spawn/**` 的**唯一写者**：

```
state/session-spawn/
  briefs/<操作键前24>-<owner前8>.md  # kickoff 全文归档（首轮只发该文件指针；内容寻址，失败回滚会删本次新建件）
  spawns/<sessionId>.json   # ledger：cwd/at/source/goal/depth/parentGoal/parentSession/transport/kickoff
                            #         + kickoffMode/briefFile/briefBytes/kickoffBytes
  audit.log                 # JSONL：ts source cwd goal depth parentGoal parentSession transport sessionId reused dedupe
                            #         kickoff kickoffMode/briefFile/briefBytes/kickoffBytes ms rc reason
                            #         + kind:"notify" 事件（notify_sent / notify_deferred / notify_failed / notify_schedule_failed / notify_expired）
  peer-notices/<pid>/*.json # 后来者通报（仅 PI_SESSION_SPAWN_PEER_NOTICE 开启时写）：一次性件（读完即删，存活 10 min）
  notify/<sessionId>.json   # 完成通知状态机（仅 notifyOnDone:true 时写；pending/watching/sending/sent/failed/expired）
  notify/<sessionId>.json.lock # watcher 单实例锁（活 pid 才拦，死锁可回收）
```

ledger 只服务 `--list` 与配额读数，**不参与幂等判定**（幂等归 hub）。
presence 与 `allow.json` 都是**只读**；复用路径的投递**只经 `mailbox-send` CLI**（不自己写
`mailbox/inbox/`：那个根的唯一写者是 pi-mailbox）。

## P2（本轮不做，等 hub 契约只增字段）

1. **本地传输**（tmux / 自养 rpc supervisor）——hub 掉线时不再是唯一失败面。
2. **`reuseLive` 上 hub**（显式 `reuseLive:true`，命中不广播 `session_added`）——现在的复用是本地
   presence 判定 + `mailbox-send` 投递。
3. **`boot-sessions.json` 扩 `labels`/`role`** 与 `name`/`prefix` 字段——本包 v1 不支持这些参数。
4. **子进程 env 注入**（`PI_SESSION_SPAWN_*` / `PI_HUB_BOOT` / `PI_MAILBOX_LABELS`）——
   `src/env.mjs` 的 `buildChildEnv()` 已写好形状，v1 **不调用**它。

## 排障（失败看哪里）

- **失败长什么样**：只返回 `{ok:false, reason, message, retryable}`（provider）或一行 JSON（CLI `--json`）；
  CLI 退出码 `0` 成功 / `2` 用法 / `3` 前置不满足 / `4` 环境不可用。`reason` 词表冻结（见上文）。
- **先诊断（都不产生副作用）**：`pi-peer-agent --capability --json`（只探 hub，给 `available` / `transport` / `reasons` / `limits` / `live`）；
  `--dry-run`（只跑判定链、不探测传输、不写盘）；`--list --json`（账本 + `live` 只读读数）。
- **零写盘是阴性控制**：传输前失败（判定/探活/复用投递失败）连状态目录都不出现（复用失败会回滚刚建的归档）；
  成功才写 `<agentDir>/state/session-spawn/`（`briefs/*.md`、`spawns/<sessionId>.json` 账本、`audit.log`
  一行/次；`peer-notices/<pid>/*.json` 仅在通报开关开启时写）。
- **常见 reason 对应关系**：`hub_unreachable` 检查连接和认证；`session_token_forbidden`（403）检查会话令牌对相应端点的权限；
  `hub_too_old`（404/405）检查 Hub 地址、版本和 `/v1/sessions` 路由；
  `cwd_not_allowed` = 无值守来源没 `--allow` 且 `allow.json` 缺文件（fail-closed 全关）；
  `too_many_peer` / `quota` / `depth_exceeded` = 配额与递归闸；`invalid_input` 含 brief < 40 字符或 > 32 KiB；
  `mailbox_missing` / `mailbox_failed` / `timeout` = 复用路径投递失败（不退化成一个新会话）；
  `too_many_live` 可重试，`session_locked` 不可重试（别抢）。
- **后来者通报没出现**：默认关闭，需显式 `PI_SESSION_SPAWN_PEER_NOTICE=on`（`1`/`true` 等价）；开启后观察器只装给
  `tui` / `rpc` 会话；忙时攒在本进程 `pending`，超过 `PI_SESSION_SPAWN_PEER_NOTICE_TTL_MS`（默认 2 min）就丢；
  点名件一次性、存活 10 min；启动的第一次扫描只把当时已在场的邻居记成已知（不报）；自己 / 别的 cwd /
  自己拉起的后代 / hub dedupe 都不报。想看同 cwd 活 peer 而不用通报，用 `/peers`（只读）。
- **完成通知没收到**：确认 spawn 时显式开了 `notifyOnDone:true`（默认关）且目标会话 id 合法；看
  `<agentDir>/state/session-spawn/notify/<sessionId>.json` 的 `status`/`endReason`/`delivery`；失败细节在
  `audit.log` 的 `kind:"notify"` 行；`reuseLive:true` 不登记完成通知；目标离线会由 `--queue-if-offline` 落 pending
  （状态 `sent` + `delivery.queued:true`）；无 UI 的 `-p`/`json` 会话不留名册，只能靠 pid 退出或超时。
- **已知限制**：见上文「v1 明确没有的能力」表、「编排完成通知」诚实边界与「P2（本轮不做…）」。

## 安装

```bash
pi install npm:pi-peer-agent
# 或本地检出：settings.json 的 packages 指向本仓库的 pi-peer-agent
```

依赖 `pi-session-jsonl@>=0.2.0`（会话只读解析）、`pi-plugin-kit`（含 `parseKickoffModel` 和 `matchesKickoffModel`）、`pi-notify-core@>=0.2.0`（通知事件/出口底座：完成通知 + 复用投递的事件/plan/argv 拼装、queued 回执解析与失败词表统一由它提供）；peer 是宿主 `@earendil-works/pi-coding-agent`（≥1.8.0）与 `typebox`。
