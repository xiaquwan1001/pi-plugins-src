# keepalive-audit —— plugin↔hub 会话保活状态只读核对（lane k）

- 时间：2026-12-20（CST 12:16–12:22 采样）
> 注：本稿 file:line 锚点以 BASE `d013525` 为准；lane u 并发改动后部分行号有漂移，按符号/文件检索核对。
- 方式：**只读**（源码阅读 + `node --test` 定向复跑 + `sqlite3 mode=ro` + hub `GET /v1/sessions` / `/v1/admin/status` + 文件系统读数）；未改任何源码/配置/状态，未 commit/tag/push。
- 本仓 HEAD：`d013525`（工作树另有 lane p/q 未提交改动：`pi-peer-agent/src/spawn.mjs`、`pi-taskboard/src/core/tasks-write.mjs` 及新目录；本审计的保活锚点文件不受影响）。
- hub HEAD：`0d9a89b`（`pi-hub-server` 0.69.0，工作树干净；另有未跟踪计划目录）。
- 版本已装（实测）：`pi-auto-unattended 7.4.0`（依赖 `pi-auto-core ^0.3.0`）、`pi-auto-lease 0.2.0`、`pi-taskboard 0.4.0`、`pi-mailbox 0.14.0`、`pi-agent-handoff 0.14.0`、`pi-peer-agent 0.7.0`；`~/.pi/agent/settings.json` 已全部装载这些版本（`packages` 数组）。hub 钉 `pi-auto-unattended 7.4.0`（`pi-hub-server/package.json:41`，实装 `node_modules/pi-auto-core 0.3.0`，`require('pi-auto-unattended/contract').AUTO_API_VERSION === 3`）。

## 1. 运行态样本（只读命令与读数）

| 命令 | 读数 | 说明 |
|---|---|---|
| `ls ~/.pi/agent/state/auto/waiting/` | **不存在（exit 2）** | 当前无任何 waiting 落盘；与「0 条 doing 任务、无 mailbox/subagent waiting 写方（见 G2）」一致 |
| `cat ~/.pi/agent/state/auto/session-*.json` | 6 份有效（pids 1260084/1272361/1275510/1282676/1319115/1427710），**`keepAlive` 全为 `false`**；另 4 份 0 字节残件（327257/3880646/3880654/3880655，旧残留，`readAutoState` 按坏件 fail-open） | 当前无 keepAlive 会话 |
| `ls ~/.pi/agent/state/auto/timers/` | 空 | 无 pending timer |
| `ls ~/.pi/agent/state/auto/bg/` | 有若干历史目录（只读未逐条统计） | — |
| `mailbox/pending` | 存在但为空（0 文件） | 尚未有离线排队件 |
| `GET /v1/sessions`（127.0.0.1:6768，Bearer token 脱敏） | `total 200, live 5`；live 行：4×`liveness:"active"`（status thinking）、1×（pid 1275510，`status:"idle", liveness:"inactive", parked:false`）；`parked:0` | 运行中样本与 `hub /v1/admin/status.counts = {live:5,working:3,parked:0,inactive:0,revivable:0}` 一致 |
| `sqlite3 file:~/.pi/agent/state/taskboard/board.db?mode=ro` | `leases` 0 行；`notify_outbox` 0 行；tasks：`done 186 / cancelled 9 / failed 1 / todo 1`；events：`notify.sent 102 / notify.failed 16 / notify.queued 1 / notify.expired 1` | 见 G1 的真实丢失样本 |
| 近事件：`notify.expired` `2026-12-20T03:59:20.688Z` id=`taskboard:t-20261220-649938:1:done:v10` target=`session:c2802c80-3473-4732-bc40-2df8639ddf93` attempts=8 reason=mailbox-failed；对应 `notify.failed` 03:31:38Z `exitCode:3 "mailbox-send: 身份选择器没有命中任何在线会话 ⇒ 一条不投（不猜）"` | 节点 03:31:38 → 03:59:20 约 27m42s，8 次尝试后过期；目标会话在 hub 列表中 `live:false`（cwd lobcorp-remake-rs） |
| `systemctl --user list-timers` | `taskboard-pump.timer` active，15s 一拍（`pi-taskboard/systemd/taskboard-pump.timer`） | outbox 重试粒度 = pump 拍 |
| hub 进程 | `pi-hub.service` active running（pid 1260074，npm 全局包 0.69.0） | `~/.config/pi-hub/hub.env` 未设 `PI_HUB_WAITING_GRACE_MS`/`PI_HUB_PARKED_GRACE_MS` ⇒ 默认 30min / 5min |

