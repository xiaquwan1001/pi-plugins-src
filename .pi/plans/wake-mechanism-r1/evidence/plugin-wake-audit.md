# plugin 侧「唤醒」现状盘点（wake-mechanism-r1 lane A，只读）

**基线**：`~/pi-plugins` main（P-4 wake-offline 已在盘，未 commit 的新计划目录除外）｜**只读**：未改任何产品代码/配置/生产状态，未触碰 hub 仓（只读引用其源码作为契约依据）。
**目的**：回答「会话失活后消息去哪了、现在谁能投递/谁能唤醒/谁能注消息/谁能拉起进程」，并列出缺口。

> 标注约定：`[证据]` = 代码 `file:line` 或实测命令输出；`[推断]` = 基于证据的推论。

---

## 0. 一句话结论

**目前 plugin 侧唯一能「把已失活会话按原 sessionId 重新拉起」的实现是 P-4 的 `pi-taskboard/src/wake-offline.mjs`，它默认关闭、只在 `PI_TASKBOARD_WAKE_OFFLINE=1` 且目标属于 taskboard 受管 session、且存在 mailbox 离线 pending waiting、且 cwd 过 allow 白名单时才工作；其余所有通道（mailbox 普通发送、peer-agent 复用投递/通报、auto-boot、auto-timer/bg、handoff、lease）都只在目标进程活着时生效，或只能新建会话而不能 resume 旧会话。** `[证据：pi-taskboard/src/wake-offline.mjs:154-398；pi-mailbox/bin/mailbox-send:733-781；pi-peer-agent/src/transports/hub.mjs:158-278]`

---

## 1. 逐组件盘点

### 1.1 pi-mailbox（信箱 + 离线 pending + 注入）

| 能力 | 事实 | 锚点 |
|---|---|---|
| 在线投递 | `mailbox-send` 读在线名册（`presence/<pid>.json`，90s 心跳过期），写 `inbox/<pid>/<ts>-<rand>.json`；插件 4s 轮询 `drainInbox()` 经 `injectUserMessage` 注入 | `pi-mailbox/bin/mailbox-send:375-417,783-788`；`pi-mailbox/index.ts:254-265,178-213` |
| 在线名册写方 | 不由 pi-mailbox 写，由 `pi-session-registry` 扩展每 15s 心跳写、`session_shutdown` 按 token 校验删除 | `pi-session-registry/extensions/pi-session-registry.ts:162-203,115-141`；`pi-session-registry/src/registry.mjs:24-33` |
| 会话存活时判定 | 只读名册；`--pid/--session-id/--to` 命中 0 ⇒ exit 3（不猜）；`-C` 歧义门 exit 3 | `pi-mailbox/bin/mailbox-send:733-764` |
| 离线持久队列 | `--queue-if-offline` **只配 `--session-id`**：写 `<root>/pending/<sessionId>/<id>.json`（原子写）+ 写 by-session waiting `{source:"mailbox", ref:<id>, deadline:queuedAt+7d}`，stdout 打 `queued id=... session=...`，exit 0 | `pi-mailbox/bin/mailbox-send:345-348,634-669`；`pi-mailbox/src/delivery/pending.ts:1-17` |
| 未排队时的离线行为 | 没给 `--queue-if-offline` 且目标离线/名册无命中 ⇒ **exit 3，消息不落盘、丢失**（`--to`/`--pid`/`-C` 都没有离线队列） | `pi-mailbox/bin/mailbox-send:737-747,773-781` |
| 离线队列消费 | 只有**同 sessionId 的新进程** `session_start` 或存活期 4s tick 会调 `drain()`：先 `drainPendingForSession`（原子 rename 认领到 inbox）再 `drainInbox`；且要求 `ctx.hasUI && mode∈{tui,rpc}` | `pi-mailbox/index.ts:178-213,216-220,265`；`pi-mailbox/src/delivery/pending.ts:73-141` |
| 去重/一次投递 | pending 文件 rename 原子认领；`delivered-ids.json` 24h 台账按 id 去重；命中重复丢弃时也撤 waiting | `pi-mailbox/src/delivery/pending.ts:55-67,97-138` |
| 等待条目撤销 | 认领成功/重复丢弃/7 天 GC 时按 `(source:"mailbox", ref:id)` 撤；GC 只清已失效 waiting | `pi-mailbox/src/delivery/pending.ts:36-53,115,126,133,194` |
| GC 运行时机 | `collectInboxGarbage`/`collectPendingGarbage` 在 `drainInbox()` 内部调用 —— **只有活会话在 drain 时才跑**；全局一个会话都没有时 pending 不 GC | `pi-mailbox/src/delivery/drain.ts:195-196` |
| 拉起进程 | `--spawn-if-missing`（只配 `-C`）在无在线会话时调 `pi-peer-agent --cwd ... --kickoff ...` **新建**平级会话（`spawned <sid>`），不 resume 旧会话 | `pi-mailbox/bin/mailbox-send:595-632` |
| 注入实现 | `injectUserMessage(target, content, {deliverAs})` 调宿主 `sendUserMessage`（steer/followUp），只能对**当前活进程 ctx** | `pi-session-inject/src/inject.mjs:70-78`；`pi-mailbox/index.ts:197-198` |

