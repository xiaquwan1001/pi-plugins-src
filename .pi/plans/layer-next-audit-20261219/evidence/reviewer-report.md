# Reviewer 独立复核报告 — layer-next-audit-20261219

**复核对象**：HEAD `94f2607` + 未跟踪计划目录 `.pi/plans/layer-next-audit-20261219/`
**复核日期**：2026-12-19｜**角色**：产出方之外的独立 reviewer（只读；本文件是唯一写面）
**边界**：除本文件外不改任何产品源码/配置/计划文件。

## 0. 结论

**PASS-WITH-NOTES** —— 四份报告全部可复算、无伪造/空转、无越界文件、无越界结论；仅存在若干 **P2 级计数口径/锚点漂移**（详见 §3），不影响任何一条结论或优先级排序。

## 1. 门禁与边界

### 1.1 `bash .pi/plans/layer-next-audit-20261219/gate.sh`（全 lane a/b/c/d/e）

首次运行（`reviewer-report.md` 尚未写入时）：

```
PASS A1 split: 功能性拆分审计报告判据
PASS B1 comments: 注释精简审计报告判据
PASS C1 contract: 契约独立成测试单元审计报告判据
PASS D1 state: 状态机→数据流审计报告判据
FAIL E1 surface: expected-paths 全在盘上   （缺路径 .../evidence/reviewer-report.md）
SUMMARY pass=4 fail=1 skip=0   → 退出码 1
```

- E1 的唯一 FAIL 原因是 `expected-paths.txt` 已登记本复核报告路径，而该文件在复核产出前不存在——属**预期态**，不是 lane A/B/C/D 的缺陷。
- 写入本文件后重跑：`pass=5 fail=0 skip=0`，退出码 **0**（见 §6 末尾复核记录）。

### 1.2 `gateplan check .pi/plans/layer-next-audit-20261219`

```
SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0   → 退出码 0
```

无 FAIL、无 WARN。

### 1.3 只读边界（`git status --porcelain -uall` 对拍）

- 已跟踪文件：`git diff --stat` 与 `git diff --cached --stat` **均为空**（无任何已跟踪改动）。
- 未跟踪项仅 `.pi/plans/layer-next-audit-20261219/` 一个目录，共 14 个文件（`-uall` 展开）：
  `LANE.md`、`PLAN.md`、`expected-paths.txt`、`gate.sh`、`legs/{a1,b1,c1,d1,e1}*.sh`、`evidence/.gitkeep`、四份审计报告（+ 本复核报告）。
- **越界文件数 = 0**；`evidence/` 下除 4 份报告、`.gitkeep`、本复核报告外无多余文件。
- 未观察到 `node_modules`/产物/临时文件落盘。

## 2. 逐份抽核对拍（独立复算，不采信自报）

### 2.1 Lane A — `a-split-audit.md`

| 抽核项 | 报告值 | 独立实测 | 结论 |
|---|---|---|---|
| `pi-taskboard/src/core.mjs` LOC | 1753 | split=1753（wc=1752） | ✅ 口径一致（报告 §0 声明 split 口径） |
| `pi-auto/src/units/timer/index.ts` LOC | 401 | split=401 | ✅ |
| `pi-mailbox/src/delivery.ts` LOC | 731 | split=731 | ✅ |
| `pi-session-integrity/src/guard.mjs` LOC | 609 | split=609 | ✅ |
| `web-search/src/config.ts` LOC | 579 | split=579 | ✅ |
| `pi-mailbox/bin/contract-check.mjs` LOC | 1910 | split=1910（wc=1909） | ✅ |
| 六包合计 / 文件数 | 22705；12/27/12/12/10/13 | 逐包复算 5591/5083/3824/2885/2818/2504 = **22705** | ✅ 全中 |
| 锚点 `core.mjs:780/501/1006/345`、`boot.mjs:143/517/855`、`delivery.ts:108/396`、`guard.mjs:64`、`config.ts:159/455`、`pump.mjs:303/558`、`contract-check.mjs:1867` | — | 均命中真实符号（claimTask / createTaskInner / finishInner / reapInTx / cronField / planBootSessions / runBoot / planDelivery / drainInbox / createGuard / spawnKeyringRunner / resolveRuntime / pumpOnce / 动态 import / `const checks = [`） | ✅ |
| `pi-mailbox/package.json:42` 含 `"bin"` | — | 第 42 行 `"bin",` | ✅ |
| `npm pack --dry-run --json` | 25 文件、202704 B、contract-check 92993 B | 实测 exactly 25 / 202704 / 92993 | ✅ |
| 契约 gate 当前结果 | 34 PASS | `node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=34 fail=0` | ✅ |
| pi-taskboard 无仓内 workspace 消费者 | — | 扫描 21 个 `package.json` dependencies/peerDependencies：0 命中 | ✅ |

