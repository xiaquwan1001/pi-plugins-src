# reviewer-final —— refactor-loop-layers-20261219（终稿独立复核）

**复核时间**：2026-12-19｜**BASE**：`0a0aafc`（工作树未提交）｜**只读复核**（本文件是唯一写入）
**复核对象**：wave1 的 A（loop）/ B（mailbox delivery 拆分）/ D（handoff 扩展拆分）+ wave2 的 C（分层/文档收口）+ lane A 返工（旧 loop 正形）
**结论**：**PASS-WITH-NOTES** —— 0 条 P0、0 条 P1；4 条 P2（均非阻塞，1 条是写面外的源码头注释漂移）。所有门、契约、用例、阴性控制均独立重跑并记录。

---

## 1. 独立重跑（全部自己跑，未采信他人自报）

### 1.1 `gate.sh`（五条腿 all）

```
$ bash .pi/plans/refactor-loop-layers-20261219/gate.sh
== refactor-loop-layers-20261219 gate ==
PASS A1 loop: pi-auto 最简 loop（policy/loop.ts + settle 驱动 + 阴性用例 + README）
PASS B1 mailbox: delivery.ts 拆 plan/drain + barrel 兼容，用例绿
PASS C1 layer: plugin-review structure 0 findings + ownership/capabilities/README 分层文档同步
PASS D1 handoff: 扩展装配拆 parts，源码文本用例/契约读取面对齐，用例绿
PASS E1 surface: expected-paths 全在盘上 + 全仓 verify/affected tests

SUMMARY pass=5 fail=0 skip=0          # rc=0
```

### 1.2 `gateplan check`

```
$ gateplan check .pi/plans/refactor-loop-layers-20261219
SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0      # rc=0（无 FAIL、无 WARN）
```

### 1.3 `tools/verify.sh` / typecheck / 契约门

```
$ bash tools/verify.sh
PASS G1（工具名唯一）        rc=0   G1 names=11 dup=0
PASS G2（状态根唯一写方）    rc=0   G2 roots=9 violations=0
PASS G4（settle 派发者↔表）  rc=0   G4 dispatchers=2 listed=2 violations=0
PASS G5（能力单一实现，棘轮） rc=0   G5 capabilities=21 violations=0
PASS contract（跨仓契约 C1-C32） rc=0   SUMMARY pass=34 fail=0
PASS release-face（registry↔package.json） rc=0   SUMMARY pass=28 fail=0 skip=0 mode=offline
PASS prepublish-scan（发布面隐私/路径） rc=0   block=0 advisory=156
PASS docs-gate（随包 docs A/B/C） rc=0
PASS registration-matrix（注册面↔台账） rc=0   SUMMARY pass=1 fail=0 skip=0 rows=110 packages=24
PASS catalog（catalog↔workspace/package.json） rc=0
PASS portability（tarball/import/打包/零配置） rc=0   SUMMARY pass=24 fail=0 total=24
PASS typecheck（根 tsconfig 覆盖全部 .ts） rc=0
SUMMARY pass=12 skip=0 fail=0 mode=fast        # rc=0

$ npm run typecheck --silent
（无输出，rc=0）

$ node tests/contracts/contract-check.mjs | tail -1
SUMMARY pass=34 fail=0              # rc=0
```

> wave1 的 P0-1（`kind:"loop"` 不在 `WakeKind`）已消失：`settle.ts` 不再出现 `kind:"loop"`，
> `grep -nE 'kind: "loop"|rt\.wake|sendUserMessage|notifyTag|【pi:auto:' pi-auto/src/policy/loop.ts`
> 无命中；`settle.ts` 里的 `rt.wake` 只剩 handoff 三条既有分支（:138/:173/:198/:202）。

### 1.4 受影响包用例（腿里被藏起来的计数）

```
$ npm test -w pi-auto           → ℹ tests 157 / pass 157 / fail 0 / skipped 0
$ npm test -w pi-mailbox        → ℹ tests 145 / pass 145 / fail 0 / skipped 0
$ npm test -w pi-agent-handoff  → ℹ tests 140 / pass 134 / fail 0 / skipped 6
$ node scripts/plugin-review.mjs --mode structure --json --no-write
  → rc=0, structure.findings = 0（自己解析 JSON 取 length，不是看摘要）
```

---

## 2. 写面核对（`git status --porcelain -uall` ↔ `expected-paths.txt`）

机械比对（脚本见 §7）：**outOfBounds = 0**，`declared=45 / actual=38`（plan 自身 11 个文件按约定忽略）。