**谁能投递/唤醒/注消息**：`mailbox-send` 能把消息放进持久 pending（必须 `--session-id` + `--queue-if-offline`）；但**没有任何 plugin 代码自动消费 pending 除非该 sessionId 有活进程**（`mailbox-send` 本身不会拉起会话）。`[证据：pending.ts:73-141；mailbox-send:634-669]`

### 1.2 pi-peer-agent（spawn / 复用投递 / 通报 / hub transport）

| 能力 | 事实 | 锚点 |
|---|---|---|
| 拉起进程 | 已知项目无会话/需新会话时走 `POST /v1/handoff`（`relation:"spawn"`, `stopOld:false`）**建新会话** + kickoff 作为首条消息；幂等归 hub `(from, sha256(brief))` 10min | `pi-peer-agent/src/transports/hub.mjs:158-228`；`pi-peer-agent/src/spawn/orchestrate.mjs:141-174` |
| 复用已活会话 | `--reuse-live`/`reuseLive`：选同 cwd 空闲活会话，经 `mailbox-send --session-id <sid>` 投 kickoff（**不带 `--queue-if-offline`**） | `pi-peer-agent/src/spawn/orchestrate.mjs:94-139`；`pi-peer-agent/src/state.mjs:204-236`（`--session-id` 在 `:215`） |
| 失败语义 | 目标在列表后死掉 ⇒ `mailbox-send` exit 3 ⇒ `mailbox_failed`，**不回落新建、不排队** | `pi-peer-agent/src/state.mjs:225-235`；`orchestrate.mjs:105-107` |
| 后来者通报 | `notifyPeers` 向 `state/session-spawn/peer-notices/<pid>/` 写点名件（pid 寻址），由目标进程内 5s watcher 读；**目标进程不在则没人读**；默认关闭（需 `PI_SESSION_SPAWN_PEER_NOTICE=on`） | `pi-peer-agent/src/spawn/notify.mjs:17-38`；`pi-peer-agent/src/peer-notice.mjs:99-112,135-140,234+` |
| 传输面 | v1 只有 hub（`GET/POST /v1/handoff`）；`local` 是 P2 占位；无 `/v1/sessions` 调用 | `pi-peer-agent/src/spawn/transports.mjs:11-39` |
| 会话窄令牌 | 端点解析走 `pi-hub-client`：`PI_HUB_TOKEN`（hub 注入的会话窄令牌）优先于主令牌 | `pi-hub-client/index.mjs:135-144`；`pi-peer-agent/src/transports/hub.mjs:66-69` |

