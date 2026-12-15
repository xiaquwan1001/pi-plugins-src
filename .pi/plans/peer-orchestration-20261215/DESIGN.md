# DESIGN —— 主会话「任务规划 + 并行调度」外派（插件侧方案）

> 只设计、不实现、不提交；本文件只落在 `.pi/plans/peer-orchestration-20261215/`。
> 输入数据：`~/.pi/agent/plans/exec-efficiency-20261215/REPORT.md`（下称 REPORT）；
> 能力边界：`~/.pi/agent/sessions/--home-xuqianhui--/subagent-artifacts/outputs/8bbdcaa8-2d45-44cc-8a9c-071cb62b1196/research.md`（下称 RESEARCH）；
> 冻结口径：`pi-peer-agent/README.md`（SPAWN_API_VERSION=1）、`pi-mailbox/contract.md`（contractVersion=2）。

---

## 0. 结论先行

- **选定形态：新建一个薄编排插件 `pi-orchestrator`**（新包，独立状态根 `<agentDir>/state/orchestrator/**`），
  它**不重造**投递与拉起：拉起走 `spawn_peer_session`（hub `/v1/handoff`），追加投递走 `mailbox-send`
  （`--id` / `--session-id` / `--follow-up` / `--pin`），同仓并行执行体走 `subagent`（`tasks[]` + `async`），
  计时唤醒走 `pi-auto` 的 `auto_timer`/`auto_bg`。对现有三包只提**极少量加法**（首选 0 改动，P2 再加）。
- **两角色 + 两级执行体**：
  1. **主会话（短线）**：只写 goal packet（≤2 KiB）→ 拿指针 + 读 ≤N 行 digest；不碰 worker 的工具结果/thinking/参数。
  2. **编排 peer（orchestrator，平级会话，长命但有轮换上限）**：把 goal 拆成任务 DAG、落账本、按预算并行派发、
     校验结果、把结果压成 digest 回主会话。它是"规划器 + 调度器"，重上下文活在这里。
  3. **执行体**：同仓并行用 `subagent`（异步、并发上限 4、结果天然只回摘要给父=编排 peer）；跨仓/需 `pi --resume`
     的活用 `spawn_peer_session` 拉平级 peer（结果经 `pi-orch` 落账 + `mailbox-send` 回编排 peer）。
- **为什么是 peer 而不只是 subagent**：见 §1。一句话——subagent 不能给目标项目留下可 resume 的平级 agent
  （会话归档在父项目下，`pi-peer-agent/README.md:13-15`），也不加载 ambient 扩展、收不到 mailbox（RESEARCH §1）；
  而 peer 是"另一个对等 pi 进程"，可跨仓、可长期挂账、可被 `mailbox-send --session-id` 钉实例续话。
  反过来同一仓内的并行 worker 用 subagent 更便宜（有 `tasks[]`/concurrency/async 唤醒/stop），不该浪费稀缺 peer 槽。
- **并发预算硬边界**：hub `MAX_LIVE` 默认 3（**用户已裁定可抬高**，见 §8；运行时现读，不硬编码）、peer-agent 同 cwd 活 peer ≤2、全局 4 次/小时、depth ≤2；
  subagent `maxTasks=8 / concurrency=4 / globalConcurrencyLimit=20 / depth=2`（RESEARCH §3）。
  即便 `MAX_LIVE` 抬高，同仓并行仍优先下沉 subagent（编排自限并发 3，给主会话留 1）；peer 槽留给跨仓/需 resume 任务。

---

## 1. 为什么用 peer，以及 peer vs subagent 分工

### 1.1 数据先说话

- 主会话 18,723M token / 126,025 轮；子代理 11,711M（35.2%）——**子代理已经在干活，不是没用**（REPORT §1）。
- 瓶颈是**主会话串行**：95.1% 的轮次 ≤1 个工具调用；2816 次 `subagent` 里只有 34 次用了并行 `tasks[]`；
  `spawn_peer_session` 全期 6 次（REPORT §5）。
- 主会话**被自己的长上下文拖**：首轮 ctx 中位 14.5k → 末轮中位 152k（p90 314k，max 484k）；
  system+tools 只占最终加权 9.4%，**会话增长占 90.6%**；增长里 toolResult 50.3%（bash 占其 81.8%）、
  thinking 25.0%、toolCall 参数 22.6%（REPORT §4）。
- ≥200k 的 333 个主会话（32.6%）吃掉 73.4% 主会话 token；中位 108 轮/会话（REPORT §4）。
- 无人值守会话 235 个（23%）消耗 34.7% 主会话 token（REPORT §5）——这批最适合无人值守编排。

⇒ 要改的不是"多派子代理"，而是**把"规划 + 调度 + 等结果 + 汇总"从主会话搬走**，
并且**让搬走后的编排者也不要变成第二个长上下文主会话**（靠盘上账本 + ≤N 行 digest 约束）。

### 1.2 分工矩阵（不可互换）

