# reviewer-wave1 —— refactor-loop-layers-20261219（wave1：lane A / B / D 独立复核）

**复核时间**：2026-12-19 13:43–13:50 CST｜**BASE**：`0a0aafc`｜**只读复核**（本文件是唯一写入）
**复核对象**：lane A（最简 loop）/ lane B（pi-mailbox delivery 拆分）/ lane D（pi-agent-handoff 扩展拆分）+ 父会话对 C24 消费方路径的改点（`pi-mailbox/src/delivery.ts` → `pi-mailbox/src/delivery/plan.ts`）
**结论**：**REJECT（1 条 P0 blocking）** —— 三个 lane 门 + 契约门全绿、语义/写面/阴性控制都没问题，但 `tools/verify.sh` 的**代码侧**腿 `typecheck` 红（lane A 引入），且修点在 `expected-paths.txt` 之外，需要父会话做一次范围决定。

> 并发观察：复核期间 **lane C 正在同时写盘**（`docs/ownership.md`、`docs/capabilities.md`、`scripts/plugin-review.mjs`、4 个 README + `pi-session-integrity/README.md` 的 mtime 13:45:33–13:45:47）。我的 `git status` 快照因此混入了 C 的文件；写面条只对 A/B/D 判定。`G4` 在我第一次跑 verify 时（13:44）是红的，C 落盘后（13:46）转绿 —— 见 §3。

---

## 1. 独立重跑（自己跑，不采信 worker 自报）

### 1.1 三条 lane gate

```
$ bash .pi/plans/refactor-loop-layers-20261219/gate.sh --lane a
== refactor-loop-layers-20261219 gate ==
PASS A1 loop: pi-auto 最简 loop（policy/loop.ts + settle 驱动 + 阴性用例 + README）
SUMMARY pass=1 fail=0 skip=0            # rc=0

$ bash .pi/plans/refactor-loop-layers-20261219/gate.sh --lane b
PASS B1 mailbox: delivery.ts 拆 plan/drain + barrel 兼容，用例绿
SUMMARY pass=1 fail=0 skip=0            # rc=0

$ bash .pi/plans/refactor-loop-layers-20261219/gate.sh --lane d
PASS D1 handoff: 扩展装配拆 parts，源码文本用例/契约读取面对齐，用例绿
SUMMARY pass=1 fail=0 skip=0            # rc=0
```

### 1.2 契约门

```
$ node tests/contracts/contract-check.mjs | tail -1
SUMMARY pass=34 fail=0                  # rc=0
```
（C14 / C15 / C24 三条在 34 条里均为 PASS，见 §5。）

### 1.3 各包用例（腿里被藏起来的计数，单独取）

```
$ npm test -w pi-auto            → ℹ tests 155 / pass 155 / fail 0 / skipped 0
$ npm test -w pi-mailbox         → ℹ tests 145 / pass 145 / fail 0 / skipped 0
$ npm test -w pi-agent-handoff   → ℹ tests 140 / pass 134 / fail 0 / skipped 6
```

### 1.4 全量 `bash tools/verify.sh`（13:44 快照）

```
$ timeout 1800 bash tools/verify.sh   # rc=1
PASS G1（工具名唯一）        rc=0   G1 names=11 dup=0
PASS G2（状态根唯一写方）    rc=0   G2 roots=9 violations=0
FAIL G4（settle 派发者↔表）  rc=1   G4 dispatchers=2 listed=2 violations=2
PASS G5（能力单一实现，棘轮） rc=0   G5 capabilities=21 violations=0
PASS contract（跨仓契约 C1-C32） rc=0   SUMMARY pass=34 fail=0
PASS release-face（registry↔package.json） rc=0   SUMMARY pass=28 fail=0 skip=0 mode=offline
PASS prepublish-scan（发布面隐私/路径） rc=0   block=0 advisory=155 strict=0 => ok
PASS docs-gate（随包 docs A/B/C） rc=0
PASS registration-matrix（注册面↔台账） rc=0   SUMMARY pass=1 fail=0 skip=0 rows=110 packages=24
PASS catalog（catalog↔workspace/package.json） rc=0
PASS portability（tarball/import/打包/零配置） rc=0   SUMMARY pass=24 fail=0 total=24
FAIL typecheck（根 tsconfig 覆盖全部 .ts） rc=2
     pi-auto/src/units/session/settle.ts(220,51): error TS2322:
       Type '"loop"' is not assignable to type 'WakeKind | undefined'.
SUMMARY pass=10 skip=0 fail=2 mode=fast
```