**谁能拉起进程**：peer-agent 只能**新建**会话（`/v1/handoff`），不能 resume 已失活 sessionId；复用路径只投活会话且不排队。`[证据：hub.mjs:180-189；state.mjs:215-218]`

### 1.3 pi-auto-boot（inject 唤醒 / 开机简报）

| 能力 | 事实 | 锚点 |
|---|---|---|
| 触发条件 | 仅 `PI_HUB_BOOT=1` 且 `session_start` 的 `event.reason==="startup"`；`/new`、`/reload`、`/resume`、fork 都不是 startup ⇒ **不注入** | `pi-auto-boot/src/units/boot/index.ts:79-88` |
| 注入内容 | 读 `.pi/boot/INBOX.md`（rename CAS 认领）+ `.pi/boot/pointers`，经进程内 waker（`pi-auto-core createSharedWake`）→ `injectUserMessage` | `pi-auto-boot/extensions/pi-auto-boot.ts:31-46`；`pi-auto-boot/src/units/boot/index.ts:151-180` |
| 不做什么 | 不 spawn/不拉会话（归启动方）；不跨进程投递（归 pi-mailbox）；无 boot 位不注入 | `pi-auto-boot/src/units/boot/index.ts:5-10` |
| 与 resume 的关系 | hub `POST /v1/sessions {id,cwd}` resume 不传 `boot` ⇒ 不会触发 boot-brief（无 prompt 注入） | `pi-hub-server/src/server.mjs:3158,3167`（只读核对）；`pi-args.mjs:74-85`（hub 固定 `--mode rpc`） |

**结论**：boot-brief 是「进程启动时的一次性首轮注入」，不是失活会话的唤醒机制；resume 路线下它按设计沉默。`[证据：boot/index.ts:79-88；server.mjs:3158]`

### 1.4 pi-auto-core（waiting 双轨 / describeSession / 进程内 waker）

| 能力 | 事实 | 锚点 |
|---|---|---|
| waiting 双轨（Q1，已落地） | `waiting/<pid>.json` 在线投影 + `waiting/by-session/<sessionId>.json` 离线真源；`writeWaitingForSession` 始终写 by-session，能解析到活 pid 时双写；`removeWaitingForSession` 两处同撤 | `pi-auto-core/src/waiting.mjs:352-386` |
| 读/过期 | `readWaitingEntriesForSession(pid, sid, {now})` 合并双轨、按 `(source,ref)` 去重取晚、读时剪过期；`deadline=null` 用 `since+WAITING_GRACE_MS(30min)`；词表 `mailbox|taskboard` | `pi-auto-core/src/waiting.mjs:190-220,24-27` |
| describeSession | 只读纯函数：`parked = keepAlive || pendingWork || waiting`；`inactive = !keepAlive && !pendingWork && !waiting`；`waiting = validExpectWake.length>0`；字段形状不变 | `pi-auto-core/contract.mjs:166-252,220-250` |
| 等待箱 GC | `pruneWaiting()` 只在 `pi-auto-core` 导出（`index.mjs:81`、`contract.mjs:267`、`pi-auto/src/contract.mjs:26`），**全仓无生产调用点**（仅导出/自身测试） | `grep -rn "pruneWaiting" --include='*.mjs' --include='*.ts' --exclude-dir=node_modules --exclude-dir=test .`（实测只命中导出与实现） |
| 进程内 waker | `createWaker` 50ms 合并，调 `send(text,{deliverAs})`；只在**当前进程**内注入，进程死则队列消失 | `pi-auto-core/src/wake.mjs:33-105` |

### 1.5 pi-auto-lease（等待件心跳 lease）

| 能力 | 事实 | 锚点 |
|---|---|---|
| 机制 | 仅 `PI_HUB=1 && PI_HUB_URL && PI_HUB_TOKEN` 齐全时，周期 `POST ${PI_HUB_URL}/v1/sessions/:id/lease`（默认 10s，超时 3s，失败静默）；`hasWaiting` 为 keepAlive&&timer/bg>0 或有效 expectWake>0 | `pi-auto-lease/src/lease.ts:62-78,85-168` |
| 局限 | 只能延缓 hub 空闲回收；**进程一旦死/被回收，定时器与请求都停**；lease 不拉起会话、不消费 pending | `pi-auto-lease/src/lease.ts:1-16,132-151` |

