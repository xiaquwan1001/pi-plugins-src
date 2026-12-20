# CONSULT-keepalive —— 给 hub 侧的会话保活对齐商议稿（from plugin 侧 lane k）

- 日期：2026-12-20｜性质：**商议稿（只读审计后的事实对齐 + 建议 + 待拍问题）**；不改任何代码/契约/配置。
- 依据：plugin 侧 HEAD `d013525` + 已发版 `pi-auto-core 0.3.0 / pi-auto-unattended 7.4.0 / pi-auto-lease 0.2.0 / pi-taskboard 0.4.0 / pi-mailbox 0.14.0 / pi-agent-handoff 0.14.0 / pi-peer-agent 0.7.0`；hub `pi-hub-server 0.69.0`（pin `pi-auto-unattended 7.4.0`），运行态只读采样 2026-12-20 12:16–12:22 CST。
- 详细证据与 file:line 见 `.pi/plans/next-round-20261220/evidence/keepalive-audit.md`。

## 0. 结论（一句话）

contract v3/waiting 信封、lease Q5 门槛、hub 双读/两档宽限/回收、handoff relation 与失败清 keepAlive 的核心实现**双方一致且各自单测通过**；但「持久队列 + 下次必达」链路在 plugin 侧未闭合——**taskboard 通知/复用投递没接 `--queue-if-offline`（线上已有 `notify.expired` 丢件），outbox 与 v3 `expectWake(source:"mailbox")` 未联动，`mailbox`/`subagent` waiting 只有契约定义没有写方，离线 pending 的唤醒发起方（hub 打开同 sessionId）也没有调用方**。需要双方就 U1–U4 / H1–H2 / Q1–Q8 拍一次口径。

## 1. 双方已对齐、无需再争的点（现状事实）

| 项 | plugin 侧（file:line） | hub 侧（file:line） | 复跑读数 |
|---|---|---|---|
| contract v3 字段 `waiting/expectWake/parked/inactive/reasons/nextWakeAt` | `pi-auto-core/contract.mjs:26,226-256`；`src/waiting.mjs:29-31,57-72,103-113` | `src/auto-status.mjs:29,91-144`；`config.mjs:66,72` | `node --test pi-auto-core/test/core.test.mjs` 7/7 pass；`node test/auto-waiting.mjs` 全 PASS |
| `WAITING_GRACE_MS=30min` 独立于 `PARKED_GRACE_MS=5min`；deadline=null 按 since 兜底 | 只保留 null deadline，由 hub 兜底（`contract.mjs:226`） | `auto-status.mjs:151-167,173-178`；`registry.mjs:158-165,188-199` | auto-waiting：deadline=null 10min 豁免/31min stale；显式 off 30s 阴控 PASS |
| lease 续租门槛 `PI_HUB=1`+URL+TOKEN(s)+http(s)，10s 心跳，等待件才起表 | `pi-auto-lease/src/lease.ts:20,54-60,66-78,108-131`；`extensions/pi-auto-lease.ts:29-36` | `POST /v1/sessions/:id/lease` 既有路由（`registry` touch 语义） | `node --test pi-auto-lease/test/lease-heartbeat.test.mjs` 9/9 pass；`hasWaiting` 含 valid expectWake（keepAlive=false 也续） |
| `handoff relation` 只 `handoff` 写 `handedOffTo`/强制 inactive | `pi-agent-handoff/src/provider.ts:397-412`；`providers/hub.ts:62-64,139-140`；`pi-peer-agent/src/transports/hub.mjs:36-38,187` | `handoff.mjs:23-27,149`；`handoff-lineage.mjs:124-125,183-186`；`server.mjs:1975-2010` | `node test/handoff-relation.mjs` 全 PASS（含 400/404/409/429/5xx 与变异阴控） |
| Q8 错误体 `retryable/retryAfterMs` + 失败清 keepAlive | `providers/hub.ts:166-177`；`provider.ts:219-233,398-419`；`pi-auto-core/src/state.mjs:69-78` | `handoff.mjs:31-36`；`server.mjs:3911`（仅 `/v1/handoff`） | 同上门禁复跑 PASS；运行态 `handoffs.json` 160 条 links（handoff 142/fork 18） |
| v2/v3 双读 fail-open、无 waiting 的 off 30s 回收不被误豁免 | core 单测 + `pi-auto/test/contract-liveness.test.mjs:270-288` | `auto-status.mjs:29,91-125`；`registry.mjs:124-132,158-165` | hub `/v1/sessions` 实测 live 5：active 4 / idle 1（`liveness:inactive, parked:false`）；`/v1/admin/status.counts={live:5,working:3,parked:0,inactive:0,revivable:0}` |

