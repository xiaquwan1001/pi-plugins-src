# REVIEW —— session-inject-20261218（独立复核）

**复核对象**：本轮 `session-inject-20261218`（L1 `pi-session-inject` 0.1.0 + 5 消费方迁移 + C14/G5/catalog/docs 接线）
**BASE / HEAD**：`0f4fa6d`（`git log -1` = `0f4fa6d0681487265ae3db530d3fccc73120621f`，**无新 commit**，全部为未提交改动）
**方式**：只读复核（仅写本文件）。所有结论均有命令实测读数支撑。

---

## VERDICT: **FAIL**（P0=0，P1=1，P2=4）

接口面、导出、tests、5 消费方语义保持、C14、G5、catalog/docs、文件域、门读数**基本全部通过**；
但 lane B 迁移把 `agent_settled` 两个派发方从 `pi.sendUserMessage(` 改成 `injectCommand(` 后，
**`tools/boundary-gates.mjs` 的 G4 判据没有同步更新 ⇒ `bash tools/verify.sh` 现在红（11 PASS / 1 FAIL：G4 violations=2）**。
这是本轮 diff 直接引入的门回归（门判据漂移），且 `tools/boundary-gates.mjs` 已在 `expected-paths.txt` 内，修复面 ~3 行。
修完 P1-1 后本轮可改判 **PASS-WITH-NOTES**（P2 均为文档/口径项）。

---

## 一、P0 / P1 / P2 清单

### P1-1（必须修）：G4 `settle 派发者↔表` 因 lane B 迁移变红，`tools/verify.sh` rc=1
- **位置**：`tools/boundary-gates.mjs:354`
  ```js
  const dispatchAt = src.indexOf("sendUserMessage(", settled);
  ```
  以及注释 `tools/boundary-gates.mjs:329,334`。
- **证据（实跑）**：
  - `node tools/boundary-gates.mjs g4` →
    ```
    FAIL G4:stale pi-agent-handoff/extensions/pi-agent-handoff.ts 登记在 settle 派发表里，但代码不再在 agent_settled 里 sendUserMessage
    FAIL G4:stale pi-reload-queue/extensions/pi-reload-queue.ts 登记在 settle 派发表里，但代码不再在 agent_settled 里 sendUserMessage
    G4 dispatchers=0 listed=2 violations=2 root=/home/xuqianhui/pi-plugins   (rc=1)
    ```
  - `bash tools/verify.sh`（fast 模式，12 腿）→ `SUMMARY pass=11 skip=0 fail=1 mode=fast`，`VERIFY_RC=1`，唯一红腿即 G4；其余 11 腿全绿（G1/G2/G5/contract 33/release-face offline 22/prepublish-scan block=0/docs-gate 9/registration-matrix/catalog/portability 18/typecheck）。
- **成因**：`pi-agent-handoff/extensions/pi-agent-handoff.ts:448` 与 `pi-reload-queue/extensions/pi-reload-queue.ts:185` 的 `agent_settled` handler 现在用 `injectCommand(pi, "/handoff-new" …)` / `injectCommand(pi, RELOAD_COMMAND)` 派发，源码里不再出现字面量 `sendUserMessage(`；G4 只认 `sendUserMessage(` ⇒ 两个真实派发方被当成「已不派发」判 stale。两文件仍都调了 `claimSettleDispatch(...)`（handoff:451、reload-queue:190），语义（表内登记 + 仲裁）仍然成立。
- **为什么 PASS 不了**：PLAN「验收 3」明确要求 `bash tools/verify.sh` 全绿；用户只是临时禁用 verify（理由是未发布包版本/依赖，与此无关），G4 的红不是被豁免的项，恢复 verify 后必然卡门。
- **最小修复**（在 `expected-paths.txt` 内，`tools/boundary-gates.mjs` 可写）：
  ```js
  // g4() 内：把单一 indexOf 改为任一注入出口命中
  const idxs = ["sendUserMessage(", "injectCommand(", "injectUserMessage("]
    .map((t) => src.indexOf(t, settled))
    .filter((i) => i >= 0);
  if (!idxs.length) continue;
  ```
  并同步更新 `tools/boundary-gates.mjs:329/334/382/393` 的注释与 FAIL 文案（「未知局限：只看字面量 `pi.sendUserMessage(`」改为「`sendUserMessage(`/`injectCommand(`/`injectUserMessage(` 三形态」）。