### 1.6 pi-taskboard（pump / wake-offline / notify）

| 能力 | 事实 | 锚点 |
|---|---|---|
| 常驻模型 | `taskboard pump --once` 是 **oneshot 脚本**，无状态；systemd user timer 每 15s 调一次，单实例 `flock -n` | `pi-taskboard/README.md:15,76`；`pi-taskboard/systemd/taskboard-pump.service:7-13`；`pi-taskboard/systemd/taskboard-pump.timer:1-14` |
| 派发 | 只处理 ready todo 任务：reservation → 复用活会话（`mailbox-send --queue-if-offline`）或 `pi-peer-agent --source auto` 新建 | `pi-taskboard/src/pump.mjs:342-541`；`pi-taskboard/src/mailbox.mjs:214-226` |
| taskboard notify | 终态/blocked 通知：session 目标默认 `--queue-if-offline`；queued ⇒ 事件 `notify.deferred` + 写 by-session waiting（`source:"mailbox"`, deadline=queuedAt+7d）；失败入 outbox + `notify.queued` + waiting(outbox.deadline)；`notify.sent/expired` 撤 waiting | `pi-taskboard/src/mailbox.mjs:151-179`；`pi-taskboard/src/core/notify.mjs:122-212,225-330` |
| **wake-offline（P-4，唯一 resume 实现）** | opt-in `PI_TASKBOARD_WAKE_OFFLINE=1`（默认 0 网络调用）；候选=taskboard 受管 session 目标（`task_notify.session`/`notify_outbox.target_kind='session'`/`reservations.worker_session_id`/`leases.session_id`）且该 sid 有 `source:"mailbox"` waiting；allow 白名单（`workspaceAllowed`）；主令牌只读 `<hubConfigDir>/token`（绝不回退 `PI_HUB_TOKEN`）；先 `GET /v1/sessions?limit=1000` 预检；查无时单条 `GET /v1/sessions/:id` 区分 `child-session`(`readOnly:true`) 与 `unknown`，两者都硬拒；硬拒 `inactive:true`/`handedOffTo`(平铺或 lineage)/`readOnly`/`live:true`；`POST /v1/sessions {id,cwd}`（无 `boot`、无 prompt）；冷却 60s、429/409 退避（`retryAfterMs` 优先）、失败重试上限 3、每小时上限（`countSpawnsThisHour` spawn 预算 + `PI_TASKBOARD_WAKE_MAX_PER_HOUR` 默认 6）；审计事件写 taskboard `events`（`pump.wake_resumed/deferred/failed/rejected`，全局 1h 拒绝去重） | `pi-taskboard/src/wake-offline.mjs:40-43,61-89,116-145,154-398`；`pi-taskboard/src/pump.mjs:548-574` |
| pump 接线 | `pumpOnce` 保持同步返回；仅 env 门开时在派发/指针刷新后调用 `wakeOffline`，Promise 挂不可枚举 `result.wake`；启用时 db 关闭推迟到 wake settle；`cli.mjs` 未 `await`、JSON 输出不含 wake 汇总 | `pi-taskboard/src/pump.mjs:548-575`；`pi-taskboard/src/cli.mjs:517-522,548-549` |
| 测试面 | `pi-taskboard/test/wake-offline.test.mjs` 16 条正/阴控（opt-in 0 调用、硬拒、429/409、上限、主令牌缺失、普通 mailbox 会话不唤醒） | `pi-taskboard/test/wake-offline.test.mjs:93-335`（LANE-p4.md §4 报告 tests 147/pass 147） |

### 1.7 pi-agent-handoff（交接 provider / hub transport）