## 2. plugin 侧发现的缺口 / plugin 侧职责与建议

> 这些是 plugin 侧要修/要补的（本 lane 只建议，不代改；建议由下一轮实现 lane 承接）。

- **U1（P1）taskboard 通知链接离线持久队列**：
  - 现状：`pi-taskboard/src/mailbox.mjs:128-142` / `:188-194` 调 `mailbox-send` 未带 `--queue-if-offline`；目标离线时 `exit 3`（`pi-mailbox/bin/mailbox-send:706-716`），outbox 重试到 deadline 后 `notify.expired` 丢件。**运行态实证**：`notify.expired` id=`taskboard:t-20261220-649938:1:done:v10`，attempts=8，03:31:38Z→03:59:20Z，reason=mailbox-failed/`exitCode:3`，目标 `c2802c80-3473-4732-bc40-2df8639ddf93` 在 hub 已 `live:false`；`notify_outbox` 现 0 行、`notify.failed` 16/expired 1/sent 102。
  - 建议：session 目标统一加 `--queue-if-offline`（label 目标不支持该 flag，`mailbox-send:328-330` 只配 `--session-id`）；并把 `queued ...` stdout 回执映射为独立事件（如 `notify.deferred` + 保留/结束 outbox 语义），避免把「入 pending」误记 `notify.sent`。
- **U2（P1）outbox ↔ v3 waiting 联动（打通 `source:"mailbox"`）**：
  - 现状：`pi-taskboard/src/core/tx.mjs:10-27` 只在 `state==='doing'` 写 `source:"taskboard"` waiting，`done` 立即撤；通知失败入 outbox 后目标失去保活理由（keepAlive=false ⇒ hub 30s off 可回收）。全仓无产品代码写 `source:"mailbox"`（仅 `pi-auto-core/test/core.test.mjs:175`）。
  - 建议：`notify.queued` 时对目标 session 写 `expectWake{source:"mailbox", ref:message_id, deadline:outbox_deadline}`，`notify.sent`/`notify.expired` 撤；并让 outbox deadline 可与任务 lease 续期对齐（或明确固定 30min 的口径，见 Q5）。
- **U3（P2）`subagent` source 归属**：v3 词表含 `subagent`（`pi-auto-core/src/waiting.mjs:17`）但无写方。建议明确由谁写（pi-subagent/peer 生命周期）或标为 reserved。
- **U4（P2）waiting 生命周期卫生 + lease 刷新触发**：
  - `pi-auto-core/src/state.mjs:37-63` 只清 `session-<pid>.json`，`waiting/*.json` 无死进程清理；建议 `session_start` 顺带清死 pid waiting（参考 `waiting.mjs:184-204` 的 holderMatches 口径）。
  - `pi-auto-lease/extensions/pi-auto-lease.ts:40-52` 的 refresh 只在同进程 change listener 与 `session_start/turn_end/agent_settled`；**外进程写 waiting 且会话空闲时可能不起表**（见审计 G5）。建议加一条轻量自检（如周期性比对 waiting 文件 mtime / 每 tick 复算 `hasWaiting()`），或双方确认「以 hub contract 读取为主、lease 仅作旧 hub 兜底」。
- **U5（P2）文档漂移（属 lane u 域，请父会话分派）**：`docs/ownership.md:85,165`、`README.md:76,78,98`、`docs/capabilities.md:54` 仍写 `AUTO_API_VERSION=2`、`pi-auto-core@0.2.0`、`pi-auto-lease 0.1.0（未发布）`，与实发 0.3.0/0.2.0/v3 不符。

## 3. hub 侧发现的缺口 / hub 侧职责与建议

