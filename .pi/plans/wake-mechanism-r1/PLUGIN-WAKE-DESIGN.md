# PLUGIN-WAKE-DESIGN —— plugin 侧「会话唤醒」机制设计草案（wake-mechanism-r1 lane A）

**状态**：设计草案（只读调研产出，未改产品代码/配置/状态；不含 hub 侧实现）｜**基线**：`~/pi-plugins` P-4 wake-offline 在盘｜**上游**：`~/pi-hub/.pi/plans/session-keepalive-align-r2/DECISIONS-R2.md`（Q3/Q6/Q10 已冻结）、本仓 `.pi/plans/keepalive-align-r2/{PLAN.md,LANE-p1..p4}`

> 本文只定义 **plugin 侧** 的职责、策略与期望契约；hub 侧职责/契约由 lane B（HUB-WAKE-AGREEMENT.md）出，二者待父会话合并拍板。

---

## 1. 目标与边界

**目标**：让「会话已失活、但磁盘上有写给它的待处理消息（离线 pending / waiting）」时，plugin 侧有一个**可开启、可审计、可拒绝、不会凭空造会话、不会双投、不会打转**的机制，把**同一个 sessionId** 通过 hub resume 重新拉起，由新进程 `session_start` 自行 drain 积压消息。

**硬边界（沿用 Q3 冻结口径；D1 裁定已并入，2026-12-20）**：
- 不新增 hub lifecycle 端点；唤醒入口复用 `POST /v1/sessions {id, cwd}` resume（同 sessionId；**不注 prompt**；不传 `boot`）；**D1 裁定**：未知 id 双保险采用该端点 **additive `resumeOnly:true`** 字段（未知 id 回 404 `unknown_session`、不新建），**不新增** `/v1/sessions/:id/wake` 端点。这是 additive 字段：不传 `resumeOnly` 的旧客户端行为不变。
- 唤醒发起方是 plugin 持久层（不是会话内扩展——会话已死，进程内扩展不存在）。
- **默认关闭、显式 opt-in**；失败/拒绝必须留审计；不能因为唤醒失败影响任务板/信箱主流程。
- 不做「把手动会话拉起来聊天」式的通用拉起；只做**有持久积压、有明确目标**的唤醒。

---

## 2. 与 DECISIONS-R2 Q3/Q6/Q10 和 P-4 的关系

| 上游口径 | 本设计的关系 |
|---|---|
| **Q3（唤醒方/入口）** | **复用**：唤醒方=plugin 持久层；入口=同 sessionId 的 `POST /v1/sessions {id,cwd}` resume；不注 prompt（由新进程 `session_start` drain pending）；主/设备令牌（不能用 `PI_HUB_TOKEN` 会话窄令牌）；预检硬拒 `inactive/handedOffTo/子会话/未知`；429/409 退避 + 冷却 + 重试/小时上限；普通 mailbox 通知**默认不自动唤醒**。**扩展**：把触发源从「仅 taskboard 受管」推广到「多触发源 + 分源 opt-in」（见 §3），但每个新触发源仍默认关，需显式 opt-in/白名单；补 `no-drain-progress` 防循环闸与 cwd 一致性校验。**冲突点（需拍板）**：若要让「普通 mailbox 会话」也可被唤醒，必须修订 Q3 的「不自动唤醒」边界 —— 本设计建议保持默认拒绝、仅在显式按源/按白名单开启时才允许。 |
| **Q6（source 词表）** | **复用**：触发判据只读既有 `source ∈ {mailbox,taskboard}` 的 waiting 条目；不新增 `peer`/`auto-boot` 之类词表值（如需给 peer 排队，用 `source:"mailbox"` 的 pending/waiting，与 Q6 写方口径一致：pending 落盘成功才写 waiting，deadline=queuedAt+7d）。**不冲突**：本设计不产出新 waiting source；唤醒自身状态落审计/事件，不借 waiting 词表。 |
| **Q10（观测/验收）** | **复用**：hub 行/session_live/admin 的 `waiting:boolean` + `expectWakeCount:number` 作为「该不该醒」的外部可观测信号（与 plugin 读 waiting 同源）；不新增观测字段、不改 `protocolVersion`；plugin 侧审计用 taskboard `events`（`pump.wake_*`）与 `state/auto/audit.log`/专用日志；跨仓夹具沿用 P-7 的 `keepalive-r2/*` 形状。 |
| **P-4（wake-offline 已落地）** | **复用**：`wakeOffline()` 的预检/硬拒/主令牌/退避/冷却/审计事件/opt-in 门直接作为 Phase 1 基础；保留 `PI_TASKBOARD_WAKE_OFFLINE` 与既有 16 条测试语义不破。**扩展**：抽公共策略/执行器，补齐 §4-§7 的洞；**P-4 待裁定项**（child 详情探测、`pumpOnce` 同步面与 CLI 不 await、双份小时上限）在本设计 §7/§9 给出建议取向。 |