| 能力 | 事实 | 锚点 |
|---|---|---|
| 交棒语义 | TUI 走 `/handoff-new` 进程内换会话；hub 代管会话走 `POST /v1/handoff`（`stopOld:true`，`relation` 默认 `handoff` ⇒ 写 `handedOffTo` 并强制旧会话 inactive；`kind:"relay"` 推导 `relation:"relay"`） | `pi-agent-handoff/src/provider.ts:64-97,404-420`；`pi-agent-handoff/src/providers/hub.ts:55-77,140-190` |
| 唤醒/拉起 | 只「建新会话 + 投 kickoff」；不 resume 旧会话；只由当前活会话发起（`from: sessionId`） | `pi-agent-handoff/src/provider.ts:397-420` |
| 令牌 | 走 `pi-hub-client#resolveHubEndpoint`：窄令牌 `PI_HUB_TOKEN` 优先，回退主令牌 `config-file` | `pi-agent-handoff/src/providers/hub.ts:94-97`；`pi-hub-client/index.mjs:135-144` |
| 等待/重试 | 依赖 hub 幂等 `(from, sha256(brief))`；`old_busy` 可重试；`session_locked` 不重试；`retryAfterMs` additive 透传 | `pi-agent-handoff/src/providers/hub.ts:178-190` |

### 1.8 附：pi-auto-timer / pi-auto-bg（会话内等待件）

- timer 权威列表落盘 `state/auto/timers/<pid>.json`，但**句柄只在活进程内**；`store.ts` 明确「进程死了就不再有唤醒（跨天用 systemd timer + mailbox-send）」`[证据：pi-auto-timer/src/store.ts:1-5]`
- bg 命令进程与 pi 脱离，但「命令结束叫醒本会话」靠活进程 5s 轮询 `[证据：pi-auto-bg/src/index.ts:1-10,60+；pi-auto-core/src/wake.mjs:33-105]`
- 二者都不消费 mailbox pending、不 resume 会话。

---

## 2. 谁能做什么（矩阵）

| 通道 | 能投递到离线会话？ | 持久队列？ | 能拉起/恢复进程？ | 会话活着才生效？ |
|---|---|---|---|---|
| `mailbox-send --session-id --queue-if-offline` | 是（pending + waiting） | 是（pending 7d + waiting queuedAt+7d） | 否（需同 sessionId 新进程 drain） | 否（写侧离线可写） |
| `mailbox-send` 默认（无 flag） | 否（exit 3 丢件） | 否 | 否 | 是 |
| `mailbox-send --spawn-if-missing` | 否（只新建） | 否 | 新建会话（`/v1/handoff`） | 否（无在线会话时触发） |
| `pi-peer-agent` spawn | 否 | 否（hub 幂等 10min 仅内存） | 新建会话 | 否 |
| `pi-peer-agent` reuse | 否（无 queue-if-offline） | 否 | 否 | 是 |
| `pi-peer-agent` notifyPeers | 否（pid 点名件，目标死无人读） | 否 | 否 | 是（目标进程内 watcher） |
| taskboard notify（session 目标） | 是（默认 `--queue-if-offline`） | 是（pending + waiting + outbox 封存） | 否 | 否（写侧离线可写） |
| taskboard **wake-offline**（P-4） | 不投递，只触发 resume | 以 waiting/events 为状态 | **是：POST /v1/sessions {id,cwd} resume** | 否（外部定时器触发） |
| pi-auto-boot | 否 | boot-consumed 归档 | 否 | 是（仅 startup） |
| pi-auto-lease | 否 | 否 | 否（只 touch 续活） | 是 |
| pi-auto-timer / bg | 否（盘上条目存在但无句柄） | 部分（条目落盘） | 否 | 是 |
| pi-agent-handoff | 否 | 否（hub 幂等表进程内） | 新建会话（`/v1/handoff`） | 是（发起方需活） |

