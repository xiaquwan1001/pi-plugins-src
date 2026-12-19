# D 组审计：复杂状态机 → 数据流（简单模型）迁移设计

**日期**：2026-12-19｜**BASE**：`94f2607`｜**性质**：只读审计 + 迁移设计，不改任何源码/配置
**范围**：`pi-taskboard` / `pi-session-integrity` / `pi-auto` / `pi-mailbox` / `pi-peer-agent`
**复算口径**：行数用 `wc -l`；`if(` / `switch(` 用 `grep -cE`；写盘点用 `grep -cE 'prepare\("(UPDATE|INSERT|DELETE)'` 或 `writeJson|writeFile|renameSync|rmSync`；所有数字均带 `file:line` 或命令口径。

## 0. 结论摘要（先给判断）

- 5 个候选域里，**真正复杂的状态机是 `pi-taskboard`**（8 个任务状态、双向租约/预留、资源锁、时间驱动 reap；`core.mjs` 1752 行、246 条 `if`、35 个 SQL 写盘点），其次才是 `pi-mailbox` 的隐式文件名状态机（7 类后缀、25 次 `.delivering` 提及）。
- `pi-auto` 与 `pi-session-integrity` 的复杂度主要来自**时间衍生量**（心跳/租约过期、角色推导），不是状态爆炸；`pi-peer-agent` 的 `evaluateSpawn` 已经是**纯函数**形式，不需要迁移。
- 目标模型统一为「**事件日志（append-only）+ 纯函数 reducer 归约投影 + 单写者提交通道**」；`pi-taskboard` 已经天然有半张牌：`events` 表本来就是只追加事件日志（`pi-taskboard/src/db.mjs:93`），只是现在只当审计、不当真源（`pi-taskboard/src/core.mjs:734` 只读最近 20 条）。把它升级为唯一真源、`tasks/leases/reservations` 降级为可重建投影，是风险最低、收益最大的一步。
- **建议起点 = `pi-taskboard`**（先只做影子双跑，见 §4/§5）。优先级 P0，`pi-mailbox` P1，`pi-auto` / `pi-session-integrity` P2，`pi-peer-agent` P3（基本不动）。

---

## 1. 状态机清单与量化

### 1.1 `pi-taskboard` —— 主状态机（显式枚举 + 隐式时间态）

| 维度 | 量化 | 证据 |
|---|---|---|
| 文件体量 | `src/core.mjs` 1752 行、`src/boot.mjs` 1276 行、`src/pump.mjs` 560 行、`src/pointer.mjs` 288 行、`src/cli.mjs` 634 行、`src/db.mjs` 207 行 | `pi-taskboard/src/core.mjs:1` 起 |
| 显式状态集 | `STATES = ["new","todo","reserved","doing","blocked","done","failed","cancelled"]`（8 个），其中 `TERMINAL` 3 个 | `pi-taskboard/src/core.mjs:15-16` |
| 分支密度 | `core.mjs` 246 条 `if(`，`switch(` 0 条（全用 early-return 守卫） | `grep -cE '\bif\s*\(' pi-taskboard/src/core.mjs` |
| 写盘点 | `core.mjs` 35 个 SQL 写盘点（UPDATE/INSERT/DELETE），`pump.mjs` 9 个，合计 44 个 | `pi-taskboard/src/pump.mjs:264` 等 |
| 副作用点（事件） | `core.mjs` 15 次 `appendEvent` 调用（另 `:155` 为函数定义，共 16 处），去重后 ≥15 类事件名（含动态模板：create/claim/blocked/cancelled/update/rotate/promote/release/lease.reaped/reservation.expired/pump.* 等） | `pi-taskboard/src/core.mjs:155`（`appendEvent` 定义），调用点散在 `:215`–`:1468` |
| 拒绝码 | 15 个 distinct `stateError(...)` 码、36 次调用 | `pi-taskboard/src/core.mjs:424-1293` |
| 时间常量 | 默认租约 30 min（`DEFAULT_TTL_SEC`）、预留 5 min（`RESERVATION_TTL_SEC`）、死 pid 宽限 5000 ms | `pi-taskboard/src/core.mjs:31-33` |

