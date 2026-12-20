# hub 侧唤醒/保活缺口审计（wake-mechanism-r1 lane B，只读）

> 范围：只读核对 `/home/xuqianhui/pi-hub/pi-hub-server`（本地工作区，含未提交 keepalive-impl-r1 h1..h5 改动）与**当前运行态**（systemd 全局安装的 `pi-hub-server 0.69.0`，PID 1260074，端口 6768）。本轮未改任何产品代码/配置/状态，未调用任何写端点；只做 GET 读、`systemctl is-active/cat`、`journalctl`、`sqlite3 -readonly` 与 `sha256sum`。
> 上游口径：`/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/DECISIONS-R2.md`（Q3/Q10）、本仓 `.pi/plans/keepalive-align-r2/{PLAN.md,LANE-p4.md}`。
> 口径约定：`file:line` 若未特别标注指**本地工作区** `~/pi-hub/pi-hub-server/...`；标注 `[installed]` 指 `/home/xuqianhui/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/pi-hub-server/...`（运行态真源）。

## 0. 一句话结论

**「hub 侧保活/唤醒未接线」= 3 层叠加**：
1. **架构层（设计如此，非 bug）**：hub 只在 live 行经 `pi-auto-unattended/contract#describeSession`（要求 `pid>0`）读 waiting；**不存在**读 `waiting/by-session`、读 `mailbox/pending`、或「reap 后自动 resume」的代码；唯一会 resume 的是 **plugin 侧 pump（Q3 设计给 plugin）**。
2. **运行态层（当前真机未生效）**：live hub 跑的是**全局安装的 0.69.0 旧代码**（不含本地未提交 h1..h5：D1 stale 优先级、H1 waiting deadline 剔除、Q10 观测字段、Q8 handoff 拆键、pi-mailbox pin 0.14.0）；plugin 侧全局安装的 `pi-taskboard 0.4.0` **不含 P-4 `wake-offline.mjs`**，`pi-auto-core` 0.2.0/嵌套 0.3.0 **不含 by-session 等待箱**，systemd `taskboard-pump.service` **未设 `PI_TASKBOARD_WAKE_OFFLINE=1`**。⇒ 当前「离线有 pending → 自动唤醒」整条链**在真机上一环都没通**（events 里 `pump.wake%` 计数 0；`waiting/by-session/` 目录不存在；`mailbox/pending` 为空）。
3. **语义/边界层**：resume 有 3 个对唤醒方不友好的既有语义（未知 id 会**新建**、成功会**清 inactive 标记**、429 错误体**不带** `retryAfterMs`）且 hub **不硬拒** `inactive:true` / `handedOffTo` 非空目标——这些必须由唤醒方预检兜底（P-4 已实现），若要让 hub 兜底需新开裁定（见 `HUB-WAKE-AGREEMENT.md` 待拍 Q1/Q2/Q3）。

---

## 1. resume 端点语义（`POST /v1/sessions`，Q3 已核 + 本次复核）

本地：`src/server.mjs:3140-3188`（`POST /v1/sessions` 路由从 `:3141` 起）；`[installed]`：`src/server.mjs:3080-3125`（DECISIONS-R2 Q3 引用的即旧行号）。

