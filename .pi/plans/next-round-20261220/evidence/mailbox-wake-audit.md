# mailbox 唤醒能力审计（lane m，2026-12-20，只读）

> 口径：只读审查 `~/pi-plugins`（BASE `d013525`；工作树同时含 lane p/q 的未提交拆分，行为等价）与
> `~/pi-hub`（hub 0.69.0 在跑）。所有结论带 `file:line` 或实测读数；本文件不是实现方案，方案与待拍问题见
> 同目录 `CONSULT-mailbox-wake.md`。

## 1. 结论摘要

1. **默认 mailbox 通知不会唤醒任何沉睡会话**：`mailbox-send` 对不在线的目标保持 exit 3「没有匹配的在线会话」
   （`pi-mailbox/bin/mailbox-send:746-755`）；`--queue-if-offline` 只落 `pending/<sessionId>/`（`bin/mailbox-send:618-646`），
   读方只在**同一 sessionId 的会话进程启动后**才认领（`pi-mailbox/index.ts:179-183,251-261`、`src/delivery/pending.ts:40-93`）。
   中间没有「把该 sessionId 重新拉起来」的通道。
2. **能真正把离线/回收后会话拉起来的只有 hub 生命周期入口**：`POST /v1/sessions/:id/prompt`
   （`pi-hub-server/src/server.mjs:3375-3415` → `requireLive:1112-1135` → `registry.open:266-300`）与
   `POST /v1/sessions {id}` 续会话（`server.mjs:3078-3125`）；`POST /v1/handoff` 是**新建另一个会话**（`handoff.mjs:207-211`），
   不会唤醒旧会话。
3. **两个现存「间接唤醒」口都在 plugin 侧且都是新建会话**：`mailbox-send -C <dir> --spawn-if-missing`（`bin/mailbox-send:578-616`）
   与 `taskboard pump`（`pi-taskboard/src/pump.mjs:463-476`），都走 `pi-peer-agent` → `POST /v1/handoff` 建**新会话**，
   首条 kickoff 即消息；受 `allow.json`（无值守来源白名单）+ 配额/深度闸约束，**不续旧 sessionId**。
4. **出版级事实**：`pi-auto-lease` 只在会话已活着时续租（`POST /v1/sessions/:id/lease`，`pi-auto-lease/src/lease.ts:1-20,66-84`），
   `lease` 端点明确「绝不 spawn」（`docs/PROTOCOL.md:172`）。因此「先保活、后唤醒」在 hub 侧是分开的两件事。

## 2. 状态分类（本审计用词）

| 词 | 定义（真源） | 能否被 mailbox 直接投递 |
|---|---|---|
| 在线·忙 | 名册有心跳且 `busy:true`（`pi-session-registry/src/registry.mjs:24-30`；名册 15s 心跳、90s 过期） | 能（`inbox/<pid>/`，4s 轮询注入，`pi-mailbox/index.ts:96,251-261`） |
| 在线·闲 | 同上 `busy:false` | 能，注入即起一轮 |
| 待唤醒 `parked` | hub 判 live 非 active 且 `keepAlive || pendingTimers || pendingBg || waiting`（`pi-hub-server/src/auto-status.mjs:117-129,188-198`；`session-state.mjs:91-110`） | 能（进程还在）；hub 免回收（`registry.mjs:152-166`） |
| 离线可重建 `closed/revivable` | 非 live、owner 指针死，且有 id/cwd/sessionFile/非空/未标 inactive（`session-state.mjs:40-49,94-101`） | **不能**（默认 exit 3；`--queue-if-offline` 落 pending 但无人拉起） |
| 已 handoff 旧会话 | `handoffs.json` 有 `handedOffTo`（`relation=handoff`）⇒ 强制 `inactive` 且 `parked=false`（`session-state.mjs:105-110`；`pi-hub/.pi/plans/plugin-state-sync-r2/DECISIONS.md` Q2） | **不应**被唤醒（用户/契约口径），但 hub `requireLive` 未检查 `handedOffTo`（见 §6 缺口） |
| 已结束/子代理 run | 子会话只读（`server.mjs` `assertWritableSession`/`read_only_session`，`docs/PROTOCOL.md:76-77`） | 不能（409 `read_only_session`） |
| 桌面 attach 会话 | 外部活 owner 持有会话，hub 只读跟随；hub 的写请求转投主人信箱（`attached-session.mjs:90,554-608`；`session-owner.mjs:31,399-420`） | 能；这也是 hub→mailbox 的写路径（走 `pi-mailbox/contract`） |