**迁移点（现有转移边，逐一给锚点）**：
1. 创建：`draft===true → new`，否则 `→ todo`（`pi-taskboard/src/core.mjs:566`、`pi-taskboard/src/core.mjs:597` 的 INSERT）。
2. `new → todo`：`promoteTask`（`pi-taskboard/src/core.mjs:1198-1199`）。
3. `todo → reserved`：pump 建预留（`pi-taskboard/src/pump.mjs:254-264`）。
4. `todo|reserved → doing`：`claimTask`，带版本号 CAS + 插 lease + 插 resource_locks + 删 reservation（`pi-taskboard/src/core.mjs:886-914`）。
5. `doing → todo|blocked`：reap 租约过期/死 pid，按 `max_attempts` 分流（`pi-taskboard/src/core.mjs:345-395`，写回在 `pi-taskboard/src/core.mjs:370`）。
6. `reserved → todo`：预留过期 reap（`pi-taskboard/src/core.mjs:403`）。
7. `→ done|failed`：`finishInner` 删锁/删租约后写终态（`pi-taskboard/src/core.mjs:1062`）。
8. `→ blocked`：`blockTask`（`pi-taskboard/src/core.mjs:1138`）。
9. `→ todo`：`releaseTask`（`pi-taskboard/src/core.mjs:1171`）、`reopenTask` retry/unblock（`pi-taskboard/src/core.mjs:1233-1234`）。
10. `→ cancelled`：`cancelTask`（`pi-taskboard/src/core.mjs:1268`）。
11. 终态 → `archived_at` 标记：`rotateTasks`（`pi-taskboard/src/core.mjs:1398`）。
12. 派生视图：`POINTER.md` 由 `board.db` 现算（`pi-taskboard/src/pointer.mjs:59`、`pi-taskboard/src/pointer.mjs:107`），本身不是状态。

合计至少 **13 条转移边**（含 2 条创建分支）、**4 张隐式状态表**（`tasks.state`、`leases`、`reservations`、`resource_locks`，见 `pi-taskboard/src/db.mjs:54-91`），以及一个**读时隐式时间态**：过期不是事件而是每次调用顺手 `reapInTx`（`pi-taskboard/src/core.mjs:345`）。并发闸靠 `BEGIN IMMEDIATE` 单写事务（`pi-taskboard/src/db.mjs:1`）+ `version` CAS + token fencing（`pi-taskboard/src/core.mjs:886`、`pi-taskboard/src/core.mjs:428-435`）。

### 1.2 `pi-session-integrity` —— 指针/心跳角色机（时间态为主）

- `owner.mjs` 510 行 / 30 条 `if` / 15 处写盘或删除；`claim.mjs` 185 行 / 15 条 `if`；`guard.mjs` 608 行 / 56 条 `if`。
- 状态集是「两个维度拼出来的」：指针 `mode ∈ {owner, viewer}`（`pi-session-integrity/src/owner.mjs:6-9`、默认写入 `pi-session-integrity/src/owner.mjs:224`），claim `mode ∈ {session, follower, viewer, follower-writing}`（`pi-session-integrity/src/claim.mjs:36-54`），外加**推导出的角色** `owner | follower | viewer | null`（`pi-session-integrity/src/guard.mjs:207-248`）。
- 转移点：`tryClaimOwner`（`pi-session-integrity/src/owner.mjs:212`，含 viewer→owner 升级、死主抢占）、`ensureViewerPointer`（`pi-session-integrity/src/owner.mjs:291`）、`refreshOwner`（`pi-session-integrity/src/owner.mjs:353`）、心跳/认领周期 `claimNow`（`pi-session-integrity/src/guard.mjs:147`、`pi-session-integrity/src/guard.mjs:501`）。
- 关键观察：`ownerAlive`（`pi-session-integrity/src/owner.mjs:192-201`）与 `claimAlive`（`pi-session-integrity/src/claim.mjs:147-154`）都是**纯时间推导**（`now - updatedAt <= ttl`），并不存在「dead」这个落盘状态；「follower」也只是「抢不到时的角色」，不是独立状态文件。真正需要互斥的只有 1 条：同一会话文件最多 1 个活 `owner`。

### 1.3 `pi-auto` —— 会话运行/交接/等待件（单写者投影已成型）