| 维度 | 编排 peer（orchestrator） | 执行 peer（跨仓/可续） | subagent（同仓并行 worker） |
|---|---|---|---|
| 是什么 | 平级 pi 进程（hub 拉起） | 平级 pi 进程 | 子会话（归档父项目会话目录） |
| 跨仓 | 建议**固定在主会话 cwd**（1 个全局调度台） | ✅ 唯一正确选择（`pi-peer-agent/README.md:13-15`） | ❌ cwd 只改子进程工作目录，不留目标项目可 resume agent |
| 可被 `pi --resume`/hub attach | ✅ | ✅ | ❌ |
| 收 mailbox / ambient 扩展 | ✅（hub 默认 `extensionsMode=all`） | ✅ | ❌（子代理默认不加载 ambient 扩展，RESEARCH §1） |
| 并行机制 | 派发编排（自己不直接跑重活） | 单会话串行 | `tasks[]` 并行数组 + `concurrency=4` + async 完成唤醒父 |
| 上下文成本 | 只读账本/摘要（受 §4 预算约束） | 自己承担自己工具结果（可能很大） | 自己承担工具结果；只回摘要给父 |
| 结果回传 | 写 digest + `mailbox-send` 回主会话 | `pi-orch result` 落结果 + `mailbox-send` 回编排 peer | 宿主原生完成唤醒 + 返回值进父上下文 |
| 配额/闸 | 1 hub 槽 | 同 cwd ≤2 / 全局 4 次/小时 / hub 剩余槽 | 并发 4 / 全局 20 / depth 2 |
| 适合 | 拆解、依赖图、预算、裁决 | 跨仓改代码、需要长期会话/多轮追问、要留痕 agent | 同仓独立子任务、并行读/改/测/调研 |

**一句话选型规则（写进编排 peer 的 promptGuidelines）**：
- 任务 `cwd` ≠ 主会话项目根，或任务需要"以后还能 resume 那个项目的 agent" ⇒ `peer`；
- 同仓、单轮可交付、结果可摘要 ⇒ `subagent`（批量 `tasks[]` 并行走，不再一次一个）；
- 需要人裁/超预算/依赖外部凭据 ⇒ 不派，进 digest 的 `blocked:` 行。

---

## 2. 现状缺口逐条封堵（问题 → 方案）

| 现实缺口（RESEARCH §3） | 本设计怎么堵 |
|---|---|
| 无任务队列 | 账本 `state/orchestrator/**` 的 task 状态机（§3.1）+ `queued` + 依赖满足判定 + 优先级/FIFO |
| 无 taskId↔会话/结果关联 | `taskId` 稳定键；`dispatch.target={runId/sessionId/pid}`；`dispatch.idempotencyKey=<taskId>:<attempt>`；mailbox `--id` 直接用它 |
| 无回执/ack | **写侧回执不冒充消费回执**：`delivered` 只代表投递落盘/`spawn` 成功；`ack` 由 worker 的 `result.json`（或 peer 扩展 `agent_end` 兜底捕获）产生；没有 result 就是没 ack |
| 无完成回传与结果汇聚 | worker 写 `tasks/<id>/result.json`（唯一结果真源）+ best-effort `mailbox-send --id result:<taskId>:<attempt> --follow-up` 唤醒编排 peer；编排 peer `tick` 扫盘兜底；聚合后写 `digests/<goalId>/<seq>.json` 并发 `mailbox-send` 回主会话 |
| hub `maxLive` 默认 3（已裁定可抬高） | 运行时现读 `maxLive`（settings / env），`live.hubSessions` 现算剩余槽；无槽 ⇒ 任务留 `queued(reason=budget:hub_live)`，不硬撞 429 |
| 同 cwd 活 peer ≤2 | 编排 peer 与主会话同 cwd 时不再同 cwd 拉第二个 peer；同仓并行一律 subagent；跨仓 peer 按目标 cwd 各自 ≤2（通常 ≤1） |
| 4 次/小时 spawn 配额 | 读 `state/session-spawn/audit.log` + ledger `spawns/` 现算本小时已用（与 peer-agent 同口径）；配额紧时把可同仓任务改派 subagent，跨仓任务排队并在 digest 报 `budget:peer_hour` |
| subagent concurrency=4 / depth=2 | 编排自限并发 3（留 1 给主会话临时用）+ 每 goal `maxParallel` 上限；任务 DAG 深度 ≤2，不做递归派发（peer-agent 子进程不注册 `spawn_peer_session` tool） |
| `steer` 会打断当前 turn | 任务投递、结果回传、digest 回传**一律显式 `--follow-up`**（等本轮收尾），不裸用默认 `steer`；message 内不写 `deliverAs` 字段外的语义 |
| peer 不能带 labels/env（`envInjection:false`） | 不做标签寻址：靠 ledger 记 `sessionId` + `mailbox-send --session-id`（实例钉）与 `--pin`；任务身份写在正文标签 `【pi:orch:task】` 里 |
| 无读侧幂等查询 | attempt 级幂等键作 mailbox `--id`（读方 24h 台账去重）；`result` 写入做 attempt CAS（重复/过期 attempt 被拒留证） |
| 失败/重试/超时 | §3.3：租约 + deadline + 可重试分类 + 重试前防重复执行判据 + 超时不死等 |