## 2. contract v3 字段与 waiting 信封（plugin 侧实现）

**站得住（直接证据）**
- 版本常量 `AUTO_API_VERSION = 3`：`pi-auto-core/contract.mjs:26`；`describeSession` 输出 `waiting/expectWake/parked/inactive/reasons/nextWakeAt`：`pi-auto-core/contract.mjs:226-256`。`parked = reasons.length > 0`（含 waiting），`inactive = !keepAlive && !pendingWork && !waiting`（`:243-252`），`nextWakeAt` 追加 `expectWake[].deadline`（`:230-232`）。
- 落盘 `<autoRoot>/waiting/<pid>.json`：`pi-auto-core/src/waiting.mjs:29-31`；身份信封 `{contractVersion:3,pid,procStart,sessionId,entries}`：`:57-72`（核 `pid` + `procStart`）；条目归一化（白名单 source、since/deadline 校验、ref 可选）：`:40-54`；稳定排序 `source→ref→since`：`:75-83`；`validExpectWake` 过滤 `deadline<=now`、`deadline=null` 保留：`:103-113`；按 `(source,ref)` upsert：`:144-161`；按 sessionId+source/ref 撤：`:167-181`；`resolveSessionPid` 从 `session-<pid>.json` 反查在线 pid：`:184-204`；写后 `notifyWaitingChange()`：`:127-137` + `pi-auto-core/src/ports.mjs:86-102`。
- 坏件/身份不符 fail-open：`readWaitingEnvelope` 返回 null（`:57-72`）→ `describeSession` 给 `waiting:false, expectWake:[]`（`pi-auto-core/contract.mjs:226-229`）。
- 测试：`node --test pi-auto-core/test/core.test.mjs` → 7/7 pass（含 `判活契约：AUTO_API_VERSION=3`、`v3 waiting`、`共享槽多播`）；`pi-auto/test/contract-liveness.test.mjs:270-288` 有跨包转出 + 坏 waiting 件 fail-open 用例。

**缺口/风险**
- **G2（写方缺失）**：contract 定义 source 词表 `mailbox|taskboard|subagent`（`pi-auto-core/src/waiting.mjs:17`），但全仓产品代码**只有 taskboard 写**（`pi-taskboard/src/core/tx.mjs:10-27` 写 `source:"taskboard"`）；无任何产品代码写 `source:"mailbox"` 或 `"subagent"`（`grep -rn 'source: *\"mailbox\"'` 仅命中测试 `pi-auto-core/test/core.test.mjs:175`）。即 v3 的 mailbox/subagent 等待通道目前只是契约空位。
- **G3（等待文件无 GC）**：`pi-auto-core/src/state.mjs:37-63` 的 `pruneDeadSessionStates()` 只清 `session-<pid>.json`，不清 `waiting/*.json`；等待文件跟随 pid 残留（靠 `procStart` 身份核对 fail-open，但会累积，且 0600 文件不清理）。
- **G4（等待写方解析不到在线 pid 即静默 false）**：`writeWaitingForSession`（`waiting.mjs:207-211`）经 `resolveSessionPid` 要求目标 `session-<pid>.json` 在线且 `procStart` 匹配；目标离线时 taskboard `syncTaskWaiting` 静默不写（`tx.mjs:14-26` try/catch）。这是有意的「不猜」，但意味着「离线会话的等待声明」无落点。
- `pi-auto-core/src/waiting.mjs:103-113` 在 plugin 侧就丢掉过期条目 ⇒ hub 实际几乎看不到 `isStaleWaiting=true` 的条目（除非时钟偏差/夹具）；过期后表现为 `waiting:false` 走 off 30s 回收而非 stale-waiting 0 阈值（两档结果都「可回收」，语义无实质冲突，但 hub 的 stale waiting 分支主要服务夹具/人工写的文件）。

## 3. pi-auto-lease 续租门槛