- 体量：`units/session/settle.ts` 261 行 / 24 条 `if`、`idle.ts` 257 行 / 24 条、`runtime.ts` 243 行 / 9 条、`timer/index.ts` 400 行 / 26 条、`bg/index.ts` 490 行 / 33 条、`kit/state.ts` 170 行 / 10 条。
- 状态集 `AutoState`：`keepAlive`（bool）、`phase`（自由字符串，源码实际出现 6 个字面量：`start/settle/settled/idle-wait/handoff/renew`，见 `pi-auto/src/kit/state.ts:21`）、`handoffStage` 0/1/2（`pi-auto/src/kit/state.ts:30`、`pi-auto/src/policy/handoff-policy.ts:52`）、`idleNudges/idleDate/idleDueAt`、`rounds/outcome`。
- **已经是单写者投影**：唯一写口 `saveState`（`pi-auto/src/units/session/runtime.ts:126`）→ `writeState`（`pi-auto/src/kit/state.ts:71`），所有变更走 `touch(ctx, patch)`（`pi-auto/src/units/session/runtime.ts:133`）；回灌是纯函数 `rehydrateState(disk, cwd, sessionId, now)`（`pi-auto/src/kit/state.ts:134`）。
- 定时器/BG 是两套独立的 `writeJsonAtomic` 索引（`pi-auto/src/units/timer/store.ts:174`、`pi-auto/src/units/bg/store.ts:195`），运行态在内存 map（`pi-auto/src/units/timer/index.ts:79`、`pi-auto/src/units/timer/index.ts:100`），唤醒合并走 `createWaker`（`pi-auto/src/kit/wake.ts:73`）。

### 1.4 `pi-mailbox` —— 隐式文件名状态机 + 幂等台账

- 体量：`src/delivery.ts` 730 行 / 46 条 `if`、`src/gc.ts` 234 行 / 12 条、`index.ts` 266 行。
- 状态集不在内存里，而在**文件后缀**：`.json`（待投）→ `.json.<pid>.delivering`（已认领，见 `pi-mailbox/src/delivery.ts:437`）→ 终态 `.bad / .expired / .dropped / .stale / .rejected / .wrong-recipient`（7 类后缀，共 25 次 `.delivering` 引用；`pi-mailbox/src/gc.ts:5-35` 列举脏件类型）。
- 转移点：`drainInbox`（`pi-mailbox/src/delivery.ts:396`）里的多次 `renameSync`（认领/放回/退信），`collectInboxGarbage` 回放超时认领（`pi-mailbox/src/gc.ts:73`）；判据纯函数 `planDelivery`（`pi-mailbox/src/delivery.ts:108`）已把合并/去重规则交给 `pi-plugin-kit` 的 `mergeBatch`。
- 跨轮/跨进程的「已投」记忆在外部台账 `state/delivered-ids.json`（`pi-mailbox/src/delivery.ts:226`、`pi-mailbox/src/delivery.ts:250`），TTL 24h / 10min（`pi-mailbox/src/delivery.ts:171-177`）。

### 1.5 `pi-peer-agent` —— 规则函数 + 追加台账（最接近目标模型）

- `src/policy.mjs` 165 行：`evaluateSpawn(facts)` 是**纯函数**（`pi-peer-agent/src/policy.mjs:102`），规则顺序固定：入参闸→来源闸→复用闸→配额闸（`pi-peer-agent/src/policy.mjs:129-140`），拒绝原因枚举 9 个。
- 状态只有两块：spawn ledger（每次 spawn 一个原子 JSON，`pi-peer-agent/src/state.mjs:109`，按 `at` 排序读 `pi-peer-agent/src/state.mjs:80`）与 JSONL 审计追加（`pi-peer-agent/src/state.mjs:121`）。
- 通知投递是「写文件→读后删」的一次性队列（`pi-peer-agent/src/peer-notice.mjs:135`、`pi-peer-agent/src/peer-notice.mjs:163`），watcher 的 pending 缓冲在内存（`pi-peer-agent/src/peer-notice.mjs:234`）。

---

## 2. 谁是真复杂度 vs 可以消失的状态

### 2.1 真复杂度（必须保留、必须由测试锁定的不变量）