---

## 3. 触发源分类与准入

**统一抽象**：一次「唤醒候选」= `(sessionId, cwd, source, refs[])`，只有在「该 session 当前不活 + 磁盘上仍有有效等待条目」时成立。触发源只提供候选，不直接 POST。

| # | 触发源 | 来源证据（plugin 内） | 默认 | 目标允许池 | 备注 |
|---|---|---|---|---|---|
| S1 | **mailbox 离线 pending**（普通会话） | `waiting/by-session/<sid>.json` 中 `source:"mailbox"`、`ref` 非空（含 `mailbox-send --queue-if-offline` 与 taskboard notify/复用写入） | **关**（opt-in `PI_WAKE_MAILBOX=1`+白名单） | 显式 allow 且非硬拒；**不按 label 全域唤醒** | Q3 现冻结为「普通 mailbox 不自动唤醒」⇒ 单独 opt-in，默认仍不唤醒 |
| S2 | **taskboard notify / outbox / 派发**（受管会话） | `task_notify.session`、`notify_outbox.target_kind='session'`、`reservations.worker_session_id`、`leases.session_id` + mailbox waiting | 关（`PI_TASKBOARD_WAKE_OFFLINE=1`，即 P-4） | taskboard 受管 + allow | 既有 P-4 |
| S3 | **peer-agent 消息** | 复用投递目标若离线：先改为 `mailbox-send --session-id --queue-if-offline` 落 pending（**排队不唤醒**）；唤醒属 S1 派生 | 关 | 同 S1 | peer spawn 新建会话走 `/v1/handoff`，**不是唤醒**；peer notice 不纳入唤醒（瞬时信息，不值得拉起） |
| S4 | **auto-boot / inject** | 仅进程启动时 `PI_HUB_BOOT=1 + startup` 的 boot-brief | 不作为唤醒源 | — | Q3 明确不注 prompt；resume 不传 boot ⇒ boot-brief 保持沉默。禁止把 boot 内容当「唤醒负载」注入 |
| S5 | **手动**（operator/agent 显式命令） | 新 CLI/命令（如 `pi-wake --session-id <sid>` / `taskboard wake`） | 命令需显式调用；受同一预检/白名单/审计/上限 | allow 且非硬拒 | 建议只对「已有 waiting/pending 的会话」允许，或需 `--force` 并强制审计 |

