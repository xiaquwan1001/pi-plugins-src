# HUB-WAKE-AGREEMENT（plugin ↔ hub「唤醒」协定草案，lane B，待 hub/用户拍板）

> 性质：**商议稿/协定草案**，只读调研产物；不改产品代码/配置/状态，不改 hub 仓；未 commit/tag/push。
> 证据基线：`evidence/hub-wake-audit.md`（本地工作区 + `[installed]` 运行态 0.69.0 的 file:line 与命令读数）；上游口径 `/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/DECISIONS-R2.md`（Q1/Q3/Q6/Q10 等）；plugin 侧 P-4 实装 `.pi/plans/keepalive-align-r2/LANE-p4.md` 与 `pi-taskboard/src/wake-offline.mjs`。
> 本文中的「待拍 / 待定 / open question」清单见 §5；与 DECISIONS-R2 的复用/新开裁定见 §6。

## 1. 结论摘要（推荐方案）

1. **唤醒的发起方 = plugin 侧常驻 waker**（宿主侧 systemd timer/进程，如 `taskboard-pump.service`），**执行方 = hub**（只有 hub 能 spawn/resume pi 子进程）。hub 侧**不**主动拉起、**不**读盘上 waiting/pending 真源（沿用 DECISIONS-R2 Q1「hub 只经 contract 读」与 Q3「唤醒方归 plugin」）。
2. **Phase 1 直接复用现有 resume：`POST /v1/sessions {id, cwd}`**（201 `{session, boot}`），**不注 prompt、不传 boot**，与 DECISIONS-R2 Q3 冻结口径一致、零 hub 代码改动、plugin P-4 已按此实现；目标预检（存在/非 live/非 inactive/非 handedOffTo/非子会话/未知不建）由 plugin 负责并作为硬门。
3. **Phase 2（可选，形状已按 D1 裁定，2026-12-20）**：若希望把安全边界/限流/审计收口到 hub，在**既有 `POST /v1/sessions` 上增加 additive 字段 `resumeOnly:true`**（**不新增** `/v1/sessions/:id/wake` 端点；理由=尽可能复用现有框架、减少定义膨胀），做到：`resumeOnly:true` 且未知 id 回 `404 unknown_session`（**绝不新建**）、inactive/handedOffTo/子会话硬拒、**不清 inactive 标记**、已 live 幂等 `200`、`429/409` 错误体在 `resumeOnly` 路径 additive 带 `retryable`/`retryAfterMs`（不传 `resumeOnly` 的旧调用错误体不变）、per-session 冷却/全局配额、审计字段不含 `ref`/`deadline`/prompt。**旧客户端不传 `resumeOnly` 时行为完全不变（不破旧客户端）**。未拍前不实施。
4. **「保活未接线」拆解**：hub 侧缺的是 ①h1..h5 未提交/未部署（live 跑旧 0.69.0：D1/H1/H4 全无）②离线等待箱不可见（架构）③reap 后无自动恢复（设计归 plugin）；plugin 侧缺的是 ①P-1..P-4 未发版安装 ②`PI_TASKBOARD_WAKE_OFFLINE=1` 未开 ③常驻 waker 未覆盖 mailbox/peer 目标 ④端到端演练未做（需用户授权）。分阶段验收见 §4。

## 2. 职责表（plugin vs hub）