| 路径 | 状态 | lane |
|---|---|---|
| `pi-auto/src/policy/loop.ts`（新） | ?? | A |
| `pi-auto/src/units/session/settle.ts` | M | A |
| `pi-auto/src/units/session/switch.ts` | M | A |
| `pi-auto/test/{helpers.mjs,pi-auto.test.mjs}` + `loop.test.mjs`（新） | M/?? | A |
| `pi-auto/README.md` | M | A |
| `pi-mailbox/src/delivery.ts` + `src/delivery/{plan,drain}.ts`（新） | M/?? | B |
| `pi-mailbox/test/delivery-barrel.test.mjs`（新） | ?? | B（`pi-mailbox/test/`）|
| `pi-agent-handoff/extensions/pi-agent-handoff.ts` + `extensions/parts/{commands,events,runtime,tools}.ts`（新） | M/?? | D |
| `pi-agent-handoff/test/{handoff-api,support}.test.mjs` | M | D |
| `tests/contracts/contract-check.mjs` | M | D（C14/C15/C24 读取面）|
| `docs/{ownership,capabilities}.md`、`scripts/plugin-review.mjs`、5 个 L1 README（hub-client/session-inject/source-gate/project-rules/session-integrity） | M | C |
| `.pi/plans/refactor-loop-layers-20261219/**` | ?? | plan 自身（忽略）|

- **无越界**：没有任何 `package.json` / `package-lock.json` / `CHANGELOG.md` / `registry.tsv` / `sessions.md` / `catalog.json` / 其他包被改（`git status | grep -iE 'package.json|CHANGELOG|package-lock|registry.tsv|sessions.md|catalog'` 无输出）⇒ 版本/CHANGELOG 回填确实留给 lane E ✓。
- 无 `.pi/plans/` 其他轮次文件被动到（只有本轮目录出现）✓。

---

## 3. 语义审查

### 3.1 lane A —— 最简 loop（旧 loop 正形，非 nudge）

**驱动器**（`pi-auto/src/units/session/settle.ts:218-243`，已逐支核对）：

| 顺序 | 分支 | 行 | 结果 |
|---|---|---|---|
| 1 | `!now.keepAlive`（`auto_switch off`） | 122-140 | 早 return，`skip:off` 审计；不 loop |
| 2 | `event.outcome !== "completed"` | 143-150 | `clearIdle` + `idle-cleared` 审计 + `armSettleFallback`；不 loop |
| 3 | 交接线命中 `out.hit` | 160-203 | `handoff-skip` / `handoff-auto-submitted` / `rt.wake(kind:"handoff")`；不 loop |
| 4 | `waiting.timers \|\| waiting.jobs` | 205-216 | `clearIdle` + `timer-wait` 审计 + return；不 loop |
| 5 | `loopEnabled()` | 218-238 | **loop**：`rt.clearIdle(); rt.nudgeAttempts = 0; rt.touch(ctx,{phase:"continue"}); audit({kind:"continue", cwd, round});` 并 `return { entries:[...(event.entries ?? []), {type:"custom_message", customType:"pi-auto-continuation", display:true, content: loopText(round)}], continue: true }` |
| 6 | 否则（loop 关） | 240-241 | 原 `armIdle(touch(idle-wait))`（`PI_AUTO_IDLE_NUDGE` 默认关 ⇒ `armIdle` 自己 `clearIdle` 不排程，`idle.ts:193-198`）|