**准入硬拒（所有源共用，任一命中即拒、0 POST）**：
1. 目标 `sessionId` 非法/空/非 UUID 形状 ⇒ `invalid-target`；
2. 列表查无 + 单条详情也查无 ⇒ `unknown`（**绝不 POST**，防 hub 用该 id 新建会话）；
3. 详情/行 `readOnly===true`（hub 子会话/`childSessions`）⇒ `child-session`；
4. 行 `inactive===true` ⇒ `inactive`（且需与 hub 确认 idle-reaped 是否也置 true，见 §10）；
5. `handedOffTo` 或 `lineage.handedOffTo` 非空 ⇒ `handed-off`；
6. 行 `live===true` ⇒ `already-live`（已 live 不重复 POST）；
7. `cwd` 不存在或不在 allow/source-gate 白名单 ⇒ `cwd_missing` / `cwd_not_allowed`；
8. 目标没有有效 `mailbox` waiting 条目（或非所选源的等待条目）⇒ 不构成候选（连预检都不发）；
9. 主令牌缺失（只有 `PI_HUB_TOKEN`）⇒ `no-primary-token`（绝不回退窄令牌）；
10. 预算/冷却/退避/重试上限/防循环命中 ⇒ `cooldown`/`backoff`/`retry-cap`/`hourly-cap`/`spawn-hour-cap`/`no-drain-progress`（`spawn-hour-cap` 为现码 `wake-offline.mjs:278` 既有 reason，补入词表防实现/测试漏断言）。

**策略归属**：**plugin = 准入与限流执行方**（读盘 waiting/DB、查 allow、预检、审计、预算）；**hub = 生命周期与状态真源**（哪些 id 存在、是否 live/readOnly/inactive/handedOffTo、是否允许 resume、429/409 语义）；hub 不需要知道触发源，也不应替 plugin 决定唤醒策略；但 hub 必须拒绝真写保护（子会话 409 已具备）并按 **D1 裁定**在 `POST /v1/sessions` 上提供 **additive `resumeOnly:true`** 语义以避免「未知 id 新建」（§7/§10）。

---

## 4. 默认开关 / opt-in

- **总闸（建议新增，默认关）**：`PI_WAKE_ENABLED` 类统一开关或继续沿用分源开关；Phase 1 保持 `PI_TASKBOARD_WAKE_OFFLINE=1` 唯一门，不改变既有行为。
- **分源 opt-in**：
  - S1：`PI_WAKE_MAILBOX=1`（默认 0 调用）；可选 `PI_WAKE_ALLOW_SESSIONS=<sid,sid…>` 或复用 allow 白名单。
  - S2：`PI_TASKBOARD_WAKE_OFFLINE=1`（既有，默认关）。
  - S5：仅显式命令；命令本身可带 `--dry-run`。
- **全局白名单**：source-gate `allow.json`（`pi-source-gate#allowWorkspace`），**默认 fail-closed**（`readAllowFile` 失败 ⇒ `closedAllow`）；白名单判定必须用**hub 行/会话真源的 cwd**（见 §5），不是仅 DB 里的 task cwd。
- **开关必须可在不重启会话的情况下由环境/单元配置注入**（waker 是独立进程/timer，非会话内插件）。
- **建议：不自动 enable systemd timer/drop-in**；文档给显式命令，由用户/owner 决定开启（沿用 P-4/systemd 模板「默认不启用」口径）。

---

## 5. 身份/目标预检、防凭空造会话、令牌

1. **目标身份**：只接受精确 sessionId；不从 label/cwd 推断目标（`-C` 语义只用于发送，不用于唤醒）。
2. **预检两步（复用 P-4）**：
   - `GET /v1/sessions?limit=1000` 一次列表（同一拍缓存）；命中行做状态校验；
   - 列表无命中 ⇒ `GET /v1/sessions/:id` 区分 `readOnly:true`（子会话）与不存在（unknown），**两者都硬拒**；
   - 新增：命中行后校验 `row.cwd` 与候选 cwd 一致（或**直接以 `row.cwd` 作为白名单判定与 POST `cwd`**）；不一致 ⇒ `cwd_mismatch` 硬拒。