**站得住**
- 门槛：`PI_HUB=1` + `PI_HUB_URL`(http/https) + `PI_HUB_TOKEN` 三者齐（`pi-auto-lease/src/lease.ts:66-78`）；10s 默认心跳（`:20`，`PI_AUTO_LEASE_MS` 下限 1000ms `:54-60`）；单次超时 3s 且失败静默（`:116-130`）；无等待件即停表（`:132-151`）；起表先续一次（`:154-163`）。
- `hasWaiting()`：`keepAlive===true && timerCount()+bgCount()>0` **或** 本 session 的 `validExpectWake` 条数 >0（`keepAlive=false` 也续租）——`pi-auto-lease/extensions/pi-auto-lease.ts:29-36`，与 DECISIONS Q5 一致。子进程直接早退（`:22`）。
- 复跑：`node --test pi-auto-lease/test/lease-heartbeat.test.mjs` → 9/9 pass（含「keepAlive=false 但有效 expectWake ⇒ 续 lease；过期/撤回即停」、缺 token/缺 PI_HUB 阴性控制）。
- 安装件核对：`~/.pi/agent/npm/node_modules/pi-auto-lease/extensions/pi-auto-lease.ts:34-35` 已是 waiting 版本（解析到嵌套 `pi-auto-core 0.3.0`）。

**缺口/风险**
- **G5（跨进程 waiting 变化不触发 lease 刷新）**：`lease.refresh()` 只挂在 `addWaitingChangeListener`（同进程共享槽）+ `session_start`/`turn_end`/`agent_settled`（`extensions/pi-auto-lease.ts:40-52`）。若 waiting 文件由**另一个进程**（如 worker 执行 `taskboard claim` 为 `notify_session` 目标写 waiting）写入，而目标会话此刻空闲、lease 句柄尚未启动，则不会收到任何事件去起表（直到它下一次有 turn/session 事件）。缓解：hub ≥0.69.0 自己用 `parkedExemptOf` 读 contract 豁免 valid waiting（`pi-hub-server/src/registry.mjs:158-165,188-198`），所以近端不依赖 lease；但若 hub 合约版本降级/读不到 contract（available=false），就只剩 lease 兜底，而 lease 可能未启动。低-中风险。

## 4. taskboard notify_outbox 重试与 deadline

**站得住**
- 退避 `[15s, 60s, 300s]`，默认 deadline 30min（`PI_TASKBOARD_NOTIFY_DEADLINE_MS` 可覆盖）：`pi-taskboard/src/core/notify.mjs:7-14`；失败 `notify.failed` + upsert `notify_outbox` + `notify.queued`：`:33-60,67-128`；`pumpOnce` 每拍先 `retryOutbox`：`pi-taskboard/src/pump.mjs:340-341`；`retryOutbox` 成功删行记 `notify.sent(retried)`、失败按退避更新、`nextMs > deadline` 或 `deadline<=now` 删行记 `notify.expired`：`notify.mjs:135-228`。表结构 `message_id UNIQUE` + `idx_next`：`pi-taskboard/src/db.mjs:118-134`。消息幂等 id = `taskboard:<task>:<attempt>:<event>:v<version>`：`pi-taskboard/src/mailbox.mjs:148-154`。
- 复跑：`node --test pi-taskboard/test/outbox.test.mjs` → 3/3 pass（C1 成功/退避至 expired；Q4 claim/heartbeat 写续、done 撤）。