---

## 3. 账本 schema、状态机与协议

### 3.1 账本（唯一写者：`pi-orchestrator` 包的多进程；多进程只靠原子写 + CAS 文件锁）

```
<agentDir>/state/orchestrator/
  goals/<goalId>.json            # 主会话下发的目标包（≤2 KiB 原文 + 预算）
  tasks/<taskId>.json            # 任务记录（状态机实体）
  tasks/<taskId>/result.json     # worker 结果（唯一结果真源，attempt CAS 写一次）
  briefs/<taskId>.md             # 派给 worker 的自包含 brief（落盘，正文只放指针）
  digests/<goalId>/<seq>.json    # 已回传主会话的摘要（SSOT，可重发）
  orchestrators.json             # cwd -> {sessionId,pid,lastSeenAt}（编排 peer 名册，仅供恢复）
  audit.log                      # JSONL：每次状态迁移/派发/失败/重试一行
```

与既有所有权边界不冲突：`state/session-spawn/**` 唯一写者仍是 `pi-peer-agent`，`mailbox/**` 唯一写者仍是
`pi-mailbox` 与 `mailbox-send`；本包**只读**它们、**只写** `state/orchestrator/**`（沿用 `docs/ownership.md` 的 G2 口径）。
原子写统一走 `pi-plugin-kit` 的 `writeJsonAtomic` / `rotateLogUnique`（不手写 `writeFileSync+renameSync`）。

**Goal 记录**

```jsonc
{
  "protocolVersion": 1,
  "goalId": "g-20261215-<rand8>",
  "main": { "sessionId": "…", "pid": 1234, "cwd": "/abs/path" },
  "objective": "≤2000 字符原文（从主会话工具参数落盘，不复制会话历史）",
  "constraints": ["不要 push", "只改 pi-mailbox/**"],
  "acceptance": ["npm test -w pi-mailbox 绿"],
  "budget": { "maxMinutes": 60, "maxTasks": 16, "maxParallel": 4, "maxDigestLines": 12 },
  "createdAt": "2026-12-15T…Z",
  "state": "open"            // open | running | complete | failed | cancelled
}
```

**Task 记录**

```jsonc
{
  "protocolVersion": 1,
  "taskId": "g-…-t03",          // 稳定，直接作 mailbox --id 前缀与目录名
  "goalId": "g-…",
  "title": "≤80 字符",
  "kind": "subagent | peer",
  "role": "researcher | worker | reviewer",
  "deps": ["g-…-t01"],          // 依赖 taskId；空=立即就绪
  "priority": 5,                // 越大越先；同优先级 FIFO
  "spec": {
    "briefPath": "/abs/…/briefs/g-…-t03.md",
    "briefSha256": "…",
    "acceptance": ["…"],
    "writeScope": ["pi-mailbox/src/**"]   // 互斥域提示，供编排裁决
  },
  "target": { "cwd": "/abs/repo", "transport": "subagent|hub" },
  // 派发后填：
  "dispatch": {
    "attempt": 1,
    "idempotencyKey": "g-…-t03:a1",
    "deliverAs": "followUp",
    "sentAt": "…Z",
    "runId": "…", "sessionId": "…", "pid": 2345,   // 按 transport 填对应字段
    "mailboxFile": "<mailbox inbox 文件名>"          // 仅追加投递路径有
  },
  "budget": { "deadlineMs": 1200000, "maxAttempts": 2, "maxSummaryChars": 600 },
  "lease": { "holder": "orch:<sessionId>", "acquiredAt": "…Z", "expiresAt": "…Z" },
  "state": "proposed",
  "result": null,               // { path, status, summary, sha256, verification }
  "lastError": null,            // { class, reason, retryable, at }
  "timestamps": { "proposedAt": "…", "queuedAt": "…", "deliveredAt": "…", "submittedAt": "…", "finishedAt": null }
}
```

**Result 信封**（worker 经 `pi-orch result submit` 或扩展兜底写入；命中字段校验才落盘）

```jsonc
{
  "protocolVersion": 1,
  "taskId": "g-…-t03",
  "attempt": 1,
  "status": "done | blocked | failed",
  "summary": "≤600 字符、≤6 行（超出截断并校验告警，不整条拒）",
  "evidence": ["cmd: npm test -w pi-mailbox", "file: pi-mailbox/test/x.test.mjs:42"],
  "artifacts": ["/abs/path/log.txt"],
  "checks": { "gate": "pass | fail | skip", "cmd": "…" },
  "verification": "worker-submitted | auto-captured",   // auto-captured 见 §5 兜底
  "submittedBy": "pi-orch@<pid>",
  "submittedAt": "…Z"
}
```

### 3.2 状态机（合法迁移白名单，非法迁移抛错并写 audit）