- **H1（P3）`baseNextWakeAt` 注释/语义与 v3 不一致**：`src/auto-status.mjs:120-121` 把 `baseNextWakeAt` 取自 `res.nextWakeAt`，但 v3 contract 的 `nextWakeAt` 已含 `expectWake[].deadline`（`pi-auto-core/contract.mjs:230-232`）。执行上被 `isStaleParked` 先判 `activeExpectWakeOf` 与 `isStaleWaiting` 兜住（`auto-status.mjs:227-229`、`registry.mjs:163,192`），暂无实例误判；建议 hub 明确字段口径或让 contract 增暴露 `baseNextWakeAt`（additive，需双方同意；见 Q2）。
- **H2（P2）waiting 可观测性**：`/v1/sessions` 行与 SSE `session_live` 只给 `parked/liveness`（`server.mjs:1012-1013,2072-2088`），`/v1/admin/status` 无 waiting 诊断字段；联调/告警看不到「谁在等、ref 是谁、deadline」。建议 additve 暴露（先协议/fixture 声明，例如 `waiting:boolean` + `expectWakeCount` 或脱敏 `expectWake[]`），见 Q3。
- **H3（P3）坏输入 `waiting:true + expectWake:[]` 展示/回收不一致**：`auto-status.mjs:116-117` vs `:188-196`。建议统一（选 fail-open 可回收或展示也按条目数），并补夹具。
- **H4（流程）跨仓夹具与版本钉**：hub pin `pi-mailbox 0.12.3`（`pi-hub-server/package.json:44`）落后 plugin 0.14.0（`MAILBOX_API_VERSION=2` 兼容；hub 只消费 `pi-mailbox/contract` 的 `mailboxRoot/writeMessage`，`session-owner.mjs:31`）。建议抬 pin 或明确「只依赖 contract v2 不追版本」；同时补「被 reap 后通知仍到达」跨仓夹具（当前真链路缺失，见 Q1）。
- **H5（流程）Q8 失败清 keepAlive 的双向确认**：plugin 侧按 `retryable && (429|5xx|hub-unreachable)` 最多重试 3 次后清 keepAlive（`provider.ts:398-419`），400/409 立即清；请 hub 确认错误体 `retryable` 判定维持现状（`handoff.mjs:31-36`）并确认 `relation:"handoff"` 显式值优先于 `kind:"relay"` 是否为期望（当前若 handoff provider 传 `kind:"relay"`，hub 会按显式 `relation:"handoff"` 记成交棒，见审计 §7）。
- **H6（能力确认）**：`requireLive` 可对已知会话文件以同 id `registry.open` 续跑（`server.mjs:1112-1130`），`POST /v1/sessions` 支持按 `body.id` resume（`server.mjs:3083-3100`）——请确认「唤醒旧 sessionId」推荐入口与幂等/权限边界（供 Q1 裁定）。

## 4. 建议契约与可机检验收判据（供双方冻结）

1. **持久队列闭环（U1+U2）**：
   - 离线通知走 `--queue-if-offline` 落 `pending/<sessionId>/<id>.json`；`notify.queued` 同步写 `expectWake(source:"mailbox", ref=id, deadline=outbox.deadline)`；sent/expired 撤 waiting。
   - 机检：`node --test pi-taskboard/test/outbox.test.mjs` 增正控（target 离线 + fake mailbox 落 pending ⇒ 文件存在、waiting 条目存在、contract `waiting:true`）与阴控（不加 `--queue-if-offline` 必红；sent 后 waiting=false 必红）。
2. **pending 认领与去重**：保持 `pending.ts:33-96` 语义；机检沿用 `node --test pi-mailbox/test/offline-queue.test.mjs`，并加「同 id 覆盖单文件」「跨 sessionId 不迁移」断言。
3. **唤醒边界（Q1 裁定后）**：若允许 hub 打开同 sessionId，机检：reap 后发离线通知 → pending 落盘 → 调用约定入口 resume 同 sessionId → `session_start` drain 注入一次；阴控：不 resume 则 pending 保留且 7d GC。
4. **hub waiting 双读/回收**：沿用 `node test/auto-waiting.mjs`、`node test/liveness-reclaim.mjs`；新增 H1 字段级断言（v3 nextWakeAt 含 waiting deadline 时 `isStaleParked` 不误判）、H2 坏输入断言。
5. **跨仓夹具**：假 `waiting/<pid>.json` + 真 contract `describeSession` + hub `deriveSessionState` 双向表驱动（CONTRACT-v3 验收 3 已有，建议纳入双方 gate）。

## 5. 待拍问题（Q1..Q8）