| 项 | 事实 | 锚点 |
|---|---|---|
| 请求形状 | `{cwd, id?, name?, model?, boot?, clientRequestId?}`；`cwd` 必须给且存在（`path.resolve` 后 `fs.existsSync`），否则 `400 cwd_missing` | `src/server.mjs:3142-3145` |
| resume 识别 | `body.id` 非空字符串 = `resumeId` | `src/server.mjs:3146` |
| 子会话硬拒 | 带 `id` 先 `assertWritableSession(resumeId)`：`childSessions.has(id)` ⇒ `409 read_only_session`（不 spawn/不 attach/不落盘） | `src/server.mjs:919-922,3148` |
| 目标索引 | `findSession(resumeId)`，查不到再 `findSessionFileById(resumeId)`（0 消息桌面会话兜底）；`entry.cwd` 存在时优先用 `entry.cwd`（`:3164`） | `src/server.mjs:3149-3154,3161-3168` |
| **未知 id 会新建** | 两者都查不到 ⇒ `entry=null`，`id = resumeId ?? randomUUID()` ⇒ 用该 id + body `cwd` 新建会话（无 `sessionFile`），**不回 404** | `src/server.mjs:3149-3160` |
| boot 语义 | 只有 `body.boot === true` 才 spawn 时透传 `PI_HUB_BOOT=1`（`pi-session.mjs:143`）；只认布尔真；不落文件/不进 admin 恢复/不进 snapshot；attach 时回显 `false` | `src/server.mjs:3158,3161-3168`；`src/pi-session.mjs:120,143` |
| 权限 | `POST /v1/sessions` **不在**会话窄令牌白名单（仅 `GET|POST /v1/handoff` 与 `POST /v1/sessions/:id/{prompt,abort,lease}`）⇒ 带 `PI_HUB_TOKEN`（scope=session）调它 `403 session_token_forbidden`；必须用主令牌/设备令牌/web cookie+csrf | `src/session-token.mjs:13-18,55-58`；`src/server.mjs:2610-2612` |
| 幂等（进程内） | `registry.open` 先 `this.get(id)`，同 id 已 live 直接返回既有实例（不二次 spawn） | `src/registry.mjs:266-268` |
| 幂等（`clientRequestId`） | 仅「不带 `body.id` 的新建」走 60s 短窗口去重；**带 `id`（resume）不走**，直接 `createOnce()` 回 `201 {session, boot}` | `src/server.mjs:3179-3184` |
| 响应 | `201 {session: snapshot, boot: boolean}`（echo 是否真 boot；attach ⇒ `boot:false`） | `src/server.mjs:3169-3177,3182-3183` |
| **清 inactive 副作用** | `if (resumeId) writeSessionInactive(resumeId, false)` ⇒ resume 会**清掉**用户/系统标的会话不活跃标记；hub 不拒绝 `inactive:true` 目标 | `src/server.mjs:3175-3176` |
| **不拒 handedOffTo** | resume 路径没有 `handedOffTo` 检查；hub 只在展示/判活层把 handedOff 旧会话强制 inactive | `src/server.mjs:2019-2030`（`sessionStateOfLive`） |
| 429 | `maxLive` 满且 `evictIdle` 腾不出位 ⇒ `429 too_many_live`（错误消息带 evictable/idle/parked 计数） | `src/registry.mjs:269-283` |
| 错误体 | 统一 `{error:{message,code}}`（可选 `hint`/`data`）；**`retryable`/`retryAfterMs` 只在 `POST /v1/handoff` 注入**，其它端点（含 `POST /v1/sessions` 的 429/409）**不带** | `src/server.mjs:3992-4004`；`src/handoff.mjs:28-36` |
| 跨进程锁边界 | `requireLive`（写路径）会等 `ownerLockHeld` 最多约 2s 再回 `409 session_locked`；**resume 走 `registry.open`，不等 owner 锁**；`#create` 可能走 attach（他进程 owner 活着）或 spawn（抢锁由 pi 子进程内插件完成） | `src/server.mjs:1111-1164`；`src/registry.mjs:299-330` |
| 限流 | 端点自身无每会话冷却/配额；只有全局 `maxLive`（运行态 `liveLimit {value:30, source:"settings"}`，settings.json `maxLive:30` 覆盖 hub.env `PI_HUB_MAX_LIVE=5`） | `src/registry.mjs:269-283`；`GET /v1/health` 读数 |

## 2. `GET /v1/sessions` 列表 / 单条 / 血缘 / 子会话 / inactive