| 域 | 不变量 | 锚点 | 理由 |
|---|---|---|---|
| pi-taskboard | 单写者 + token fencing（同任务任一时刻最多 1 活 lease；token/attempt 不匹配一律拒） | `pi-taskboard/src/core.mjs:428-435`、`pi-taskboard/src/core.mjs:886` | 防两个 worker 同时改同一任务（并发现实，不能靠推导消除） |
| pi-taskboard | 容量闸：`max_parallel` + 命名资源 `lockCapacity` 叠加；失败 claim 必须原子回滚锁 | `pi-taskboard/src/core.mjs:443`、`pi-taskboard/src/core.mjs:487` | 资源互斥是外部副作用 |
| pi-taskboard | 依赖门 + 预留一次性消费 + 租约过期重排（attempt 上限→blocked） | `pi-taskboard/src/core.mjs:867-881`、`pi-taskboard/src/core.mjs:370` | 决定任务是否可被再次领取 |
| pi-session-integrity | 同会话最多 1 个活 writer；活 `owner` 不可被抢；claim 写者判定排除 follower/viewer | `pi-session-integrity/src/owner.mjs:212`、`pi-session-integrity/src/claim.mjs:161` | 防双写会话 jsonl |
| pi-auto | 同一会话单写者（`saveState` 唯一写口）+ 回灌身份闸（pid+procStart） | `pi-auto/src/units/session/runtime.ts:126`、`pi-auto/src/kit/state.ts:134` | 防 pid 复用误接旧状态 |
| pi-mailbox | 幂等投递：`id`/`dedupeKey` 跨轮去重 + 认领进程存活判据 | `pi-mailbox/src/delivery.ts:355`、`pi-mailbox/src/gc.ts:67` | 重复进上下文是已发生事故 |
| pi-peer-agent | 配额/深度/来源闸顺序（决策纯函数） | `pi-peer-agent/src/policy.mjs:102-140` | 防止递归 spawn 爆量 |

### 2.2 可以消失/降级为派生的状态

1. `pi-taskboard.leases` 整表 = `(最近一次 claim 事件, 最近一次 heartbeat, now)` 的**派生**（过期即无租约），可只留投影缓存。`ttl_sec`、`expires_at` 都可由事件时间 + 配置重算（`pi-taskboard/src/core.mjs:31-32`）。
2. `pi-taskboard.reservations.expires_at` 同理，可派生。`needs` / `queue_reason` 是**重复存储的派生字段**：它们只在写回时算一次，语义上等于「最后一条事件的 reason」（`pi-taskboard/src/core.mjs:403`、`pi-taskboard/src/core.mjs:1062`）。
3. `pi-taskboard.tasks.last_token` 与 `leases.token` 重复存两份；`version` 是乐观锁实现细节，事件序号可替代。
4. `pi-auto` 的 `handoffStage: 2` 已是遗留：注释明说 `evaluateHandoff` 不再产出 stage 2（`pi-auto/src/policy/handoff-policy.ts:44-48`）；`handoffReminders`、`contextPercentMax` 与 `lastHandoffAt` 部分冗余。
5. `pi-auto` 的 `phase` 是自由字符串（6 个字面量散落在 5 个文件），完全可从 `(keepAlive, outcome, 是否有 pending timer, 最近事件)` 推导，或至少收成枚举。
6. `pi-session-integrity` 的 `mode` 与真存活态可拆开：`mode` 是意图，`ownerAlive` 是时间推导（`pi-session-integrity/src/owner.mjs:192`）。所谓「降级成 follower」只是刷新失败后的局部判断（`pi-session-integrity/src/guard.mjs:154-159`），不需要作为落盘状态。
7. `pi-mailbox` 的 6 类证据后缀（`.bad/.expired/.dropped/.stale/.rejected/.wrong-recipient`）只是审计留证，可统一为**一行事件日志** + 统一 GC 策略，状态机从 7 态缩到「待投/已认领/已投」3 态（保留 1.0 前的读兼容，见 `pi-mailbox/contract.md:343`）。
8. `pi-peer-agent` 没有可消失状态：本身已是「事件（ledger/audit）+ 纯规则函数」。

---

## 3. 目标模型设计

### 3.1 通用形态（三个原则）