```
proposed ──(deps 就绪, 入队)──▶ queued ──(预算 OK, 拿租约)──▶ leased
  leased ──(spawn/投递成功)──▶ delivered ──(收到 result)──▶ submitted
  leased ──(spawn/投递失败, retryable=false 或 attempts 耗尽)──▶ failed
  leased ──(失败, retryable=true 且 attempts<max)──▶ queued
  delivered ──(deadline 到, 无 result)──▶ timed_out
  delivered ──(deadline 到, retryable 且安全)──▶ queued
  delivered ──(worker 报 blocked)──▶ blocked
  submitted ──(校验通过)──▶ done | blocked | failed
  submitted ──(校验失败/attempt 不符)──▶ failed 或 ignored（改 audit，不覆盖 result）
  any non-terminal ──(goal cancel)──▶ cancelled
```

约束：
- **终态**：`done | blocked | failed | timed_out | cancelled`；只有编排 peer 改 task 文件（worker 只经 CAS 写 `result.json`）。
- `queued` 记录 `queueReason`：`deps` / `budget:subagent_conc` / `budget:peer_cwd` / `budget:hub_live` /
  `budget:peer_hour` / `budget:goal_parallel` / `retry_backoff`。
- `delivered` 才计 `deliveredAt`；`submitted` 仅由 `result.json` 出现触发（**投递成功 ≠ 完成**）。
- 每次迁移追加 audit 一行：`ts, goalId, taskId, from, to, attempt, reason, actorSessionId`。

### 3.3 投递协议（复用现有通道，零新协议字段）

**任务下发（编编排 peer 或主会话 → worker）**

- 给**新 peer**：`spawn_peer_session({cwd, kickoff, goal, source:"tool"})`，kickoff 内是任务信封（≤32 KiB，含任务标签、
  结果提交命令、返回地址=编排 peer sessionId）；**kickoff 即首条消息，不再 mailbox-send 第二份**（复用 §8 spawn-on-miss 同理）。
  不设 `reuseLive:true`（它可能命中同 cwd 无关的手开会话；编排复用只认 `orchestrators.json` 里的 `sessionId`）。
- 给**已在账的 peer / 复用会话**：`mailbox-send --session-id <sid> --id <taskId>:<attempt> --from pi-orchestrator --follow-up <text>`。
  `--pin` 默认开 ⇒ `/new` 换实例的旧件被 `wrong-instance` 扣下，不会错投给新实例（contract.md 语义 10）。
- 给 **subagent**：`subagent({async:true, tasks:[{agent, task, label, cwd?}]})`，`task` 文本首行就是 `【pi:orch:task】 id=… attempt=…`；
  `runId` 回填 `dispatch.runId`；`label` 用 `taskId`（易对账）。

**结果提交（worker → 账本 + 通知）**

1. worker（subagent 由 brief 指令；peer 由 brief + 扩展兜底）运行：
   `pi-orch result submit --task <id> --attempt <n> --file <json|-> [--summary …] --json`
   → 校验 → `tasks/<id>/result.json`（O_EXCL/attempt CAS）→ audit。
2. 通知编排 peer：`mailbox-send --session-id <orchSessionId> --id result:<taskId>:<attempt> --from pi-orchestrator --follow-up "【pi:orch:result】 <taskId> <status> <≤200 字摘要>"`。
   通知**best-effort**：失败只记 audit；编排 peer 的 `tick`（由 `auto_timer` 每 5 分钟或下一条消息触发）扫盘兜底。

**摘要回主会话（编排 peer → 主会话）**

- 编排 peer 在"有新终态结果 且（全部终态 或 距上次 digest ≥5 分钟 或 出现 blocked/failed）"时生成 digest：
  写 `digests/<goalId>/<seq>.json`，再
  `mailbox-send --session-id <mainSessionId> --id digest:<goalId>:<seq> --from pi-orchestrator --follow-up <≤N 行文本>`。
- digest 形状（N 默认 12，每行 ≤140 字符，总 ≤2.5 KiB）：

```
【pi:orch:digest】 goal=g-… seq=2 state=running(3/5)
- t01 done: <一行摘要> [artifacts: /abs/log.txt]
- t02 blocked: 需要 <一件人事> | evidence: <cmd>
- t03 running: <开始时间> elapsed 12m
next: <一句话或 无>
ledger: /home/…/state/orchestrator/goals/g-….json
```

- 主会话**只保留指针**：digest 里的 `ledger:` 路径 + goalId；要看细节自己按需 `pi-orch task show <id>`（≤20 行）。
- 不用 `pi.sendMessage` 跨进程（做不到）；主会话侧收到的是 mailbox 用户消息（起一轮），因此**必须合并批量**（不逐任务唤醒）、
  `--follow-up`（不打断主会话当前轮）、`--id` 幂等（重发不重复起轮）。

**幂等与去重分工（不造第二张表）**
- 投递去重：mailbox `--id`（读方 24h 台账）+ mailbox `--session-id` 实例钉 + peer-agent hub 10 min 幂等；
- 账本幂等：`dispatch.idempotencyKey` 只是账本自己的"这 attempt 派过没有"字段，**不参与** mailbox/hub 的幂等判定。

### 3.4 并发预算与背压

记 `slot()` 为每次 `tick` 现算（不缓存）：