3. **防凭空造会话**：任何路径都不得对未知 id 发出 `POST /v1/sessions`；预检失败即停。插件侧无法阻止 hub 用已有 id 的孤儿/已删文件重建，故再加一道「未知 id 不 POST」+（**D1 裁定：已拍板**）hub 侧 `POST /v1/sessions` additive `resumeOnly:true` 守卫（未知 id 回 404 `unknown_session`、绝不新建）。
3b. **列表截断（`truncated:true`）处理口径（写死，保守硬拒）**：`GET /v1/sessions?limit=1000` 返回 `truncated:true` 且目标不在返回窗口内时，**直接硬拒、0 POST**（归入既有 `unknown` 硬拒，审计 detail 标 `truncated:true`），**不做翻页**。理由（逻辑简单化）：上限 1000 远高于现网会话量（`liveLimit=30`），为未触发的边界引入翻页/缓存复杂度不划算；且「宁可少唤醒一次，不得误 POST」——翻页或把窗口外误判为「未命中可继续」都会增加误 POST 面。测试断言（Phase 1）：构造列表 `truncated:true` 且目标不在窗口的 fixture ⇒ 0 次 POST、事件 `pump.wake_rejected` reason=`unknown`（detail 含 `truncated:true`）；若未来真触发，再按新裁定改翻页或单条兜底。
4. **令牌**：
   - 只用**主令牌/设备令牌**：从 `<hubConfigDir>/token`（或明确的设备令牌配置）读取、或等价鉴权；
   - **绝不使用 `PI_HUB_TOKEN` 会话窄令牌**（hub `SESSION_TOKEN_ROUTES` 只放行 `/v1/handoff*` 与 `/v1/sessions/:id/(prompt|abort|lease)`，`POST /v1/sessions` 会 403 `session_token_forbidden`）；
   - 记录 `tokenSource` 到审计；主令牌缺失 ⇒ 硬拒 `no-primary-token`，不得回退；主令牌不要写日志/事件。
   - 安全备注：同 uid 可读主令牌，故这是「收窄误用面」而非权限边界；若需真隔离，需 hub 提供 wake-only 凭证（见 §10 待拍）。

---

## 6. 幂等 / 去重 / 冷却 / 重试上限 / 每小时上限 / 防唤醒循环

**状态载体**：保持「waker 进程无状态」，跨拍状态来自持久审计/事件（taskboard `events` 或独立 JSONL 审计）。每拍从近期记录推导决策；不允许靠进程内内存（进程是 oneshot）。

1. **幂等键**：每条 waiting 条目的 `(source, ref)` 集合是天然去重键。一次唤醒意图 `wakeKey = sha256(sessionId + sorted(refs) + resumeRound)`；同一 `wakeKey` 在窗口内只成功一次。若 waiting refs 未变且已 `resumed`，后续拍不重复 POST（除非满足进展判定）。
2. **每会话冷却** `cooldownMs`（默认 60s，env 可调）：距上次任意 attempt（resumed/deferred/failed）不足冷却 ⇒ 跳过（不写 rejected 刷屏）。
3. **退避**：429/409 优先取响应 `retryAfterMs`（顶层或 `error.retryAfterMs`），否则默认 `backoffMs`（60s）；`max(cooldown, backoff)`。
4. **重试上限** `maxAttempts`（默认 3）：自上次成功 resumed 之后连续 `deferred/failed` 达上限 ⇒ `retry-cap` 停，写一次 rejected（同 session+reason 1h 去重）。
5. **每小时上限**：全局 `maxPerHour`（默认 6）按**所有 attempt 事件**（含 resumed）计数；另受 spawn 预算 `countSpawnsThisHour`/`PI_SPAWN_MAX_PER_HOUR` 约束（与 peer-agent 共用配额，避免唤醒挤垮派发）。建议：唤醒次数与 spawn 配额分列，但先看 spawn 预算（P-4 现状）保留。
6. **防唤醒循环（新增 `no-drain-progress`）**：为每个 session 记录最近一次 `resumed` 时的 waiting refs 指纹；若下一次再构成候选时 **refs 完全相同** 且距上次 resumed 已过冷却 ⇒ 计数 `staleResumeCount`；连续 N 次（默认 2）resume 成功但 refs 未变化（说明新进程没 drain 成功：起不来/立刻退出/注入失败/`PI_MAILBOX_INJECT=off`）⇒ 硬拒 `no-drain-progress` 并停，写审计（含 refs 指纹与次数）；直到 refs 变化（有新消息或旧件被撤）才清零。这弥补 P-4 中 `resumed` 不参与 failures 计数的缺口。
7. **拒绝去重**：同 `(sessionId, reason)` 1h 内只记一条 rejected（P-4 已有），避免每拍刷事件。
8. **并发**：同 host 用 flock/锁文件单实例；跨 host 不做强一致（依赖 hub 侧去重或 owner 约束，见 §10）。