- **顺序与 PLAN「loop 语义」一致**：keepAlive → completed → 交接线 → 等待件 → loop → idle ✓。
- **没有 nudge/wake 形式**：loop 分支不调 `rt.wake` / `sendUserMessage` / `notifyTag`；无 `kind:"loop"`；无 `【pi:auto:` 标签（`loop.ts` 全文无 `pi-plugin-kit` import，`loop.test.mjs` 有反证断言 `!text.includes("【pi:auto:")`）✓。
- **宿主契约核对**（不是自造接口）：`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:786-792,814-823` —— `BoundaryResult {entries?: SessionBoundaryDraft[]; continue?: boolean}`、`CustomMessageEntryDraft {type:"custom_message"; customType; content; display}`、`AgentBeforeSettleEvent extends BoundaryState {entries; continue; …}`。本实现字段名/形状逐项吻合；`AgentBeforeSettleEventResult = BoundaryResult` ✓。`event.entries ?? []` 正确保留既有草稿（不覆盖）✓。
- **`PI_AUTO_LOOP=off` 回退**：走第 6 支原 idle 路径；`helpers` 默认 `loop="off"` 只是保住旧用例语义，生产默认 `loopEnabled({})===true` 有端到端用例（`loop.test.mjs:94-106`，`loop:null` 且断言 `process.env.PI_AUTO_LOOP===undefined`）✓。
- **policy 纯度**：`pi-auto/src/policy/loop.ts` 仅两个导出 `loopText(round)` / `loopEnabled(env)`，零 import（无 fs / 无 units 反向依赖 / 无 notifyTag）✓；`loopEnabled` 对 `0/off/false/no`（trim+lowercase）关，空/其它默认开 ✓；`loopText` 单行、101 字符、带轮次、指出 `session_handoff` 与 `auto_switch({action:"off"})` ✓。
- **旧 loop 正形对照**（PLAN 引的锚点是真）：`git show 2d2af17^:extensions/pi-auto.ts` 的 `continuationText`（:184-189）与 settle 返回体（:1682-1697）和新实现同形（`custom_message` + `pi-auto-continuation` + `display:true` + `continue:true`）✓。
- **README / 工具描述同步**：`pi-auto/README.md` 去掉「不做 loop」，新增「最简 loop（续轮）」段 + `PI_AUTO_LOOP` 表行；`switch.ts:73-75` 的 `auto_switch` description 不再写「不做 loop」并正确描述 loop 形状 ✓。
- **测试真实性**（`pi-auto/test/loop.test.mjs`，7 个 `test(`，全部带具体断言）：
  - 阳性断言真：`res.continue===true`、`entries.at(-1)` 的 `type/customType/display/content` 逐字段断言、`h.woken().length===0`（两条：立刻 + 等 60ms 合并窗）、`state().phase==="continue"`、`idleDueAt==null`、`/"kind":"continue"/` 审计、`doesNotMatch /"kind":"loop[^"]*"/`。
  - 阴性断言真：`auto_switch off`（`res===undefined` + 无 continue 审计）、等待件 `auto_timer set`（`timer-wait` 审计 + 无 continue + `idleDueAt==null`）、`PI_AUTO_LOOP=off`（走 idle，`idleDueAt` 真被断言）、`aborted`/`error` 两个 outcome。
  - 不是同义反复：见 §4 的 4 条阴性控制（改 `continue:false` / 改 `loopEnabled` 默认值分别精确打红对应用例）。
  - 旧 idle 语义没被夹具架空：`pi-auto.test.mjs:184` 改名为「loop 关（夹具默认）」，仍断言 `idleDueAt` 与 `delay≈5min` ✓；`PI_AUTO_LOOP` 已进 `helpers.mjs` 的 `OWN_ENVS` ✓。

### 3.2 lane B —— pi-mailbox delivery 拆分

- **导出面等价**（BASE `0a0aafc:pi-mailbox/src/delivery.ts` 的 13 个运行时导出 + 8 个类型，逐名在 barrel 出现；`delivery-barrel.test.mjs` 用 `Object.keys(delivery).sort()` 硬编码 13 个名字做真断言）✓。
- **行为保持**（脚本见 §7）：把 BASE 与 `plan.ts`+`drain.ts` 的**全部 33 个顶层声明**（含非导出 helper：`requeueClaimed`/`DeliveredLedger`/`fillLedger`/`loadDeliveredLedger`/`pruneLedger`/`saveDeliveredLedger`/`isThenable`/`duplicateReasonOf`/`dropClaimed`/`deadLetterRejected`/`claimedPidOf` 等）去注释+压空白后**逐字比对：bad=0，无新增/缺失声明** ✓。
- **边界**：`plan.ts` 只 import `node:crypto`、`pi-plugin-kit`（`deliverAsOf`/`mergeBatch`）、`../contract.mjs`（常量），无 fs/path/写盘；`drain.ts` 承接 `fs`/`path`/`atomicWriteJson`/`logLine`/`mailboxRoot`/`gc.ts`/`isStaleContextError`，台账常量与 `isStaleCtx` 在 drain ✓。
- **消费面不变**：`pi-mailbox/index.ts:46,47,80,89,90` 仍走 `./src/delivery.ts` barrel ✓。
- wave1 P2 相关：C24 消费方路径改到 `plan.ts` 与实现一致（`mergeBatch` 只在 `plan.ts:112` 被调）✓。

### 3.3 lane D —— pi-agent-handoff 扩展拆分