| 资源 | 上限来源 | 本设计取值/算法 |
|---|---|---|
| hub 活会话 | `MAX_LIVE` 默认 3（`pi-hub/src/config.mjs:52`，可被 settings 改；**已裁定可抬高**，建议配到 6，待实施时改 hub settings） | `hubAvail = maxLive - liveHubSessions`（`maxLive` 运行时现读）；编排 peer 自己算 1 个槽占位，须 `hubAvail ≥ 1` 才拉新 peer |
| 同 cwd 活 peer | `PI_SPAWN_MAX_PEERS_PER_CWD=2` | 同 cwd 只允许 1 个编排 peer，不拉同 cwd 执行 peer；跨仓 peer 每 cwd ≤1（留 1 缓冲） |
| peer spawn 频率 | `PI_SPAWN_MAX_PER_HOUR=4`（读 ledger） | `peerHourAvail = 4 - spawnsLastHour`；耗尽 ⇒ 同仓任务改 subagent、跨仓任务 `queued(budget:peer_hour)` |
| subagent 并发 | 每会话 `concurrency=4`，全局 20，depth 2 | 编排自限 **≤3 并发**（给主会话留 1）；每 goal `maxParallel` 再取小；同时批量提交 `tasks[]` 而不是逐个 |
| 账本队列 | 防堆积 | 每 goal `maxTasks=16`；每个编排 peer `queued ≤32`；超限拒绝新 goal（工具返回明确原因） |

**背压语义**：槽满不是失败——任务留 `queued` 并写 `queueReason`，编排 peer 在下一次 `tick`
（任一 worker 完成唤醒 / `auto_timer` 5 min / 新结果通知）继续派。`too_many_live` / `prompt_rejected`（retryable）
同样先回 `queued` 退避 60s，不写失败。

### 3.5 失败 / 重试 / 超时

- **失败分类**（`lastError.class`）：
  - `spawn`：peer-agent 返回 reason（`too_many_live`/`prompt_rejected`/`hub_unreachable` 可重试；
    `quota`/`too_many_peer`/`depth_exceeded`/`cwd_not_allowed` 不可重试，转排队或 `failed`）；
  - `delivery`：mailbox-send exit 3/4（无匹配/写失败）；exit 3 且实例不在 ⇒ 按 `failed`/重拉；
  - `execution`：worker 报 `failed`（可重试由 brief 的 acceptance 决定，默认 `maxAttempts=2` 只对 subagent 自动重试）；
  - `timeout`：deadline 到未提交；
  - `invalid_result`：result JSON 校验失败/attempt 不符。
- **超时**：`leased` 租约 = min(5 min, deadline)，拿不到投递就过期回收槽；`delivered` 后按 `deadlineMs`（默认 subagent 20 min、
  peer 60 min）判 `timed_out`。
- **防重复执行（重试的安全闸）**：
  - subagent：`subagent_stop(runId)` 确认停止后再用新 attempt 重派（若宿主提供；拿不到就只标 `timed_out`，不自动重试）；
  - peer：**不 abort 别人的会话**（冻结口径）。只有 presence/`hub state` 证明该 session 已空闲或已消失，才允许新 attempt
    重派；否则只标 `timed_out` 并在 digest `blocked:` 行请主会话/人裁。
  - 任何重试都用**新 attempt 的新 `id` 后缀**（`<taskId>:a2`），旧 `result.json` 保留（attempt 低位不覆盖高位）。
- **编排 peer 自身挂掉/上下文满**：账本是 SSOT；主会话下次 `delegate_goal` 或 `orch_status` 发现
  `orchestrators.json` 指向的 session 不在了 ⇒ 重拉一个新编排 peer（kickoff 带 goalId 指针），新会话第一步
  `pi-orch recover --goal <id>` 重建现场（扫描已派任务、未过期租约、已有 result），**不重投已 delivered 的任务**。
  编排 peer 自身 ctx 到交接线 **35–40%**（与 pi-auto/主会话同口径，规则 23）或超过 digest 轮数上限 ⇒ 主动用 `session_handoff`/新 peer 轮换，把账本指针交出。

---

## 4. 主会话如何保持短上下文（+ 成本估算）

### 4.1 主会话只做三件事

1. `delegate_goal({objective ≤2KB, cwd?, constraints?, acceptance?, budget?})`
   → 插件写 `goals/<goalId>.json`、确保编排 peer、投递；
   **返回值只有 2–3 行**：`goalId`、`orchestrator sessionId`、`ledger 路径`（≤200 字符）。工具结果不进 worker 的任何原始输出。
2. 收到 ≤N 行 digest（§3.3），合并后才进上下文；主会话的下一步通常是"收尾"或"追加一句约束"（再次 `delegate_goal` 同一 goal 增量）。
3. 需要细节时**按需** `pi-orch task show <taskId> --lines 20` / 读 `artifacts` 指定文件，而不是把结果全量拉进上下文。

### 4.2 规划器输出（编排 peer 的规划轮，落盘不进主会话）