**唯一能恢复既有 sessionId 的入口**：`pi-taskboard/src/wake-offline.mjs:322-328`（`POST /v1/sessions {id, cwd}`）；hub 侧路由只读核对 `pi-hub-server/src/server.mjs:3141-3188`（resume 复用既有 id、`writeSessionInactive(resumeId,false)`、无 prompt、`boot` 仅 `true` 透传；未知 id 会用该 id **新建**）`[证据：server.mjs:3146-3177]`。

---

## 3. 「会话失活后消息去哪了」链路（实测/代码核对）

1. **会话进程死/被回收**：`session_shutdown`（或 stale ctx）删 `presence/<pid>.json`（token 校验）`[pi-session-registry/extensions/pi-session-registry.ts:115-141]`；即使异常退出，读方按 pid 死/心跳 90s 过期也不认它 `[mailbox-send:395-406]`。
2. **发送方行为**：
   - **taskboard session 通知/复用派发**：默认 `--queue-if-offline` ⇒ 落 `pending/<sid>/<id>.json` + 写 `waiting/by-session/<sid>.json`（`source:"mailbox"`, `deadline=queuedAt+7d`），事件 `notify.deferred`，outbox 行封存保留 `[pi-taskboard/src/mailbox.mjs:153-156；notify.mjs:142-160,270-290]`。
   - **mailbox-send 带 `--session-id --queue-if-offline`**：同上落 pending + waiting，stdout `queued ...`，exit 0 `[mailbox-send:634-669]`。
   - **mailbox-send 不带 flag / 用 `--to`/`--pid`/`-C`**：**exit 3，消息不落盘、丢失** `[mailbox-send:737-747,773-781]`。
   - **peer-agent reuse**：`mailbox-send --session-id` 未带 flag ⇒ exit 3 ⇒ `mailbox_failed`，消息丢 `[pi-peer-agent/src/state.mjs:215-235]`。
   - **peer-agent 新拉会话**：走 `/v1/handoff`，与旧 sessionId 无关（新会话）`[transports/hub.mjs:180-189]`。
   - **peer notice**：写 `peer-notices/<死 pid>/`，没人读、10min 过期清理 `[peer-notice.mjs:33-34,135-140]`。
3. **消息停留地**：`pending/<sid>/<id>.json` 与 `waiting/by-session/<sid>.json` 留在磁盘，直到：
   - 有**同 sessionId 的新进程**启动并 `pi-mailbox session_start` drain（rename 认领 → 注入；认领成功撤 waiting）`[pending.ts:97-138；index.ts:182-198]`；
   - 或 7 天 pending GC（在某个活会话 `drainInbox` 里顺带跑）清掉并撤已失效 waiting `[drain.ts:195-196；pending.ts:143-211]`；
   - 或读路径按 deadline 剪枝（by-session 文件本身要 `pruneWaiting` 才删，当前无生产调用者）。
4. **当前实测状态（只读命令）**：
   - `find ~/.pi/agent/mailbox/pending -type f | wc -l` → `0`；`find ~/.pi/agent/state/auto/waiting/by-session -type f | wc -l` → `0`；`waiting/*.json` → `1`（结论：当前无离线积压，但机制路径在）。
   - presence 文件 22 个：`{alive:7, stale:0, dead:15}`（node 只读脚本按 `process.kill(pid,0)`+心跳 90s 统计）。**时间敏感快照：采样时刻 2026-12-20 约 07:2x UTC**（随后 reviewer 复测已变为 12 个：daemon 活跃会话变动 + `mailbox-send` 会清死条）；此数仅作采样时刻参考、**不当绝对结论**，与「未接线/机制路径在」的结论无关。
   - `systemctl --user is-enabled taskboard-pump.timer` → `enabled`；`is-active` → `active`；`systemctl --user show taskboard-pump.service -p Environment` → 只有 `PATH` 与 `PI_SPAWN_MAX_PER_HOUR=20`，**无 `PI_TASKBOARD_WAKE_OFFLINE`**；当前 shell env 也没有 `PI_TASKBOARD_WAKE_OFFLINE` ⇒ **P-4 唤醒在生产上默认关，0 次调用**（与「保活未真正接线」现象一致）`[证据：实测命令输出]`。