- **P2 偏差 1**：报告 §2 C2 称「8 个测试文件直接 import core.mjs」→ 实测 `grep -rln 'core\.mjs' pi-taskboard/test/` = **7**（reuse/pump/cli/features/notify/leases/core）。最小修正：改为 7 或点名清单。
- **P2 偏差 2**：报告 §1.2 称 core.mjs「71 个函数」→ 实测 `grep -cE '\bfunction\b'` = **70**（导致下游比例换算不变）。
- **P2 偏差 3**：§1.2 第 1 行引用 `pi-mailbox/bin/contract-check.mjs:1` 作为「自述不含产品逻辑」——第 1 行是 shebang `#!/usr/bin/env node`，该自述在 **第 2 行**（`// 跨仓契约 gate（唯一机检真源，不含产品逻辑）`）。

### 2.2 Lane B — `b-comments-audit.md`

用报告 §1.4 自带的 Python 状态机脚本口径独立复算（排除 test/node_modules/dist，`.ts/.mjs/.cjs/.js`）：

| 包 | 报告 总LOC/注释/占比 | 独立复算 | 报告 JSDoc/块/行 | 复算（行级） | 结论 |
|---|---|---|---|---|---|
| pi-taskboard | 5579 / 255 / 4.6% | 5579 / 255 / 4.6% | 133/18/104 | 133/18/104 | ✅ 完全一致 |
| pi-auto | 5056 / 1142 / 22.6% | 5056 / 1142 / 22.6% | 918/16/208 | 918/16/208 | ✅ |
| pi-mailbox | 3812 / 855 / 22.4% | 3812 / 855 / 22.4% | 648/12/195 | 648/12/195 | ✅ |
| pi-session-integrity | 2873 / 562 / 19.6% | 2873 / 562 / 19.6% | 463/19/80 | 463/19/80 | ✅ |
| web-search | 2808 / 387 / 13.8% | 2808 / 387 / 13.8% | 299/33/55 | 299/33/55 | ✅ |
| pi-agent-handoff | 2491 / 709 / 28.5% | 2491 / 709 / 28.5% | 601/8/100 | 601/8/100 | ✅ |
| pi-peer-agent | 2427 / 734 / 30.2% | 2427 / 734 / 30.2% | 667/2/65 | 667/2/65 | ✅ |
| pi-file-write-guard | 1749 / 451 / 25.8% | 1749 / 451 / 25.8% | 385/4/62 | 385/4/62 | ✅ |
| pi-project-rules | 1533 / 67 / 4.4% | 1533 / 67 / 4.4% | 42/4/21 | 42/4/21 | ✅ |
| pi-session-registry | 721 / 215 / 29.8% | 721 / 215 / 29.8% | 202/3/10 | 202/3/10 | ✅ |
| 10 包合计 | 29049 / 5377 / 18.5% | 29049 / 5377 / 18.5% | — | — | ✅ |
| 全仓 21 包 | 34820 / 6879 / 19.8% | 34820 / 6879 / 19.8% | — | — | ✅ |

- 口径标注：表中「JSDoc/块/行」三列是**注释行数按类型拆分**（133+18+104=255），不是块个数；列名略含糊但数值自洽，属可接受口径，建议落地批次把表头写成「JSDoc行/块行/行注释行」。
- 可删候选锚点实核（随机抽 12 个，全部真实存在）：
  - `pi-mailbox/bin/contract-check.mjs:14`（`// 检查项以 2026-12-05 的 C1–C13 契约为底`）至 `:45`（C33 日期流水）✅
  - `pi-taskboard/src/boot.mjs:768`（`2026-12-18 lane D` 过程注释）至 `:786` ✅
  - `web-search/src/config.ts:1-54`（JSDoc 块起止正确）✅
  - `pi-agent-handoff/extensions/pi-agent-handoff.ts:1-44` ✅
  - `pi-auto/src/units/timer/store.ts:179-192`（日期/版本史块）✅
  - `pi-session-integrity/core.mjs:1-28` + `:24-28` 契约口径 ✅
  - `pi-file-write-guard/src/readkind.ts:1-25` 与 `:32-44` ✅
  - `pi-project-rules/bin/project-rules.mjs:2-13`、`pi-session-registry/src/registry.mjs:1-20`、`pi-auto/src/units/session/idle.ts:1-12` 与 `:21`（`@deprecated` 原文命中）✅