- **已核实修复不回归阴性控制**（临时副本实测）：
  - 用上述改法打补丁到临时 `bg.mjs`，对临时 root（`package.json` workspaces=`pi-auto`，`pi-auto/x.ts` 写 `pi.on("agent_settled", (e)=>pi.injectCommand(pi, "/x"))` 且 `docs/ownership.md` 表为空）跑 `g4 --root` → `FAIL G4:unlisted pi-auto/x.ts … violations=1`，`rc=1`（仍会在未登记派发者时变红）。
  - 对本仓：两文件 `claimSettleDispatch` 均 `true`，`agent_settled` 之后均能命中 `injectCommand(`（handoff settled@826/dispatch@912；reload-queue settled@4378/dispatch@6827）⇒ 修复后应为 `dispatchers=2 listed=2 violations=0`。

### P2-1（文档，超写面需主管裁定）：`docs/ownership.md` 描述与本轮代码不一致
- **位置**：`docs/ownership.md:18-19`
  - `| agent_settled | pi-agent-handoff/extensions/pi-agent-handoff.ts:447 | pending brief ⇒ sendUserMessage("/handoff-new") |`
    本轮后 handler 在 **448** 行（diff 使行号 +1），且派发已改为 `injectCommand(pi, "/handoff-new", { deliverAs: "followUp" })`。
  - `| agent_settled | pi-reload-queue/extensions/pi-reload-queue.ts:188 | … |`
    本轮后 handler 在 **185** 行（`188` 在 diff 前就已是旧值：`git show HEAD:… | grep -n 'pi.on("agent_settled"'` = 184）。
- **影响**：纯文档漂移，不影响任何门（G4 只读表内的文件列，表本身仍正确）。`docs/ownership.md` **不在 `expected-paths.txt`**，本轮不得改；需主管决定扩写面或记为后续文档批次。建议至少把 `:447` 与 `sendUserMessage("/handoff-new")` 文案列进收尾清单。

### P2-2（文档）：5 消费方 README/CHANGELOG 仍写「直接 `pi.sendUserMessage(...)`」
- `pi-mailbox/README.md:4`（`pi.sendUserMessage(text, { deliverAs })`）、`pi-agent-handoff/README.md:71`、`pi-reload-queue/README.md:55,66`、`pi-auto/CHANGELOG.md:590`。属宿主行为的历史描述，门不查；但本轮之后仓内实现已改走 `pi-session-inject`，建议在各自下一个 CHANGELOG 条目里说明，避免读方以为还在自己直调。非阻塞。

### P2-3（写面）：未跟踪目录 `.pi/plans/project-rules-20261218/` 不在 `expected-paths.txt`
- `git status --porcelain` 逐项比对 `expected-paths.txt`：23 个已改/新增项全在写面内；唯一 `OUT` 是 `.pi/plans/project-rules-20261218/`（另一个 plan 的目录，非本轮产物）。只读复核无法判定归属，请主管确认它来自兄弟任务且不会随本轮 commit 混入。

### P2-4（门覆盖/口径）：`gate.sh` 变绿掩盖 G4 红；S1 SKIP 口径可接受但须限期恢复
- `gate.sh` 的 A/B 腿不含 G4（`a2-gates.sh` 只跑 typecheck/check-catalog/registration/G5），所以 `pass=6 fail=0 skip=1` 与 `verify.sh` 红并存。建议修复 P1-1 后在 `a2-gates.sh` 加一条 `node tools/boundary-gates.mjs g4`（或在恢复 verify 后由 S1 覆盖）。
- `legs/s1-verify.sh` 诚实 SKIP（rc=3）与 PLAN「临时禁用」一致，本轮口径**不判错**；但恢复 `tools/verify.sh` 之前必须先修 P1-1，否则恢复即红。

---

## 二、逐项复核明细（Correct / 结论 + 证据）