| 项 | 事实 | 锚点 |
|---|---|---|
| 合并列表 | `GET /v1/sessions?limit=&before=&hide_empty=&q=&cwd=`；`limit` 默认 200、上限 **1000**（`MAX_SESSIONS_LIMIT`，`Math.min(limit,1000)`）；全量扫描后切片，`total/truncated` 全局口径 | `src/server.mjs:396,1005-1010,2953-2985` |
| `?live=1` | 只回 registry 快照（live 行），不走磁盘合并；含 `parked/liveness/inactive`，本地 h4 增 `waiting/expectWakeCount` | `src/server.mjs:2942-2950` |
| live 行 vs 磁盘行 | 只有 **live 行**带 `pid`、`parked`、`liveness`、`waiting`、`expectWakeCount`（后者本地 h4，运行态无）；磁盘行只有 `id/name/preview/cwd/model/updatedAt/createdAt/live:false/status:null/inactive/lineage/...` | `src/server.mjs:1030-1065` |
| 行观测 helper | `waitingInfoOf` 用 `rowAutoDetail`→`activeExpectWakeOf(detail, now, waitingGraceMs)`，返回 `{waiting:boolean, expectWakeCount:number}`，**不输出** `ref`/`deadline` | `src/server.mjs:972-990` |
| 单条 `GET /v1/sessions/:id` | 子会话（`childSessions` 进程内索引命中、且不在 registry/索引）⇒ `200 {session:null, index:{id,...}, live:false, readOnly:true, ...lineage}`；细分见注 | `src/server.mjs:3211-3221` |
| 单条未知 id | `resolveTarget` 查 registry/`findSession`/`findSessionFileById` 都无 ⇒ `404 unknown_session`（**不会**新建） | `src/server.mjs:1111-1124,3222-3230` |
| 子会话识别边界 | `childSessions` 是**进程内 Map**，只由 `GET /v1/subagents?...&agents=1` 解析时登记（`src/server.mjs:907-917`）；没登记过的子会话 `assertWritableSession` 看不到；列表不列子会话，单条 `readOnly:true` 是唯一显式信号 | `src/server.mjs:907-922,3213-3221` |
| 血缘 | 平铺 `parentId`/`handedOffTo` 与嵌套 `lineage`（`sessionLineage`）；`handedOffTo` 只由 `relation=handoff` 写（`spawn/relay/fork` 不写）；`handoff.mjs` 的 `stopOld` 成功后旧会话被 `stop("stopped")` 移出 live | `src/server.mjs:901-905,1050-1052`；`src/handoff.mjs:103-120,245-256` |
| inactive | `sessions-inactive.json` 持久标记（缺省空表、坏件降级）；行字段 `inactive:boolean`（普通行与 live 行都有）；`POST /v1/sessions/:id/inactive` 写标记并停 live（`404 session_not_found` 未知）；`resume` 与 `DELETE ?delete=1` 会清标记；`admin.planResume` 跳过 inactive | `src/session-inactive.mjs:1-40,80-130`；`src/server.mjs:3700-3726`；`src/admin.mjs:492-540` |

## 3. reaper / lease / waiting 同源 helper