**区分两条红腿：**

| 腿 | 归因 | 13:46 复测 | 性质 |
|---|---|---|---|
| `G4（settle 派发者↔表）` | lane D 把 `agent_settled` 派发搬到 `parts/events.ts`，`docs/ownership.md:45` 还是旧路径 ⇒ 表↔码漂移。**`docs/ownership.md` 是 lane C 的写面**（wave2），不是 A/B/D 越界 | `node tools/boundary-gates.mjs g4` → `violations=0`（C 已在 13:45:47 把 ownership 的事件/派发表改到 `parts/events.ts:17/40/47/52`） | **已知 wave2 文档项，现已自愈**，不阻塞 |
| `typecheck` | **lane A**（`settle.ts:220` 新增 `kind: "loop"`） | 仍红（`npm run typecheck` / `npm run typecheck -w pi-auto` 同样报错） | **代码侧门红 ⇒ 阻塞**（见 P0-1） |

> 可重跑：`bash tools/verify.sh`；单腿 `node tools/boundary-gates.mjs g4`、`npm run typecheck --silent`。

---

## 2. 写面核对（expected-paths.txt）

`git status --porcelain`（13:46 快照，含并发的 lane C 改动）+ 对 `expected-paths.txt` 的机械比对（脚本见 §7）：

| 路径 | 状态 | 归属 lane | 在 expected-paths |
|---|---|---|---|
| `pi-auto/src/policy/loop.ts` | ?? 新 | A | ✓（`pi-auto/src/policy/loop.ts`）|
| `pi-auto/src/units/session/settle.ts` | M | A | ✓ |
| `pi-auto/src/units/session/switch.ts` | M | A | ✓ |
| `pi-auto/test/helpers.mjs` | M | A | ✓ |
| `pi-auto/test/loop.test.mjs` | ?? 新 | A | ✓ |
| `pi-auto/test/pi-auto.test.mjs` | M | A | ✓ |
| `pi-auto/README.md` | M | A | ✓ |
| `pi-mailbox/src/delivery.ts` | M | B | ✓ |
| `pi-mailbox/src/delivery/{plan,drain}.ts` | ?? 新 | B | ✓（`pi-mailbox/src/delivery/`）|
| `pi-mailbox/test/delivery-barrel.test.mjs` | ?? 新 | B | ✓（`pi-mailbox/test/`）|
| `pi-agent-handoff/extensions/pi-agent-handoff.ts` | M | D | ✓ |
| `pi-agent-handoff/extensions/parts/{commands,events,runtime,tools}.ts` | ?? 新 | D | ✓（`extensions/parts/`）|
| `pi-agent-handoff/test/{handoff-api,support}.test.mjs` | M | D | ✓ |
| `tests/contracts/contract-check.mjs` | M | D | ✓ |
| `docs/{ownership,capabilities}.md`、`scripts/plugin-review.mjs`、`pi-{hub-client,session-inject,source-gate,project-rules,session-integrity}/README.md` | M | **C（并发）** | ✓（C 的声明面）|
| `.pi/plans/refactor-loop-layers-20261219/**` | ?? | plan 自身 | 忽略 |

**A/B/D 未越界**（无 A/B/D 触碰 `package.json` / CHANGELOG / 其他包 / `.pi/plans` 其他轮次）。

---

## 3. 语义审查

### 3.1 lane A —— 最简 loop

**触发条件 / 顺序**（`pi-auto/src/units/session/settle.ts:104-226`，逐支核对）：