- **入口**（`extensions/pi-agent-handoff.ts`，66 行）：只留 5 个路径常量（逐字与 BASE 一致，含 `CONFIG_FILE` 的 `PI_AGENT_HANDOFF_CONFIG` 优先级）、`createHandoffRuntime({...})` 仍在**模块顶层**（与 BASE 的模块级 `provider`/`lastHandoff`/`let usedThisRun` 同生命周期）、`export default function (pi)` 保留 `inChildProcess()` 早退、`registerHandoffProvider(runtime.provider)`，装配顺序 **tool → command → events** 与 BASE 相同 ✓。
- **parts 与 BASE 逐面对应**：`tools.ts`（schema/promptSnippet/promptGuidelines/execute 全文保留，`usedThisRun`→`runtime.usedThisRun` 同一份可变状态）、`commands.ts`（全部 9 个出口 + `withSessionRan` lateConfirm + 不 await `injectUserMessage` + 回滚语义逐条保留）、`events.ts`（`agent_settled` 的 `claimSettleDispatch` 仲裁 + `deferred` 审计 + `injectCommand(pi,"/handoff-new",{deliverAs:"followUp"})`、`before_agent_start`、`session_shutdown`、`session_start`，**事件注册顺序与 BASE 同**）、`runtime.ts`（`readConfig` / `createLastHandoffStore` / `createHandoffProvider` 五参 / `bridgeHintShown` 一次性提示 / `notifySwitchBridge` 的 `speak: unattended() || lastHandoff.clock(cwd)!==0` / `SAME_SESSION_REFUSAL` 文案逐字保留）✓。
- **3 处源码文本判据跟着搬且未放宽**：
  - `pi-agent-handoff/test/handoff-api.test.mjs:103-116`：读取面 = 入口 + `parts/*.ts`（排序拼接），6 个 reason 仍逐个 `assert.match` ✓。
  - `pi-agent-handoff/test/support.test.mjs:245-254`：禁止 `process.env.PI_CODING_AGENT_DIR` 的扫描面从「入口」扩到「入口+parts」——**更强**；`const AGENT_DIR = agentDirFromEnv()` 仍只在入口断言 ✓。
  - `tests/contracts/contract-check.mjs:91-107`：`readHandoffEntry()` 现在**`catch` 里 `throw`**（wave1 P2-3 已修），C14/C15 仍要求派发名==注册名、`MAX_BRIEF_BYTES` 数字表达式解析值==32768（正则一字未改）✓。
- **发布面**：`pi-agent-handoff/package.json` 的 `files` 为目录粒度（`extensions`），`portability` 腿 24/24 绿 ✓。

### 3.4 lane C —— 分层/文档收口

- **plugin-review structure findings=0**（自己跑，rc=0 且 JSON 解析 `length===0`）✓。
- **白名单精度**：`scripts/plugin-review.mjs:787-789` 新增的 allow 是**文件粒度** `(d === "pi-hub-client" && rel === "index.mjs")`，且该文件里命中 `helperDef` 名单的函数只有 `resolveHubEndpoint` 一个（`grep -nE '(export )?function (writeJsonAtomic|…|resolveHubEndpoint|…)\s*\(' pi-hub-client/index.mjs` 只命中 :100）⇒ 未顺带放过其他重复实现候选 ✓；与 `docs/ownership.md`/G5（`capabilities=21 violations=0`）口径一致。
- **4 个 L1 README 主题内容真实（逐条对源码核）**：
  - `pi-hub-client/README.md`：`resolveHubEndpoint` 返回 `undefined` 的条件（`index.mjs:131`，仅在无 `PI_HUB_URL` 且未传 `opts.port` 且 listen port 非有限/<=0）、`tokenSource:"none"`（:146）、`hubFetchJson` 不设默认超时/不重试（:230）全部与源码吻合 ✓。
  - `pi-project-rules/README.md`：`<agentDir>/project-rules/config.json`（`engine.mjs:102`）、`confirmTimeoutMs` 夹 1s–600s（:108）、CLI `77` SKIP（`bin/project-rules.mjs:83/92/102/111/150/154`，且 `test/project-rules.test.mjs:147-153` 有阴控）、"无其它环境变量"（`process.env.*` 直读只有 `PI_CODING_AGENT_DIR` 经 kit）✓。
  - `pi-session-inject/README.md`：三条 `TypeError` 文案逐字对得上 `src/inject.mjs:46/72/103/107`，"`tryInjectUserMessage` 只接同步抛"（:83）✓。
  - `pi-source-gate/README.md`：`problem` 码名（`index.mjs:35-48`）、`UNATTENDED_SOURCES = ["mailbox","auto","handoff"]`（:24）、路径优先级（:75-85）✓。
- **`docs/ownership.md`/`docs/capabilities.md` 与实现一致**：
  - ownership :16 `agent_before_settle` 行：`pi-auto/extensions/pi-auto.ts:155`（盘上就是 `pi.on("agent_before_settle"…)`）+ 身体 `settle.ts` + loop 判据 `policy/loop.ts` + 「返回 `custom_message` 草稿 + `continue:true`，非 nudge/wake，`PI_AUTO_LOOP=off` 关」✓。
  - **handoff parts 行号抽查 6 处全吻合**：`parts/events.ts:17`（`pi.on("agent_settled"`）、`:40`（`before_agent_start`）、`:47`（`session_shutdown`）、`:52`（`session_start`）、`parts/tools.ts:8`（`registerTool`）、`parts/commands.ts:13`（`registerCommand("handoff-new"`）✓；settle-dispatch 表 :45 也指 `parts/events.ts` ✓。
  - 本轮新增/改动锚点（20 处：`pi-auto.ts:155`、`switch.ts:70`、`events.ts:17/40/47/52`、`tools.ts:8`、`commands.ts:13`、`reload-queue:124/128/144`、`peer-agent:134/193/249`、`taskboard:43/396`、`mailbox:238`、`commands.mjs:223/247`、`undo:128`、`hub-status:42`）逐处在盘上落到了真注册行 ✓。
  - capabilities 新增 loop 段 + 拆分段与代码一致；既有表格里 handoff/mailbox 的锚点也同步到 `parts/events.ts` / `delivery/drain.ts` ✓。