- **唯一判据**：`src/auto-status.mjs:217-258` `parkedStateOf(detail, now, {parkedGraceMs, waitingGraceMs, offIdleMs})`，优先级：`available=false` fail-open → `keepAlive=true` 永久豁免 → 未来 timer/bg（且确有等待件/条目）豁免 → 有效 waiting 豁免 → stale waiting/stale parked（`parked=false, exempt=false, thresholdOverride=0`）→ pendingWork 豁免 → 显式 off（`thresholdOverride=offIdleMs`）。
- waiting 过期 helper：`activeExpectWakeOf`（`auto-status.mjs:172-190`：`deadline` 未到有效；`deadline=null` 用 `since + WAITING_GRACE_MS(30min)`）；`isStaleWaiting`（`:194-199`）；`wakeTimesOf` 用 `baseNextWakeAt` 剔除 `expectWake[].deadline`（`:272-289`，H1）；`isStaleParked`（`:298-300`）。
- Registry 接线：`#sessionParked`（`src/registry.mjs:158-178`）与 `#effectiveThresholdMs`（`:190-200`）都调 `parkedStateOf`；`#expired`/`evictIdle`/`reap` 同一 `#isEvictableIdle` 口径（`:120-135,207-234,346-361`）；`reapStaleActive` 只清生成中超时（`:370-389`）。
- Server 展示同源：`rowParked`（`server.mjs:2010-2011`）、`rowWaiting`（`:2013-2014`）、`sessionStateOfLive`（`:2019-2045`）；`scanLiveness` 每 2s 对账并广播 `session_live`（`:2157-2185`）；`session_live` 帧（`:2109-2133`）；`/v1/health.waitingLive`、`liveByLiveness` 键不变（`:2755-2790`）；`/v1/admin/status.liveSessions` 增 `waiting/expectWakeCount`（`:2683-2694`）。
- reaper 周期：`setInterval` 默认 60s 调 `registry.reap(idleMs)` + `registry.reapStaleActive({staleActiveMs})`（`server.mjs:2370-2378`）；`IDLE_MS=10min`（health `idleMs:600000`）。reap 只 `session.stop("idle")` 并删 live 表项；广播 `session_live{live:false, reason:"reap"}`（`registry.mjs:70-73,85-113`）；**不写盘、不通知 plugin、不发 mailbox、不拉起**。
- lease：`POST /v1/sessions/:id/lease` 只 `session.touch()` 续 `lastActivity`，**绝不 spawn**；非 live 回 `200 {ok:true,live:false,status:null}`（`server.mjs:3727-3733`；`PROTOCOL.md:175,341`）。窄令牌可调（`session-token.mjs:16`）。hub 的 lease 与插件侧 waiting/outbox deadline 无代码耦合——只是「活会话别被 idle 回收」。
- hub 向 live 会话投信箱：`sendMailboxMessage` 写 `inbox/<pid>/...`，固定 10min `expiresAt`（`session-owner.mjs:396-425`）；**只面向在线 pid**，不是离线队列/pending。
- **hub 读 waiting 的唯一口径**：`auto-status.mjs:373-386`（`describeSession(input)`）+ `434-442`（`rowAutoDetail`）+ `autoInputFromRow`（要求 `pid>0 && sessionId`）；`rowAutoDetail` 对 `live:false` 直接返回 `null`（`:435`）。`PLUGIN-BRIDGE.md:59` 明记「hub **不**直接解析 waiting 落盘文件，只经 contract 读」。`pi-auto-core/contract.mjs:185` `describeSession` 无 `pid` 直接 `problem:"no-pid"`。⇒ **hub 无法观测离线/by-session waiting**（by-session 只供插件侧读，`pi-auto-core/src/waiting.mjs:190-208` 本地 0.4.0）。
- **谁触发 resume（hub 侧）**：只有两处会调 `registry.open` 建/续会话——路由 `POST /v1/sessions`（client/boot/plugin 触发）与 `POST /v1/handoff` 新建（`server.mjs:2516-2518`）；**没有**任何定时器/后台循环对离线会话调 resume。hub 重启恢复 `admin.planResume` 只基于 `interrupted.json` 里「重启瞬间仍 live」的会话，跳过 `inactive`、要求 `sessionFile/cwd/非空`（`admin.mjs:492-540`；运行态 `interrupted.json` 记录 1 条 `resumed:true`）。`taskboard boot`（systemd `taskboard-boot-schedule.timer` 每 5min / `boot-list.txt` 每日名单）按 cwd **新建**会话并带 `boot:true`（`pi-taskboard/src/boot/run.mjs:386-401`），不是 resume-by-id，也不看 mailbox pending。

## 4. 运行态读数（只读命令，2026-12-20 约 07:2x UTC）