## 3. 实测读数（只读命令，2026-12-20）

| 命令 | 读数 |
|---|---|
| `node pi-mailbox/bin/mailbox-send --list` | 5 个在线名册：3 忙 2 闲；本会话 pid 1282676（`/home/xuqianhui/pi-plugins`）；无 boot 会话在线 |
| `ls ~/.pi/agent/mailbox/pending` | 空目录（无离线积压） |
| `ls ~/.pi/agent/mailbox/presence` | 5 个 `<pid>.json`（与 `--list` 一致） |
| `curl -H "authorization: Bearer <token>" http://127.0.0.1:6768/v1/health` | `ok:true, version:0.69.0, liveSessions:5, parkedLive:0, liveByLiveness:{active:3,parked:0,inactive:2}, autoStatus:"ok", idleMs:600000` |
| `~/.config/pi-hub/hub.env` | `PI_HUB_MAX_LIVE=5`（当前 live=5 已顶到配置上限，但默认值是 0 不限：`pi-hub-server/src/config.mjs:53`、`settings.mjs:21`） |
| `~/.config/pi-hub/sessions-inactive.json` | 已持久化大量 inactive 会话标记（文件存在且在写） |
| `ls ~/.pi/agent/state/auto/waiting` | 不存在/无条目（当前无 v3 waiting 声明） |
| `curl .../v1/health` 无令牌 | `401 unauthorized`（hub 鉴权生效） |

## 4. 通道表：谁能唤醒谁