- **`pi-session-integrity/README.md` 版本**：写 `0.10.7` == `pi-session-integrity/package.json.version`（`node -p` 实测 0.10.7），且不再出现「未发布」✓（下文 `## 0.6.0：…` 是历史章节标题，不是版本漂移）。
- **C 没改产品代码**：`scripts/plugin-review.mjs` 只多了 1 个白名单条件 + 2 行注释（见 `git diff`），其余文件都是 `.md` ✓。

### 3.5 wave1 findings 复核

| wave1 发现 | 现状 | 证据 |
|---|---|---|
| P0-1 `kind:"loop"` 撞 `WakeKind` | **已消除**（不再用 wake） | `npm run typecheck --silent` 无输出；`grep 'kind: "loop"' pi-auto/src/units/session/settle.ts pi-auto/src/policy/loop.ts` 无命中 |
| P2-1 loop 支缺 `clearIdle()` | **已修** | `settle.ts:221` `rt.clearIdle();` |
| P2-2 缺生产默认/aborted 端到端用例 | **已修** | `loop.test.mjs:94-125` 两条新用例，阴性控制 NC2 证明其有判别力 |
| P2-3 `readHandoffEntry` catch 吞错 | **已修**（改 `throw`） | `contract-check.mjs:104`；NC3 验证 |
| P2-4 `.pi/responsibility/registration.tsv` 漂移 | **仍在**（现在 6 条） | 见 P2-2 |

---

## 4. 阴性控制 / 反证（只写 `/tmp`，未动仓库）

方法：`rsync -a --exclude=node_modules --exclude=.git ./ /tmp/pi-plugins-neg/` + 软链回 `node_modules`/`.git`；基线在 /tmp 副本上先自证绿（`loop.test.mjs` 7/7，`contract-check` pass=34 fail=0）。

| # | 篡改（/tmp 副本） | 重跑 | 结果 | 结论 |
|---|---|---|---|---|
| NC1 | `settle.ts` 的 `continue: true` → `continue: false` | `node --test pi-auto/test/loop.test.mjs` | **fail=2**（阳性用例 + 默认值用例精确打红），pass=5 | 阳性断言不是空断言；A1 门的 `grep 'continue: true'` 也会红 |
| NC2 | `loop.ts` `if (!raw) return true` → `return false`（默认改关） | 同上 | **fail=2**（policy 用例 + 默认值端到端用例），pass=5 | `PI_AUTO_LOOP` 默认开是被真断言守住的（wave1 P2-2 已补齐） |
| NC3 | 删掉 `pi-agent-handoff/extensions/parts/` | `node tests/contracts/contract-check.mjs` | `FAIL C14-crashed … 目录不可读: ENOENT`、`FAIL C15-crashed …`，`SUMMARY pass=32 fail=2` | 契约读取面不再静默降级（P2-3 修有效）；C14/C15 有判别力 |
| NC4 | `parts/commands.ts` 的 `registerCommand("handoff-new"` → `"handoff-old"` | 同上 | `FAIL C14 … handoff 派发=handoff-new ≠ 注册=handoff-old`，`pass=32 fail=2` | C14 名字同源判据有判别力（跨 entry+parts 拼接后仍成立） |
| NC5 | `pi-agent-handoff/src/brief.ts` 的 `32 * 1024` → `64 * 1024` | 同上 | `FAIL C15 … MAX_BRIEF_BYTES=64 * 1024 → 65536（需 32768）`，`pass=32 fail=2` | C15 上限判据未放宽且有判别力 |
| NC6 | 删掉 `pi-hub-client/README.md` 的「## 排障 / 已知限制」段 | `node scripts/plugin-review.mjs --mode structure --json --no-write` | `findings 1`：`P2 pi-hub-client README 未覆盖主题：troubleshoot` | C1 腿的 `findings=0` 真有判别力（README 主题不是摆设） |

（/tmp 副本用完不清理也不影响仓库；仓库 `git status` 复核前后一致，见 §2。）

---

## 5. LANE.md / PLAN.md 与实际一致性