| 能力 | plugin 侧（pi-taskboard pump / 未来常驻 waker） | hub 侧（pi-hub-server） |
|---|---|---|
| 判定「谁该被唤醒」 | **负责**：离线 pending 真源在插件（`mailbox/pending/<sid>/<id>.json`、`waiting/by-session/<sid>.json`、taskboard `notify_outbox`/`leases`/`task_notify`）；只有存在真实 pending/waiting 才候选；不按 label、不唤醒普通无关会话 | 不读盘上 pending/by-session；不判定离线候选 |
| 目标身份/范围 | **负责**：taskboard 受管 session 目标（现状，Q3 冻结）；cwd 过 allow/source-gate 白名单且目录存在；**P1-1 硬化**：白名单判定与 POST cwd 均以 **hub 行 cwd 为真源**（与 DB cwd 不一致 ⇒ `cwd_mismatch` 硬拒） | 提供 `GET /v1/sessions?limit=1000`（含 `live/parked/liveness/inactive/lineage/parentId/handedOffTo`）与 `GET /v1/sessions/:id`（含 `readOnly:true` 子会话；未知 404）；**freeze 语义不改** |
| 调用前预检（硬拒） | **负责（Phase 1 唯一执行者）**：列表查无→单条探测→`child-session`/`unknown` 都硬拒（列表 `truncated:true` 未命中⇒保守硬拒，不翻页，0 POST）；`inactive:true` 拒；`handedOffTo`（平铺/`lineage`）拒；`live:true` 拒（已 live 不重复 POST）；cwd 不在白名单/不存在拒；`cwd_mismatch` 拒——**0 网络 POST** 的拒法 | Phase 1 不预检（resume 对未知 id 新建、不拒 inactive/handedOffTo、会清 inactive：`src/server.mjs:3149-3160,3175-3176`）；Phase 2 按 D1 裁定：`POST /v1/sessions` 的 `resumeOnly:true` 路径由 hub 再做服务端硬拒 |
| 执行唤醒 | 发起 HTTP `POST /v1/sessions {id,cwd,resumeOnly:true}`（Phase 1 为 resume，`resumeOnly` 为 D1 additive 守卫）；用**主令牌**（读 `<hubConfigDir>/token`，同 uid）绝不用会话窄令牌 `PI_HUB_TOKEN` | 进程内 `registry.open(id, cwd, sessionFile)`：已 live 返回既有实例、否则 spawn/attach；回 `201 {session, boot:false}`；`maxLive` 满回 `429 too_many_live`；`resumeOnly:true` 且未知 id 回 `404 unknown_session` |
| 令牌 | 只读宿主主令牌（或设备令牌）；**不回退** `PI_HUB_TOKEN`（`session-token.mjs:13-18,55-58`；`403 session_token_forbidden`） | 维持 `/v1/sessions` 不在窄令牌白名单（`src/server.mjs:2610-2612`）；Phase 2 也建议只认主/设备令牌 |
| 幂等/去重 | per-session 冷却（默认 60s）+ 重试上限（默认 3）+ 每小时上限（默认 6，且受 spawn 预算约束，spawn 预算命中 reason=`spawn-hour-cap`）+ 近期 taskboard events 推导状态；已 live 后停；**新增 `no-drain-progress`**：同 refs 指纹连续 resume 2 次未变化则硬拒并停 | 进程内 `registry.open` 同 id 已 live 复用（`src/registry.mjs:266-268`）；resume 不走 `clientRequestId` 短窗口（`server.mjs:3179-3184`）；Phase 2 `resumeOnly` 路径对同 id 并发以 `registry.open` 幂等，重复调用回 `already_live` |
| 退避/限流 | 尊重响应 `retryAfterMs`（顶层或 `error.retryAfterMs`），否则默认退避 60s；429/409 记 deferred 事件；达上限停并审计；**拒绝词表含 `spawn-hour-cap`** | 现有 `maxLive` 429（错误体**无** `retryAfterMs`，`server.mjs:3992-4004`）；Phase 2 可在 `resumeOnly` 路径加 per-session cooldown/全局配额并回 `retryable+retryAfterMs`（仅该路径，旧调用错误体不变） |
| 审计 | taskboard `events`：`pump.wake_resumed`/`pump.wake_deferred`/`pump.wake_failed`/`pump.wake_rejected`（detail 含 sessionId/cwd/status/reason/attempts/retryAfterMs/refs 指纹；不含 prompt/ref/deadline 原文）；pump/cli 暴露并 `await` `wake` 汇总以便审计可见 | 现有 `log()` 行可加 `wake` 审计（sid/cwd/result，不含 prompt/ref/deadline）；Q10 观测字段（`waiting:boolean`+`expectWakeCount:number`）已本地实现、待部署（h4） |
| 心跳/续活 | 等待件持有者（timer/bg）按 `POST /v1/sessions/:id/lease` 续活；唤醒方不负责替目标续活 | `lease` 只 `touch()` live 会话、非 live 回 `live:false` 不 spawn（`server.mjs:3727-3733`） |
| reap 通知 | 轮询 pending/waiting + 预检即可；可选订阅 `GET /v1/events` 的 `session_live{live:false,reason:"reap"}` 作为加速信号（需常驻 SSE 客户端） | `reap` 只 stop + 广播 `session_live`（`registry.mjs:70-73,85-113`、`server.mjs:2370-2378`）；**不**主动通知/拉起、不写 pending（保持） |
| 启动/重启恢复 | `taskboard boot` 按 cwd 新建并 `boot:true`（`pi-taskboard/src/boot/run.mjs:386-401`）——与 wake 是两条路，别混用 | `admin.planResume` 仅重启瞬间 live 的 `interrupted.json` 会话（跳过 inactive/empty/无 file，`admin.mjs:492-540`）；不覆盖已 reap 会话 |

## 3. 建议协议形状

### 3.1 Phase 1（推荐立即采用，沿用冻结 Q3）：resume 即唤醒