5. **没有消费者会「自动」让第 3 步发生**：除非（a）人手动 `pi --resume`/hub 打开该会话；（b）taskboard pump 在 opt-in 且目标受管、allow 允许、存在 mailbox waiting 时 `POST /v1/sessions {id,cwd}` resume（P-4）；其它通道不 resume。

---

## 4. 已发现缺口（按影响排序）

1. **默认未接线 / 无启用路径文档化**：`PI_TASKBOARD_WAKE_OFFLINE` 仅代码读取；本机 systemd 单元未设、也无 drop-in；没有任何配置面把它打开（P-4 有意 opt-in）。`[证据：wake-offline.mjs:40-43；pump.mjs:551；实测 systemctl env]`
2. **触发源过窄（Q3 冻结口径的边界）**：P-4 只认 taskboard 受管 session + `source:"mailbox"` waiting；普通 mailbox 会话（`mailbox-send --session-id --queue-if-offline` 写的 pending/waiting）、peer-agent 复用目标、handoff/relay 目标、手动触发都**不能唤醒**。`[证据：wake-offline.mjs:61-89,232-234]`
3. **普通 mailbox 离线路径不排队**：不带 `--queue-if-offline` 直接丢件；而 `--queue-if-offline` 仅允许 `--session-id`（不能用 `--to`/`--pid`/`-C`）。peer-agent reuse 未带该 flag。`[证据：mailbox-send:345-348,737-747,773-781；peer-agent/src/state.mjs:215-218]`
4. **离线队列的消费者条件窄**：pending 只有同 sessionId 进程 `session_start`（`hasUI` 且 `mode tui|rpc`）或 4s tick 才 drain；hub resume 固定 `--mode rpc` 满足条件（只读核对 `pi-args.mjs:76`），但非 hub 启动的 headless/print 会话不满足。`[证据：pi-mailbox/index.ts:216-220；pi-args.mjs:76]`
5. **waiting 只读不 GC**：`pruneWaiting` 无生产调用者；by-session 空信封/死条目只能等读时剪枝，文件不会被删。`[证据：grep pruneWaiting；waiting.mjs:473]`
6. **目标 cwd 真源不一致风险**：wake-offline 用 taskboard `tasks.cwd` 做 allow 校验与 `cwd` 入参，预检只看 hub 行存在性/状态，未校验 hub 行的 `cwd` 与目标 cwd 一致；hub resume 优先用 `entry.cwd`（session 索引真值）`[wake-offline.mjs:232-243,321-327；server.mjs:3163]` ⇒ 可能对 A 目录白名单放行、实际 resume 用 B 目录，或相反。
7. **唤醒循环/无进展重试无专门闸**：`retry-cap` 只数 `deferred/failed`（成功 `resumed` 会清零失败计数）；若 resume 成功后新进程在 drain 前又死（或 drain 未完成），同一 waiting 条目可在冷却后反复 resume，只受全局 `hourly-cap=6/h` 与每会话冷却约束，没有「同一 waiting ref 连续 resume N 次仍未 drain 就停」的显式 `no-drain-progress` 闸。`[证据：wake-offline.mjs:268-285]`（`resumed` 不参与 failures 计数）
8. **并发/幂等只在本地事件表**：hub `POST /v1/sessions` resume 不走 `clientRequestId` 幂等（只新建走），`registry.open` 对同 id 已有 live 会复用、无 live 则 spawn；并发两次 POST 可能竞态（跨 host/跨进程 flock 挡不住）。`[server.mjs:3179-3184；registry.mjs:266-285]`
9. **CLI 可观测性弱**：`cli.mjs` 不 `await` `result.wake`，JSON/stdout 无唤醒汇总、退出码不反映唤醒失败；只有 taskboard `events` 表（`pump.wake_*`）与不可枚举 `result.wake`（仅测试/嵌入方可见）。`[pump.mjs:550-575；cli.mjs:517-522,548-549]`
10. **进程模型单点**：wake 依赖 `taskboard-pump.timer`（systemd user timer，15s，oneshot+flock）；未装 timer / 非 systemd 平台（macOS/Windows/容器）无调度；pump 自身无状态、无跨拍内存，所有状态靠 events 推导（依赖 db 可写）。`[systemd/taskboard-pump.timer:1-14；wake-offline.mjs:91-110]`
11. **auto-boot 与 resume 不衔接**：resume 是 `reason` 非 startup（`PI_HUB_BOOT` 未传）⇒ boot-brief 不注入（按 Q3 是有意：不注 prompt，由 pending drain）；但若项目用 `.pi/boot/INBOX.md` 单向传递「醒来要做什么」，resume 场景不会读它 —— 需要明确唤醒只走 mailbox pending，不把 boot 当唤醒负载。`[boot/index.ts:79-88；server.mjs:3158]`
12. **lease / timer / bg 无法跨进程保活**：lease 只在活进程发；timer/bg 句柄只在活进程；进程一旦被 hub 回收，等待件只剩盘上数据，无机制自动拉起。`[lease.ts:1-16；pi-auto-timer/src/store.ts:1-5]`
13. **inactive 语义二义**：Q3 要求硬拒 `inactive:true`，但 hub `resume` 成功会 `writeSessionInactive(resumeId,false)` 清除该标记；若某会话被标 inactive 的原因分「用户手动禁用」与「空闲回收后自动标记」，plugin 无法从行字段区分「该不该唤醒」。`[server.mjs:3176；wake-offline.mjs:303-305]`（需与 hub 待拍）
14. **令牌面**：wake-offline 只用主令牌 `<hubConfigDir>/token`；它显式忽略 `PI_HUB_TOKEN`（窄令牌），因为 hub `SESSION_TOKEN_ROUTES` 不放行 `POST /v1/sessions`（只放行 handoff、sessions/:id/(prompt|abort|lease)）`[hub session-token.mjs:13-17]`；同 uid 可读主令牌，属「收窄误用面」而非强安全边界。`[wake-offline.mjs:116-126]`