- PLAN 目标①（loop 正形 `custom_message`+`continue:true`、`policy/loop.ts` 两导出、`PI_AUTO_LOOP`）**与代码逐项吻合**；PLAN 引的旧锚点 `2d2af17^:extensions/pi-auto.ts:184-189/1682-1697` 真实存在且同形 ✓。
- PLAN 目标②（B：`plan.ts`+`drain.ts`+barrel）与盘上一致 ✓；目标③（D：`extensions/parts/*`、入口只留装配 + `export default`）与盘上一致 ✓；目标④（C：4 README 主题 + plugin-review 白名单 + ownership/capabilities + session-integrity 版本）与盘上一致 ✓；目标⑤（E：版本/CHANGELOG/台账）**未动**，如 PLAN 所留 ✓。
- PLAN「硬约束」：腿都在 `legs/*.sh`（gate.sh 只 source `gatekit`）、写面已声明、A/B/D 未 bump、C 未改产品代码（仅 plugin-review 白名单）——全部满足 ✓。
- LANE.md 记录的 wave1 reviewer REJECT（P0-1）与返工口径、wave2 lane C、待 E 收口，与实际流程一致 ✓。
- 唯一措辞瑕疵见 P2-4。

---

## 6. Findings

### P0（阻塞）
无。

### P1
无。

### P2（报告，不阻塞）

**P2-1 `pi-auto/extensions/pi-auto.ts:4` 模块头注释仍写「不做 loop」（写面外）**
- 位置：`pi-auto/extensions/pi-auto.ts:4` `* **不做 loop、不拉起会话、不用 tmux、没有守护进程。**`，紧邻 `:5` 的「叫醒手段就是 pi 自己的 `pi.sendUserMessage`」（loop 续轮既不 wake 也不走 sendUserMessage）。
- 证据：
  ```
  $ sed -n 1,8p pi-auto/extensions/pi-auto.ts
  $ grep -rn "不做" pi-auto/extensions          # 只此一处
  ```
- 影响：纯注释漂移，不影响运行/测试/门（`verify.sh` 全绿）。但同包 README 与 `auto_switch` 描述已改成「有 loop」，源码头注释反向，属 `docs-gate` 里「B：文档默认值/行为与 src 真值一致」的人工判据面。
- 最小修法（1 行）：把 `:4` 的「不做 loop」改为「loop 只在 `agent_before_settle` 边界补一条 `custom_message` 续轮草稿（`continue:true`），不唤醒新会话」；`:5` 的「叫醒手段」补一句区分（wake 走 `sendUserMessage`，loop 走边界返回）。
- ⚠️ 该文件**不在 `expected-paths.txt`**（lane A 写面只列了 README/src/test）⇒ 需父会话决定：并入 E 顺手改，或把 1 行加进写面。不改也可放行（非阻塞）。

**P2-2 `.pi/responsibility/registration.tsv` 6 条 WARN 漂移（D 拆分带来的台账滞后）**
- 证据：
  ```
  $ node scripts/check-registration-matrix.mjs
  WARN drift  pi-agent-handoff tool session_handoff  台账 …pi-agent-handoff.ts:137 → 源码 …/parts/tools.ts:8
  WARN drift  pi-agent-handoff command handoff-new   台账 …:220 → 源码 …/parts/commands.ts:13
  WARN drift  pi-agent-handoff event agent_settled / before_agent_start / session_shutdown / session_start
              → 源码 …/parts/events.ts:17 / :40 / :47 / :52
  PASS registration-matrix rows=110 packages=24 … warn=6   # 行号不作判据，故门仍 PASS
  ```
- 影响：台账第 17-22 行的 `file:line` 还指旧入口，人工定位会翻空；`registration-matrix` 腿明确「行号不作判据」所以不阻塞。wave1 已报（P2-4），本轮 wave2 未处理（该文件也不在任何 lane 写面内，连 E 的清单都没有）。
- 最小修法：E 轮（或独立 1 步）重生成该台账；`scripts/check-registration-matrix.mjs` 的写回开关请以脚本自身 `--help` 为准（`--check` 是默认校验模式）。

**P2-3 loop 草稿没有进注入预算表，且「每条消息都带 `【pi:auto:<kind>】`」的测试注释现在有例外未注明**
- 位置：`pi-auto/test/pi-auto.test.mjs:161-163`（注释口径「本包注入的每一条消息都必须以 `【pi:auto:<kind>】` 开头」）；`pi-auto/test/inject-budget.test.mjs:18-47`（`BUDGETS`/`CASES` 没有 `loopText`）。
- 证据：`loopText(round)` 现在是不带标签的注入草稿（101 字符，按用户口径刻意不带 `【pi:auto:…】`）；`loop.test.mjs:17-18` 明确反向断言这一点。`inject-budget` 的标签用例与预算用例都不覆盖它（所以既不误报也没守）。
- 影响：纯测试/注释口径问题；运行与门都不受影响（`npm test -w pi-auto` 157/157 绿）。
- 最小修法：`pi-auto/test/pi-auto.test.mjs:161-163` 的注释补一句例外（`pi-auto-continuation` 草稿按产品口径不带来源标签，见 `policy/loop.ts`）；若想让预算门也管它，需把 `pi-auto/test/inject-budget.test.mjs` 纳入写面并给 `loopText` 加一条预算（`pi-auto/test/inject-budget.test.mjs` 目前**不在 `expected-paths.txt`**，故本轮不该动）。