### 1. 接口与导出面 —— **PASS**
- `pi-session-inject/package.json`：`export const` 面之外的检查实跑：
  - `has dependencies: false`、`peer: false`、`pi field: false`（无 `pi.extensions`）、`pi-session-inject/extensions` 目录不存在、`exports = {".":"./src/inject.mjs","./package.json":"./package.json"}`。
  - 包内文件仅：`src/inject.mjs`、`src/inject.d.mts`、`test/inject.test.mjs`、`README.md`、`CHANGELOG.md`、`LICENSE`、`tsconfig.json`、`package.json`（与 PLAN 清单逐项对应）；`inject.mjs` 无 `@earendil-works/*` import、无 tool/command/event 注册、无 fs/定时器。
- 导出逐一断言（`node --input-type=module -e 'await import("pi-session-inject")'`）：
  `COMMAND_PREFIX,DELIVER_MODES,INJECT_API_VERSION,injectCommand,injectUserMessage,isStaleContextError,normalizeInjectOptions,tryInjectUserMessage`，`exact8: true count: 8`；`ver: 1`、`frozen: true`、`prefix: /`。与 PLAN 8 个导出逐字一致。
- 行为对读 `src/inject.mjs`：单/双参数形状（`normalized === undefined ? 单参 : 双参`）、返回值原样透传（不 await/不探测 then）、`tryInjectUserMessage` 仅同步 try/catch、`injectCommand` 命令名 `/^\/[\w-]+/` + 忽略其余键 + 强制 `expandPromptTemplates: true` 且显式 `false` 抛 `TypeError`、`isStaleContextError` 与 `pi-mailbox/src/delivery.ts` 原式逐字同式（`/stale after session replacement or reload/i`）——全部符合 PLAN。
- 测试：`npm test -w pi-session-inject` → `tests 18 / pass 18 / fail 0`（≥10）；含阴性样本：非法 `deliverAs`（9 种）、非法 `expandPromptTemplates`（5 种）、非对象 options、空/坏 target、非法命令名（8 种）、`expandPromptTemplates:false`、非法选项在调用宿主前抛。`inject.mjs` 额外把「非对象 options」也判 `TypeError`（PLAN 未规定、已在 README 与用例中写明，属已知的收紧，非漂移）。

### 2. 5 消费方迁移语义 —— **PASS**
- `git diff` 逐文件核对：
  - `pi-auto/extensions/pi-auto.ts:47`：`createWaker((text, options) => injectUserMessage(pi, text, { deliverAs: options.deliverAs }))`；`pi-auto/src/kit/wake.ts:71-85` 的 `mergeWakes` 恒给 `deliverAs`（缺省 `"steer"`）⇒ `normalizeInjectOptions` 不会返回 `undefined`，仍为双参数，与旧 `pi.sendUserMessage(text, { deliverAs })` 同形。
  - `pi-agent-handoff/extensions/pi-agent-handoff.ts:466`：`injectCommand(pi, "/handoff-new", { deliverAs: "followUp" })`（旧：`sendUserMessage("/handoff-new", { deliverAs: "followUp", expandPromptTemplates: true })`，展开语义由 `injectCommand` 强制，等价）；`:387`：`void (injectUserMessage(replacementCtx, kickoff, { deliverAs: "steer" }) as Promise<void>).catch(...)` — 不 await + `.catch` 语义与错误文案逐字未改（原为 `replacementCtx.sendUserMessage(...)`，target 对象不变）。
  - `pi-mailbox/index.ts:159-160`：`send: (text, attachments, deliverAs) => injectUserMessage(pi, buildUserContent(text, attachments), { deliverAs }) as void | Promise<void>` — 保留返回 thenable（`delivery.ts:621` 的 `isThenable(result)`/异步死信/`onStaleContext` 路径未改）；`pi-mailbox/src/delivery.ts:339-341`：`isStaleCtx` 导出名保留，体委托 `isStaleContextError(error)`。
  - `pi-reload-queue/extensions/pi-reload-queue.ts:200`（仍在 `try {} catch` 内，`appendAudit` DISPATCHED/DISPATCH_FAILED 不变）、`:214`（shortcut handler）。`RELOAD_COMMAND = "/reload-later"`（`src/queue.ts:24`）满足命令名判据。
  - `pi-undo/extensions/undo.ts:144`：`await injectCommand(pi, SHORTCUT_DELEGATE)`（`SHORTCUT_DELEGATE = "/undo"`，`undo.ts:23`），保留 `await`。