1. **事件日志（append-only）为唯一真源**：任何状态变化必须先落一条不可变事件，再更新投影。
2. **纯函数 reducer 归约**：`projection = events.reduce(reducer, initial)`，给定 `(events, now, config)` 结果确定；禁止在 reducer 里读盘/读时钟/发消息。
3. **单写者提交通道 + 声明式规则表**：每个命令是一个事务内「纯函数 `decide(command, projection, now) → events | reject` → 追加事件 → 应用投影」；合法性由**声明式**转移表（`{command: {from:[], to, guard}}`）描述，而不是散落的 `if`。

### 3.2 候选域具体设计草案：`pi-taskboard`

#### 数据结构

```js
// 1) 事件（沿用并扩展现有 events 表：db.mjs:93；仅新增列/新表，不动旧列）
// TaskEvent = {
//   seq: number,            // 单调递增，每任务局部/全局序
//   ts: string,             // ISO，事件发生时刻（唯一时间来源）
//   task_id: string,
//   type: "created"|"promoted"|"reserved"|"claimed"|"heartbeat"|"progressed"
//       | "released"|"completed"|"failed"|"blocked"|"unblocked"|"retried"
//       | "cancelled"|"updated"|"archived"
//       | "lease.expired"|"lease.reaped"|"reservation.expired",
//   attempt: number|null,
//   actor: string|null,
//   token?: string,         // claimed 时生成；fencing 依据
//   payload: { gate?, summary?, evidence?, needs?, reason?, locks?, ttlSec?, reservationToken? }
// }

// 2) 投影（可重建；用于替换 tasks/leases/reservations 的读面）
// TaskProjection = {
//   id, board, cwd, title, role, level, priority, seq,
//   state: "new"|"todo"|"reserved"|"doing"|"blocked"|"done"|"failed"|"cancelled",
//   attempt, lastToken, version,
//   lease: { token, owner, sessionId, pid, host, claimedAt, heartbeatAt, expiresAt } | null,
//   reservation: { token, attempt, workerSessionId, reservedAt, expiresAt } | null,
//   locks: [{resource, amount, token}],
//   needs: string|null, queueReason: string|null,
//   result: {...}|null, archivedAt: string|null,
//   finishedAt: string|null, updatedAt: string|null,
// }

// 3) 声明式转移表（替代 core.mjs:780-1280 的散落 if 守卫）
export const TRANSITIONS = {
  claim:   { from: ["todo", "reserved"], to: "doing",
             guards: [boardEnabled, notArchived, notExpired, depsDone, capacity, locksFree, reservationValid] },
  complete:{ from: ["doing"], to: (gate) => gate === "fail" ? "failed" : "done",
             guards: [leaseValid, gateCheck] },
  fail:    { from: ["doing"], to: "failed", guards: [leaseValid] },
  block:   { from: ["doing"], to: "blocked", guards: [leaseValid, needsPresent] },
  release: { from: ["doing"], to: "todo", guards: [leaseValid] },
  promote: { from: ["new"], to: "todo", guards: [] },
  unblock: { from: ["blocked"], to: "todo", guards: [] },
  retry:   { from: ["failed", "blocked", "cancelled"], to: "todo", guards: [], resetAttempt: true },
  cancel:  { from: ["new","todo","reserved","doing","blocked"], to: "cancelled", guards: [] },
};
```

#### 函数签名（纯函数，可在测试里跑）

```js
// 事件日志 → 投影（纯函数；now 显式传入，不读 Date.now()）
reduceTask(events: TaskEvent[], opts: { now: number, ttlSec: number, reservationTtlSec: number }): TaskProjection

// 时间态推导：租约/预留是否过期（纯函数，替代 now 混在 reapInTx 里的隐式过期）
deriveLiveness(p: TaskProjection, now: number): { leaseExpired: boolean, reservationExpired: boolean, deadPid: boolean }

// 命令 → 事件（纯决策；返回拒绝码与现有 stateError 码对齐，见 core.mjs:424-1293）
decide(cmd: Command, p: TaskProjection, env: Config, now: number):
  | { ok: true, events: TaskEvent[] }
  | { ok: false, code: "invalid-state"|"invalid-token"|"invalid-state"|"reservation-invalid"|"lock-busy"|"capacity"|"deps-unmet"|"verification-required"|..., message: string }

// 单写者提交：唯一允许写盘/写库的地方；先 decide 再 append，再刷新投影（同一 BEGIN IMMEDIATE）
commit(cmd: Command, opts: { db, env, now }): { ok: true, task: TaskProjection } | { ok: false, code, message }

// 定时收割：把「读时隐式过期」变成显式事件（reap 变成纯事件生成器）
reapEvents(projections: TaskProjection[], now: number, host: string, pidAlive: (pid, start)=>boolean): TaskEvent[]
```