**缺口/风险（重要）**
- **G1（重试链未接离线队列，过期即丢）**：通知/复用投递调 `mailbox-send` 时**都没有传 `--queue-if-offline`**：`pi-taskboard/src/mailbox.mjs:128-142`（`--session-id X --from taskboard --id ID --pin --follow-up TEXT`）与 `:188-194`。目标离线时 `mailbox-send` 走 `exit 3`（`pi-mailbox/bin/mailbox-send:706-716` 无命中在线会话），outbox 只会重复失败直到 `notify.expired`。全仓 `grep queue-if-offline` 仅 pi-mailbox 自身/测试命中，无产品调用方。运行时直接证据：上述 `notify.expired`（attempts=8，目标 `c2802c80…` 已 `live:false`）——**这次终态通知实际丢失**，与 DECISIONS Q3「过 deadline/上限可回收但消息已在持久队列，下次启动/唤醒必达」不符。
- **G1b（outbox 与 waiting 未联动）**：任务 `done` 时 `syncTaskWaiting` 立即撤 taskboard waiting（`tx.mjs:15-23` 仅 `state==='doing'` 写，否则 remove）；若通知随后入 outbox 重试，目标会话已不再有 waiting ⇒ `keepAlive=false` 时 hub 30s off 即可回收，通知重试期失去保活理由。contract v3 已给 `source:"mailbox"` 空位，但 notify.queued 未写 `expectWake(source:"mailbox", ref=message_id, deadline=outbox deadline)`、sent/expired 未撤。
- **G1c（deadline 固定不随租约续）**：`notify_outbox.deadline` 在首次失败时写死 `now+30min`（`notify.mjs:33-35`）；若任务呼吸延长（lease 续期），outbox deadline 不延；与 taskboard waiting deadline=lease.expires_at 可能错位。
- **口径细节**：若后续给 `sendNotificationMessage` 加 `--queue-if-offline`，离线时 `mailbox-send` 会 `exit 0` + stdout `queued ...`（`mailbox-send:617-663`），当前 `runMailbox` 只看 exit code（`pi-taskboard/src/mailbox.mjs:78-88,107-117`），会把「已入 pending」记成 `notify.sent`；需区分 `queued` 回执（建议映射为 `notify.deferred/queued` 并保留 outbox 语义或显式约定）。

## 5. mailbox pending drain 与去重

**站得住**
- `--queue-if-offline` 仅配 `--session-id`（`pi-mailbox/bin/mailbox-send:328-330`）；离线落 `<mailboxRoot>/pending/<sessionId>/<id>.json`（原子写、文件名按 id 净化为单文件，同 id 覆盖）并 stdout `queued id=… session=… file=…`：`:617-663`。`--session-id` 命中 0 时排队入口：`:710-713`；无 targets 时：`:750-753`。
- 读方 `session_start` 与 4s tick 同一入口先 `drainPendingForSession` 再 `drainInbox`：`pi-mailbox/index.ts:179-185`（`drain()` 见 `:25-36`）。认领：读 `pending/<sid>/*.json`、按 `state/delivered-ids.json`（24h TTL）命中即删（covers duplicate-id），否则 `rename` 原子移到 `inbox/<pid>/<ts>-<rand>-<name>`（EXDEV 复制+删）：`pi-mailbox/src/delivery/pending.ts:33-96`。GC：>7d 文件与空目录（`GARBAGE_AGE_MS` 同口径）：`:98-151`。inbox 侧还有跨轮 ledger 去重（id 24h / dedupeKey 10min）：`pi-mailbox/src/delivery/drain.ts:299-320,397-405`。
- 复跑：`node --test pi-mailbox/test/offline-queue.test.mjs` → 3/3 pass（排队/认领一次+重复 id 不双投/7d GC）。

**缺口/风险**
- **G6（drain 需要「同 sessionId 的活进程」；唤醒桥未落地）**：pending 只在 pi-mailbox 扩展运行（`session_start`/tick）时被认领。会话被 hub reap 后没有进程 ⇒ pending 永远不 drain，7 天后 GC 删除。DECISIONS Q3 写「必要时 hub prompt 打开同 sessionId」，hub 具备该能力（`pi-hub-server/src/server.mjs:1112-1130` `requireLive` 会对已知会话文件 `registry.open` 续跑；`POST /v1/sessions/:id/prompt` 在 `:3375-3420`；按 id resume 亦见 `:3078-3121`），但**plugin 侧与 pump 都没调用它**；谁发起 revive 属于 lane m（mailbox 唤醒边界）待裁。
- **G7（实例/会话身份变化时的 pending 语义）**：`queueOffline` 只写 `toSessionId`（`--pin` 默认 true，`:104,122,631`），不写 `toPid`；若用 `POST /v1/sessions` 以新 sessionId 重建（不是同 id resume），新会话不会去读旧 sid 的 pending 箱。需要在契约里明确「离线队列按 sessionId 精确寻址，跨 sessionId 不迁移」。
- 认证/去重：`deliveredIds` 只读 `ids`（不读 `keys`）用于 pending 去重（`pending.ts:15-27`），taskboard 通知都带 `--id`，可接受；无 id 的 pending 只能靠 inbox ledger 去重。
- 观察到 mailbox-send 的 `--list --json`/presence 在运行时正常（6 个 presence 文件），pending 目录当前空。