| 顺序 | 分支 | 行 | 是否可能 loop |
|---|---|---|---|
| 1 | `!now.keepAlive`（`auto_switch off`） | 123-143 | 否（早 return + `skip:off` 审计）|
| 2 | `event.outcome !== "completed"`（aborted/error） | 144-151 | 否（`idle-cleared` :147 + `armSettleFallback` :149）|
| 3 | 交接线命中 `out.hit` | 161-205 | 否（`handoff-skip` / `handoff-auto-submitted` / `handoff` steer）|
| 4 | 等待件 `waiting.timers \|\| waiting.jobs` | 206-217 | 否（`clearIdle` :208 + `timer-wait` 审计 :210 + return）|
| 5 | `loopEnabled()` | 218-223 | **是**：`rt.wake({text: loopText(round), cwd, kind:"loop", deliverAs:"followUp"})` :220 + `audit({kind:"loop-wake", round, cwd})` :221 + return :222 |
| 6 | 否则 | 224-226 | 原 `armIdle`（`idle-wait`）:225 |

- **顺序正确**：交接 > 等待件 > loop > idle（与 PLAN「loop 语义」一致；旧错误/abort 在 2 就 return）。
- **wake kind/deliverAs**：`kind:"loop"`、`deliverAs:"followUp"` ✓（数值与 PLAN 一致）。
- **audit**：`loop-wake` + `round`/`cwd` ✓。
- **`PI_AUTO_LOOP=off` 回退**：走 6 原 idle 分支（`armIdle`；`PI_AUTO_IDLE_NUDGE` 默认 0 ⇒ 实际只是 clearIdle，不排程）—— 与 PLAN 一致。
- **policy 纯度**（`pi-auto/src/policy/loop.ts`）：仅 `import { notifyTag } from "pi-plugin-kit"`，无 fs、无 units/extensions 反向依赖；`loopText` 以 `notifyTag("auto","loop")` 开头（`【pi:auto:loop】`），单行文案 ≤2 行；`loopEnabled` 对 `0/off/false/no`（trim+lowercase）关，空/其它默认开 ✓（与 README 表 `PI_AUTO_LOOP on` 一致）。
- **README/工具描述**：`pi-auto/README.md` 去掉「不做 loop」，新增「最简 loop（续轮）」段 + `PI_AUTO_LOOP` 表行；`switch.ts` 的 `auto_switch` description 同步（不再写「不做 loop」）✓。

**测试真实性**（`pi-auto/test/loop.test.mjs`，5 个 `test(`，全部非空断言）：见 §4 的阴性控制。
**`helpers.mjs` 默认 `loop="off"` 是否架空旧用例**：否 —— 旧用例 `pi-auto.test.mjs:185`（改名「loop 关（夹具默认）」）仍断言 `h.state().idleDueAt` 与 `delay ≈ 5*60_000`，即**原 idle 语义被真实断言**；`PI_AUTO_LOOP` 已加进 `OWN_ENVS`（`helpers.mjs:37`），用例间不串环境污染 ✓。

### 3.2 lane B —— pi-mailbox delivery 拆分

- **barrel 导出集等价**（脚本对拍 `git show 0a0aafc:pi-mailbox/src/delivery.ts` vs 新 `delivery.ts` + `plan.ts` + `drain.ts`）：

```
BASE vals : DELIVERED_ID_TTL_MS, DELIVERED_KEY_TTL_MS, WRONG_RECIPIENT_REASONS, dedupeLedgerKeyOf,
            deliveredLedgerMax, drainInbox, isExpired, isStaleCtx, messageIdOf, planDelivery,
            resolveDeliverAs, sha12, wrongRecipientReason                (13)
BASE types: DeliverAs, DeliveryPlan, DrainDeps, InboxAttachment, InboxItem, InboxMessage,
            InstanceIdentity, WrongRecipientReason                       (8)
plan  vals : WRONG_RECIPIENT_REASONS, dedupeLedgerKeyOf, isExpired, messageIdOf, planDelivery,
             resolveDeliverAs, sha12, wrongRecipientReason               (8)
plan  types: DeliverAs, DeliveryPlan, InboxAttachment, InboxItem, InboxMessage, InstanceIdentity,
             WrongRecipientReason                                        (7)
drain vals : DELIVERED_ID_TTL_MS, DELIVERED_KEY_TTL_MS, deliveredLedgerMax, drainInbox, isStaleCtx (5)
drain types: DrainDeps                                                   (1)
BARREL     : 13 vals + 8 types（逐名一致）
MISSING vals in impl: []   EXTRA vals in impl: []
MISSING types in impl: []  EXTRA types in impl: []
```