> **时间敏感读数说明**：本节所有会话数/份额类数字都是采样时刻（2026-12-20 约 07:2x UTC）的快照，随 daemon 活跃会话变动会漂移（reviewer 复测时 `liveSessions` 已为 6、presence 为 12），**不得当绝对结论**；与结论相关的静态事实（installed 0.69.0 vs 本地工作区哈希不同、旧包缺 `waitingLive`/`waiting`/`expectWakeCount`、插件侧 opt-in 未开、`waiting/by-session`/`pending` 空）均与采样时刻无关。

1. **服务**：`systemctl --user is-active pi-hub` ⇒ `active`；`Main PID: 1260074`；`Active since 2026-12-20 11:59:12 CST`（早于本地 h1..h5 落盘时间 13:39–14:38）。进程命令行跑 `.../lib/node_modules/pi-hub-server/bin/pi-hub.mjs serve`（**全局安装**，不是 `~/pi-hub` 工作区）。
2. **代码版本错位**（决定性）：
   - 全局包 `version 0.69.0`，依赖 `pi-mailbox: 0.12.3`（H-2 未部署）、`pi-auto-unattended: 7.4.0`。
   - `sha256sum`：`installed/src/server.mjs = ccc0df00…` vs 本地 `src/server.mjs = 09e1f4bb…`。
   - 全局 `server.mjs` 中 `expectWakeCount|waitingGraceMs|rowWaiting|waitingLive` 命中 **0**；全局 `auto-status.mjs` 无 `parkedStateOf`、`baseNextWakeAt` 直接取 `nextWakeAt`（`:121`，H1 未修）、`normalizeAutoDetail` 仍 `waiting = res.waiting===true || expectWake.length>0`（H3 未修）；全局 `registry.mjs:158-166` 先判 `isStaleParked`/`isStaleWaiting` 再判 `parkedExemptOf`（**D1「keepAlive 永久豁免」未部署**，stale waiting/parked 可压过 keepAlive）；全局 `handoff.mjs:176` 幂等键仍 `` `${fromId??"unattached"}:${briefHash(brief)}` ``（Q8a 拆键未部署）。
3. **live API 读数**（`GET /v1/health` + `GET /v1/sessions?live=1`，主令牌只读）：
   - health：`version:"0.69.0"`, `versionSkew:false`, `liveSessions:8`→随后 7（活会话变化；采样快照，reviewer 复测为 6）, `parkedLive:1`, `liveByLiveness` 某拍 `{active:4,parked:1,inactive:2}`（采样快照；reviewer 复测 `{active:5,parked:1,inactive:0}`），`autoStatus:"ok"`，`idleMs:600000`，`liveLimit:{value:30,source:"settings"}`，`waitingLive` **ABSENT**（Q10/H4 未部署）。
   - `?live=1` 每行均 **无** `waiting`/`expectWakeCount` 键（输出 `waiting=ABSENT expectWakeCount=ABSENT`）。
   - 当前 1 个 `parked` 会话为 `c4eb3c9c-…`（cwd `/home/xuqianhui/pi-hub`，`session-2705542.json` `keepAlive:true`, `idleDueAt:null`）——靠旧口径的 `keepAlive` 豁免显示 parked，恰好说明 D1 未修时的风险点。