---

## 7. 唤醒执行路径与一次投递时序

**plugin 期望的 hub 契约（不新增端点，复用 resume）**：

```
GET  /v1/sessions?limit=1000        （主令牌）→ 预检：存在、非 live、非 inactive、handedOffTo 空、非 readOnly、cwd 与 hub 行一致
GET  /v1/sessions/:id               （仅列表查无时）→ 区分 readOnly(child) / 404(unknown)；列表 truncated:true 未命中 ⇒ 保守硬拒（不翻页）
POST /v1/sessions                   （主令牌）body: {"id": "<sid>", "cwd": "<hub 行 cwd>", "resumeOnly": true}
      → 期望 201 {"session": {...}, "boot": false}；不传 boot、不传 prompt；resumeOnly:true 时未知 id 回 404 unknown_session（不新建）
```

- **不注 prompt**：`POST /v1/sessions/:id/prompt` 不作纯唤醒（会多注入一条 user 文本且与 pending drain 竞态，Q3 已冻结）。
- **时序 / 不双投**：
  1. waker 成功 POST ⇒ hub `registry.open(id)` 拉起/复用同 id 进程（`--mode rpc`，`ctx.hasUI` 成立）⇒ 新进程 `session_start` 执行 `pi-mailbox drain()`：先 `drainPendingForSession`（对 `pending/<sid>/<id>.json` 原子 `rename` 认领到 `inbox/<pid>/`；认领成功/重复丢弃按 `(source:"mailbox", ref:id)` 撤 waiting）再 `drainInbox` 经 `injectUserMessage` 注入。
  2. 一次消息只有一份 pending 文件（幂等 `id` 作文件名），只有一次原子 rename 成功 ⇒ 不双投；`delivered-ids.json` 24h 台账兜底去重。
  3. 唤醒方**不删 pending、不撤 waiting、不写 inbox**；撤销权只在 `pi-mailbox` drain/GC（保证「resume 成功但进程没真起来」时消息仍在）。
  4. 若进程在 drain 前又死：pending/waiting 仍在，下一次候选按 §6 冷却/`no-drain-progress` 决定是否重试；成功后 `resumed` 事件记 refs 指纹。
  5. **不做**：不绕过 `session_start` 直接往 inbox 写（会与 drain 竞态）；不把 boot-brief 当唤醒注入；不在 hub 侧抄一份 pending 消费逻辑。
- **hub 侧未知 id 双保险（D1 裁定，2026-12-20 用户拍板）**：在 `POST /v1/sessions` 增加 additive `resumeOnly:true` 字段——`resumeOnly:true` 且 id 查无时回 `404 unknown_session` 而非新建；**不新增** `/v1/sessions/:id/wake` 端点。这是 additive 字段：不传 `resumeOnly` 的旧客户端语义不变（仍是原建/续行为），不破旧客户端；对 Q3「不新增端点」的边界只是字段级扩展（见 §10 Q1）。

---

## 8. plugin 侧常驻者 / 进程模型、跨平台、审计与可观测

**方案对比**：