## 6. hub auto-status / reclaim / WAITING_GRACE_MS / handoff relation

**站得住（直接证据）**
- 版本双重读：`SUPPORTED_AUTO_CONTRACT_VERSIONS=[1,2,3]`（`pi-hub-server/src/auto-status.mjs:29`）；`normalizeAutoDetail` 归一 waiting/expectWake/reasons/nextWakeAt/baseNextWakeAt/parked/inactive（`:91-144`）；`activeExpectWakeOf` deadline 未到/`deadline=null` 且 `now-since<=waitingGraceMs`（`:151-167`）；`isStaleWaiting` 全部逾期才 true（`:173-178`）；`parkedExemptOf` 有效 waiting 即豁免（`:188-196`）；`isStaleParked` 对有效 waiting 直接 false（`:226-233`）。
- 两档宽限：`PARKED_GRACE_MS=5min`（`config.mjs:66`）、`WAITING_GRACE_MS=30min` 且 `PI_HUB_WAITING_GRACE_MS` 可配（`config.mjs:72`）。
- 回收：`#sessionParked` 先判 stale parked/waiting 不豁免，再 `parkedExemptOf`（`registry.mjs:158-165`）；`#effectiveThresholdMs` stale 两档 → 0，显式 off（`!keepAlive && !pendingWork && !waitingAlive`）→ `min(threshold, offIdleMs=30s)`（`registry.mjs:188-199`）；`#isEvictableIdle` 用 `!this.#sessionParked`（`:124-132`）；reaper 每周期 `registry.reap(idleMs)`（`server.mjs:2321-2326`）。
- handoff relation：`resolveHandoffRelation` 显式合法值优先、`kind==="relay"→relay`、`stopOld===false→spawn`、缺省→handoff（`handoff.mjs:23-27`，`:149`）；`link` 只对 `relation==="handoff"` 写 `handedOffTo`（`handoff-lineage.mjs:124-125`），`handedOffTo()` 二次校验（`:183-186`）；`server.mjs:1975-2010` live 投影中 `handedOffTo` 强制 inactive；Q8 错误体 `handoffErrorExtra` 仅在 `POST /v1/handoff` catch 注入（`server.mjs:3911`，`handoff.mjs:31-36`）。
- 独立复跑：`node test/auto-waiting.mjs` 全 PASS（含 deadline=null 30min 兜底、stale waiting、`waitingGraceMs` 注入、显式 off 30s 阴控）；`node test/handoff-relation.mjs` 全 PASS（含 400/404/409/429/5xx 字段断言、scope 阴控、变异阴控 survivors=0）。
- `handoffs.json` 实盘：160 条 links，`relation:handoff 142 / fork 18`，未见 spawn/relay（因历史数据早于 Q2；peer-agent spawn 新调用会写 `relation:"spawn"`，`pi-peer-agent/src/transports/hub.mjs:187`）。

**不一致/低风险点**
- **H1（注释与实现轻度不符）**：`auto-status.mjs:120-121` 称 `baseNextWakeAt` 为「不含 waiting 的旧候选」，但直接取 `res.nextWakeAt`；而 plugin v3 的 `nextWakeAt` 已包含 `expectWake[].deadline`（`pi-auto-core/contract.mjs:230-232`）。实际影响被 `isStaleParked` 先判 `activeExpectWakeOf` 消解（`:227-229`），且 stale waiting 由 `isStaleWaiting` 接管（`registry.mjs:163,192`），但注释/字段语义在 v3 下不严格成立；建议 hub 侧改由 contract 额外暴露 `baseNextWakeAt` 或文案改口径。
- **H2（坏输入展示/回收不一致，P2）**：`normalizeAutoDetail` 令 `waiting = res.waiting===true || expectWake.length>0`（`auto-status.mjs:116`），`parked` 并入 waiting（`:117`），但 `parkedExemptOf` 只看条目/timer/keepAlive（`:188-196`）。若 contract 自相矛盾（`waiting:true, expectWake:[]`），展示 parked=true、回收不豁免。真 contract 保证 `waiting ⇔ 条目>0`；夹具坏输入方向是 fail-open 可回收，可接受但应登记。
- **H3（可观测性缺口）**：`/v1/sessions` 行与 SSE `session_live` 只带 `parked/liveness`（`server.mjs:1012-1013,2072-2088`），不暴露 `waiting/expectWake/reasons`；`/v1/admin/status` 只有 counts（实测无 waiting 字段）。双方联调「谁在等、等谁、deadline 何时」需要直接读 contract 或加 additive 诊断字段。