严格 JSON DAG（`pi-orch plan --goal <id> --file <dag.json>` 校验）：
```jsonc
{ "tasks": [
  { "id": "t01", "title": "…", "kind": "subagent", "role": "researcher",
    "cwd": "/abs/repo", "deps": [], "priority": 5,
    "brief": "自包含 ≤8 KiB：背景/绝对路径/做什么/怎么验收",
    "acceptance": ["…"], "writeScope": ["…"], "deadlineMs": 1200000 }
] }
```
硬闸：`tasks ≤ goal.budget.maxTasks`（默认 16）、DAG 深度 ≤2、task id 前缀 `tNN`、brief 非空且 ≤32 KiB（peer）/ ≤12 KiB（subagent）、
`peer` 任务的 `cwd` 不能是主会话项目根（同仓走 subagent；除非有明确理由并记 `justification`）。

### 4.3 上下文成本估算（基于 REPORT 数字的算术，非新测量）

- **现状（p50 主会话）**：首 ctx 14.5k → 末 ctx 152k，中位 108 轮；增长占最终加权 90.6%，其中
  toolResult 50.3%（bash 占其 81.8%）、thinking 25.0%、toolCall 参数 22.6%。
  线性增长近似下，单会话累计输入约为 108 × (14.5k+152k)/2 ≈ **9.0M tokens**（示意量级；REPORT 的 18.7B 含 1022 会话）。
  关键不是单条 toolResult 大小，而是**复利**：第 t 轮插进来的工具结果在后 N−t 轮每轮都被重读
  （108 轮中位 ⇒ 中途结果平均被重读 ~54 次；即便 98.1% 命中缓存，也仍计入 input token 与上下文长度）。
- **方案后（同一类任务的估计）**：
  - 主会话：goal 1 轮（~0.5–1k tokens 输入增量）+ digest 2–4 次（每次 ≤12 行×140 字符 ≈ 1.7k 字符 ≈ 0.5k tokens）
    + 收尾；主会话轮数从"数十到上百轮"降到 ~5–8 轮，上下文上限由"基线 14.5k + ~3k 增量"封顶。
  - 重上下文（toolResult/thinking/参数）落在**生命周期短**的 worker 上下文里，且不进主会话；
    worker 之间互不共享上下文，编排 peer 只见 ≤600 字符/任务的 result 摘要。
  - 编排 peer 自己也要封顶：只读账本 CLI 摘要（≤20 行）+ digest 模板，不读 worker 原始工具结果；
    ctx 到 **35–40%** 交接线即轮换（§3.5）。
- **诚实边界**：总 token 不会等比例消失——执行本身仍耗 subagent/peer token（当前 sub 已占 35.2%）。
  收益来自三处：(a) 主会话避免每轮重读 100–400k 前缀（复利项）；(b) 并行把 790.7h（430.4h 模型 + 360.3h 工具）
  的串行墙钟压成并行（REPORT §1/§5：95.1% 轮次 ≤1 工具）；(c) 无人值守会话（34.7% 主 token）可整段外派。
  预测目标（后验需用本方案的 audit/会话 jsonl 实测，不在本轮编造）：主会话末 ctx 中位从 152k 压到 <40k；
  单个多任务 goal 的主会话轮数 ≤8。

---

## 5. 插件侧改动清单

### 5.1 最小可交付（M0，新包 `pi-orchestrator@0.1.0`，不动既有包代码）

| 面 | 文件 | 内容 |
|---|---|---|
| 包骨架 | `pi-orchestrator/package.json`、`tsconfig.json`、`LICENSE` | 依赖 `pi-plugin-kit@0.6.1`；`pi.extensions=["./extensions/pi-orchestrator.ts"]`；`bin.pi-orch`；peerDeps 宿主 |
| 扩展（薄适配） | `pi-orchestrator/extensions/pi-orchestrator.ts` | 子进程（`inChildProcess()`）不注册重工具；注册：工具 `delegate_goal`（主会话侧）、`orch_plan` / `orch_tick` / `orch_submit_result` / `orch_status`（编排 peer/worker 侧）；命令 `/orch`；主会话侧在 `session_start` 读 `orchestrators.json` 维护角色标记；worker 侧 `agent_end` 兜底捕获（见下） |
| 账本 | `pi-orchestrator/src/ledger.mjs` | schema 常量、atomic 读写（kit）、状态机白名单 `canTransition`、attempt CAS 写 result、audit 追加 |
| 协议 | `pi-orchestrator/src/protocol.mjs` | `ORCH_PROTOCOL_VERSION=1`；标签 `【pi:orch:goal|task|result|digest】` 解析/生成；digest 格式化（N 行/每行 140 字符硬截断）；result 校验 |
| 预算/派发 | `pi-orchestrator/src/budget.mjs`、`src/dispatch.mjs` | `slot()` 现算（读 peer-agent ledger、presence、plan 配置）；`queueReason`；只经 `mailbox-send`/`pi-peer-agent`/`subagent` 通道（不直接写 inbox、不自己拼 hub 请求） |
| 恢复/看门 | `pi-orchestrator/src/recover.mjs`、`src/reaper.mjs` | 新编排 peer 的 `recover --goal`；租约过期回收；deadline 判 `timed_out`（幂等，可重复跑） |
| CLI | `pi-orchestrator/bin/pi-orch.mjs` | `goal add|show`、`plan --goal --file`、`task list|show`、`result submit`、`digest build|mark`、`tick`、`recover`、`status --json`；退出码对齐 0/2/3/4；`--json` stdout 单行 |
| 安装接线 | `~/.pi/agent/settings.json`（用户态，由发布流程做）、`~/.pi/agent/bin/pi-orch` 软链、`registry.tsv`、`docs/ownership.md`（登记 `state/orchestrator/**` 归本包唯一写者，同步 G2 机检） | 需要用户同意后再做；M0 只出包与测试（ownership 登记随 M0） |
| 测试 | `pi-orchestrator/test/*.test.mjs` | 见 §5.3 |