4. **插件侧运行态**（同样未接线）：
   - 全局安装 `pi-taskboard 0.4.0`（`~/.pi/agent/npm/node_modules/pi-taskboard`）：`src/` 无 `wake-offline.mjs`；`grep WAKE_OFFLINE|wakeOffline|queue-if-offline|notify.deferred` 命中 **0**（P-2/P-3/P-4 均未发布/安装）。本地仓 `pi-taskboard/src/wake-offline.mjs` 存在（P-4 已提交 `7cee10e`），但版本仍 `0.4.0` 未发版。
   - 全局 `pi-auto-core` 0.2.0；`pi-auto-unattended/node_modules/pi-auto-core` 0.3.0（`waiting.mjs:95-120` 只读 `waiting/<pid>.json`，无 by-session）；`pi-taskboard/node_modules/pi-auto-core` 0.3.0。本地 `pi-auto-core 0.4.0`（有 by-session + null-deadline 30min）未安装。
   - `taskboard-pump.timer` 每 15s 跑 `~/.pi/agent/bin/taskboard pump --once`（journal 显示 `(nothing to dispatch)`）；service 只设 `PATH`、`PI_SPAWN_MAX_PER_HOUR=20`，**未设 `PI_TASKBOARD_WAKE_OFFLINE=1`** ⇒ 即使代码装上也是 opt-in 关（0 网络调用）。
   - 状态盘：`~/.pi/agent/state/auto/waiting/` 仅 `1272361.json`（`entries:[]`，pid 已不存在）；**`waiting/by-session/` 不存在**；`~/.pi/agent/mailbox/pending/` 不存在（`mailbox/` 下只有 inbox/presence/state/logs）；taskboard `board.db`：`notify_outbox` 0 行，`events` 中 `event like 'pump.wake%'` 0 行，`task_notify` 有 123 个 session 目标、`leases` 1 行、`reservations` 0 行。
   - 运行 hub 加载的 contract = `pi-auto-unattended`（全局 7.4.0）→ 嵌套 core 0.3.0，`describeSession` 无 by-session、null-deadline 不剪；`health autoStatus:"ok"` 只代表 contract 可解析，不代表等待箱可跨离线读。
5. **hub repo 工作区状态**：`pi-hub-server` 未提交改动含 `src/{auto-status,registry,server,handoff}.mjs`、`docs/PROTOCOL.md` 未改（h6 待做）、`pi-hub-protocol/endpoints.json` 已含 `waiting/expectWakeCount/waitingLive` 声明（h4 已落本地）；`pi-hub` 仓顶层 `.pi/plans/keepalive-impl-r1/` 等未跟踪。**本地测试**（`test/observability-waiting.mjs`、`test/keepalive-crossrepo-fixtures.mjs`、`test/waiting-grace-param.mjs` 等）只在本地工作区，不影响 live 进程。

## 5. 与 DECISIONS-R2 Q3 / Q10 对齐与差异