- **方法/路径**：`POST /v1/sessions`（`src/server.mjs:3141-3184`）。
- **请求体（精确字段）**：`{ "id": "<sessionId>", "cwd": "<绝对路径>", "resumeOnly": true }`（`resumeOnly` 为 **D1 裁定**的 additive 字段，未知 id 回 `404 unknown_session`、绝不新建；Phase 1 推荐必传）；**不传** `prompt`（该端点本来就没有 prompt 字段，prompt 走 `/v1/sessions/:id/prompt`）、**不传** `boot`、**不传** `name/model/clientRequestId`。
- **boot-brief 沉默（resume 场景）**：resume 的 reason 不是 `startup` 且永不传 `boot:true`，因此 `pi-auto-boot` 的 boot-brief 在 resume 场景**保持沉默**；**永不把 boot 内容（`.pi/boot/INBOX.md` 等）当唤醒负载**，唤醒负载只来自 mailbox pending 经 `session_start` drain。
- **鉴权头**：`Authorization: Bearer <主令牌或设备令牌>`；本地 waker 从 `<hubConfigDir>/token` 读（与 hub 同 uid）。**禁止**用会话内注入的 `PI_HUB_TOKEN`（窄令牌）——会 403 `session_token_forbidden`（`src/server.mjs:2610-2612`）。
- **成功响应**：`201 {session:{id,pid,cwd,...,status,...}, boot:false}`。`201` 只表示「resume 请求被接受」，不表示 pending 已投递；投递由新进程 `session_start` 的 `pi-mailbox` drain（原子认领 + delivered-ids 24h 去重 + pending 7d GC；见 DECISIONS Q3）完成，唤醒方**不轮询投递结果**或仅作可选审计（不得重复 POST）。
- **幂等**：同 id 已 live 时 hub 返回既有实例（pid 不变，不二次 spawn）。同一 waker 的重复拍由 plugin 冷却/预检压制；跨 waker 尚无 hub 侧去重（Phase 2 可加 cooldown）。
- **现有错误码（必须覆盖处理）**：
  - `400 cwd_missing`：`cwd` 缺/不存在 ⇒ 硬拒、不重试（属于配置/白名单错误，审计 `wake_rejected`）。
  - `403 session_token_forbidden`：误用窄令牌 ⇒ `wake_rejected(reason=token-forbidden)`，**绝不**回退重试；`403` 其它（如 auth）同样终止并告警。
  - `409 read_only_session`：子会话 ⇒ 硬拒（`wake_rejected(reason=child-session)`）。
  - `409 session_locked`：写路径 owner 锁/指针临界区忙（resume 路径本身不等锁，但 attach/spawn 边界或后续写入可能遇到）⇒ 归 `deferred`，按 `retryAfterMs` 或默认退避，计入重试上限。
  - `429 too_many_live`：live 槽满（当前 `liveLimit.value=30`，settings 可改）⇒ `deferred`，退避（错误体无 `retryAfterMs` 时默认 60s）并受每小时上限约束。
  - `5xx`/网络错误：`failed`，退避重试至上限；不可达不改变冷却/预算口径。
  - 其它 `409`：一律 `deferred`（保守可重试），仅 `read_only_session` 视为硬拒。
- **幂等/退避/限流/审计（plugin 侧，P-4 已实现）**：per-session 冷却 `PI_TASKBOARD_WAKE_COOLDOWN_MS`（默认 60s）；退避 `retryAfterMs` 或 `PI_TASKBOARD_WAKE_BACKOFF_MS`（默认 60s）；重试上限 `PI_TASKBOARD_WAKE_MAX_ATTEMPTS`（默认 3）；每小时上限 `PI_TASKBOARD_WAKE_MAX_PER_HOUR`（默认 6）且受 `PI_SPAWN_MAX_PER_HOUR` 预算约束（spawn 预算命中 ⇒ reason=`spawn-hour-cap`，已入拒绝词表）；**新增 `no-drain-progress`**（同 refs 指纹连续 resume 2 次未变化 ⇒ 硬拒并停）；审计事件写 taskboard `events`（不含 `ref`/`deadline`/prompt 原文）。
- **响应不暴露**：resume 响应本身不回 `expectWake`/`ref`/`deadline`/prompt；Q10 观测字段仅 `waiting:boolean` + `expectWakeCount:number`（`server.mjs:972-990`、`test/observability-waiting.mjs` 已断言序列化无 `ref`/`deadline`）。

### 3.2 Phase 2（可选、待实现批次）：`POST /v1/sessions` additive `resumeOnly:true` 双保险（D1 已拍板，2026-12-20）

若拍板「hub 必须自身兜底安全边界/限流/审计」，按 **D1 裁定**在**既有 `POST /v1/sessions` 上增加 additive 字段 `resumeOnly:true`**（**不新增端点**；旧客户端不传 `resumeOnly` 时语义/错误体完全不变，不破旧客户端）：

- **路由/字段**：沿用 `POST /v1/sessions`；请求体新增可选 `resumeOnly?: boolean`（`true` = 只允许 resume 既有 id，未知 id 不新建）。不引入 `wake` 路径或 `wake:true` 字段，避免两套同义定义。
- **请求**：`{ "id": "<sessionId>", "cwd"?: "<绝对路径>", "resumeOnly": true }`；若给 `cwd` 必须与索引里 `entry.cwd` 一致（不一致 `400 cwd_mismatch`）；`resumeOnly` 路径**不接受** `prompt`/`boot`/`name`/`model` 字段（出现即 `400 wake_forbidden_field`，不静默忽略）。
- **成功响应**：`201 {session:{...}, boot:false}`（与现 resume 一致）；已 live 幂等回既有实例（`registry.open` 复用，不二次 spawn）。
- **硬拒错误码（建议冻结名）**：
  - `404 unknown_session`：`resumeOnly:true` 且未知 id，**绝不新建**（与 hub 既有未知会话 code 一致，对应现状 resume 会新建的坑）；
  - `409 read_only_session`：子会话（复用既有 code）；
  - `409 session_inactive`：`inactive:true`；**且不得清 `sessions-inactive.json` 标记**（与 resume 的既有副作用相反，见待拍 Q2）；
  - `409 handed_off`：`handedOffTo` 非空（仅 `relation=handoff` 产生；spawn/relay/fork 不受影响）；
  - `400 cwd_missing` / `400 cwd_mismatch` / `400 wake_forbidden_field`；
  - `429 wake_cooldown` / `429 wake_quota_exceeded` / `429 too_many_live`：仅 `resumeOnly` 路径错误体 additive `{retryable:true, retryAfterMs:<ms>}`；其余 4xx 按 Q8 词表 `{retryable:false}`（不传 `resumeOnly` 的旧调用不注入，不改其它端点错误体）；
  - `409 session_locked`：`{retryable:false}`（与 Q8b 词表一致，waker 自行退避）。