- **无文本/行为改变**：把 BASE 全文行多重集对 `plan.ts + drain.ts` 行多重集做差 —— 被删的只有 1 行头注释 + 6 行旧 import，新增的只有 2 个新头注释 + 拆分后的 import（含 `drain.ts` 从 `./plan.ts` 引 8 个名字）。**所有实现行逐字保留**（含注释里的 `timer-wait`/`CLAIM_*` 文案）。
- **`plan.ts` 纯度**：只 import `node:crypto`、`pi-plugin-kit`（`deliverAsOf`/`mergeBatch`）、`../contract.mjs`（`MESSAGE_ID_MAX` 常量）；无 `fs`、无 `path`、无写盘，只有 `Date.now()`/`process.env` 默认参数（与 BASE 同）。
- **`drain.ts` 副作用边界**：`fs`/`path`/`atomicWriteJson`/`logLine`/`mailboxRoot`/`gc.ts` 全在 drain；台账常量 `DELIVERED_*` 在 drain；`isStaleCtx` 仍在 drain（`isStaleContextError` 薄转出）✓。
- **消费面不变**：`pi-mailbox/index.ts:46/47/80/89/90`、`pi-mailbox/src/attachments.ts:18` 全走 `./src/delivery.ts` barrel（未改）✓。
- 新增 `pi-mailbox/test/delivery-barrel.test.mjs`：`Object.keys(delivery).sort()` 硬编码 13 个运行时导出名 —— 真断言，能抓漏转出/多转出。

### 3.3 lane D —— pi-agent-handoff 扩展拆分

- **入口行为不变**：`extensions/pi-agent-handoff.ts`（470 → **66 行**）只留路径常量 + `const runtime = createHandoffRuntime({...})`（仍在**模块顶层**，与 BASE 的模块级 `provider`/`lastHandoff`/`let usedThisRun` 同生命周期）+ `export default function (pi)`，装配顺序仍是 tool → command → events，`inChildProcess()` 早退与 provider 注册保持 ✓。
- **parts 注册面与 BASE 一一对应**（逐函数比对 BASE 全文）：
  - `parts/tools.ts`：`session_handoff` 的 schema/description/promptSnippet/promptGuidelines/execute 逐字保留；`usedThisRun` 从闭包 `let` 变 `runtime.usedThisRun`（同一份可变状态，语义等价）。
  - `parts/commands.ts`：`/handoff-new` 的全部出口（`no-brief`/`brief-too-short`/`brief-too-large`/`debounce`/`same-session`/`not-tui`/`timeout`/`switch-cancelled`/`swapped` + `withSessionRan` 的 lateConfirm 兜底 + `void injectUserMessage(...)` 不 await）逐条对应。
  - `parts/events.ts`：`agent_settled`（`claimSettleDispatch` 仲裁 + `deferred` 审计 + `injectCommand(pi,"/handoff-new",{deliverAs:"followUp"})`）、`before_agent_start`（`usedThisRun=false` + `clear("new-turn")`）、`session_shutdown`、`session_start` 逐条对应。
  - `parts/runtime.ts`：`readConfig` / `lastHandoff` store / `provider`（`store`/`briefDir`/`stateDir`/`config`/`child` 五参一致）/ `bridgeHintShown` 一次性提示 / `notifySwitchBridge`（`speak: unattended() || lastHandoff.clock(cwd)!==0`）/ `SAME_SESSION_REFUSAL` 文案逐字保留。
- **全文行多重集差集**：BASE → (entry + parts) 只有 import、`provider.`→`runtime.provider.` 之类的**引用改写**与新增 `HandoffRuntime`/`createHandoffRuntime` 类型壳，**没有逻辑行丢失**。
- **发布面**：`pi-agent-handoff/package.json` `files: ["extensions","src",...]` 是目录粒度 ⇒ `extensions/parts/` 随包；`pi-mailbox` 的 `files: ["index.ts","src",...]` 同理含 `src/delivery/`；`pi-auto` 的 `files` 含 `src` ⇒ `src/policy/loop.ts` 随包 ✓（`portability` 腿 24/24 绿亦印证）。