关键改造点：**过期必须是事件**。现状是任何写操作进来先 `reapInTx(db, {now, host})` 偷改表（`pi-taskboard/src/core.mjs:345`），导致「读结果依赖调用时刻」。改为 `reapEvents(now)` 生成 `lease.expired / lease.reaped / reservation.expired` 事件再归约；同一时刻重跑两次得到同一事件集（幂等）。

#### 必须由测试锁定的不变量（每条至少 1 个用例）

1. **Fencing**：任何非最新 `token`/`attempt` 的 `complete/fail/block/progress/release/heartbeat` 必须拒绝（`invalid-token`），且拒绝后投影不变；对拍现有 `pi-taskboard/test/leases.test.mjs:14`、`pi-taskboard/test/core.test.mjs:70`。
2. **单写者/互斥**：同一时刻最多 1 条有效 `claimed` 未闭合；`claim` 并发 N 次只成功 1 次（`pi-taskboard/test/concurrency.test.mjs`）。
3. **合法边**：声明式 `TRANSITIONS` 之外的 `(from, cmd)` 一律拒绝；终态 `done/failed/cancelled` 拒绝 `claim/progress/release`（`invalid-state`）。
4. **attempt 语义**：`claim` 时 +1；`retry`/`max-attempts` 时归零；`attempt > max_attempts` 的 reap 落 `blocked(needs=max-attempts:N)`（`pi-taskboard/src/core.mjs:370`）。
5. **容量与锁**：`sum(locks.amount) <= resource_caps.capacity`；失败 `claim` 不留下任何 `resource_locks`（`pi-taskboard/src/core.mjs:443`、`pi-taskboard/src/core.mjs:907`）。
6. **预留一次性**：已消费的 `reservation.token` 再 claim 必拒（`reservation-invalid`），过期预留 reap 后状态回 `todo`。
7. **reap 幂等**：`reapEvents(now)` 连续两次第二次为空；`reduceTask(events after reap)` == 预期（`pi-taskboard/src/core.mjs:345`）。
8. **重放等价**：对测试产生的任一事件流，`reduceTask(events, now)` 与现状 `tasks` 行逐字段相等（影子对比门禁，见 §4）。

#### 与现有契约/外部面的兼容

- **CLI 不变**：`pi-taskboard/src/cli.mjs:264` 起的 30+ 子命令分派、参数解析、stdout JSON 形状全部保留；`decide` 返回的拒绝码映射为现有 `stateError` 码与退出码，不改外部可观测行为。
- **JSON 投影不变**：`decorate()`（`pi-taskboard/src/core.mjs:298`）和 `format*Text`（`pi-taskboard/src/core.mjs:1651-1734`）继续吃同一 `TaskProjection` 字段；`showTask` 的最近 20 条事件读法保留（`pi-taskboard/src/core.mjs:734`）。
- **DB schema 只加不减**：`SCHEMA_VERSION = 3`（`pi-taskboard/src/db.mjs:8`）→ 新版本先做**加列/加表 + 事件回填**，`tasks/leases/reservations` 继续可读；`db.mjs` 的 `BEGIN IMMEDIATE` 仍是唯一提交通道（`pi-taskboard/src/db.mjs:1`）。
- **POINTER.md 不变**：`renderPointerBlock()` 仍从投影现算（`pi-taskboard/src/pointer.mjs:59`），`--check` 幂等口径不受影响。
- **单写者语义不变**：`runWrite`（`pi-taskboard/src/core.mjs:241`）与 SQLite 事务边界保持；reducer 不引入新锁。

### 3.3 其余域的最小数据流化（一句话设计）