| 通道 | 入口/代码 | 能唤醒的状态 | 机制 | 幂等键终源 | 权限/门禁 |
|---|---|---|---|---|---|
| 默认 mailbox 投递 | `mailbox-send [--to/--pid/--session-id]`，`bin/mailbox-send:665-757` | 在线闲/忙（含 parked） | 写 `inbox/<pid>/*.json` → 读方 4s 轮询 `injectUserMessage` | 读方 `state/delivered-ids.json`，message `id` 24h（`pi-mailbox/src/delivery/drain.ts:50-99,150-156`） | 名册过滤：boot 会话广播默认跳过（`:482-487`）、歧义门 exit 3（`:724-738`）、自投闸（`:697-705`） |
| `--queue-if-offline` | `bin/mailbox-send:618-646`；门 `:328` | **不能唤醒**；只持久化给「同 sessionId 将来启动的进程」 | 写 `pending/<sessionId>/<id>.json`；读方 `session_start`/tick 认领（`pi-mailbox/index.ts:179-183`；`pending.ts:40-93`） | message `id` + sessionId，台账 24h；7 天 GC（`pending.ts:95-141`） | 仅配 `--session-id`（`:328`）；opt-in；默认不改 exit 3 |
| `--spawn-if-missing`（spawn-on-miss） | `bin/mailbox-send:578-616`；`docs/contract-mailbox.md:357-380` | 不唤醒旧会话；在 `-C` 目录下**新建平级会话**，kickoff 即首条用户消息（不写 inbox） | 调 `pi-peer-agent --cwd --source mailbox --kickoff --json` → hub `POST /v1/handoff`（`pi-peer-agent/src/spawn/orchestrate.mjs:59-170`；`transports/hub.mjs`） | hub `(from, sha256(brief))` 10min 进程内表（`pi-hub-server/src/handoff.mjs:19,176-178,229`） | 只配 `-C`，与 `--pid/--session-id/--to` 互斥（`:316-329`）；`source=mailbox` 属无值守，需 `allow.json` 开启该 workspace（`pi-source-gate/index.mjs:24,92-96`）或 `--spawn-allow`（显式 `--allow`，**绕过 allow.json**，同文件 `:94`）；配额 `PI_SPAWN_MAX_*` 默认 0 不限（`pi-peer-agent/src/env.mjs:12-24`） |
| taskboard 终态/阻塞通知 | `pi-taskboard/src/core/notify.mjs:67-128`；`src/mailbox.mjs:128-153` | 在线闲/忙（含 parked），**不能唤醒离线** | `mailbox-send --session-id|--to ... --id <id> --pin --follow-up` | `id = taskboard:<task>:<attempt>:<event>:v<version>` | 同 mailbox 默认；失败写 `notify_outbox`，`pump --once` 退避重试 15s→1min→5min 至 30min deadline（`notify.mjs:7-9,135-220`；`pump.mjs:341`） |
| taskboard pump 派发 | `pi-taskboard/src/pump.mjs:340-540` | 在线空闲同行会话（复用投递）或**新建 worker**；不能唤醒离线旧会话 | 先 `mailbox-send --list --json` 选可复用 peer（`registry.mjs#pickReusablePeer`），否则 `pi-peer-agent --source auto` 新建 | 复用 `id=taskboard:dispatch:<task>:<attempt>:<token8>`（`mailbox.mjs:184-194`）；新建靠 hub handoff dedupe | 无值守来源需 allow.json（`pump.mjs:37-47`）；每 cwd 排除集、quota、60s 冷却（`pump.mjs:26,125-145,508`） |
| pi-peer-agent 独立调用 | `pi-peer-agent` CLI/tool（`pi-peer-agent/src/spawn/orchestrate.mjs`） | 新建平级会话（或 `reuseLive` 投给同 cwd 活跃会话，`orchestrate.mjs:94-145`） | hub `POST /v1/handoff`；复用走 `mailbox-send` | reuse `peer-agent:reuse:<target>:<sha16>`（`state.mjs:182-190`） | `pi-source-gate`（无值守 source 才查）+ 入参/深度/同 cwd 上限/每小时配额（`policy.mjs:102-160`） |
| pi-auto 会话内唤醒 | `pi-auto/extensions/pi-auto.ts:75-86`；`pi-auto/README.md:3-7` | **只唤醒自己所在进程**（timer/bg/idle/handoff 提醒） | `pi.sendUserMessage`（经 `pi-session-inject`），不写信箱 | 进程内 waker / 等待件条目 | 不拉起会话；`auto_switch` 开关；handoff 提醒取决于 `pi-agent-handoff` capability |
| pi-auto-lease | `pi-auto-lease/src/lease.ts:1-20,66-130` | 不唤醒；只 `POST /v1/sessions/:id/lease` 延长 `lastActivity` | 10s 心跳，仅在 `PI_HUB=1`+URL+TOKEN 且 `hasWaiting()` 时 | 无（lease 只 touch） | 窄令牌允许 lease（`pi-hub-server/src/session-token.mjs:16-21`）；失败静默 |
| pi-auto-boot | `pi-auto-boot/README.md` | 不唤醒；会话已被 `PI_HUB_BOOT=1` 拉起后投一次 `.pi/boot/INBOX.md` | `rename` CAS 认领 + `injectUserMessage` | 状态根 `boot-consumed/**` 一次性认领 | 双闸：`PI_HUB_BOOT=1` + `session_start reason=startup`；24h 年龄闸 |
| pi-agent-handoff（TUI/hub） | `pi-agent-handoff/src/provider.ts:327-421`；`providers/hub.ts:128-175` | 新建替换/平级会话；TUI 走 `ctx.newSession`，rpc/hub 走 `POST /v1/handoff` | hub handoff 建新会话 + kickoff；`stopOld:true` 时停旧会话 | hub `(from, briefHash)` 10min；插件 15s debounce/同会话窗/一次性 | capability 必须是 hub（`GET /v1/handoff` 200）或 TUI；`closingGate` 可 block；429/5xx 退避≤3 次，拒收清 keepAlive（Q8） |
| hub `POST /v1/sessions/:id/prompt` | `server.mjs:3375-3415` → `requireLive:1112-1135` → `registry.open:266-300` | 在线（含 parked）、**离线可重建（会用同 id + sessionFile 重新 spawn，等于唤醒）**；attach 时转主人信箱（202） | 非 live 时 `registry.open` 起子进程，再 `command("prompt")` | 无内建 prompt 幂等键；`POST /v1/sessions` 新建有 `clientRequestId` 60s（`PROTOCOL.md:152`、`session-create-idem.mjs`） | 鉴权 device/primary；会话窄令牌也放行 `prompt`（`session-token.mjs:16-21`，仅限路由不校验目标 id 是否为自己）；`maxLive` 顶满可 429 `too_many_live`（`registry.mjs:278-283`） |
| hub `POST /v1/sessions {id}` 续会话 | `server.mjs:3078-3125` | 离线可重建（同 id + sessionFile spawn）；并清除 `inactive` 标记（`:3120`） | `registry.open({id,...,sessionFile})` | 带 id 的续会话不新建、无幂等键；新建走 `clientRequestId` 60s | device/primary（窄令牌**不放行**）；子会话只读 409 |
| hub `POST /v1/handoff` | `server.mjs:3132-3140`；`handoff.mjs:140-250` | **新建**随机 UUID 会话（不唤醒旧会话）；`stopOld:true` 另停旧会话 | 建会话 + 投 kickoff（同 prompt 路径） | `(from, sha256(brief))` 10min 内存表，重启失效 | 窄令牌放行（`session-token.mjs:16-21`）；`brief` 40 字~32KiB；`maxLive` 429 可重试 |
| taskboard boot / 外部启动器 | `pi-taskboard/src/boot.mjs:1-16`；`~/.config/pi-hub/boot-sessions.json` | 按 `boot-sessions.json` 计划**新建** boot 会话（`POST /v1/sessions` 带 `boot:true`） | 启动方拉起 + `PI_HUB_BOOT=1`；首轮由 `pi-auto-boot` 注入 | boot-state v2：`runs`/`days` 配额 + schedule 去重（`boot/config.mjs`） | allow 判定 + live/expired/quota/`too_many_live` 跳过；仅启动方 |