**P2-4 LANE.md 两处措辞与事实略偏**
- 位置：`LANE.md:8`「wave2：lane C（…）+ lane A 返工同步 docs loop 口径」——`docs/ownership.md`/`docs/capabilities.md` 是 **lane C** 的写面，lane A 本轮只改了 `pi-auto/**`（README 在 A 自己包里）；这句读起来像 A 改了 docs。
- `LANE.md:13-14`「现状 … `gate.sh --lane all` / `tools/verify.sh` 需终稿复核确认；待 E 收口」——本次复核已确认全绿，这句话可在收尾时刷新。
- 最小修法：把 :8 改成「lane C 同步 docs loop 口径（配合 lane A 返工）」；:14 可留待 E 更新（或写「reviewer-final 已确认 PASS-WITH-NOTES，见 evidence/reviewer-final.md」）。

**P2-5（观察，非缺陷）无界续轮按 PLAN 是显式决定**
- `PLAN.md`「loop 语义」明写「不做：…多轮上限」，`pi-auto/README.md:64` 也写明「无界续轮只靠 `off` 或等待件/交接线打断」。代码与文档口径一致，属产品选择，不作为发现。

---

## 7. 可重跑命令

```bash
cd /home/xuqianhui/pi-plugins
# 1) 门（五腿）
bash .pi/plans/refactor-loop-layers-20261219/gate.sh          # 期望 SUMMARY pass=5 fail=0
gateplan check .pi/plans/refactor-loop-layers-20261219        # 期望 SUMMARY FAIL=0 WARN=0
# 2) 全量 + 类型 + 契约
bash tools/verify.sh                                          # 期望 SUMMARY pass=12 skip=0 fail=0
npm run typecheck --silent                                    # 期望无输出
node tests/contracts/contract-check.mjs | tail -1             # 期望 SUMMARY pass=34 fail=0
node scripts/plugin-review.mjs --mode structure --json --no-write | node -e \
  'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log("findings",(JSON.parse(s).structure?.findings||[]).length))'  # 期望 0
node scripts/check-registration-matrix.mjs | tail -8          # 期望 PASS，但 warn=6（P2-2）
# 3) 用例计数
for p in pi-auto pi-mailbox pi-agent-handoff; do npm test -w $p 2>&1 | grep -E '^ℹ (tests|pass|fail)'; done
# 4) 写面
node -e '
const {execSync}=require("child_process"),fs=require("fs");
const exp=fs.readFileSync(".pi/plans/refactor-loop-layers-20261219/expected-paths.txt","utf8")
  .split("\n").map(s=>s.replace(/#.*/,"").trim()).filter(Boolean);
let out=0;
execSync("git status --porcelain -uall").toString().split("\n").filter(Boolean).forEach(l=>{
  const p=l.slice(3).trim();
  if(p.startsWith(".pi/plans/refactor-loop-layers-20261219/")) return;
  const ok=exp.some(e=>e.endsWith("/")?p.startsWith(e):p===e); if(!ok) out++;
  console.log(ok?"OK ":"OUT", p);
}); console.log("outOfBounds =", out);'
# 5) loop 语义抽核
grep -nE 'kind: "loop"|rt\.wake|sendUserMessage|notifyTag|【pi:auto:' pi-auto/src/policy/loop.ts pi-auto/src/units/session/settle.ts
sed -n 218,240p pi-auto/src/units/session/settle.ts
git show 2d2af17^:extensions/pi-auto.ts | sed -n 184,189p; git show 2d2af17^:extensions/pi-auto.ts | sed -n 1682,1697p
# 6) B 行为保持（33 声明逐字比对）
node - <<'EOF'
const fs=require('fs'), {execSync}=require('child_process');
const base=execSync('git show 0a0aafc:pi-mailbox/src/delivery.ts').toString();
const nrm=s=>s.replace(/\/\*[\s\S]*?\*\//g,'').replace(/(^|[^:])\/\/.*$/gm,'$1').replace(/\s+/g,' ').trim();
const decls=src=>{const L=src.split('\n'),out=[];let cur=null,d=0;
 const re=/^(?:export\s+)?(?:async\s+)?(function|const|type|interface|class)\s+([A-Za-z_$][\w$]*)/;
 for(const line of L){ if(d===0){const m=re.exec(line); if(m) cur={name:m[2],t:''};}
  if(cur) cur.t+=line+'\n';
  for(const ch of line){ if('{(['.includes(ch)) d++; else if('})]'.includes(ch)) d--; }
  if(cur && d===0 && /[;}]$/.test(line.trim())){ out.push([cur.name,nrm(cur.t)]); cur=null; } }
 if(cur) out.push([cur.name,nrm(cur.t)]); return out; };
const b=decls(base), n=new Map([...decls(fs.readFileSync('pi-mailbox/src/delivery/plan.ts','utf8')),
  ...decls(fs.readFileSync('pi-mailbox/src/delivery/drain.ts','utf8'))]);
let bad=0; for(const [k,v] of b){ if(n.get(k)!==v){console.log('CHANGED/MISSING',k);bad++;} }
console.log('decls base='+b.length+' bad='+bad);
EOF
# 7) ownership 锚点全表机械体检（86 处；本轮新增/改动的 20 处全部 OK）
python3 - <<'EOF'
import re
pat=re.compile(r'`([A-Za-z0-9_./-]+\.(?:ts|mjs|tsx)):(\d+(?:,\d+)*)`')
reg=re.compile(r'pi\.on\(|registerTool|registerCommand|registerHandoff|claimSettleDispatch|inject')
for ln,line in enumerate(open('docs/ownership.md'),1):
    for m in pat.finditer(line):
        f,ls=m.group(1),m.group(2).split(',')
        try: src=open(f).read().split('\n')
        except Exception: print('missing',f); continue
        for l in ls:
            i=int(l)
            if 1<=i<=len(src) and not reg.search(src[i-1]): print('suspicious',ln,f+':'+l,src[i-1].strip()[:80])
EOF
# 8) 阴性控制（只写 /tmp）
rm -rf /tmp/pi-plugins-neg && mkdir -p /tmp/pi-plugins-neg && rsync -a --exclude=node_modules --exclude=.git ./ /tmp/pi-plugins-neg/ \
  && ln -s /home/xuqianhui/pi-plugins/node_modules /tmp/pi-plugins-neg/node_modules
cd /tmp/pi-plugins-neg
node --test pi-auto/test/loop.test.mjs | grep -E '^ℹ (pass|fail)'   # 基线 7/0
# NC1: continue:true → false（python 改 /tmp 副本）→ 期望 fail=2
# NC2: loop.ts 默认 false → 期望 fail=2
# NC3: rm -rf pi-agent-handoff/extensions/parts → contract-check 期望 fail=2（C14/C15 crashed）
# NC4: registerCommand("handoff-new"→"handoff-old" → 期望 C14 FAIL
# NC5: brief.ts 32*1024→64*1024 → 期望 C15 FAIL
# NC6: 删 pi-hub-client/README.md「## 排障 / 已知限制」→ plugin-review findings=1 (troubleshoot)
```