- **`pi-session-integrity`**：抽纯函数 `resolveRole({pointer, claim, now, self}) → "owner"|"follower"|"viewer"|null` 与 `pointerLiveness(pointer, now) → "alive"|"stale"|"none"`，把 `guard.mjs:207-248` 的分支收拢成声明式规则；只读谓词可测，不重写 `owners/<key>.lock` 互斥文件（保留 `owner.mjs:212` 为唯一写通道）。
- **`pi-auto`**：把 `touch(rt, patch)`（`runtime.ts:133`）改为 `reduceAuto(prev, event, now)` 的纯 reducer，事件=「settle/outcome/timer-fired/idle-fired/handoff/wake」；`phase` 改为派生枚举；`handoffStage:2` 与 `handoffReminders` 删除（契约兼容层 `handoffStage()` 已标注保留 `handoff-policy.ts:44-48`）。写盘仍是 `saveState` 唯一写口（`runtime.ts:126`）。
- **`pi-mailbox`**：把 `planDelivery`（`delivery.ts:108`）作为**声明式规则表**的展示样例，新增统一的「消息投递台账事件」追加到 `logs/delivered.log`，把 6 类证据后缀的语义折叠进一行事件；保留 `.delivering` 文件名协议（1.0 前兼容读，`gc.ts:25`）。
- **`pi-peer-agent`**：不动。`evaluateSpawn`（`policy.mjs:102`）作为「纯函数 + 规则表」范式被其它域参考。

---

## 4. 分步迁移路线（阶段/步骤）

> 总原则：不改外部面、不一次删表、每阶段可独立回滚。

### 阶段 0：准备（只加不改，1 个 PR）
- 步骤 0.1：新增纯 reducer 模块（如 `src/reducer.mjs`），只被测试引用，不进生产路径。
- 步骤 0.2：补齐事件覆盖面——现状 `appendEvent` 只有 15 次调用（`core.mjs`，另 `:155` 为定义），缺少 heartbeat/progress/update 事件；补成 18 类事件，**只追加不改旧行**。
- 步骤 0.3：在 `events` 表加 `seq`（或复用 `id`），定义事件 JSON schema；不改既有列。
- 回滚：整个阶段可 `git revert`，无运行时影响。

### 阶段 1：影子双跑（shadow dual-run，1–2 个 PR）
- 步骤 1.1：在 `runWrite`（`pi-taskboard/src/core.mjs:241`）事务内，旧写路径落库后调用 `reduceTask(events, now)`，把投影与 `tasks` 行比对；不一致时写 `shadow-mismatch.log`，**不改变外部行为**（只记录），并保留旧路径答案为准。
- 步骤 1.2：用环境变量开关 `PI_TASKBOARD_REDUCER=off|shadow|on` 控制（默认 `shadow`→`off` 上线，按灰度放量）。
- 步骤 1.3：在现有测试集（`core.test.mjs`、`leases.test.mjs`、`concurrency.test.mjs`、`pump.test.mjs` 等 13 个测试文件）上跑影子，要求 0 mismatch。
- 风险：时间 `now` 不一致导致假差分→事务内统一传同一个 `now`；写盘顺序导致的中间态→只在事务提交后比对。

### 阶段 2：行为等价测试（1 个 PR）
- 步骤 2.1：新增黄金/属性测试：由现有用例录制事件流，断言 `decide + reduce` 与旧实现输出逐字段相同（含拒绝码/退出码）。
- 步骤 2.2：覆盖 §3.2 的 8 条不变量（fencing/单写者/合法边/attempt/容量/预留/reap 幂等/重放等价）。
- 步骤 2.3：并发测试固定 `now`，保留 `BEGIN IMMEDIATE` 下的并发用例。
- 风险：属性测试漏掉边界（`expires_at` 恰好等于 `now`、空 `needs`、`max_attempts=0` 等），需逐条对齐 `core.mjs:424-1293` 的 15 个拒绝码。

### 阶段 3：读面切换（1 个 PR）
- 步骤 3.1：`listTasks/showTask/brief/pointer` 改读投影（仍从 `tasks` 表物化，不用改查询），`--check` 幂等不变（`pointer.mjs:59`）。
- 步骤 3.2：灰度：新库（新 `user_version`）先开，老库读旧路径；按 board 级开关放量。
- 回滚：`PI_TASKBOARD_REDUCER=off` 即切回旧读路径；`tasks` 表仍在，无数据丢失。