| 选项 | 现状/说明 | 评价 |
|---|---|---|
| A. 现 taskboard pump 承载（P-4 现状） | oneshot + systemd user timer 15s + flock；`pumpOnce` 末尾异步跑 `wakeOffline`；事件表当状态 | **保留为 Phase 1 主载体**；限制：仅 taskboard 受管目标、依赖 systemd timer、CLI 不 await、无 wake 汇总输出 |
| B. 扩展 pump 为「通用 waker CLI」 | 新增独立 CLI（如 `taskboard wake --once` 或新 `pi-wake` 包/L1 库）调同一策略/执行器；pump 只负责派发 | **建议 Phase 2**：把纯策略（候选分类/准入/预算推导）抽到 L1（`pi-auto-core` 或新 L1 `pi-session-wake`），执行器可被 pump 与独立 CLI 共用；可支持 S1/S5 |
| C. 会话内扩展/watchdog | 进程死则不在 | **不可作唯一载体**（只能做「活着时提前续 lease/预警」；与 pi-auto-lease 重叠） |
| D. hub 进程内定时器 | 属 hub 仓，非 plugin 侧 | 可由 hub 侧 lane 评估；plugin 侧按本设计不依赖 |

**推荐**：Phase 1 沿用 A（不动 systemd 单元默认值）；Phase 2 抽 B（独立 CLI + 纯策略库），并提供调度模板：
- Linux：systemd user timer（`OnUnitActiveSec=15s`/`OnCalendar=*:0/2`，oneshot+flock，默认不 enable）；
- macOS：launchd plist 模板；
- Windows/无 systemd：任务计划或外部 cron 调用同一 CLI；无调度器时诚实不工作（不能默默假装）。
- 跨 host：单机单实例；若多 host 都可写同一状态，需 hub 侧串行/幂等（§10）。

**审计与可观测**：
- taskboard 受管（S2）：沿用 `events` 表 `pump.wake_resumed/deferred/failed/rejected`（actor `pump`，detail 含 sessionId/cwd/status/boot/attempts/retryAfterMs/reason refs 指纹），CLI `--json` 增 `wake` 汇总（需把 `cli.mjs` 纳入写面并 `await result.wake`；非阻塞退出行径保留）。
- 通用源（S1/S5）：append JSONL 到 `state/auto/audit.log` 或 `<mailboxRoot>/logs/wake.log`（`{ts,kind:"wake_attempt",sessionId,cwd,source,refsHash,result,reason,status,retryAfterMs,tokenSource}`），失败不阻断；不写 waiting/PII。
- 观测口径：hub 行 `waiting:boolean`+`expectWakeCount:number`（Q10）+ 事件/日志；**不暴露** ref/deadline 原文。
- 告警/诊断：`mailbox-send --list` 之外，建议 `/mailbox` 或 CLI `wake --status` 只读展示「哪些 sid 有 waiting、哪些被拒及原因」。

---

## 9. 分阶段实现计划（每阶段正控 / 阴控 / 门）

> 所有阶段：不 commit/tag/push、由父会话收口；不写生产状态；写状态演练需用户授权（D-1）。

**Phase 0 — 契约对齐与文档（无行为变化）**
- 产出：本设计 + hub 协定确认；文档标明 `PI_TASKBOARD_WAKE_OFFLINE` 现状与显式启用步骤（不自动 enable）。
- 验收：文档 grep 断言；reviewer 复核；`gateplan check`。
- 阴控：无产品行为变化（测试基线 147/147 等不动）。