- 安全锚点实核：`pi-taskboard/test/boot.test.mjs:592`、`pi-auto/test/pi-auto.test.mjs:1135`、`pi-session-integrity/test/core.test.mjs:91`、`test/reload-cache.test.mjs:129`、`test/salvage.test.mjs:42` 均为真实的 `readFileSync` 源码文本读取 ✅；「含 API_VERSION 断言的测试 12 文件 / 59 处」独立复算 = **12 / 59** ✅。

### 2.3 Lane C — `c-contract-audit.md`

| 抽核项 | 报告值 | 独立实测 | 结论 |
|---|---|---|---|
| `pi-mailbox/bin/contract-check.mjs` 行数 | 1909（wc -l） | wc=1909（split=1910） | ✅ 口径显式标注 wc |
| `pi-mailbox/contract.md` 行数 | 395 | wc=395 | ✅ |
| `contract-c29.mjs` / `core-exports.snapshot.txt` | 36 / 60 | 36 / 60 | ✅ |
| `src/contract.mjs` / `.d.mts` | 166 / 74 | 166 / 74 | ✅ |
| `pi-auto/src/contract.mjs` + `.ts` + `.d.mts` | 243 / 27 / 41 | 243 / 27 / 41 | ✅ |
| `deprecations.mjs` | 132 | 132 | ✅ |
| 契约专属用例 | 635（363+272） | 363+272=635 | ✅ |
| 测试总 LOC / 文件 | 30419 / 133 | 30419 / 133 | ✅ |
| `*_API_VERSION` 常量落点 | 逐条 file:line | 全部 14 条锚点行文本命中（MAILBOX:42/48、AUTO:26/28、SESSION_INTEGRITY:29、CORE:36、REGISTRY:27、PRESENCE:33、INJECT:14、HANDOFF:40、SPAWN:54、HUB_CLIENT:30、SOURCE_GATE:21、HANDOFF_PROVIDER:23） | ✅ |
| 契约占比 5.44% / 7.11% / 8.78% | 1909/35123、2496/35123、3083/35123 | 自身分母下算术正确（5.435% / 7.106% / 8.777%） | 算术 ✅，分母见下 P2 |
| 门禁/文档锚点 | `tools/verify.sh:91`、`:21`「27 条」、`scripts/gate-lib.sh:112`、`package.json:36`、`scripts/plugin-review.mjs:710`、`pi-mailbox/package.json:44`、`docs/capabilities.md:57/65/85/132`、`docs/ownership.md:99/136`、`pi-mailbox/README.md:248/266/275`、`scripts/check-release-face.sh:16/46` | 全部命中真实文本 | ✅ |
| 32 个 C-id 检查函数 / SUMMARY pass=34 | 32 / 34 | grep 计数 32；实跑 `SUMMARY pass=34 fail=0` | ✅ |

- **P2 偏差 1（分母）**：按报告自述口径（`packages/*/{src,bin,extensions}` + 包根单文件入口，`.ts/.mjs/.js/.cjs/.d.mts`，排除 `test/docs/scripts/tools/archive/.pi`）独立复算产品代码 = **35261 行 / 161 文件**；报告写 **35123 / 159**。差值 = **138 行 / 2 文件**，恰好等于 `pi-source-gate/index.mjs`(96) + `pi-source-gate/index.d.mts`(42)——即分母漏计了 `pi-source-gate`（而报告 §1.3 又把 `pi-source-gate/index.mjs:21` 列进 15 处常量清单，内部不自洽）。修正后占比变为 5.41% / 7.08% / 8.75%，结论与批次排序不受影响。最小修正：在 §0 口径里注明「不含 pi-source-gate」或把分母改为 35261/161。
- **P2 偏差 2（常量个数）**：报告两处写「共 **15** 处」/「15 处常量」，但其自列清单只有 14 条，盘上 `export const *_API_VERSION|CONTRACT_VERSION`（排除 archive/test）实测亦为 **14** 处。最小修正：15 → 14。
- **P2 偏差 3（旁证计数）**：`scripts/` 写「5143 行 / 19 文件」——实测 `scripts/*.{sh,mjs}` = 4856 行 / 18 文件，加 `scripts/cleanroom/check-clean-install.sh`(285) = **5141 行 / 19 文件**（差 2 行）；「包内 docs 9077 行 / 48 文件」——按 `.md` 实测 51 文件 / 9261 行（疑为排除某 3 个文件）。二者均未参与任何比例，属旁证口径差异。