## 5. 关键机制证据

### 5.1 mailbox 默认与离线队列
- 目标不在线 ⇒ exit 3：「没有匹配的在线会话」（`bin/mailbox-send:746-755`）；身份选择器命中 0 也是 exit 3（`:708-722`），
  只有 `--queue-if-offline + --session-id` 在那条路上转成 `queued` 回执（`:712,752`）。
- `--queue-if-offline` 消息形状 `{text,from,ts,id,deliverAs?,toSessionId?,attachments?}`（`:622-640`），默认 `from` 为脚本名；
  读方 `session_start` 与每次 4s tick 先 `drainPendingForSession` 再 `drainInbox`（`pi-mailbox/index.ts:179-183,251-261`）。
- 读方消费时按 message `id` + 台账去重（`pending.ts:66-80`；`drain.ts:150-156`），`.dropped`/`.rejected`/`.wrong-recipient` 留证 7 天。

### 5.2 presence 名册
- 唯一写方 `pi-session-registry` writer 扩展；心跳 15s（`registry.mjs:24`），读方过期窗口 90s（`:27`），死 pid 5min 宽限 GC（`:30,432-448`）。
- `mailbox-send` 自己按 `--stale`（默认 90s）过滤名册并顺手删死条目（`bin/mailbox-send:358-397`）；`boot` 会话广播面默认跳过（`:482-487`）。
- hub 的判活不看 presence，而是读 `pi-auto-unattended/contract` v3（`autoStatus`）；两边是**两套独立真源**（在线名册 ↔ auto 状态文件）。

### 5.3 hub 的「唤醒」本质 = `registry.open` spawn
- `requireLive` 对写请求（prompt/steer/follow-up/command/…）先取 live；没有就 `resolveTarget` 找会话文件，再 `registry.open`（`server.mjs:1112-1135`）。
- `registry.open`：上限检查 + 腾位（`evictIdle(EVICT_IDLE_MS)`，默认 30s 空闲）→ 满则 429 `too_many_live`（`registry.mjs:266-290`；`config.mjs:47,53,56,61`）；
  按 owner 指针决定 spawn / attach（`registry.mjs:306-333`）；**不看 `sessions-inactive.json`，也不看 `handedOffTo`**。