### 3.4 C24 改为 `pi-mailbox/src/delivery/plan.ts`

- 实现事实：`pi-mailbox/src/delivery/plan.ts:7` `import { deliverAsOf, mergeBatch } from "pi-plugin-kit"`，`:112` `const plan = mergeBatch(items, {...})`；barrel（`delivery.ts`）与 `drain.ts` 都**不再** import/调 `mergeBatch`，所以指向 `plan.ts` 正是唯一实现点 ✓。
- C24 读该文件后仍要求「import 同名 + 调 `mergeBatch(`」+「无 dedupeKey 过滤环」；`pass=34 fail=0` 里 C24 PASS，输出「2 个消费方只 import/调 kit.mergeBatch；无 dedupeKey 过滤环」。**没有放宽**（判据文本一字未改，只改了消费方路径）。

---

## 4. 阴性控制（只读；产物只在 `/tmp`，未改仓库）

1. **loop 断言有判别力**：把 `loop.test.mjs` 拷到 `/tmp/negctl/` 并只把**阳性用例**的 `createHost({loop:"on"})` 改成 `loop:"off"`：
```
$ node --test /tmp/negctl/loop-neg.test.mjs
✖ loop on + keepAlive + settle completed 无等待件 ⇒ 发 kind=loop 的 followUp 唤醒 + loop-wake 审计
  AssertionError: 应收到 loop 续轮唤醒
ℹ tests 5 / pass 4 / fail 1
```
   ⇒ 阳性断言不是空断言；另外 3 条阴性是真断言（`filter(...).length === 0`、`doesNotMatch /"kind":"loop-wake"/`、`idleDueAt`/`phase` 相等）。
2. **C14 名字同源判据有判别力**：把 `injectCommand(pi, "/handoff-new"` 篡改成 `"/handoff-old"`（内存里改，只读）：
```
dispatch= handoff-new   registered= handoff-new   equal= true
tampered dispatch= handoff-old   equal= false     ⇒ 判据会红
```
3. **C15 上限判据有判别力**：把 `32 * 1024` 改成 `64 * 1024`（内存）：
```
C15 expr= "32 * 1024" parse= 32768 ; tampered parse= 65536 ⇒ 判据会红
```
4. **handoff-api 6 个 reason 真落在 parts 上**：`no-brief / brief-too-short / brief-too-large / debounce / same-session / not-tui` 全部命中 `parts/commands.ts`（前/后两者另命中 `parts/tools.ts`）⇒ 拼 entry+parts 是「搬家跟着搬」，不是「放宽成任一文件出现就算过」。
5. **`support.test.mjs` 的 AGENT_DIR 判据**：读取面从「入口」扩成「入口 + parts」——**更强**（原来只扫入口，现在 parts 也扫）；`const AGENT_DIR = agentDirFromEnv()` 仍只在入口断言 ✓。

**仍偏弱的判据（不作为阻塞项）**：见 P2-3（`readHandoffEntry()` 的 `catch { parts = [] }` 静默降级）、P2-2（缺 `PI_AUTO_LOOP` 未设的端到端用例）。

---

## 5. 发现分级

### P0（阻塞）

**P0-1 `typecheck` 门红：`kind: "loop"` 不在 `WakeKind`** 
- 位置：`pi-auto/src/units/session/settle.ts:220`（lane A 新增行）vs `pi-auto-core/index.d.mts:61`
  `export type WakeKind = "timer" | "bg" | "idle" | "nudge" | "handoff" | "night" | "boot";`