## 7. handoff 失败清 keepAlive（Q8）

**站得住**
- 插件调用点传 `stopOld:true, relation:"handoff"`（`pi-agent-handoff/src/provider.ts:397-412`），`relation` 允许注入（`providers/hub.ts:62-64,139-140`）；错误体优先读 hub additive `retryable/retryAfterMs`（`hub.ts:166-177`）；重试最多 3 次（循环 retry 0..3 共 4 次尝试），仅 `retryable && (429|5xx|hub-unreachable)` 退避 ≤30s（`provider.ts:398-416`）；失败/拒收一律 `clearKeepAliveOnRefusal`（优先 `getAutoControl().clearKeepAlive`，回落 `clearKeepAliveState` 只改盘上 keepAlive=false 且核 pid/sessionId/procStart）：`provider.ts:219-233,419`，核心 `pi-auto-core/src/state.mjs:69-78`；审计记 `clearedKeepAlive`（`audit-log.ts:75`）。
- 结构性拒收（`no-brief`/`brief-too-short`/`brief-too-large`）不清 keepAlive（输入错不该杀会话），非输入拒收清（`provider.ts:359-361`）；闭闸 `closingGate:"block"` 清（`:330-332`）。与 Q8「失败/拒收 path 自查自清」总体一致；`pi-peer-agent` spawn 恒 `stopOld:false, relation:"spawn"`（`pi-peer-agent/src/transports/hub.mjs:36,38`）不触交棒强制 inactive（Q9 占槽由 hub 正常回收）。
- 注意：`kind:"relay"` 若经 handoff provider 提交会显式带 `relation:"handoff"`（`provider.ts:411`），hub `resolveHandoffRelation` 显式值优先（`handoff.mjs:24`）→ relay 会被记成交棒（父会话强制 inactive）。当前运行时链路若无 relay 调用方（全仓 grep 未见 handoff 侧传 `kind:"relay"`），属潜在口径坑，建议 hub/plugin 在商议稿中确认。

## 8. 文档/版本漂移

- `docs/ownership.md:85,165` 与 `README.md:76,78,98` 仍写 `pi-auto-unattended/contract` ABI `AUTO_API_VERSION=2`、`pi-auto-core@0.2.0`、`pi-auto-lease 0.1.0（未发布）`；`docs/capabilities.md:54` 仍是 2026-12-19 阶段文案。实际已发 `pi-auto-core 0.3.0`、`pi-auto-lease 0.2.0`、`AUTO_API_VERSION=3`（`pi-auto-core/contract.mjs:26`）。属 lane u 的文档域（本 lane 只读，仅登记）。
- hub `package.json:44` 仍钉 `pi-mailbox 0.12.3`，而 plugin 侧已 0.14.0（`MAILBOX_API_VERSION=2` 两版一致；hub 只用 `pi-mailbox/contract` 的 `mailboxRoot/writeMessage`，实测契约兼容；但「发版对齐」口径未完全齐）。
- `~/.pi/agent/npm/node_modules/pi-auto-core` 顶层残留 0.2.0；实际 `pi-auto-unattended` 与 `pi-auto-lease` 各自 `node_modules/pi-auto-core` 为 0.3.0（已验证解析与导出），属安装残留而非运行时缺陷，但 `npm ls`/排障易误读。

## 9. 缺口清单（可机检验收点）