| DECISIONS-R2 | 本地代码（工作区） | 运行态（live 0.69.0） | 差异/备注 |
|---|---|---|---|
| Q3 入口 = `POST /v1/sessions {id,cwd}` resume，不注 prompt、不传 boot | ✅ 语义一致：`server.mjs:3141-3184`（行号较 Q3 引用 +63）；不碰 prompt | ✅ 旧行号 3080-3125 即 Q3 引用位置，语义同 | Q3 的 file:line 是旧版；语义未变 |
| Q3 权限：主/设备令牌；session 窄令牌 403 `session_token_forbidden` | ✅ `session-token.mjs:13-18,55-58`；`server.mjs:2610-2612` | ✅ 同（旧码同逻辑） | 一致 |
| Q3 子会话 409 `read_only_session` | ✅ `server.mjs:919-922,3148` | ✅ 同 | 但仅对已登记进 `childSessions` 的 id 生效；列表不列子会话 |
| Q3 未知 id 会新建 ⇒ 唤醒方先 GET 预检 | ✅ `server.mjs:3149-3160`；P-4 已实现列表+单条预检 | ✅ 同 | 一致；P-4 实现未安装到运行态 |
| Q3 幂等：同 id live 复用；resume 不走 `clientRequestId` | ✅ `registry.mjs:266-268`；`server.mjs:3179-3184` | ✅ 同 | 一致 |
| Q3 副作用：resume `writeSessionInactive(false)`，不拒 inactive/handedOffTo | ✅ `server.mjs:3175-3176`、无 handedOffTo 检查 | ✅ 同 | 一致（P-4 依赖预检硬拒） |
| Q3 限流：`maxLive` 429 `too_many_live`；错误体无 `retryable/retryAfterMs` | ✅ `registry.mjs:269-283`；仅 handoff 注入 `handoff.mjs:31-36`,`server.mjs:3999-4003` | ✅ 同（但 liveLimit=30 来自 settings，非 hub.env 5） | 一致；P-4 已按 429/409 自退避 |
| Q3 不新增 hub lifecycle 端点 | ✅ 未新增 | ✅ 未新增 | 冻结口径成立 |
| Q10 观测字段 `waiting:boolean` + `expectWakeCount:number`（行/`session_live`/admin；health 可选 `waitingLive`；不暴露 ref/deadline） | ✅ 本地已落：`server.mjs:972-990,2089-2094,2127-2128,2686-2693,2755-2779`；`pi-hub-protocol/endpoints.json` 已声明；`test/observability-waiting.mjs` 含阴控 | ❌ **未部署**：health 无 `waitingLive`，`?live=1` 行无 `waiting`/`expectWakeCount` | **最大差异**：本地 h4 有、live 旧包无；`docs/PROTOCOL.md` 尚未补字段说明（h6 待做，`PROTOCOL.md:516` 仅旧 waiting 语义） |
| Q10「hub 只读观测 additive、不改 protocolVersion」 | ✅ 本地 endpoints.json additive；protocolVersion 未升 | n/a | 一致 |
| Q5/D1（虽非 Q3/Q10，但直接关系「失活」）keepAlive 永久豁免 + H1 + H3 | ✅ 本地 `auto-status.mjs:217-258,272-300`；`registry.mjs:158-200` | ❌ 全局包仍旧序（`[installed] registry.mjs:158-166`：stale 先于 keepAlive）、无 H1/H3 | live 下 `keepAlive=true` 且 timer/bg 全逾期超 5min 的会话仍可能被 stale 回收；`waiting` deadline 也会被混入 timer/bg 5min 档 |
| Q8a handoff 拆键 + `briefHash` 原文 | ✅ `handoff.mjs:178,193,245` | ❌ 全局包 `handoff.mjs:176` 旧键 | 与唤醒无直接耦合，但说明运行态整体滞后于 h1..h5 |
| Q7 pin `pi-mailbox 0.14.0` | ✅ 本地 `package.json` 0.14.0 | ❌ 全局包依赖 0.12.3 | 同上 |

## 6. 缺口清单（按「谁没接线」归类）

**hub 侧缺口**
1. **未部署/未提交**：h1..h5 只在本地工作区未提交；live 全局包是旧 0.69.0；用户此前「hub 暂不重启」授权不覆盖新部署，需要用户重新裁定（`HUB-WAKE-AGREEMENT.md` 待拍 Q0/§4）。
2. **D1/H1 未生效导致「失活」风险**：live 下 stale waiting/timer 可覆盖 keepAlive；`waiting.deadline` 会污染 timer/bg 5min stale 档（见上表）。
3. **离线等待箱对 hub 不可见（架构）**：hub `describeSession` 要求 `pid>0` + `live:true`（`auto-status.mjs:435, autoInputFromRow`），`by-session` 不进 hub；因此 hub 无法在 health/admin/计划恢复里看到「已 reap 但有 pending 的会话」，也无法据此自动恢复。
4. **reap 后无拉起者**：`registry.reap` 只 stop + 广播 `session_live`（`reason:"reap"`）；`admin.planResume` 只处理重启打断的 live 会话；无 reaper→pending→resume 链路。按 DECISIONS Q3 这属 **plugin 职责**（pump 唤醒），hub 侧不需要（也不应）自动拉起——但需在协定中写死边界。
5. **观测字段/文档未上线**：Q10 字段（本地 h4）未部署；`docs/PROTOCOL.md` 未补 `waiting/expectWakeCount/waitingLive` 与「推荐唤醒入口」说明（h6 未做；`gate.sh` 旧 contract-check 路径同归 h6）。
6. **resume 语义对唤醒不设防**：未知 id 新建、resume 清 inactive、错误体无 `retryAfterMs`、子会话识别仅进程内——目前全靠 plugin 预检；若要 hub 兜底需新开端点/裁定。