- 五包 `package.json`：均加 `"pi-session-inject": "0.1.0"`（pi-undo 新增 `dependencies` 段，包名 `pi-undo-stack` 未变）；既有包 version 未 bump（diff 中无 version 行）；`package-lock.json` 含 `node_modules/pi-session-inject` 与 5 条消费方依赖（9395/9423/9483/9570/9686）。
- 五包实测（`npm test -w …`）：pi-auto 194 pass、pi-agent-handoff 139 tests / **133 pass / 6 skip**、pi-mailbox 141、pi-reload-queue 25、pi-undo-stack 14；与 worker 读数一致。

### 3. contract-check C14 判据 —— **PASS**
- `pi-mailbox/bin/contract-check.mjs:618`：`/injectCommand\(\s*[A-Za-z_$][\w$]*\s*,\s*"\/([\w-]+)"/` 与 `registerCommand("…` 比对，语义等价于原「`sendUserMessage("/<name>"` == `registerCommand` 名」（仍是「派发命令名 == 注册名」，且 `pi-agent-handoff` 内只有这一处 `injectCommand`）。
- 全量 `node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=33 fail=0`（C14 PASS）。
- 阴性核实（同式正则跑当前源码）：
  - baseline `dispatch=handoff-new registered=handoff-new => PASS`；
  - 改名 `injectCommand(pi, "/handoff-other"` → `dispatch=handoff-other registered=handoff-new => FAIL(good)`；
  - 删掉 `injectCommand(` 行 → `dispatch=undefined registered=handoff-new => FAIL(good)`。
  判据未过松（仍要求「派发字面量存在 + 与注册名逐字一致」）。

### 4. G5 `message-inject` —— **PASS**
- `node tools/boundary-gates.mjs g5` → `G5 capabilities=11 violations=0 root=/home/xuqianhui/pi-plugins`，rc=0；owner 仅 `pi-session-inject/src/inject.mjs`，`legacy: []`。
- 5 个消费方逐文件 `grep -nE '\bsendUserMessage\s*\('` → 均为 `(none)`。
- 阴性控制实测（临时 root：`package.json` workspaces=`pi-auto` + `pi-auto/x.ts` 写 `pi.sendUserMessage("hi")` + owner 文件存在）→
  `FAIL G5:message-inject pi-auto/x.ts 命中该能力实现但不在 owners/legacy（owner=pi-session-inject/src/inject.mjs legacy=0）`，rc=1 ⇒ 仍有效。

### 5. 范围/文件域 —— **PASS（附 P2-3/P2-1）**
- `git status --porcelain` 23 项全部命中 `expected-paths.txt`（脚本逐项比对输出全 `IN`；唯一 `OUT` 是 `.pi/plans/project-rules-20261218/`，见 P2-3）。
- `pi-plugins-ecosystem/catalog.json`：新增 `pi-session-inject`（`kind: "lib"`、`tier: "lib"`、`requires: []`）并在 5 消费方 `requires` 加 `pi-session-inject`（lane B 合理：依赖即需声明，`check-catalog` 与 ecosystem 用例已同步：`npm test -w pi-plugins-ecosystem` → `tests 21 / pass 21`）。
- 无既有包版本 bump；`git rev-parse HEAD` = `0f4fa6d`（未 commit/push）。

### 6. 门与读数 —— **PASS（除 P1-1 的 G4）**
| 命令 | 实测 |
|---|---|
| `bash .pi/plans/session-inject-20261218/gate.sh` | `SUMMARY pass=6 fail=0 skip=1`，rc=0；S1 为诚实 SKIP（`legs/s1-verify.sh` exit 3，因用户临时禁用 `tools/verify.sh`，与 PLAN「临时禁用」一致，口径不判错） |
| `node pi-mailbox/bin/contract-check.mjs` | `SUMMARY pass=33 fail=0`，rc=0 |
| `node tools/boundary-gates.mjs g5` | `G5 capabilities=11 violations=0`，rc=0 |
| `npm test -w pi-plugins-ecosystem` | `tests 21 pass 21 fail 0` |
| `npm run typecheck` | rc=0（无输出错误） |
| `npm test -w pi-session-inject` | `tests 18 pass 18` |
| 五包 `npm test` | pi-auto 194 / handoff 133+6 skip（139 总）/ mailbox 141 / reload-queue 25 / undo-stack 14 |
| `bash scripts/check-release-face.sh --tests` | `SUMMARY pass=18 fail=0`（18 包用例数↔registry 全对，含 `pi-session-inject 用例 18`） |
| `node scripts/check-portability.mjs` | `SUMMARY pass=18 fail=0`（含 `pi-session-inject@0.1.0 files=6`） |
| `node tools/boundary-gates.mjs g1/g2` | `dup=0` rc=0；`roots=8 violations=0` rc=0 |
| `prepublish-scan` / `gate-docs.sh` / `registration-matrix --check` / `check-catalog` | 全 rc=0（`pi-session-inject: block=0 advisory=0`；PASS=9；rows=97 packages=18 no-surface=3；catalog 与 18 workspace 一致） |
| **`bash tools/verify.sh`** | **`SUMMARY pass=11 skip=0 fail=1`，rc=1：G4（见 P1-1）** |
| `node tools/boundary-gates.mjs g4` | **`violations=2`，rc=1：handoff / reload-queue 两处 `stale`（见 P1-1）** |