- **幂等/并发**：同 id 并发全部落到 `registry.open` 的 live 判定（一个 spawn、其余回既有实例）；不新增 `clientRequestId` 短窗口。
- **限流**：hub 侧 per-session cooldown（默认 60s，可 env/设置注入）+ 全局每小时 wake 配额（默认如 60/h，可配）+ 现有 `maxLive`；先判 cooldown 再判配额，命中返回上述 429 与 `retryAfterMs`（建议 `retryAfterMs = 剩余冷却/到下一个整点` 的毫秒数）。
- **审计字段**：hub 日志行（`wake` 事件：`sessionId`, `cwd`, `result`(woke/already_live/rejected), `reason/code`, `attempts`? 不记 prompt/ref/deadline）；不新增 health 字段（如需 `wakeAttempts/wakeResumed` 计数，属新观测词表，见待拍 Q9）。
- **boot 语义**：`resumeOnly` 路径**永不**传 `boot:true`、永不设 `PI_HUB_BOOT=1`；resume 场景 boot-brief 沉默（不把 boot 内容当唤醒负载）；`boot:true` 仅保留给 `taskboard boot` 的「按 cwd 启动新会话」（`server.mjs:3158`、`pi-session.mjs:143`）——wake 与 boot 两条路径不合并。
- **不注 prompt**：唤醒是纯恢复进程；消息靠 `session_start` drain pending（`pi-mailbox`）；**不得**改用 `POST /v1/sessions/:id/prompt` 当唤醒（会多注入一条 user 文本且有顺序竞态，Q3 已否）。

### 3.3 目标预检责任（Phase 1 必须由 plugin 承担；Phase 2 双保险）

Phase 1 预检顺序（P-4 已实现，参考 `pi-taskboard/src/wake-offline.mjs:200-330`）：
1. 候选=taskboard 受管 session 目标（`task_notify.session` / `notify_outbox.target_kind='session'` / `reservations.worker_session_id` / `leases.session_id`）且**存在 mailbox 离线 pending waiting**（`source:"mailbox"` 且 `ref` 非空；by-session 读侧已剪过期）。
2. cwd 过 `allow`/`pi-source-gate` 白名单且目录存在（否则 0 网络调用硬拒）；**P1-1 硬化**：命中列表行后以 **hub 行 cwd 为真源**做白名单判定与 POST `cwd`（DB cwd 仅作候选）；与候选/DB cwd 不一致 ⇒ `cwd_mismatch` 硬拒。
3. 有主令牌（`<hubConfigDir>/token` 可读）；无则 `no-primary-token` 硬拒（绝不退回窄令牌）。
4. 冷却/退避/重试上限/小时上限/spawn 预算（跨拍状态由 taskboard events 推导；spawn 预算命中 reason=`spawn-hour-cap`；防循环 `no-drain-progress`）。
5. `GET /v1/sessions?limit=1000` 查目标行（注意 `limit` 上限 1000、`total/truncated` 可能截断）：**`truncated:true` 处理口径写死为保守硬拒（不翻页）**：若 `truncated:true` 且目标不在返回窗口内 ⇒ 直接硬拒（归入既有 `unknown`，审计 detail 标 `truncated:true`），**0 POST**。理由：上限 1000 远高于现网会话量（liveLimit 30），为未触发边界引入翻页/缓存复杂度不划算；宁可漏唤醒一次，不得误 POST。测试断言：构造 `truncated:true` 且目标不在窗口的 fixture ⇒ 0 次 POST + `pump.wake_rejected` reason=unknown(detail.truncated=true)。命中后判 `readOnly`/`inactive`/`handedOffTo`/`live`；未命中再 `GET /v1/sessions/:id` 区分 `readOnly:true`（child-session）与 `404 unknown_session`——两者均硬拒。
6. 全部通过才 `POST /v1/sessions {id, cwd, resumeOnly:true}`；pump/cli 暴露并 `await` `wake` 汇总（CLI `--json` 含 wake 字段）。

> 差异提示（待拍 Q4）：现状 child 识别只靠进程内 `childSessions`（`server.mjs:907-922`）；若子会话未被 `/v1/subagents?agents=1` 登记，单条 GET 可能是 `404 unknown_session` 而非 `readOnly:true`——两种都硬拒即可，但审计 reason 不同。

## 4. 「保活未接线」拆解、分阶段落地与验收

### 4.1 拆解