- 证据（可重跑）：
```
$ npm run typecheck --silent
pi-auto/src/units/session/settle.ts(220,51): error TS2322: Type '"loop"' is not assignable to type 'WakeKind | undefined'.
$ bash tools/verify.sh     → FAIL typecheck（rc=2）, SUMMARY pass=10 skip=0 fail=2 mode=fast
```
- 影响：PLAN「硬约束 · 全量 `bash tools/verify.sh` 在 E 收口前必须绿」；这是**代码侧**腿，不是 wave2 文档项。运行时无影响（`pi-auto-core/src/wake.mjs` 只用 `kind` 记审计 `wake-delivered.kinds`，不做枚举校验），所以单测/契约门全绿也照不出来。
- **最小修法**：把 `"loop"` 加进 `pi-auto-core/index.d.mts:61` 的 `WakeKind` 联合（改 1 行）。
  - ⚠️ `pi-auto-core/` **不在 `expected-paths.txt`** ⇒ 需要父会话二选一并改 plan：① 把 `pi-auto-core/index.d.mts` 加进 lane A 的写面（推荐；`pi-auto-core` 是已发布 0.1.0，E 轮按 patch bump 并在 CHANGELOG 记一句「类型面加 wake kind `loop`（无运行时变化）」）；② 若坚持不动 pi-auto-core，则 `settle.ts` 得换用已存在的 kind（`"idle"`/`"nudge"`），但这与 PLAN 写死的 `kind: "loop"` 冲突，且审计里再也分不出续轮唤醒 —— 不推荐。
  - 附注：`loop.test.mjs` 的阳性用例标题写「发 kind=loop 的 followUp 唤醒」，但断言只查文案/`deliverAs`/`loop-wake` 审计，**没有断言 `kind === "loop"`** —— 所以这条门只有 `tsc` 在守。
  - 修完的验证命令：`npm run typecheck --silent`（应无输出）+ `bash tools/verify.sh`（应 `fail=0`）。

### P1

无。

### P2（报告 / 不阻塞）

- **P2-1 loop 分支没有 `clearIdle()`**（`pi-auto/src/units/session/settle.ts:218-223`）。同一函数里所有其它终止支（`!keepAlive`、`outcome!=completed`、`out.hit`、`waiting.timers||jobs`）都先 `rt.clearIdle()`；loop 分支直接 `return`。在**显式启用已废弃的 `PI_AUTO_IDLE_NUDGE`** 时，上一轮由 `handoff-unavailable`（`settle.ts:177` 的 `keepAliveNow(rt) && rt.armIdle(...)`）或 `armSettleFallback`（`settle.ts:64`）排下的 idle 计时器会留着，之后与 loop 续轮一起到点（多一条 `idle 轻推`）。默认配置不可达（`idleNudgeDelay` 默认 `null` ⇒ `armIdle` 自己 `clearIdle`）。最小修：在 loop 的 `rt.wake(...)` 前加一行 `rt.clearIdle();`（与兄弟分支对齐；不动现有断言：loop 用例已断言 `idleDueAt === null`）。
- **P2-2 生产默认值缺端到端证据**。`helpers.mjs:65` 默认 `loop="off"`（保住旧用例语义，正确），但**没有任何用例用 `createHost({ loop: null })`**（env 未设）跑过 —— 即「`PI_AUTO_LOOP` 未设 ⇒ loop 开」这条**生产默认**只有纯函数断言 `loopEnabled({})===true`，没有 end-to-end 覆盖；也没有 loop on + `outcome="aborted"` 的显式阴性用例（当前靠 `settle.ts:147` 早 return 保证不可达）。建议各补 1 条（便宜、能挡将来把 `loopEnabled` 默认值改反）。
- **P2-3 `tests/contracts/contract-check.mjs:90-106` `readHandoffEntry()` 的 `readdirSync`（:99）被 `catch { parts = [] }`（:103-104）吞掉**：parts 目录读不到时会静默退化成「只读入口」，C14/C15 可能给出误导性的通过/失败信息。建议 `catch` 里 `bad(id, "extensions/parts 不可读")` 或让它抛（`contract-check.mjs` 其余读取面 `read()` 失败即 `undefined` ⇒ 上层 `bad`）。判据本身没放宽（仍要求 `injectCommand`/`registerCommand` 同名、`const MAX_BRIEF_BYTES = <数字表达式>` 解析值 = 32768）。
- **P2-4 `.pi/responsibility/registration.tsv` 行号漂移**：`pi-agent-handoff` 的 tool/command/event 行仍写 `extensions/pi-agent-handoff.ts:137/220/428/451/458/463`，实现已搬进 `parts/*.ts`。`check-registration-matrix.mjs` 明确「行号不作判据」（`registration-matrix` 腿 PASS，无 WARN 打印），所以不阻塞；但该文件不在任何 lane 的写面，建议 E 轮顺手 `node scripts/check-registration-matrix.mjs --write` 重生成。
- **P2-5（观察，非发现）** 我 13:44 跑 verify 时 `G4` 红（`ownership.md:45` 还指入口），lane C 13:45:47 落盘后转绿。wave1 的 A/B/D 本身没越界；只是记录「lane C 与我的复核并发」这一事实，父会话在排 wave2 reviewer 时按 C 的最终状态复跑 `tools/verify.sh` 即可。