### 7. 文档 —— **PASS（附 P2-1/2）**
- `pi-session-inject/README.md`、`CHANGELOG.md`：`grep -rnE '\.pi/plans|/home/|/Users/' pi-session-inject/` → 无命中；prepublish-scan 对 `pi-session-inject` 为 `block=0 advisory=0`。
- `docs/capabilities.md`：`message-inject` 行与 G5 表一致（owner = `pi-session-inject/src/inject.mjs`，legacy 已清空，5 处薄调用点列名与代码一致）；G5 摘要 `legacy 已清空` 与 `boundary-gates.mjs:432-436` 相符。
- 漂移项见 P2-1（`docs/ownership.md`）、P2-2（五包 README/CHANGELOG）。

### 8. 已知残留/后续（记录，非本轮缺陷）
- `pi-session-registry@0.1.0` 与 `pi-session-inject@0.1.0` 仍未发布（`registry.tsv` 已写「未发布」；发版批次先发 registry，再发本包 + 5 消费方）。
- `tools/verify.sh` 仍按用户指示临时禁用（`legs/s1-verify.sh` SKIP 77/rc=3）；**恢复前必须先修 P1-1（G4）**，再重跑 `bash tools/verify.sh` 与 `bash tools/verify.sh --tests`（release-face --tests 已实测 18/18 pass，G3 未跑）。
- P2-1（`docs/ownership.md` 文案/行号）需主管裁定是否扩写面。

---

## 三、建议的收口动作（最小）
1. 修 P1-1：`tools/boundary-gates.mjs` 的 `g4()` 把派发判据扩为 `sendUserMessage(` / `injectCommand(` / `injectUserMessage(` 三形态并更新注释/Fail 文案。
2. 复跑：`node tools/boundary-gates.mjs g4`（期望 `dispatchers=2 listed=2 violations=0`）、`bash tools/verify.sh`（期望 `pass=12 skip=0 fail=0`）、`bash .pi/plans/session-inject-20261218/gate.sh`（仍 `pass=6 fail=0 skip=1`）。
3. 主管裁定 P2-1 写面、确认 P2-3 目录归属；文档/口径项可随发版批次一并清。

---

## 复查（修复后）—— 2026-12-18

**方式**：只读复查（仅追加本段）。**BASE 仍 `0f4fa6d`**，仍全部为未提交改动（`git diff --stat` = 24 files changed，254 insertions(+)/75 deletions(-)）。

### VERDICT: **PASS-WITH-NOTES**（P0=0，P1=0，P2 残留=2 条 note，均不阻塞）

### 一、命令与实测读数（本次实跑）