**A. 属 hub 侧接线**
- **A1 部署既有修复**：本地工作区 h1..h5 未提交；live 全局包为旧 0.69.0（无 D1/H1/H3/H4/Q8a、pi-mailbox 0.12.3）。缺 D1 意味着 live 下 `keepAlive=true` 仍可能被 stale waiting/timer 回收（`[installed] registry.mjs:158-166`）；缺 H1 意味着 `waiting.deadline` 会混入 timer/bg 5min stale 档。**需用户裁定是否允许提交/安装/重启 hub**（此前授权「hub 暂不重启」不涵盖新部署）。
- **A2 文档（h6 待做）**：`docs/PROTOCOL.md` 补 `waiting/expectWakeCount/waitingLive`、`waitingGraceMs`、Q8 错误体词表、**推荐唤醒入口 `POST /v1/sessions {id,cwd,resumeOnly:true}` resume（不注 prompt；`resumeOnly` 为 additive 字段，不破旧客户端）与权限/429 语义**；`docs/PLUGIN-BRIDGE.md` 版本漂移；`scripts/gate.sh` 旧 contract-check 路径。
- **A3 离线等待箱可见性（架构缺口）**：hub 现在只经 contract `describeSession` 且要求 `pid>0`+`live:true`（`auto-status.mjs:434-442`；`pi-auto-core/contract.mjs:185`）→ 看不到 `waiting/by-session`（`PLUGIN-BRIDGE.md:59`、DECISIONS Q1 明确 hub 不直接读盘）。若需要 hub 侧健康观测/自动恢复，需新增 additive 契约（如 `describeSession({pid:null, sessionId})` 读 by-session、或非 live 行 optional `waiting/expectWakeCount`）——**新裁定，待拍 Q5**。
- **A4 reap 前通知/等待箱读取**：现状 `reap` 只 stop+SSE `session_live{live:false,reason:"reap"}`（`registry.mjs:70-113`），不拉起、不通知。推荐 **hub 不新增主动通知/拉起**（等待箱真源在 plugin，hub 拉起会绕过 allowlist/pending/配额）；若需要通知，plugin 可订阅既有全局 SSE（需新常驻客户端，属 plugin 侧）。待拍 Q6。
- **A5 健康观测**：Q10 字段（local h4）落地并部署后，`/v1/health.waitingLive` + 行/`session_live`/admin `waiting/expectWakeCount` 可让运维看到 live 等待；离线等待是否纳入属 A3。不改 `liveByLiveness` 键集合、不暴露 `ref`/`deadline`。
- **A6 自动恢复**：`admin.planResume` 只覆盖重启打断的 live 会话；**不**应扩成「离线 pending 自动 resume」（会与 plugin waker 重复拉起/竞态）；如拍板让 hub 自动恢复，必须依赖 A3 且由 hub 独占并加冷却/配额（新裁定，默认不建议）。

**B. 属 plugin 侧常驻 waker（本 lane 只列边界，详细设计归 lane A）**
- **B1 发版/安装**：`pi-auto-core 0.4.0`（by-session+null-deadline 30min）、`pi-taskboard`（P-2/P-3/P-4，版本需 bump 并发布/安装；当前全局装的是缺 wake-offline 的 0.4.0）、`pi-mailbox` 写 by-session waiting 的 P-3 改动需随包落地。
- **B2 开启 opt-in**：在 `taskboard-pump.service` 加 `Environment=PI_TASKBOARD_WAKE_OFFLINE=1`（或等价宿主配置），确认主令牌可读；否则默认关=0 网络调用。
- **B3 常驻 waker 进程**：Phase 1 用现有 pump timer（15s）即可；Phase 2 若要覆盖 mailbox/peer 会话或加速（订阅 SSE `session_live`），需独立常驻进程 + 防环（只对真实 pending/waiting、排除自身会话/最近唤醒者、记录 wake 原因链、max attempts/小时配额）。
- **B4 投递确认与防重**：resume 201 后不重复 POST；以 `live:true` 预检抑制重复；pending 真实消失（drain/GC）前保留冷却与上限；永远保留「已 live 停」。
- **B5 受控演练**：D-1 隔离演练（临时 HOME/PI_MAILBOX_DIR/PI_AUTO_* + 单进程 hub，验证 reap→pending→resume→drain 一次）+ 生产小任务复测；**写状态，需用户授权**；未授权只 `--dry-run`。

### 4.2 分阶段与验收（正控 + 阴控）