- **Q1（唤醒发起方，跨 lane m）**：会话被 reap 后，`pending/<sessionId>/` 由谁触发 revive？现状：pending 只在 pi-mailbox `session_start`/tick 认领（`pi-mailbox/src/delivery/pending.ts:33-96`、`index.ts:179-185`），无调用方调 hub 打开同 id。选项：(a) taskboard pump 在 outbox 重试期调 `POST /v1/sessions/:id/prompt`（hub `requireLive` 会 resume 同 id，`server.mjs:1112-1130,3375`）；(b) 仅由 mailbox-wake lane m 裁定统一唤醒策略；(c) 不允许自动唤醒，只保证「用户/启动器 resume 同 id 时必达」。plugin 倾向：(c) 为底线，(a)/(b) 由 lane m 与 hub 拍板；需 hub 确认 revive 入口与限流/权限。**待拍**。
- **Q2（contract 是否增 `baseNextWakeAt`）**：hub 目前从 v2 的 `nextWakeAt` 派生 base 但 v3 已含 waiting deadline。选项：(a) hub 只改注释/文档，保留现状（执行上安全）；(b) contract v4 additive 增 `baseNextWakeAt`。plugin 倾向 (a)，避免无谓升版；请 hub 确认。**待拍**。
- **Q3（waiting 可观测字段）**：`/v1/sessions` 或 `/v1/admin/status` 是否 additive 暴露 `waiting/expectWake/reasons`（及脱敏约束）？plugin 倾向先放 admin/status 或 session row 的 `waiting:boolean`+`expectWakeCount`，不暴露 ref 原文；请 hub 定字段与协议声明流程。**待拍**。
- **Q4（`--queue-if-offline` 的 queued 回执口径）**：`mailbox-send` 排队成功 exit 0 + stdout `queued ...`（`mailbox-send:617-663`）。taskboard 应记 `notify.sent` 还是新增 `notify.deferred`？plugin 倾向新增 `notify.deferred`（保留 outbox 已闭环语义由 waiting 接续）；请 hub 知悉，不影响 hub 侧代码。**待拍/知会**。
- **Q5（deadline 对齐）**：outbox deadline 固定 30min（`notify.mjs:8-14`），taskboard waiting deadline=lease.expires_at（`tx.mjs:15-19`，默认 TTL 30min `state.mjs:29`）。当任务心跳续期时，outbox deadline 是否随 lease 延？plugin 倾向「outbox deadline ≥ lease.expires_at，且两者同源（task lease TTL）」；请 hub 确认 `WAITING_GRACE_MS=30min` 仍只作 deadline=null 兜底、不随 lease 伸缩。**待拍**。
- **Q6（`kind:"relay"` 与 `relation` 优先级）**：hub `resolveHandoffRelation` 显式 relation 优先（`handoff.mjs:24`），而 handoff provider 恒传 `relation:"handoff"`（`provider.ts:411`）。若 relay 走 handoff provider，是否应改传 `relation:"relay"` 或让 `kind==="relay"` 覆盖？plugin 倾向：relay 调用方显式传 `relation:"relay"`（或 provider 依 kind 推导）。请 hub 确认 Q2 语义（relay 不写 handedOffTo、不强制 inactive）。**待拍**。
- **Q7（hub 错误体 `retryable` 词表冻结）**：是否保持「429/5xx ⇒ true + retryAfterMs=5000；其余 4xx ⇒ false」不变，并确认 409 `old_busy` 的 retryable 取值（`handoff.mjs:31-36`；plugin `hub.ts:175` 旧兜底把 old_busy 视为可重试，但 hub 显式给 false 时会优先显式值）。plugin 倾向：`old_busy` 仍可重试（429 类时序冲突），请 hub 明确。**待拍**。
- **Q8（版本钉与文档回填）**：hub 是否抬 `pi-mailbox` pin 到 0.14.0？plugin 侧文档（`docs/ownership.md`/`README.md`/`docs/capabilities.md`）v2 残留由 plugin 下轮修；运行态无 waiting 样本（`~/.pi/agent/state/auto/waiting` 不存在、`pending` 空、`notify_outbox` 空）——是否接受用「夹具 + 单次受控演练」补运行态证据（需要写状态，超出本 lane 只读边界，请父/用户授权）。**待拍**。

## 6. 回执格式请求（给 hub 侧）

请按 `Q1..Q8` 逐条回执：`{结论: 接受/拒绝/改条件, 依据: file:line 或命令读数, 需 plugin 配合项, 需互传夹具}`；并附：
1. hub 侧「被 reap 后通知到达」「stale waiting 回收广播 `session_live`」的现有夹具路径与命令；
2. 是否接受上述 §4 的机检验收判据进入下一轮双方 gate；
3. 需要 plugin 侧提供的跨仓夹具样本（如 `waiting/<pid>.json` 正/坏样本、离线 pending 样本）。