---

## 8. Verdict

**PASS-WITH-NOTES**

- 门：`gate.sh`（5/5 PASS）、`gateplan check`（FAIL=0 WARN=0）、`tools/verify.sh`（fail=0，含 typecheck/G4/G5/contract/registration-matrix/portability）、`contract-check`（34/34）、`plugin-review structure`（findings=0）**全部独立重跑通过**。
- 写面：`git status` 38 项逐条对照 `expected-paths.txt`，**0 越界**；无未声明的版本号/CHANGELOG 改动（留给 E）✓。
- 语义：loop 是旧 loop 正形（`agent_before_settle` 返回 `custom_message` customType=`pi-auto-continuation` + `continue:true` + `phase:continue` + `continue` 审计），**无** `rt.wake`/`sendUserMessage`/`notifyTag`/`kind:"loop"`/`【pi:auto:` 包装；触发顺序、`PI_AUTO_LOOP=off` 回退、`clearIdle`/`nudgeAttempts=0`、阴性用例均真；B 的 33 个声明逐字等价；D 的入口只留装配、注册顺序不变、3 处源码文本判据未放宽且 `readHandoffEntry` 不可读会抛错；C 的 4 个 README 主题逐条对源码为真、ownership/capabilities 与实现一致（handoff parts 6 处行号全吻合）、session-integrity README 版本=package.json=0.10.7。
- 6 条阴性控制（改 `continue`/改默认值/删 parts/改命令名/改 32KiB/删 README 主题）**全部精确打红对应用例或契约/结构门**，证明门有判别力。
- 4 条 P2 均为文档/台账/注释/措辞滞后，无一条影响运行、用例或门：P2-1 `pi-auto/extensions/pi-auto.ts:4` 仍写「不做 loop」（写面外，需父会话决定是否并入 E）；P2-2 `.pi/responsibility/registration.tsv` 6 条 WARN 行号漂移（非判据，E 可重生成）；P2-3 `pi-auto.test.mjs:161-163` 标签口径注释缺例外说明 + `loopText` 未进注入预算表；P2-4 LANE.md 两处措辞（:8 的 lane 归属、:14 的现状刷新）。
- 建议：可放行到 lane E（版本/CHANGELOG/registry/catalog/lock/commit/tag/双推/publish/`verify --content`/快照）；若父会话想顺手收口，P2-1 与 P2-2 各是 1~2 行的低风险改动（需先把 `pi-auto/extensions/pi-auto.ts` 与 `.pi/responsibility/registration.tsv` 纳入写面）。