**Phase 1 — 加固现有 P-4（保持默认关、不破旧测试；P1-1 裁定：按 reviewer 推荐 (a) 三项硬化并入 B §4.2 P1 验收/阴控）**
- 改动（建议）：`wake-offline.mjs` 用 hub 行 cwd 做 allow 与 POST；新增 `cwd_mismatch` 硬拒；新增 `no-drain-progress` 闸（refs 指纹）；`resumed` 事件带 refs 指纹；`truncated:true` 未命中保守硬拒（§5 3b）；`pump.mjs`/`cli.mjs` 暴露并 `await` `wake` 汇总（CLI `--json` 含 wake，退出码仍以派发为准或可选 `--wake-strict`）。
- 正控：离线 pending + 受管目标 ⇒ 一次 GET 预检 + 一次主令牌 `POST /v1/sessions {id,cwd,resumeOnly:true}`（无 boot/prompt）且 `pump.wake_resumed`；pump/cli 输出含 `wake` 汇总且 cli 会 `await` 到 wake 完成；新进程 `session_start` drain 后 waiting 撤销、pending 清空（用假件/隔离目录单测，不碰生产）。
- 阴控：opt-in 关 ⇒ 0 网络调用；`inactive/handedOffTo/child/unknown/already-live/cwd_mismatch/非白名单/无主令牌` 全部 0 POST；`no-drain-progress` 连续同 refs resume 两次后停；`retry-cap`/`hourly-cap`/`spawn-hour-cap`/冷却内 0 POST；`truncated:true` 未命中 ⇒ 0 POST；CLI 未开 opt-in 无 wake 字段。
- 门：`node --test pi-taskboard/test/*.test.mjs` 全绿 + `contract-check` pass=34 + `boundary-gates g5` + `gate.sh --lane …` rc=0；阴性变异（去 opt-in 门/去 inactive 预检/去 already-live/去 no-drain-progress）必红并恢复 sha256。

**Phase 2 — 通用唤醒（S1/S3 排队 + 独立 waker CLI）**
- 改动：peer-agent 复用投递在已知 `--session-id` 时补 `--queue-if-offline`（仅排队，不自动唤醒；默认不影响在线路径）；抽 L1 纯策略（候选分类/准入/预算）与执行器；新增独立 CLI（如 `pi-wake --once` 或 `taskboard wake --once`）支持 S1（`PI_WAKE_MAILBOX=1`，默认关）与 S5；补 `wake.log` 审计；`cli.mjs --json` 汇总。
- 正控：开启 S1 + 白名单 + 离线 pending 普通会话 ⇒ resume 一次、新进程 drain 一次（隔离 HOME/单进程 hub/fake fetch）；`--dry-run` 只打印候选 0 网络。
- 阴控：S1 默认关 ⇒ 0 调用；白名单外/硬拒 0 POST；label 不唤醒；无 pending waiting 的会话不唤醒；窄令牌不调用 `/v1/sessions`；双写 pending 同 id 单文件不双投；跨主机并发不触发双 resume（若 hub 未就绪则记 open question 风险）。
- 门：新增包/L1 contract-check、g5 分层（L2 不 import 对方实现）、全包测试、gate rc=0、阴性变异必红。

**Phase 3 — 跨平台调度 + 观测 + 跨仓受控演练（需用户授权）**
- 改动：systemd/launchd/任务计划模板（默认不启用）；跨仓 fixture（与 hub H-5 同份）扩展 wake 审计事件形状；只读 `wake --status`。
- 正控：隔离 HOME + 单进程 hub：reap → pending/waiting → resume 同 id → `session_start` drain 一次 → waiting 撤销（**仅隔离临时目录**）。
- 阴控：真实生产演练**未经用户授权不跑**；未授权路径只允许 `--dry-run`；命中生产状态的命令加显式确认门/脚本守卫。
- 门：双方各自 gate 绿 + reviewer verdict + 用户授权记录（D-1）。

---

## 10. 待与 hub 拍板的问题清单（待定 / open questions）