| 阶段 | 内容 | 正控验收 | 阴控（必红） |
|---|---|---|---|
| **P0 运行态对齐（无新功能）** | 用户授权后：提交/安装 h1..h5、h6 文档；发版/安装 plugin core 0.4.0 + taskboard；开 opt-in（或先只装不发） | `pi-hub-server` 测试（h1/h4 handoff 域）绿；live `GET /v1/health` 出现 `waitingLive`、`GET /v1/sessions?live=1` 行含 `waiting/expectWakeCount`；`keepAlive=true+stale waiting` 在 live 不再被 reap（D1）；`autoStatus:"ok"` | ① 用旧 0.69.0 跑同一断言必红（无字段/旧序）② 去掉 `keepAlive` 优先分支必红（已由 `auto-waiting --selftest` 锁）③ 去掉 opt-in 门 ⇒ 0 调用断言必红（P-4 阴控 1） |
| **P1 resume 唤醒（plugin，Q3 冻结 + P1-1 裁定三项硬化并入）** | 启用 P-4 pump 唤醒（opt-in）；仅 taskboard 受管+mailbox pending；**并入 A §9 Phase 1 三项硬化**：① hub 行 cwd 真源 + `cwd_mismatch`；② `no-drain-progress` 防循环；③ `pump/cli` 暴露并 `await` `wake` 汇总；`truncated:true` 未命中保守硬拒（不翻页，0 POST） | 离线受管目标有 pending ⇒ `GET /v1/sessions?limit=1000` 预检 1 次 + 主令牌 `POST /v1/sessions {id,cwd,resumeOnly:true}` 1 次、无 `boot`/无 prompt、`201 {session,boot:false}`、`pump.wake_resumed` 审计（含 refs 指纹）；已 live 后只预检不再 POST；**hub 行 cwd 为白名单与 POST 真源**；`pump`/`cli --json` 输出带 `wake` 汇总且 CLI 会 `await` 完成 | 分别删 opt-in / `inactive` 预检 / `handedOffTo` 预检 / `live` 短路 / 子会话或未知硬拒 / 白名单 cwd 校验 / **cwd 真源（`cwd_mismatch` 必红）** / **`no-drain-progress`（连续同 refs resume 2 次后停，必红）** / **cli `await wake`（汇总缺失必红）** / **`truncated:true`（误 POST 必红）**：每项必红（P-4 已有 16 条正/阴控 + 3 项变异记录）；用窄令牌调用必 `403 session_token_forbidden`；不唤醒普通 mailbox 会话（candidates=0、0 调用）；`spawn-hour-cap`、`retry-cap`/`hourly-cap`/冷却内 0 POST |
| **P2 hub `resumeOnly` 双保险（可选，形状按 D1 已定）** | 既有 `POST /v1/sessions` 上 additive `resumeOnly:true`（**不新增端点**）+ 服务端硬拒/限流/审计 + `resumeOnly` 路径 error body `retryable/retryAfterMs` | 未知 id⇒`404 unknown_session` 且不新建；inactive/handedOffTo/child⇒409 且**不清 inactive**；已 live⇒复用既有实例不 spawn；冷却/配额⇒429+`retryAfterMs`；201/200 响应无 `ref`/`deadline`/prompt；同 id 并发只 spawn 一次；不传 `resumeOnly` 的旧调用行为/错误体不变 | 变异 1：`resumeOnly:true` 且未知 id 走旧新建路径 ⇒ 必红；变异 2：`resumeOnly` 路径清 inactive ⇒ 必红；变异 3：响应塞 `ref`/`deadline`/prompt ⇒ 必红；变异 4：`resumeOnly` 路径 429 不带 `retryAfterMs` 或旧调用被误注入 `retryable` ⇒ 必红；变异 5：同 id 并发双 spawn ⇒ 必红 |
| **P3 离线等待观测（可选，待拍 Q5）** | contract `describeSession` 支持 `pid:null` 读 by-session；hub 非 live 行/health optional 字段（不暴露 ref/deadline，不参与 reaper） | 构造 by-session waiting 离线样本 ⇒ 非 live 行 `waiting:true/expectWakeCount:N`；无 pid 不再 `no-pid` 失败；stale（>30min/null-deadline）⇒ `waiting:false`；reaper 判据不变（非 live 不参与回收） | 变异：把离线 waiting 混入 reaper/展示判活 ⇒ 必红（非 live 本应不回收）；泄漏 ref/deadline ⇒ 必红；坏 JSON/缺 source 样本 ⇒ 丢弃 fail-open |
| **P4 受控演练（需用户授权）** | D-1 隔离临时目录全链路 + 生产小任务复测（事后清理并记录 message id/任务 id） | 「reap → pending 落盘 → 预检 → resume 同 id → `session_start` drain 恰好一次」；`delivered-ids` 去重；无重复投递；审计链完整 | ① 不 resume ⇒ pending 保留至 7d GC（正控对照）；② 去掉 opt-in/预检 ⇒ 0 调用或错误 POST；③ 写状态步骤未授权不得执行（流程门） |

## 5. 待拍问题清单（给 hub / 用户，Q1..Q11，每项给推荐）