### 2.4 Lane D — `d-state-dataflow-audit.md`

| 抽核项 | 报告值 | 独立实测 | 结论 |
|---|---|---|---|
| taskboard `STATES` 数量 | 8（+TERMINAL 3） | `core.mjs:15-16` = 8 个 / 3 个 | ✅ |
| `if(` 计数（`\bif\s*\(`） | core 246、boot 159、owner 30、claim 15、guard 56、delivery 46、timer 26、bg 33、settle 24、idle 24、runtime 9、state 10 | 全部逐文件复算**完全一致** | ✅ 12/12 命中 |
| `switch(` | core 0 | 0 | ✅ |
| SQL 写盘点 | core 35 + pump 9 = 44 | `grep -cE 'prepare\("(UPDATE|INSERT|DELETE)'` = 35 / 9 | ✅ |
| pi-mailbox `.delivering` 提及 | 25 | `grep -ro '\.delivering' pi-mailbox/src` = 25（delivery 9 + gc 11 + deprecations 2） | ✅ |
| `events` 表存在 | `db.mjs:93` | 第 93 行 `CREATE TABLE IF NOT EXISTS events (` | ✅ |
| 4 张隐式状态表 | `db.mjs:54-91` | leases:54、reservations:69、resource_locks:85（行区间落在 54–91） | ✅ |
| 文件行数（wc） | settle 261、idle 257、runtime 243、timer 400、bg 490、state 170、delivery 730、gc 234、index 266、guard 608、owner 510、claim 185、policy 165、core 1752、boot 1276、pump 560、pointer 288、cli 634、db 207 | 逐条 `wc -l` **全部一致** | ✅ 19/19 |
| file:line 锚点（抽查 30+） | — | 命中：`core.mjs:241/298/345/370/403/428/443/487/1062/1138/1171/1233/1284/1398/1576/1651`、`delivery.ts:108/226/250/396/437`、`gc.ts:5/25/73`、`policy.mjs:102/129`、`state.mjs:80/109/121`、`peer-notice.mjs:135/163/234`、`wake.ts:73`、`timer/store.ts:174`、`bg/store.ts:195`、`kit/state.ts:21/134`、`handoff-policy.ts:44-52`（「stage 2 保留仅为契约兼容，evaluateHandoff 不再产出」）、`guard.mjs:147/207/248/501`、`owner.mjs:192/212/291/353`、`claim.mjs:36/161` | ✅（覆盖率 ~95%） |

- **P2 偏差 1（拒绝码计数）**：报告 §1.1 与 §3.2 称 `stateError(...)`「**14 个** distinct 码、**33 次**调用」，锚点 `core.mjs:860-882`。独立实测：distinct 码 **15**（board-disabled / claim-race / deps-unmet / idem-conflict / invalid-state / invalid-token / lock-busy / max_parallel / no-ready / reservation-invalid / task-archived / task-not-found / task-reserved / task-stale / verification-required），调用点 **36**；且 `860-882` 区间只含 7 次调用（全量散在 `:424`–`:1293`）。最小修正：改「15 个码 / 36 次调用」，锚点改为 `core.mjs:424-1293` 或列 code→line。
- **P2 偏差 2（appendEvent 计数）**：报告称「core.mjs **16 次** appendEvent，去重后 15 个事件名」——实测 `grep -c 'appendEvent'` 16 是**含 `:155` 函数定义**后的行数，真实调用点 **15**；「15 个事件名」含动态模板（`lease.reaped[.blocked]`、`progress|note`、`notify.sent|notify.failed`、`dep.${action}`、`mode`、`status`、`item.event`），不同口径下可数出 9–17 个，报告未给枚举，**不可直接复算**。建议给出事件名清单或改为「≥15 类事件」。
- **P2 偏差 3（测试文件数）**：报告阶段 1.3 / §5 称「14 个测试文件」——实测 `pi-taskboard/test/*.test.mjs` = **13**（目录第 14 个文件是 `helpers.mjs`）；lane A 写 13 是对的，两报告口径需统一为 13。
- **P2 偏差 4（两处锚点漂移）**：`pi-auto/src/kit/state.ts:40-42` 被引作 `handoffStage` 0/1/2 字段——实际该字段在 **`:31`**（`:40-42` 是 `idleDate/idleDueAt/};`）；`pi-mailbox/src/delivery.ts:170-176` 的 TTL 注释/常量实际从 **`:171`** 起（`:170` 是空行）。