**M0 不改既有包**：
- `pi-mailbox`：contractVersion **仍为 2**，不新增字段；`--id`/`--session-id`/`--follow-up`/`--pin`/`--to` 全够用。
- `pi-peer-agent`：`SPAWN_API_VERSION` **仍为 1**；不新增状态目录；编排只调 `spawn_peer_session`/CLI。
- `pi-subagents`：不改；只用既有 `subagent({async,tasks[]})` 与 `subagent_stop`（若存在）。
- `pi-auto`：不改；编排 peer 用既有 `auto_timer` 做 `tick` 定时唤醒。

**worker 侧兜底（不靠 LLM 自觉）**：peer 扩展在 `agent_end`（或宿主等价的 idle 回调）检查本会话收到的
`【pi:orch:task】 id=… attempt=…`；若该 attempt 尚无 `result.json`，用最后一段 assistant 文本（截断到
`maxSummaryChars`）写 `status:"done", verification:"auto-captured"` 的 result 并触发通知，再在 digest 标注
`unverified` 让编排/主会话复核。子代理侧无扩展钩子，靠 brief 指令 + 编排 `tick` 超时兜底。

### 5.2 后续（M1/P2，按需 + 需用户点头）

1. `pi-peer-agent` 的 `capability()` 加法字段 `limits.maxLive` / `limits.hubSessionsAvailable`
   （从 hub 读或读 settings；加法不改 `SPAWN_API_VERSION`）——M0 之前先用保守默认 3 与 `live.hubSessions` 推导。
2. hub 侧 `GET /v1/sessions/:id/state|events` 完成事件订阅，替代 mailbox 唤醒 + 轮询兜底（RESEARCH「后续可跟进」）。
3. hybrid 环境变量注入（P2 已列在 `pi-peer-agent/README.md`）⇒ 用 `PI_ORCH_TASK_ID` 取代正文标签解析；
   depth 继承修复**转交 hub 侧**（`~/pi-hub-suite/pi-hub` 在 handoff 子进程 env 注入 `PI_SESSION_SPAWN_DEPTH`）。
4. mailbox 读侧 `status --id`（确认"已消费/已扣件"）⇒ 需要 `contractVersion 3` 或新只读子命令（兼容加法）。
5. 常驻 reaper（systemd timer）在编排 peer 全挂时清租约；孤儿 task 告警。
6. 多编排 peer / 按仓常驻调度台（依赖 hub 容量提高）。
7. `pi-orchestrator` 的 npm 发布与 `pi-plugins-ecosystem` catalog 收录。

### 5.3 测试点（M0 验收）

- **状态机**：合法迁移通过；非法迁移（如 `queued→submitted`）拒绝并写 audit；终态不可逆。
- **幂等/关联**：同 task/attempt 重复 dispatch 只产生一个 mailbox `--id`（用假 `mailbox-send` 桩断言 argv/调用次数，
  并再用真实 mailbox 读方去重逻辑做一次契约级单测）；重复 result submit 保首次、attempt 不符被拒；
  `/new` 换实例后旧件按 `wrong-instance` 扣下（引用 `pi-mailbox/test` 既有夹具）。
- **预算/背压**：模拟 hub 429 `too_many_live` / `quota` / 同 cwd 满 / subagent 槽满 ⇒ 任务保持 `queued` 且 `queueReason` 正确，
  不写成 `failed`；并发上限不超 3；`tasks[]` 批量派发（断言一次工具调用含多 task，阴性对照：逐个派发会触发测试告警）。
- **重试/超时**：假时钟推租约过期回收；`timed_out` 后不可重试类不重派；可重试且 peer 仍活时不重派；新 attempt 用新 `--id`。
- **digest**：行数 ≤N、单行 ≤140 字符、总大小 ≤2.5 KiB；批量合并（5 分钟内多个终态只发 1 条）；空夹具/无终态不发。
- **兜底捕获**：worker 未调 `result submit` 时 `agent_end` 写入 `verification:auto-captured`；已有结果时不覆盖。
- **恢复**：编排 peer 消失后 `recover --goal` 不重投已 `delivered` 任务；租约未过期不抢。
- **阴性控制**：spawn 失败不写 `spawns/`（沿用 peer-agent "失败零写盘"）；mailbox 通知失败不影响 result 落盘；
  缺失 result 文件的任务不算 `done`；空 brief/超长 brief 被 plan 闸拒。