| # | 问题 | 推荐选项 | 理由 |
|---|---|---|---|
| **Q1** | 唤醒入口：继续只用 resume（Q3 冻结）还是新增受限 wake 端点？ | **已裁定 D1（2026-12-20）：Phase 1 用 resume（`POST /v1/sessions {id,cwd}`）；未知 id 双保险采用该端点 additive `resumeOnly:true`，不新增 `/v1/sessions/:id/wake` 端点** | resume 语义已核、P-4 已实装、零 hub 代码；resumeOnly 是既有端点上的 additive 字段：不传时旧客户端行为/错误体不变（不破旧客户端），不违背 Q3「不新增 hub lifecycle 端点」的端点冻结口径（仅记录新增可选字段）。Phase 2 再将该字段的硬拒/限流/审计收口到 hub。 |
| **Q2** | wake 是否允许清除 `inactive` 标记？ | **不允许**：wake 路径不得清 `sessions-inactive.json`；仅用户显式打开/新建/`POST /v1/sessions`（当前 resume）可清 | `inactive` 是用户显式收起（dispatch-r12 §1.1 / PROTOCOL `:156`）；若 wake 会清标记，任何自动 waker 都能把用户收起的会话翻出来。Phase 1 靠 plugin 预检硬拒 inactive 规避；Phase 2 的 `resumeOnly` 路径应直接 409 且不清。 |
| **Q3** | `handedOffTo` 目标是否硬拒？ | **硬拒**（Phase 1 plugin 已做；Phase 2 hub 也拒 `409 handed_off`） | 交棒旧会话不应被拉回（`handedOffTo` 只由 `relation=handoff` 写；spawn/relay/fork 不受影响）；hub 展示层已把它强制 inactive（`server.mjs:2019-2030`）。不改普通 resume（用户手动重开旧会话仍是合法 UI 行为）。 |
| **Q4** | 子会话识别是否要 hub 增强（持久化/解析）？ | **Phase 1 维持「列表缺+单条 404/readOnly 均硬拒」；Phase 2 可选 hub 增强为可靠 409 `read_only_session`** | 当前 `childSessions` 仅进程内、由 `/v1/subagents?agents=1` 登记（`server.mjs:907-922`）；未登记子会话只能落到 `404 unknown_session`。两者唤醒方都拒，风险可控；hub 可后续按 `status.json.steps[].sessionFile` 解析增强。 |
| **Q5** | hub 是否要能看到离线（by-session）waiting？ | **可选 Phase 2 additive**：contract `describeSession` 允许 `pid:null` 只读 by-session；hub 非 live 行/health 增 optional `waiting/expectWakeCount`（不暴露 ref/deadline、不参与 reaper 判活） | 现状 `rowAutoDetail` 对 `live:false` 返回 null、`describeSession` 无 pid 直接 `no-pid`（`auto-status.mjs:435`、`contract.mjs:185`），hub 对离线等待箱完全盲；但 Q1 冻结「hub 只经 contract 读、输出不变」，此改动属 additive 契约扩展，需双方新裁定。若只做 plugin waker，可先不做。 |
| **Q6** | reap 前通知 / reap 后自动拉起归谁？ | **hub 不新增 push/拉起；plugin 常驻 waker 轮询为主，可选订阅既有 `GET /v1/events` 的 `session_live{live:false,reason:"reap"}` 加速** | 等待箱/pending 真源与 allowlist/配额都在 plugin；hub 拉起会绕过这些且与多 waker 竞态。hub 已有 `session_live` reason `reap`（`registry.mjs:70-73`），无需改 hub；若用户要求 hub「自动恢复」，需依赖 Q5 并另立独占协调（默认不建议）。 |
| **Q7** | 令牌类型与白名单：是否放宽会话窄令牌？ | **不放宽**：wake 只认主令牌/设备令牌；waker 必须是宿主侧常驻（timer/服务），不得由会话内插件调用 `POST /v1/sessions` | 会话窄令牌白名单是收窄误用/泄漏面（`session-token.mjs:3-18`）；若允许会话内插件唤醒任意会话，易形成 A 唤醒 B、B 唤醒 A 的循环与放大。同 uid 主令牌本地可读，waker 宿主侧读 token 即可。若 peer-agent 确需会话内唤醒，请单列方案与审批（默认 defer）。 |
| **Q8** | 限流/配额与错误体字段归属？ | **plugin 侧保留现有冷却/退避/上限；hub 现有只保留 `maxLive` 429；Phase 2 在 `resumeOnly:true` 路径加 per-session cooldown+全局配额并回 `retryable/retryAfterMs`（仅该路径，不新增端点）** | Q8b 已冻结「仅 `/v1/handoff` 注入 `retryable/retryAfterMs`」（`server.mjs:3999-4003`），不给旧调用加字段以免破现有错误体契约；单 waker 时 plugin 配额足够，多 waker/多端需要 hub 兜底。 |
| **Q9** | 审计字段与健康计数是否扩展？ | **Phase 1 维持 plugin taskboard events（`pump.wake_*`）+ hub log 行（不含 prompt/ref/deadline）；Phase 2 如需 health `wakeAttempts/wakeResumed` 计数再单独冻结词表** | Q10 已冻结 `waiting:boolean`+`expectWakeCount` 与可选 `waitingLive`（`server.mjs:2755-2790`、`test/observability-waiting.mjs`），不暴露 `ref`/`deadline`；新增计数属新观测词表，宜另裁定，避免顺手改协议。 |
| **Q10** | 唤醒目标范围是否扩到普通 mailbox / peer-agent 会话？ | **Phase 1 保持 Q3 冻结范围（仅 taskboard 受管 session 目标 + mailbox pending waiting）；Phase 2 若要扩到 peer/mailbox 会话，需新开裁定并更严 allowlist/防环** | 用户背景提到 mailbox/peer 底层工具；但 Q3 冻结「普通 mailbox 通知不自动唤醒、不按 label 唤醒」。放宽=任意会话唤醒面，需先完成 P0/P1/P3 演练与配额验证。 |
| **Q11** | 是否授权部署/重启 hub 与发版安装 plugin？ | **需用户明确授权**：提交并发布 h1..h5 + h6 文档、安装并重启 hub（或等价受控窗口）；发版/安装 `pi-auto-core 0.4.0` 与 `pi-taskboard`（P-2/P-3/P-4）并设 `PI_TASKBOARD_WAKE_OFFLINE=1`（建议先 shadow/演练再开）。**2026-12-20 裁定**：等 plugin↔hub 唤醒协同机制彻底完成后，由 hub 侧执行 update 脚本（update 会自动拉起中断的会话）；plugin 侧本轮**不重启 hub**（见 `/home/xuqianhui/pi-hub/.pi/plans/keepalive-impl-r1/NOTICE-wake-restart.md`） | 当前 live hub 是旧 0.69.0（缺 D1/H1/H4），plugin 全局缺 wake-offline/by-session，整链在真机零通；不部署则任何协定都只是纸面。此前「hub 暂不重启」授权需被本次新授权覆盖。 |

## 6. 与现有 DECISIONS-R2 的关系（复用 vs 需新开裁定）