- 判活/回收：`parked` 免回收，stale parked（timer/bg 5min）/ stale waiting（expectWake 30min）例外可回收（`registry.mjs:152-205`；`config.mjs:66,72`）。
- 显式停机/不活跃：`POST /v1/sessions/:id/inactive` 写持久标记并 stop（`PROTOCOL.md:153`）；`DELETE` 停会话；重启 resume 跳过 inactive（`admin.mjs#planResume`）。

### 5.4 attach：hub 写进 mailbox 的唯一现网路径
- 桌面进程持有 owner 指针时，hub 建 `AttachedSession`，prompt/steer/follow-up 转成 `sendMailboxMessage` 投主人 pid 信箱（`attached-session.mjs:90,554-608`）。
- `sendMailboxMessage` 委托 `pi-mailbox/contract.writeMessage`（`session-owner.mjs:31,399-420`）——说明 hub 已经在用 mailbox 投递，但前提是**主人进程活着**；
  owner 指针死 ⇒ 退回 spawn（`registry.mjs:306-333` 注释「判不出一律 spawn」）。

### 5.5 无值守来源白名单与配额
- `pi-source-gate`：`UNATTENDED_SOURCES=["mailbox","auto","handoff"]`（`index.mjs:24`）；`sourceAllowed` 对无值守来源要求 `explicitAllow===true`
  或 `allow.json` 的 `defaultEnabled`/workspace 开启（`:92-96`）。`tool`/`cli` 默认放行。
- `pi-peer-agent` 判定链：入参闸 → 来源闸 → 复用闸 → 配额闸（同 cwd 活 peer 数、每小时 spawn 数）（`policy.mjs:102-160`）；默认阈值全 0=不限（`env.mjs:12-24`）。
- `pi-taskboard` pump：只派 `todo` 且依赖满足的任务；复用前 `listMailboxPeers`（在线名册）；失败三分支回滚；60s 冷却；每拍先重试 outbox（`pump.mjs:341,386-476,508`）。

### 5.6 既有跨仓裁定（本轮不能推翻，只能在其上加边界）
- `pi-hub/.pi/plans/plugin-state-sync-r2/DECISIONS.md` Q3：「短窗口免回收 + 持久可唤醒…唤醒方 = taskboard pump 重试 + mailbox 离线队列 session_start drain（**必要时 hub prompt 打开同 sessionId**）；幂等键 = message id」。
- 同文件 Q2：仅 `relation=handoff` 写 `handedOffTo` 并强制 inactive（「不得显示待唤醒」）。
- `pi-hub/.pi/plans/hub-auto-liveness-r1/NEGOTIATION.md`：parked 免回收、keepAlive 永久豁免、stale parked 例外。

## 6. 现状缺口与矛盾（决定能力边界的关键）