| # | 缺口 | 严重度 | 机检验收点 |
|---|---|---|---|
| G1 | taskboard 通知/复用投递未传 `--queue-if-offline`；目标离线时重试至 `notify.expired` 丢失 | **P1** | `pi-taskboard/src/mailbox.mjs` 对 session 目标参数含 `--queue-if-offline`；`node --test pi-taskboard/test/outbox.test.mjs` 新增用例：目标离线 + fake mailbox 写 pending ⇒ 产生 pending 文件且不丢；阴控：无 `--queue-if-offline` 必红 |
| G1b | outbox 与 v3 waiting 未联动（done 撤 waiting 后通知重试期无保活；`source:"mailbox"` 无写方） | **P1** | `notify.queued` 时写 `expectWake(source:"mailbox", ref=message_id, deadline=outbox.deadline)`；`notify.sent/expired` 撤；contract describeSession `waiting:true`；用例正控+阴控（sent 后 waiting=false） |
| G2 | `source:"mailbox"|"subagent"` 仅契约空位，无产品写方 | P2 | 明确谁写（taskboard outbox / mailbox-wake lane m / pi-subagent 生命周期）并加跨仓夹具；否则契约标注「reserved」 |
| G3 | `waiting/<pid>.json` 无死进程清理 | P2 | `pruneDeadSessionStates()` 或新 `pruneDeadWaiting()` 在 `session_start` 清死 pid 的 waiting 文件；单测：死 pid 文件被删、活 pid 保留 |
| G4 | 离线目标无法写 waiting | P3 | 文档/商议确认（离线语义=无等待声明，靠 outbox/pending 持久队列） |
| G5 | 跨进程 waiting 写入不触发 lease `refresh` | P2 | 采纳一个触发源（如 waiting 文件 mtime 检查/定时 tick 自检 `hasWaiting()` 或 hub 侧保证 contract 可读）；单测：外写 waiting 后 10s 内起表发 lease |
| G6 | pending 只有在同 sessionId 进程启动时 drain；无发起唤醒方 | **P1（跨 lane m 待裁）** | 离线队列与唤醒通道（hub prompt / peer spawn / boot）边界的验收判据由 CONSULT-keepalive Q1 冻结；至少保证「pending 不会在会话存活时被漏；跨 sessionId 语义写入契约」 |
| H1 | hub `baseNextWakeAt` 注释与 v3 `nextWakeAt` 含 waiting deadline 不符 | P3 | hub 侧补 `baseNextWakeAt` 字段或改注释；`auto-waiting` 增加「v3 nextWakeAt 含 waiting deadline 时 isStaleParked 不误判」用例（已有相近分档用例，补字段级断言） |
| H2 | `waiting:true + expectWake:[]` 展示/回收不一致 | P3 | 在 `normalizeAutoDetail` 或 `parkedExemptOf` 统一（或测试登记为 fail-open 可回收） |
| H3 | `/v1/sessions`/SSE 不暴露 waiting/expectWake | P2 | hub 先声明并加 additive 诊断字段（可放 `/v1/admin/status.liveSessions` 或 session row），跨仓夹具断言字段 |

## 10. Contradictions / Missing evidence

- **契约 vs 实现**：`CONTRACT-v3.md` 的验收 2/3 写「deadline 过期或超 `WAITING_GRACE_MS` ⇒ 可回收且 `session_live` 广播」，但 plugin 侧 `validExpectWake` 已在 `describeSession` 内丢掉过期条目，因此真实契约输出下 hub 几乎走不到 `isStaleWaiting=true`；广播路径（reap → `onLiveEvent` → `session_live`）未在运行态观测到实例（近 24h hub sessions 无 waiting 样本）。仅以夹具证实。
- **DECISIONS Q3 vs 实现**：Q3 承诺「过 deadline/上限可回收但消息已在持久队列，下次启动/唤醒必达」，但 G1 证明 taskboard outbox 未接 `--queue-if-offline`，运行时已有 `notify.expired` 丢失件；且「下次启动/唤醒」中的唤醒发起方（hub prompt 打开同 sessionId）无调用方（G6）。
- **缺失证据**：未查到任何线上 waiting 文件样例（目录不存在），因此「真会话上 lease 续租/免回收/过期回收」只有单测与夹具证据，无运行态样本；未改动环境去制造样本（只读约束）。
- **REVIEW-hub P2-1/P2-2 已过期**：`docs/PROTOCOL.md:510-511` 已含 v3/waiting/1-2-3 与 inactive 口径；`test/session-lineage.mjs` 相关记录已由父会话补记通过。