**可直接复用的冻结口径（不改）**
- **Q3**：唤醒入口 = `POST /v1/sessions {id,cwd}` resume（不注 prompt、不传 boot）；权限主/设备令牌、窄令牌 403；未知 id 先 GET 预检；429/409 自退避；唤醒方 = plugin pump（默认关、opt-in）；不按 label、不唤醒 boot/handoff/ended/inactive；Phase 1 不新增 hub lifecycle 端点。→ 本文 Phase 1 完全沿用。
- **Q1**：waiting 双轨 additive（by-session 为离线真源；hub 只经 contract 读，不直接读盘）→ 本文职责表沿用；Q5（离线可见性扩展）是新开项。
- **Q2 / Q6**：`source` 词表 `mailbox|taskboard`、`notify.deferred`、mailbox pending 7d deadline、`queuedAt+7d` → 唤醒候选的「真实 pending」定义沿用。
- **Q4 / Q5**：等待/展示/回收同口径（`WAITING_GRACE_MS=30min`、null-deadline 30min、stale 优先级、`keepAlive=true` 永久豁免、H1 waiting deadline 不混入 timer/bg 5min）→ 属 P0 部署项，不重开语义。
- **Q7**：`pi-mailbox` pin 0.14.0、docs 清理 → 属 P0 部署/文档。
- **Q8**：handoff 幂等键拆 `relation:stopOld`、`old_busy retryable:false`、错误体词表（429/5xx `true+retryAfterMs`，其余 4xx `false`，仅 `/v1/handoff`）→ 本文错误处理沿用；在 `resumeOnly:true` 路径要 `retryable/retryAfterMs` 需在 Q1 新裁定里明确扩展（不污染旧调用）。
- **Q9**：`relation=handoff && stopOld:false` 维持现状、`handoff_relation_conflict`/`invalid_relation_stopold` 仅 reserved → 与 wake 无关，沿用。
- **Q10**：观测字段冻结 `waiting:boolean` + `expectWakeCount:number`（行/`session_live`/admin；`/v1/health.waitingLive` 可选；不暴露 `ref`/`deadline`、不改 `liveByLiveness` 键、不升 protocolVersion）→ 本文 Phase 1 响应/审计沿用；Phase 2 的 wake 计数/离线观测属扩展，需新裁定。

**需新开裁定（与 DECISIONS-R2 冻结口径有冲突或未覆盖）**
1. **Q1**：`resumeOnly:true` 为 `POST /v1/sessions` 的 additive 可选字段，**不新增端点**（Q3「不新增 hub lifecycle 端点」冻结口径仍成立；不传字段的旧客户端不变）。Phase 2 在该字段路径上加硬拒/限流时，若涉及 `inactive` 不清、`handedOffTo` 409、错误体 `retryable/retryAfterMs` 等语义变化，仍需按下方 Q2/Q3/Q8 新开裁定。
2. **Q2**：wake 不清 `inactive` 标记（Q3 未覆盖；现行 resume 会清 `sessions-inactive.json`，`server.mjs:3175-3176`）。
3. **Q3**：`resumeOnly` 路径对 `handedOffTo` 的硬拒（Q3 只说「不唤醒」，未规定 hub 端拒收；Phase 1 由 plugin 拒绝）。
4. **Q4**：子会话识别由 hub 增强（Q3 已核现状 `childSessions` 进程内，但未规定是否需更强硬拒）。
5. **Q5**：离线 waiting 可见性扩展（Q1 冻结「describeSession 输出不变 / hub 不读盘」；需 additive 契约 + 非 live 行观测）。
6. **Q6**：reap 通知/自动恢复归属（Q3 归 plugin；若要 hub 主动拉起须新裁定）。
7. **Q7**：窄令牌是否新增 wake 路由（当前冻结「别擅自放宽」；建议维持不放宽，若 peer 需要则新裁定）。
8. **Q8**：错误体 `retryable/retryAfterMs` 扩展到 `resumeOnly:true` 路径（Q8b 冻结仅 `/v1/handoff`；仅在 `resumeOnly` 路径 additive，不传 `resumeOnly` 的旧调用不变）。
9. **Q9**：wake 审计/健康计数字段（Q10 未包含；需冻结词表与「不暴露 ref/deadline/prompt」）。
10. **Q10**：唤醒目标范围扩到普通 mailbox/peer 会话（与 Q3 冻结范围冲突，默认不扩）。
11. **Q11**：部署/重启 hub 与发版安装 plugin 的新授权（覆盖「hub 暂不重启」旧授权）。

## 7. 附：本协定引用的关键实证锚点

- resume 语义/权限/幂等/错误体：`src/server.mjs:3141-3184`、`src/registry.mjs:266-283`、`src/session-token.mjs:13-18,55-58`、`src/server.mjs:2610-2612`、`src/server.mjs:3992-4004`。
- 列表/单条/血缘/子会话：`src/server.mjs:1005-1075,2942-2985,3211-3230`、`src/server.mjs:907-922,1111-1124`、`src/server.mjs:2019-2045`。
- 判活/waiting/回收/渲染同源：`src/auto-status.mjs:172-300,417-442`、`src/registry.mjs:70-113,158-234,346-389`、`src/server.mjs:972-990,2089-2133,2157-2185,2370-2378,2683-2694,2755-2790`。
- lease / 重启恢复 / 邮箱：`src/server.mjs:3727-3733`、`src/admin.mjs:492-540`、`src/session-owner.mjs:396-425`。
- 运行态错位与插件缺口：`evidence/hub-wake-audit.md` §4（installed 0.69.0 vs 本地工作区；live API 缺 `waitingLive`/`waiting`/`expectWakeCount`；全局 taskboard 无 `wake-offline.mjs`；`taskboard-pump.service` 无 `PI_TASKBOARD_WAKE_OFFLINE`；`waiting/by-session`/`mailbox/pending` 空；`pump.wake%` events=0）。