| # | 缺口/矛盾 | 证据 | 后果 |
|---|---|---|---|
| G1 | 离线队列与「拉起同 sessionId」之间**没有自动连接**；`--queue-if-offline` 只落盘 | `bin/mailbox-send:618-646`；`pi-mailbox/index.ts:179-183`；`pending.ts:40-93` | 会话被 reap/stop 后，通知在 `pending/` 躺到 7 天 GC；除非人/别的系统用 hub 打开同一会话。Q3 说的「必要时 hub prompt 打开同 sessionId」目前**没有调用方** |
| G2 | `--queue-if-offline` 按 `sessionId` 分箱，`/new`/fork/新建 handoff 换 id ⇒ 旧 pending 永不被消费 | `pending.ts:46-50`；`handoff.mjs:207-211` 新 UUID | 唤醒新建会话 ≠ 唤醒旧会话；pending 孤儿 |
| G3 | hub `requireLive`/`registry.open` 不检查 `inactive` 与 `handedOffTo` | `server.mjs:1112-1135`；`registry.mjs:266-333`；`session-state.mjs:105-110` | 一次 prompt（含窄令牌调用方）就能把已 handoff 旧会话或用户明确标 inactive 的会话重新拉起来，与 Q2/`inactive` 语义冲突 |
| G4 | 会话窄令牌放行 `POST /v1/sessions/:id/prompt` 且**不校验目标 id == 令牌归属会话** | `session-token.mjs:16-21`；`server.mjs:3375-3415` | 任意会话内插件可 prompt 任意 `:id` 唤醒别的会话（同一 token 面） |
| G5 | `mailbox-send --spawn-if-missing --spawn-allow` 绕过 `allow.json` | `bin/mailbox-send:583-586`；`pi-source-gate/index.mjs:94` | 显式脚本可无视工作区白名单建新会话（需能跑该 CLI 的同 uid 进程） |
| G6 | 配额默认全 0（不限） | `env.mjs:12-24`；`pump.mjs:125-145` | 通知/重试若接上唤醒，没有天然预算闸；hub `PI_HUB_MAX_LIVE=5` 是本机额外配置（`hub.env`） |
| G7 | `notify_outbox` 30min 内最多约 9 次重试，每次都调 `mailbox-send` | `notify.mjs:7-9,135-220` | 若 mailbox 后续接唤醒，重试会放大成重复唤醒（需 wake 幂等/冷却） |
| G8 | 「在线名册」与「hub 判活」两套真源；boot 会话广播默认跳过 | 见 §5.2、`bin/mailbox-send:482-487` | mailbox 自己无法区分「离线可重建」与「已结束/已 handoff」；边界只能由 hub 状态或持久元数据裁决 |

## 7. 现网样本与审计锚点清单

- hub 现网 `liveSessions=5` 且 `PI_HUB_MAX_LIVE=5`、`parkedLive=0`、`autoStatus=ok`（§3）——说明 429/槽位压力在本机是真实约束，不是理论。
- `handoffs.json` 已有 `relation:"handoff"` 边（§3 样本），`sessions-inactive.json` 已有大量 inactive 标记——G3 是现网可达风险。
- 代码锚点（复算用）：
  - `pi-mailbox/bin/mailbox-send:328,316-329,482-487,578-616,618-646,697-705,724-755`
  - `pi-mailbox/index.ts:96,179-183,212-261`；`pi-mailbox/src/delivery/pending.ts:40-141`；`src/delivery/drain.ts:50-99,150-156`
  - `pi-session-registry/src/registry.mjs:24-30,319,432-448`；`pi-session-registry/extensions/pi-session-registry.ts`
  - `pi-taskboard/src/pump.mjs:26,341,386-476,508`；`src/core/notify.mjs:7-9,37,67-220`；`src/mailbox.mjs:128-153,184-194`
  - `pi-peer-agent/src/policy.mjs:102-160`；`src/spawn/orchestrate.mjs:59-170`；`src/state.mjs:182-190,204-220`；`src/env.mjs:12-24`
  - `pi-source-gate/index.mjs:24,61-96`
  - `pi-auto-lease/src/lease.ts:1-20,66-130`；`pi-auto-core/contract.mjs:27,172,264`；`pi-auto/extensions/pi-auto.ts:75-86`
  - `pi-agent-handoff/src/provider.ts:327-421`；`src/providers/hub.ts:128-175`；`src/handoff-api.ts:79-181`
  - `pi-hub-server/src/server.mjs:1077-1135,3078-3125,3132-3140,3375-3415,2461-2470`
  - `pi-hub-server/src/registry.mjs:152-205,266-333`；`src/handoff.mjs:19,140-250`；`src/attached-session.mjs:90,554-608`
  - `pi-hub-server/src/session-state.mjs:40-125`；`src/auto-status.mjs:117-129,188-236`；`src/config.mjs:47,53,56,66,72`
  - `pi-hub-server/src/session-token.mjs:16-21`；`src/session-owner.mjs:31,399-420`
  - `pi-hub-server/docs/PROTOCOL.md:152-153,162,172`；`pi-hub/.pi/plans/plugin-state-sync-r2/DECISIONS.md` Q2/Q3/Q6/Q8；`pi-hub/.pi/plans/hub-auto-liveness-r1/NEGOTIATION.md`
  - `~/pi-plugins/docs/contract-mailbox.md:228-232,357-380`；`docs/ownership.md`（mailbox 根写方登记）