| # | 命令 | 实测 | 结论 |
|---|---|---|---|
| 1 | `node tools/boundary-gates.mjs g4` | `G4 dispatchers=2 listed=2 violations=0 root=/home/xuqianhui/pi-plugins`，rc=0 | ✅ 符合期望（前轮 `dispatchers=0 listed=2 violations=2` rc=1） |
| 2 | `bash tools/verify.sh` | `SUMMARY pass=12 skip=0 fail=0 mode=fast`，rc=0（G1/G2/G4/G5/contract 33/release-face offline 22/prepublish-scan block=0/docs-gate/registration-matrix rows=97 packages=18/catalog/portability 18/typecheck 全 PASS） | ✅ 符合期望（前轮 11 PASS / 1 FAIL） |
| 3 | `bash .pi/plans/session-inject-20261218/gate.sh` | `SUMMARY pass=6 fail=0 skip=1`，rc=0；S1 仍诚实 SKIP（rc=3，临时禁用口径不变） | ✅ 符合期望 |
| 4a | `node pi-mailbox/bin/contract-check.mjs` | `SUMMARY pass=33 fail=0`（C14 PASS），rc=0 | ✅ |
| 4b | `node tools/boundary-gates.mjs g5` | `G5 capabilities=11 violations=0`，rc=0 | ✅ |

### 二、P1/P2 闭环状态

- **P1-1（G4 判据漂移）→ 已闭环**：
  - 实现核对 `tools/boundary-gates.mjs:354-358`（diff 后）：
    ```js
    const dispatchAt = ["sendUserMessage(", "injectCommand(", "injectUserMessage("]
      .map((t) => src.indexOf(t, settled))
      .find((i) => i >= 0);
    if (dispatchAt === undefined) continue;
    ```
    `.find()` 未命中返回 `undefined`，`>= 0` 才入选 ⇒ 语义即「任一形态命中」。
  - 注释/FAIL 文案同步：`:329`（怎么弄红）、`:334`（已知局限三形态）、`:385`（`FAIL G4:unlisted … 派发（sendUserMessage/injectCommand/injectUserMessage）`）、`:396`（`FAIL G4:stale …`）四处均已更新；`:424-441` 的 G5 注释/表也已是「owner=pi-session-inject/src/inject.mjs，legacy 已清空」。
  - **阴性控制实测（临时副本 `bg.mjs` + 临时 root，逐案）**：
    | 场景（`pi-auto/x.ts`） | 实测 | rc |
    |---|---|---|
    | `injectCommand(` 派发、表为空 | `FAIL G4:unlisted pi-auto/x.ts … dispatchers=1 listed=0 violations=1` | 1 ✅ |
    | 表有行、代码只 `claimSettleDispatch(` 不派发 | `FAIL G4:stale pi-auto/x.ts … dispatchers=0 listed=1 violations=1` | 1 ✅ |
    | 表有行 + `injectUserMessage(` 派发但无 claim | `FAIL G4:no-claim pi-auto/x.ts 派发前没调 claimSettleDispatch() … violations=1` | 1 ✅ |
    | 表有行 + claim + `injectCommand(` | `G4 dispatchers=1 listed=1 violations=0` | 0 ✅ |
    ⇒ 三形态扩展**没有**把门放宽：unlisted / stale / no-claim 三条路径仍全红，正向仍绿。
  - 本仓两实际派发方语义核对：`pi-agent-handoff/extensions/pi-agent-handoff.ts:448` handler 内 `claimSettleDispatch(event, "handoff")`（:453）+ `injectCommand(pi, "/handoff-new", { deliverAs: "followUp" })`（:466）；`pi-reload-queue/extensions/pi-reload-queue.ts:185` handler 内 `claimSettleDispatch(event, "reload-queue")`（:190）+ `injectCommand(pi, RELOAD_COMMAND)`（:200）。⇒ `dispatchers=2 listed=2` 是真阳性而非误判。
- **P2-1（`docs/ownership.md` 行号/文案漂移）→ 已闭环（且已进写面）**：
  - `docs/ownership.md` 逐行核对（`grep -nE 'pi\.on\(\s*"[a-z_]+"'` 实跑比对 §1 五行）：
    | 文件 | 表内行号 | 源码实际 `pi.on(` 行 | 一致 |
    |---|---|---|---|
    | `pi-auto/extensions/pi-auto.ts` | 107/108/111/115/126/148/152/207 | 107(agent_before_settle)/108(agent_settled)/111(agent_end)/115(turn_end)/126(session_tree)/148(tool_execution_start)/152(session_start)/207(session_shutdown) | ✅ 全 8 项一致 |
    | `pi-agent-handoff/extensions/pi-agent-handoff.ts` | 448/471/478/483 | 448(agent_settled)/471(before_agent_start)/478(session_shutdown)/483(session_start) | ✅ 全 4 项一致 |
    | `pi-reload-queue/extensions/pi-reload-queue.ts` | 185/260/261 | 185(agent_settled)/260(session_start)/261(session_shutdown) | ✅ 全 3 项一致 |
    | `pi-mailbox/index.ts` | 178/229/235 | 178(session_start)/229(session_info_changed)/235(session_shutdown) | ✅ 全 3 项一致 |
    | `pi-undo/extensions/undo.ts` | 152/156/166 | 152(before_agent_start)/156(session_start)/166(session_shutdown) | ✅ 全 3 项一致 |
  - handoff 派发文案：表内 `pending brief ⇒ injectCommand(pi, "/handoff-new", { deliverAs: "followUp" })` 与源码 :466 逐字一致（旧 `sendUserMessage("/handoff-new")` 已改）。
  - `docs/ownership.md` 已列在 `expected-paths.txt`（写面覆盖）。