### 阶段 4：写面切换到单写者事件通道（1–2 个 PR）
- 步骤 4.1：把 `claimTask/completeTask/...` 内部改为 `decide()`（纯）→ `appendEvent` → `applyProjection`；`reapInTx` 改成先生成 `reapEvents(now)` 事件再归约（`core.mjs:345`）。
- 步骤 4.2：旧 SQL 写路径保留一个版本做**回滚通道**（开关回切即可），不删代码。
- 风险：并发写同一任务（`claim-race`）；影子不一致自动回退旧路径（fail-safe）。

### 阶段 5：清理（后续批次）
- 步骤 5.1：`needs/queue_reason/last_token` 等派生列降级为视图或缓存字段；`leases`/`reservations` 改为投影缓存表。
- 步骤 5.2：删旧 SQL 路径与开关，更新 schema 到 v4。
- 回滚：阶段 5 才删列，前面阶段都不要删；如遇问题可停在这一步之前。

**不能一口吃 / 先不动的部分**
- 不能一口吃：`events` 表从「审计」变「真源」需要回填历史（旧数据没有完整事件流，至少需从 `tasks` 现有列合成 `created/claimed/...` 基线事件）。
- 先不动：`pi-session-integrity` 的 `owners/<key>.lock` 文件互斥（`owner.mjs:212`）——它靠文件系统原子性，改事件流反而更难保互斥；`pi-mailbox` 的 `.delivering` 文件名协议（`gc.ts:25`、`delivery.ts:437`）——对外跨进程协议，1.0 前不动；`pi-peer-agent` 整体不动；`cli.mjs` 的 30+ 命令面、`decorate()` JSON 形状、`POINTER.md` 生成文本全部不动。

---

## 5. 优先级与建议起点

| 优先级 | 域 | 量化依据 | 结论 |
|---|---|---|---|
| **P0** | `pi-taskboard` | 8 状态 / 13 条转移边 / 44 个 SQL 写盘点 / 1752 行 core / 246 条 if | **首个迁移域**：状态机最大、副作用最多、并发后果最重；且已有 `events` 事件日志（`db.mjs:93`）作种子，改造成本最低 |
| **P1** | `pi-mailbox` | 7 类后缀态 / 730 行 delivery / 46 条 if | 第二：`planDelivery` 已近纯函数，规则表化收益高；但文件协议兼容成本高，放后面 |
| **P2** | `pi-auto` | AutoState 单写者已成型 / 6 个 phase 字面量 / `handoffStage:2` 已遗留 | 只做 reducer 形式化 + 删遗留字段，低风险 |
| **P2** | `pi-session-integrity` | 510+608 行 / 56 条 if 在 guard | 只抽纯函数 `resolveRole`，不重写锁文件 |
| **P3** | `pi-peer-agent` | `evaluateSpawn` 已是纯函数（`policy.mjs:102`） | 不改，作为范式参考 |

**建议起点**：`pi-taskboard`，从 §4 **阶段 0 + 阶段 1（纯 reducer + 影子双跑）** 开始，用现有 13 个测试文件做 0-mismatch 门禁；理由：(1) 已有 append-only `events` 表（`pi-taskboard/src/db.mjs:93`）只是没被当唯一真源，(2) 35 个 SQL 写盘点集中在 `core.mjs`（`pi-taskboard/src/core.mjs:1752` 行内），一次归约可覆盖多处守卫，(3) 并发/租约不变量最硬、测试基础最好（`leases.test.mjs`、`concurrency.test.mjs`），影子对比最可靠。

---

## 6. 未决分歧 / 待复核点

1. **「events 为真源」还是「tasks 表为真源 + 事件审计」**：折中方案是事件为真源、tasks 为物化投影；但阶段 5 是否真删 `leases`/`reservations` 表，需后续批次按实际查询性能裁定。
2. **历史数据回填**：旧 `events` 可能不完整（heartbeat 没入事件），阶段 0 需要脚本从 `tasks.version/claim/...` 合成基线；回填口径需单独评审。
3. **`pi-mailbox` 是否值得迁移**：它的「状态」其实是文件协议（跨进程/跨版本契约），数据流化收益可能小于兼容风险；建议仅做台账事件化，不改后缀协议。
4. 上述行数/if 计数均为静态 `grep` 口径，未含测试文件；`boot.mjs` 1276 行（159 条 `if`）未纳入本次状态机范围，若要全量审计可另开。