---

## 6. 结论

**REJECT（唯一阻塞项 P0-1）**

- lane A：loop 语义/顺序/文案/开关/测试**均符合 PLAN 的「loop 语义」段**，但 `kind:"loop"` 撞 `WakeKind` 联合 ⇒ `typecheck` 红 ⇒ 需父会话决定是否把 `pi-auto-core/index.d.mts` 纳入写面（1 行修）。
- lane B：导出面 13 值 + 8 类型逐名等价，实现行逐字保留，`plan.ts` 纯 / `drain.ts` 副作用边界清晰，C24 指向 `plan.ts` 与实现一致。**无问题**。
- lane D：入口 66 行只留装配、`export default` 与注册顺序不变、parts 逐函数对应、3 处源码文本判据**跟着搬且未放宽**（阴性控制已验证有判别力）。**无问题**。
- 写面：A/B/D 未越界。

**修完 P0-1 后的放行条件**：`npm run typecheck --silent` 干净 + `bash tools/verify.sh` 的 `fail=0`（若届时 lane C 已落盘，G4 应保持绿）。

---

## 7. 可重跑命令

```bash
cd /home/xuqianhui/pi-plugins
# 1) 三条 lane gate
for l in a b d; do bash .pi/plans/refactor-loop-layers-20261219/gate.sh --lane $l | tail -2; done
# 2) 契约门
node tests/contracts/contract-check.mjs | tail -1        # 期望 SUMMARY pass=34 fail=0
# 3) 全量（门 + 类型）
bash tools/verify.sh                                     # 期望 SUMMARY ... fail=0
# 3a) 单腿
node tools/boundary-gates.mjs g4                         # 期望 violations=0
npm run typecheck --silent                               # 期望无输出（P0-1 未修时会报 TS2322）
# 4) 用例计数
for p in pi-auto pi-mailbox pi-agent-handoff; do npm test -w $p 2>&1 | grep -E '^ℹ (tests|pass|fail)'; done
# 5) 写面核对（path ∈ expected-paths.txt）
node -e '
const {execSync}=require("child_process"),fs=require("fs");
const exp=fs.readFileSync(".pi/plans/refactor-loop-layers-20261219/expected-paths.txt","utf8")
  .split("\n").map(s=>s.replace(/#.*/,"").trim()).filter(Boolean);
execSync("git status --porcelain").toString().split("\n").filter(Boolean).forEach(l=>{
  const p=l.slice(3).trim().replace(/^"|"$/g,"");
  if(p.startsWith(".pi/plans/refactor-loop-layers-20261219/")) return console.log("plan-self", p);
  console.log(exp.some(e=>e.endsWith("/")?p.startsWith(e):p===e) ? "OK " : "OUT", p);
});'
# 6) barrel 导出面对拍（BASE 0a0aafc）
git show 0a0aafc:pi-mailbox/src/delivery.ts | grep -nE '^export (async )?(function|const|type|interface) '
# 7) 阴性控制（只写 /tmp）
mkdir -p /tmp/negctl && sed -e 's#"./helpers.mjs"#"/home/xuqianhui/pi-plugins/pi-auto/test/helpers.mjs"#' \
  -e 's#"../src/policy/loop.ts"#"/home/xuqianhui/pi-plugins/pi-auto/src/policy/loop.ts"#' \
  pi-auto/test/loop.test.mjs > /tmp/negctl/loop-neg.test.mjs
# 再把阳性用例第一处 createHost({ loop: "on" }) 改成 "off"，应 1 fail（证明断言有判别力）
node --test /tmp/negctl/loop-neg.test.mjs | tail -6
```