- **P2-4（`a2-gates.sh` 未覆盖 G4）→ 已闭环**：`legs/a2-gates.sh` 的 for 列表现为 `typecheck / check-catalog / check-registration-matrix --check / boundary-gates g4 / boundary-gates g5`，注释同步；本次 `gate.sh` 实跑 A2 PASS。S1 SKIP 口径照 PLAN（记录项，非缺陷）。
- **P2-2（五包 README/CHANGELOG 仍写直调 `pi.sendUserMessage(`）→ 仍开放（note，不阻塞）**：`git diff --stat` 未触及任何消费方 README/CHANGELOG；仍属宿主行为的历史描述、门不查，建议随发版批次清。
- **P2-3（`.pi/plans/project-rules-20261218/` 不在写面）→ 仍开放（note，非本轮产物）**：见下条文件域比对。

### 三、文件域（`git status -uall` 逐项比对 `expected-paths.txt`）
- 共 **48 项**：**IN=45，OUT=3**。3 项 OUT 全为 `.pi/plans/project-rules-20261218/{PEER.md,PLAN.md,RESEARCH.md}`（另一 plan 目录，按本次指示除外）。
- 其余 45 项含本轮新增写面项 `docs/ownership.md`（已在前轮已 IN，本轮内容为其行号同步）、`tools/boundary-gates.mjs`、`.pi/plans/session-inject-20261218/*`（含 `legs/a2-gates.sh`/REPORT/LANE/REVIEW）、`pi-session-inject/**`（7+1 文件）——**无新增越界文件**。

### 四、新发现的 report-only 备注（非本轮 diff 引入，不计入本轮缺陷）
- **P2-N（report-only，pre-existing）**：`docs/ownership.md` 里 `pi-file-write-guard/extensions/write-guard.ts` 行仍为旧值（表：session_start 239 / session_tree 240 / session_compact 241 / tool_call 243 / tool_result 360；实测 `grep -n 'pi\.on('` = session_start 242 / session_tree 243 / session_compact 244 / tool_call 246 / tool_result 363）。该文件未在本轮 diff 内（`git status --porcelain pi-file-write-guard/` 空），漂移来自既有提交 `a39d86f`，非本轮引入；但 `docs/ownership.md` 现已在写面，建议主管决定顺手在本轮或后续文档批次一并校正（~5 个数字）。

### 五、收口读数汇总（修复后）
```
node tools/boundary-gates.mjs g4        => G4 dispatchers=2 listed=2 violations=0   rc=0
bash tools/verify.sh                    => SUMMARY pass=12 skip=0 fail=0 mode=fast  rc=0
bash .pi/plans/session-inject-20261218/gate.sh => SUMMARY pass=6 fail=0 skip=1      rc=0
node pi-mailbox/bin/contract-check.mjs  => SUMMARY pass=33 fail=0                   rc=0
node tools/boundary-gates.mjs g5        => G5 capabilities=11 violations=0          rc=0
```

**修订结论**：前轮唯一 P1（P1-1 G4 判据漂移）已修复且经阴性控制验证未过松；可修的 P2-1/P2-4 已闭环；P2-2/P2-3 与新增 pre-existing note 均为非阻塞文档/归属项，可随发版批次或主管裁定清。**VERDICT 修订为 PASS-WITH-NOTES**（P0=0，P1=0，残留 note=3：P2-2 文档文案 / P2-3 兄弟目录归属 / P2-N write-guard 行号 pre-existing）。