1. **未知 id resume 的语义（已裁定 D1，2026-12-20 用户拍板）**：采用 **`POST /v1/sessions` additive `resumeOnly:true`**（未知 id 回 404 `unknown_session`），**不新增** `/v1/sessions/:id/wake` 端点；理由=尽可能复用现有框架、减少定义膨胀。Q3「不新增 hub lifecycle 端点」边界说明：这是**已有端点上的 additive 请求字段**，不是新端点；旧客户端不传 `resumeOnly` 时行为完全不变（不破旧客户端），因此无需重开 Q3 的端点冻结口径，仅在实现文档/协议文档记录该新增可选字段。
2. **resume 幂等/并发**：resume 不走 `clientRequestId` 幂等（仅新建走）；同 id 并发 POST 如何防竞态（hub 侧 per-id in-flight 锁/去重，或返回 409/429 + `retryAfterMs`）？
3. **429/409 错误体**：`POST /v1/sessions` 的 `429 too_many_live` 目前不带 `retryable/retryAfterMs`（仅 handoff 注入）；是否 additive 补 `retryable:false/true` 与 `retryAfterMs` 让 waker 自退避更准？
4. **inactive 语义**：`resume` 成功会 `writeSessionInactive(id,false)` 清标记；但 Q3 要求硬拒 `inactive:true`。hub 行能否区分「用户显式 inactive（拒唤醒）」与「自动置位/空闲回收（可唤醒）」？或暴露 `inactiveReason`/`wakeable:boolean`（additive）？
5. **handedOffTo 判定字段**：plugin 现同时看平铺 `handedOffTo` 与 `lineage.handedOffTo`；hub 是否冻结为两者任一非空即 `handed-off`（含 relay 语义）？
6. **cwd 真源**：resume 用 `entry.cwd`（session 索引）；plugin 候选 cwd 来自 taskboard DB。确认白名单与 POST cwd 应以 hub 行 cwd 为准（plugin 改），还是要求 DB/会话 cwd 必须一致（否则拒绝）？
7. **普通 mailbox 会话是否纳入唤醒**：Q3 冻结「普通 mailbox 通知不自动唤醒」。用户本轮目标是「其他 agent 联系不上」，是否要修订为「显式 opt-in 可按白名单唤醒普通会话」（S1）？若可以，默认是否仍保持关？
8. **MAX_LIVE 满载时**：唤醒是否允许 hub 腾位（evict 空闲/parked）或只让 plugin 退避？hub 是否会给 `retryAfterMs`/预计可用时间？
9. **唤醒凭证**：plugin 用主令牌调 `POST /v1/sessions`（同 uid 可读）；是否需要 hub 提供 wake-only 令牌/作用域（只允许 `GET /v1/sessions` + `POST /v1/sessions` 带 id）以收窄误用面？
10. **drain 完成的可观测**：hub 能否/需要知道「resume 后 drain 已把 waiting 撤掉」？Q10 的 `waiting` 何时归 false（新进程认领后 by-session 撤销；hub 读 contract 的时机）？用于判定 `no-drain-progress` 是否需要 hub 配合？
11. **跨 host / 多写者**：若多台机器共享同一 hub/状态，唤醒幂等与单实例如何收敛（hub 侧串行 or 状态锁）？
12. **auto-boot 唤醒负载**：resume 是 `startup` 以外 reason，boot-brief 不注入；确认「项目若想用 `.pi/boot/INBOX.md` 承载唤醒负载」是否明确不支持（必须走 mailbox pending）？

---

## 11. 风险与未决

- 本机实测：`PI_TASKBOARD_WAKE_OFFLINE` 未在 systemd 单元/环境设置 ⇒ 生产当前 **0 唤醒**；本设计不擅自改配置（需 owner 授权后在启用步骤里显式开）。
- 本设计中的 `no-drain-progress`、`cwd_mismatch`、`IPC/CLI wake 汇总` 为**新增提案**，非 Q3 冻结内容；实现前需父会话/用户确认是否纳入写面（`cli.mjs`、`pump.mjs`、`wake-offline.mjs`）。
- 若 hub 不提供 `resumeOnly`/幂等，plugin 侧只能靠「预检 + 本地事件预算」降低风险，**不能完全消除**跨进程并发或未知 id 新建的边缘。
- 本轮只读：未运行任何写状态演练；所有数字/锚点可用 `evidence/plugin-wake-audit.md` §5 的只读命令复算。