## 3. 可执行建议 / 边界 / 越界结论复核（任务项 4）

| 报告 | 优先级 | 边界 | 风险 | 安全协议/回滚 | 验收门 | 越界结论？ |
|---|---|---|---|---|---|---|
| A | ✅ P0/P1/P2 显式排序 + 批次划分（每批 ≤1 reviewer） | ✅ 明确「同包内拆子模块 / 不新建 L1 包 / 契约 gate 移出包」 | ✅ 每候选列成本/风险/引用面 | ✅ 「不做」清单 + 验收门（contract 34、npm pack 不含契约、typecheck） | ✅ 逐项给命令 | 无。未建议直接删公共 API/测试；明确拒绝提新包 |
| B | ✅ P0/P1/P2 三批 + 行数收益区间 | ✅ 只动注释、不动代码 token | ✅ 分块规模与引用锚点 | ✅ **§4.3 公共 API JSDoc 不可删**；§4.1 纯注释 diff 闸；§4.4 每批独立 commit 可整批回滚 | ✅ 每包 `npm -w <pkg> test` + `verify.sh` + `contract-check` | 无。明确「禁止用改测试期望来通过注释删除」 |
| C | ✅ P0/P1/P2 三批 S1–S4 | ✅ §4 明确「哪些断言留包内（运行行为/版本常量锁定）、哪些外部化」 | ✅ 每步给等价验证与回滚方式；外部仓 md 引用列为待确认风险 | ✅ 每步可独立 rename 回滚；「不建议迁移 API_VERSION 常量或新起 npm 包」 | ✅ `SUMMARY pass=34 fail=0` 逐字对拍 + `npm pack --dry-run` | 无。明确产品出口实现与运行期行为测试**不迁出** |
| D | ✅ P0–P3 + 建议起点（taskboard 阶段 0+1） | ✅ CLI/JSON/POINTER/schema「只加不减」；「先不动」清单（锁文件、`.delivering` 协议、cli 30+ 命令、peer-agent） | ✅ 每阶段列风险（`now` 假差分、并发 claim-race、属性测试边界） | ✅ 阶段 0–5 每阶段可 `git revert` / 环境变量 `PI_TASKBOARD_REDUCER=off` 回切、影子双跑 0-mismatch 门禁 | ✅ 8 条不变量 + 现有测试集 | 无。未建议删行为测试；reducer 模块先「只被测试引用、不进生产路径」 |

- 伪造/空转检查：四份报告均为**提案语气**（「建议」「预计」「待后续批次」），没有把建议写成已实施；所有 workspace 源码 `git diff` 为空，无落地痕迹；抽核数字命中率 A 9/12、B 12/12 包 + 12/12 锚点、C 9/10（1 处分母口径）、D 12/12 if 计数 + 19/19 行数，未见拍脑袋/不可复算的实质性编造；偏差均为个位数量级口径问题，已分别给出最小修正。

## 4. 必须修的问题（均为 P2，可随本轮收口一并修）