- **契约回归**：`pi-mailbox/bin/contract-check.mjs` 仍绿（contractVersion=2 未动）；
  `pi-peer-agent` 既有测试全绿（M0 未改代码）；新包 `npm test` + `tsc --noEmit`。

---

## 6. 与现有冻结口径的冲突 / 需用户裁定

| # | 事项 | 现状/冻结口径 | 本设计取向 | 裁定（2026-12-15 用户） |
|---|---|---|---|---|
| 1 | hub `maxLive=3` 是否抬高 | `pi-hub/src/config.mjs:52` 默认 3，满额 429 | 运行时现读 `maxLive`；抬到 6 后允许编排+跨仓 peer 并行（同仓仍优先 subagent） | ✅ **可以抬高**（建议 settings 配 6，实施时同步评估 boot 会话容量） |
| 2 | 新插件 vs 塞进 `pi-peer-agent` | `pi-peer-agent/README.md` 明确"只做拉，不做调度/投递/名单""唯一写者 `state/session-spawn/**`""不挂 `agent_settled`/`tool_call`" | **新建 `pi-orchestrator`**，独立状态根；peer-agent 保持只做拉 | ✅ **接受新建独立包** |
| 3 | peer 会话发来的结果/摘要会**起一轮** | mailbox 语义就是"一条消息=一句用户话"（`contract.md` §2） | 接受；用 `--follow-up` + 批量 digest 降低频率；主会话只收 digest | ✅ **可以**（保持 `--follow-up` + 批量合并） |
| 4 | peer-agent `envInjection:false` 导致 depth 不跨 hub 继承 | `README.md` P2；`PI_SESSION_SPAWN_DEPTH` 不注入 hub 子进程 ⇒ peer 再 spawn 时 depth 从头算 | M0 先靠"只有编排 peer 派发 + 账本配额"免递归；修复转交 hub 侧注入 depth | ⚠️ **转交 hub 侧**（`~/pi-hub-suite/pi-hub`：handoff 起子进程时注入 `PI_SESSION_SPAWN_DEPTH`，不属本仓设计范围；M0 不需要） |
| 5 | `reuseLive` 语义太宽 | 同 cwd 任一不忙的平级会话都可能被复用投递 | 编排**不用** `reuseLive`，只用账本记录的 `sessionId` + `--session-id`；未来可加指定 sessionId 复用 | ✅ **都可行**（M0 走 `--session-id`；指定复用列为 P2） |
| 6 | 编排 peer 的轮换阈值 | pi-auto 交接线 35–40%（规则 23） | 编排 peer 同口径 **35–40%**（§3.5/§4.2） | ✅ **用 35–40%** |
| 7 | worker 兜底 auto-captured 结果 | 新语义：没有显式 submit 也用末段文本落一个"未复核"结果 | 默认开（仅 peer 侧），digest 标 `unverified`；不覆盖已有 submit | ✅ **按建议：默认开**（`done+unverified`，不盲信） |
| 8 | 无人值守来源闸 | `source ∈ {mailbox,auto,handoff}` 需 allow.json；`tool` 默认放行 | 编排/worker 一律 `source:"tool"`（由交互会话发起），不碰 allow.json；写保护靠 brief 的 `writeScope`/主会话约束 | ✅ **按建议：保持 `tool`**（无人值守发起时再改 `auto`） |
| 9 | peer 无可寻址 labels | `PI_MAILBOX_LABELS` 无通道；只有 cwd 的 `.pi/mailbox-target` | 不依赖标签，账本记 `sessionId` + `--session-id`；`.pi/mailbox-target` 仅作可选便利 | ✅ **按建议：M0 不依赖 labels** |
| 10 | 状态权属文档 | `docs/ownership.md` 的 G2 机检按目录白名单 | 新增 `state/orchestrator/**` 归 `pi-orchestrator`，M0 落地时同步登记 | ✅ **按建议：随 M0 同步登记** |

---

## 7. 落地顺序（若用户批准）

0. （可选、与 M0 并行）hub 侧把 `maxLive` 配高（3→6，写 hub settings）并在 handoff 子进程 env 注入 `PI_SESSION_SPAWN_DEPTH`（属 `~/pi-hub-suite`，不在本仓）。
1. 先做 M0 包 + §5.3 测试（假 hub/mailbox 桩，离线可跑全绿），不动 settings/不发布。
2. 真机 smoke：主会话 `delegate_goal` 一个 2-task 同仓 goal → 观察 subagent `tasks[]` 并行、digest ≤12 行、主会话 turns ≤8。
3. 再 smoke 一个跨仓 peer goal（在 allow/配额内）→ 验 result 落账 + `--follow-up` 唤醒 + 超时/重试路径。
4. 用本方案 audit + 会话 jsonl 复测 REPORT 同口径指标（主会话末 ctx、轮次、tool/轮、主/子 token 比）。