**plugin 侧缺口（与 hub 侧共同构成「保活未接线」）**
1. P-1..P-4 未发版/未安装：全局 `pi-taskboard 0.4.0` 没有 `wake-offline.mjs`/queue-if-offline/deferred；全局 `pi-auto-core 0.2.0`/嵌套 0.3.0 没有 by-session；`pi-mailbox` 0.14.0 有 `--queue-if-offline` 但无 by-session 写 waiting 逻辑。
2. `taskboard-pump.service` 未设 `PI_TASKBOARD_WAKE_OFFLINE=1`（默认关）。
3. 常驻 waker 范围：现有 P-4 只覆盖 taskboard 受管 session 目标且有 mailbox waiting；普通 mailbox / peer-agent 会话目标未覆盖（Q3 冻结如此，用户需求若涉及 peer/mailbox 失联需新裁定）。
4. 端到端无人验证过 reap→pending→resume→session_start drain（D-1 演练未授权，无证据）。

## 7. 可复算命令（只读）

```bash
# 运行态版本/错位
node -e "console.log(require('/home/xuqianhui/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/pi-hub-server/package.json'))" | head -40
sha256sum /home/xuqianhui/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/pi-hub-server/src/server.mjs \
          /home/xuqianhui/pi-hub/pi-hub-server/src/server.mjs
grep -c "expectWakeCount\|waitingGraceMs" <installed>/src/server.mjs   # 0
grep -n "isStaleParked\|isStaleWaiting\|parkedExemptOf" <installed>/src/registry.mjs | sed -n '1,8p'
grep -n "const key =" <installed>/src/handoff.mjs                      # 176 旧键

# live API（只读 GET）
TOKEN=$(cat ~/.config/pi-hub/token)
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:6768/v1/health
curl -sS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:6768/v1/sessions?live=1"

# 插件侧运行态
ls /home/xuqianhui/.pi/agent/npm/node_modules/pi-taskboard/src/ | grep wake          # 无输出
node -e "console.log(require('/home/xuqianhui/.pi/agent/npm/node_modules/pi-auto-core/package.json').version)"     # 0.2.0
systemctl --user cat taskboard-pump.service taskboard-pump.timer --no-pager          # 无 PI_TASKBOARD_WAKE_OFFLINE
ls ~/.pi/agent/state/auto/waiting/ ~/.pi/agent/state/auto/waiting/by-session/ 2>&1
find ~/.pi/agent/mailbox/pending -maxdepth 2 -type f 2>/dev/null                      # 空
/home/xuqianhui/.local/opt/platform-tools/sqlite3 -readonly ~/.pi/agent/state/taskboard/board.db \
  "select count(*) from notify_outbox; select count(*) from events where event like 'pump.wake%';"
```

## 8. 未决/未能核实的点

- 未运行 `pi-hub-server` 的测试套件（避免在共享环境产生临时目录/副作用）；本地测试是否全绿以 `keepalive-impl-r1/evidence/*` 记录为准，本次只抽查测试文件存在与断言内容。
- 全局包与本地 `pi-hub-protocol` 的协议声明是否一致：运行态 `GET /v1/health` 未暴露 waiting 字段，无法从外部验证装上的 protocol 版本；仅确认全局包 `package.json` 依赖 `^1.12.1`、本地 `endpoints.json` 已含新字段。
- 「当前 live 的 8 个会话里是否有真实被 reap 后仍有 mailbox pending 的案例」：盘上 `mailbox/pending` 为空、`waiting/by-session` 不存在，暂无实例可举证；用户描述的失联更可能来自 ①未部署旧代码的 D1/stale 误回收 ②普通 mailbox/peer 目标不在 P-4 唤醒范围 ③opt-in 未开 + P-4 未安装，三者叠加。