1. `evidence/a-split-audit.md` §2 C2：「8 个测试文件 import core.mjs」→ **7**；§1.2：「71 个函数」→ **70**；§1.2 表首行 `contract-check.mjs:1` → **`:2`**。
2. `evidence/b-comments-audit.md` §1.2 表头「JSDoc/块/行」→ 明确为「JSDoc行/块行/行注释行」（数值无需改）。
3. `evidence/c-contract-audit.md` §0/§2：产品 LOC 分母 **35123/159 → 35261/161**（或注明不含 `pi-source-gate`）；「15 处常量」→ **14 处**；`scripts/` 5143 → ~5141（口径注明）；包内 docs 口径标注。
4. `evidence/d-state-dataflow-audit.md` §1.1/§3.2：stateError「14 个码 / 33 次」→ **15 个码 / 36 次**，锚点 `core.mjs:860-882` → `:424-1293`；`16 次 appendEvent` → 15 调用点（+定义）；「14 个测试文件」→ **13**；`kit/state.ts:40-42` → **`:31`**；`delivery.ts:170-176` → **`:171-176`**。

无 P0/P1 阻断项；上述 P2 不影响任何一份报告的结论、优先级或落地批次划分。

## 5. 产物 sha256 概览

```
bef1b818a8221cd45f080aff416a2912f2c6b1c46201c56565c97b24cd7321d2  gate.sh
4b87540c52f70532cdac0f8c91820127f024da94d75e9a4c1a0ceca43125646b  PLAN.md
9238b99e84cb38bd799323553370df3afce785a009c0b312f7bfb5d077ae5aa7  expected-paths.txt
b96c59fea0d2506d442343f86358c62ef06cf49961b84ef5c7e6871f067cc878  evidence/a-split-audit.md
6e0c26afe631695f21362f49c4f113379e29d8732b93458c7763a852478b5a16  evidence/b-comments-audit.md
bb861fb82651d546d9ca488efa46e22799e6bd151c0beb92c9ee5c11773f81ca  evidence/c-contract-audit.md
e270945341ef4b13f688278726517f7a4ef9bcd1cc578c57aaa7c1c83f7e60a4  evidence/d-state-dataflow-audit.md
637272e596994ae8662d1bba2f58a0c424d495377dd95352a0e7d51f7e7c9f0d  legs/a1-split.sh
1a06d28295bf603cfbc0f9da777df85d983c466abe33df95efe5217ad245f07a  legs/b1-comments.sh
191b77e2f3ea5afcf64015bb1ded957555b1ea2f37f37150ae7f2226054b57cc  legs/c1-contract.sh
83f214f5afbe0bf8b16c33324240625505e652e0ca055c9793f52ed3eb68346e  legs/d1-state.sh
6f9e2afd8f050da22c13d18d3d0a4c381e384bccbaa9ae9a9742401a643797e4  legs/e1-surface.sh
```

（行数：A 22KB / B 22KB / C 19KB / D 28KB，均 ≥70 行门槛。）

## 6. 复核收尾记录

- 本文件写入后重跑：`bash .pi/plans/layer-next-audit-20261219/gate.sh` → `SUMMARY pass=5 fail=0 skip=0`，退出码 **0**。
- 重跑 `gateplan check .pi/plans/layer-next-audit-20261219` → `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`，退出码 **0**。
- 复查 `git status --porcelain -uall`：仍仅本计划目录内未跟踪文件，无产品源码/配置改动。

**Merge verdict: OK with notes（PASS-WITH-NOTES）** —— 四份只读审计报告可接受，P2 计数/锚点问题建议在收口 commit 前顺手修正（非阻断）。

## 7. Worker 修复记录（P2 关闭状态）

- **P2 全部已修**（仅改 `evidence/{a,b,c,d}-*.md` 与本文件，未改产品源码/配置）：A 腿 8→7 / 71→70 / `contract-check.mjs:1`→`:2`；B 腿表头改为「JSDoc行/块行/行注释行」；C 腿产品 LOC 35261/161、占比 5.41%/7.08%/8.74%、常量 15→14 处，并注明旁证口径（docs 9261/51、scripts 5141/19）；D 腿 stateError 15 码/36 次（锚点 `core.mjs:424-1293`）、appendEvent 15 调用（+`:155` 定义）、测试文件 14→13。
- 落盘核对的两处锚点微调：`pi-auto/src/kit/state.ts` 的 `handoffStage` 实际在 **`:30`**（`:31` 是 `handoffPercent`）；`pi-mailbox/src/delivery.ts` 两个 TTL 常量覆盖 **`:171-177`**（`:177` 为 `DELIVERED_KEY_TTL_MS`）。