---

## 5. 复算命令（只读）

```bash
cd /home/xuqianhui/pi-plugins
# 唯一 resume 入口
grep -rn "apiPath:.*/v1/sessions\"\|/v1/sessions\"" --include='*.mjs' --include='*.ts' --exclude-dir=node_modules --exclude-dir=test pi-* | grep -v test
# waiting / prune 无调用者
grep -rn "pruneWaiting" --include='*.mjs' --include='*.ts' --exclude-dir=node_modules --exclude-dir=test .
# 生产打点：offline wake 是否开
env | grep -c '^PI_TASKBOARD_WAKE_OFFLINE='                 # 当前 shell 会话 → 0
systemctl --user show taskboard-pump.service -p Environment  # 无 PI_TASKBOARD_WAKE_OFFLINE
systemctl --user is-enabled taskboard-pump.timer; systemctl --user is-active taskboard-pump.timer  # enabled / active
# 状态面（只读计数）
find ~/.pi/agent/mailbox/pending -type f | wc -l              # 0
find ~/.pi/agent/state/auto/waiting/by-session -type f | wc -l # 0
# 只读 presence 统计（不删文件；快照读数，采样 2026-12-20 约 07:2x UTC，随会话变动会漂移）
node -e '...process.kill(pid,0)+心跳90s...'                   # {total:22,alive:7,stale:0,dead:15}（采样快照，非绝对结论）
# key anchors
grep -n "PI_TASKBOARD_WAKE_OFFLINE\|resume\|inactive\|handedOff\|already-live\|no-primary-token" pi-taskboard/src/wake-offline.mjs pi-taskboard/src/pump.mjs
grep -n "queue-if-offline\|queueOffline\|writeWaitingForSession" pi-mailbox/bin/mailbox-send
```


