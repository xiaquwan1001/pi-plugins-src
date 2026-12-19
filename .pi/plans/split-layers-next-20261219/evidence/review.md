# 复核报告：下一轮插件功能性拆分 + 分层精简审计（audit.md）

- **复核对象**：`.pi/plans/split-layers-next-20261219/evidence/audit.md`（348 行）
- **复核角色**：独立复核子代理（reviewer），不采信审计自报，全部数字/锚点/门禁亲自重跑
- **基线**：`git rev-parse HEAD` = `46533e31a67ce39678f67b6db8135e8c3874b2f9`（46533e3）；工作树除既有未跟踪 `evidence/audit.md` 与本 `review.md` 外无改动
- **复核日期**：2026-12-19
- **只读边界**：未改任何产品代码/配置/审计报告；只写了本 `review.md`；跑门禁前后 `git status --porcelain -uall` 核验通过

## Verdict

**PASS-WITH-NOTES**

- **无 P0 / 无 P1**：C1–C7 状态、三 lanes 的模块边界/行号区间、写面清单、G5 owners 映射、C32 约束、验收命令全部经独立复算成立，可直接下发 worker。
- 仅有 P2 级数字/行号偏差与 2 处「清单参数遗漏」（`tx.mjs → state.mjs` 的 `hostName`；`shared.ts` helper 需补 `export`），不影响方案成立，但 worker 施工前建议照 §Findings 修正这 2 项。

---

## 1. 我亲自跑的命令与输出摘要

### 1.1 基线 / 门禁（只读）

```bash
git rev-parse HEAD
# 46533e31a67ce39678f67b6db8135e8c3874b2f9
git status --porcelain -uall
# ?? .pi/plans/split-layers-next-20261219/evidence/audit.md   （跑前/跑后一致）
node tests/contracts/contract-check.mjs | tail -1
# SUMMARY pass=34 fail=0   （rc=0）
node tools/boundary-gates.mjs g5
# G5 capabilities=21 violations=0 root=/home/xuqianhui/pi-plugins   （rc=0）
(cd pi-mailbox && npm pack --dry-run --json) → 23 文件 / 157220 B / bin 仅 ["bin/mailbox-send"]
```
（`contract-check` 与 `boundary-gates` 如实重跑，报告 §6 自述只跑这两条，复核结果一致。）

### 1.2 关键行数 / 声明 / 导出（与审计逐项对拍）

`wc -l` 实测与审计**逐项一致**：

| 文件 | 审计 | 实测 | 文件 | 审计 | 实测 |
|---|---:|---:|---|---:|---:|
| pi-taskboard/src/core/lifecycle.mjs | 1518 | 1518 | pi-plugin-kit/index.mjs | 1051 | 1051 |
| pi-taskboard/src/core.mjs | 45 | 45 | web-search/src/providers.ts | 515 | 515 |
| pi-taskboard/src/core/{notify,reap,format}.mjs | 64/105/81 | 64/105/81 | web-search/src/{config,keyring}.ts | 393/179 | 393/179 |
| pi-taskboard/src/boot.mjs | 86 | 86 | pi-mailbox/src/delivery.ts | 31 | 31 |
| pi-taskboard/src/boot/*.mjs | 212/217/54/116/467/191 | 完全一致 | pi-mailbox/src/delivery/{plan,drain}.ts | 225/524 | 225/524 |
| pi-taskboard/src/{pump,cli}.mjs | 560/634 | 560/634 | pi-agent-handoff/extensions/pi-agent-handoff.ts | 66 | 66 |
| pi-session-integrity/src/{guard,guard-utils}.mjs | 571/43 | 571/43 | pi-agent-handoff/extensions/parts/*.ts | 217/59/123/100 | 完全一致 |
| tests/contracts/contract-check.mjs | 1894 | 1894 | tests/contracts/contract-c29.mjs | 36 | 36 |
| tests/contracts/core-exports.snapshot.txt | 60 | 60 | docs/contract-mailbox.md | 395 | 395 |

- 顶层声明：lifecycle `function`=**60**、`const`=**13**；kit `function`=**46**、`const`=**7**；providers.ts 正则命中 **14**（审计数值对，但构成描述不准，见 P2-9）。
- 运行时导出：`core.mjs`=**47**、`lifecycle.mjs`=**41**、`pi-plugin-kit/index.mjs`=**39**、`providers.ts`=**2**（`getProvider, providers`，顺序 `firecrawl,brave,exa,tavily,brightdata,anysearch,browser`）；`lifecycle not in core = ['appendEvent','notifyOfTask','runWrite']`。
- 包合计 LOC（`cat|wc -l` 口径）：pi-taskboard **5707** / pi-plugin-kit **1051** / web-search **2802** / pi-mailbox **1917** / pi-auto **2943**(19 文件) / pi-session-integrity **2862** / pi-agent-handoff **2566** / pi-auto-core **712**(9) / pi-auto-timer **726**(3) / pi-auto-bg **898**(3) — 与 §5 声明**全部一致**。
- 测试规模：taskboard 13 文件 3643 行 / kit 5 文件 1188 行 / web-search 5 文件 881 行 — 一致。

### 1.3 关键 file:line 锚点抽查（≥15 处，全部亲自看源码）

**L1 相关**
- `lifecycle.mjs:14` `import { flushNotifications } from "./notify.mjs"`、`:15` `import { reapInTx } from "./reap.mjs"` ✅
- `notify.mjs:4` `import { appendEvent, notifyOfTask } from "./lifecycle.mjs"` ✅（2 符号）；`reap.mjs:5` `import { appendEvent, hostName, iso, runWrite } from "./lifecycle.mjs"` ✅（**4 符号**）；`format.mjs:2` `import { TERMINAL }` ✅（1 符号）
- `pump.mjs:17` 静态 `from "./core.mjs"`；`:344-346` `moduleHooks.reapInTxHook` 使用；`:555-560` 注释 + `moduleHooks`（`:556`）+ `await import("./core.mjs")`（`:558`）；`core.mjs:43` `export { reapForPump, reapExpired }`、`reap.mjs:87` `export function reapForPump` ✅
- 7 个测试导入行：`reuse:7 / pump:7 / cli:6 / features:21 / notify:6 / leases:12 / core:27` 全部命中 ✅；`extensions/pi-taskboard.ts:9`、`src/cli.mjs:8-39`、`src/pump.mjs:17` 命中 ✅
- `grep -n lifecycle tests/contracts/contract-check.mjs` **0 命中** ✅；C34 `contract-check.mjs:1662` 读 `pi-taskboard/src/boot.mjs` ✅；`boot.mjs:84` 显式 re-export `hubRequest` ✅；`boot.test.mjs:592` 读 `src/boot/run.mjs` ✅
- `docs/capabilities.md:83` 提 `pi-taskboard/src/core.mjs` ✅；`scripts/plugin-review.mjs:783` 白名单 `src/boot.mjs|src/paths.mjs|src/pump.mjs` ✅（helperDef 行号 `:762` 应为 `:763`，见 P2-9）
- `cli.mjs:245-634` `export async function main` ✅；`grep -cE '^\s*case "'` = **51** ✅；`test/extension.test.mjs:212` verb 集合断言 ✅；`pump.mjs:303` `pumpOnce` 起（结束 553，非 555，见 P2-4）

**L2 相关**
- `tools/boundary-gates.mjs` 中 `pi-plugin-kit/index.mjs`：**17 行 = 15 条 owners（466,474,482,496,509,521,569,636,646,659,667,677,699,709,719）+ 2 条注释（431,563）**，与审计逐行一致 ✅
- `docs/capabilities.md` 中 `pi-plugin-kit/index.mjs`：**19 行**（65,71,72,73,74,75,76,81,82,83,84,85,87,88,89,90,91,92,105），与审计清单逐号一致 ✅
- `docs/ownership.md:146` 叶子库行 ✅；`.pi/responsibility/registration.tsv:100` kit 行 ✅；`scripts/check-registration-matrix.mjs:28/60` 明写「行号不作判据」✅
- `pi-plugin-kit/package.json`：`exports["."]:27`、`files:30-35`（`:31`=`"index.mjs"`）、`check:38` ✅
- `tools/boundary-gates.mjs:739` `const allowed = new Set([...cap.owners, ...cap.legacy])` ✅；G5 只匹配非 test/node_modules/.pi/archive 运行时代码、跳过 `.d.ts`（:440-441）
- 5 个 kit 测试导入行 `kit:28 / helpers-sink:5 / merge-batch:9 / primitives:9 / sink-primitives:11` 全为 `../index.mjs` ✅；kit 测试**无**读取 `index.mjs` 源码文本的断言 ✅
- `scripts/plugin-review.mjs:780` `d === "pi-plugin-kit"` 按包白名单 ✅；C24 `contract-check.mjs:1139/1148`、C32 `:1447` 起函数 ✅
- 仓内**无**任何 `from "pi-plugin-kit/..."` 深层导入；`index.mjs` 只被 `docs/ownership.md` / `docs/capabilities.md` / `tools/boundary-gates.mjs` 引用（其余全在 `archive/`，非运行面）

**L3 相关**
- `providers.ts:450` `new URL("../bin/browserfetch.mjs", import.meta.url)` ✅；`web-search/bin/browserfetch.mjs` 存在 ✅
- `web-search/tsconfig.json:5` `"src/*.ts"` ✅；根 `tsconfig.json:45` `"web-search/**/*.ts"` ✅
- `web-search/README.md:450` 布局行 ✅（且全仓仅此一处提 providers.ts，其他命中均在 archive）
- 引用面：`src/index.ts:17`、`src/client.ts:7`、`src/tools.ts:8`、`bin/websearch.mjs:37`、`test/web-search.test.mjs:26`、`test/project-config-trust.test.mjs:34` 全是 `providers.ts` ✅；`web-search/package.json` `files`（:11-19）已含 `"src"` ✅
- `providers.ts:469-500` browser（`get label()` getter 在 `:475-477` 读 `firefoxHeaded()`）；`:511` providers 数组顺序；`:513-515` getProvider ✅
- `contract-check.mjs` 无任何 `providers.ts` 读取面（C18 只读 `web-search/mcp-server.mjs:932`）✅
- 分块边界实测：shared 23-146 / firecrawl 147-188 / brave 189-229 / exa 230-276 / tavily 277-328 / brightdata 329-399 / anysearch 400-449 / browser 450-510 / index 511-515 — 区间划分与函数起点一一吻合 ✅

**C1–C7 状态与 commit 归属**
- `git show --stat 0401a1d` 含：`{pi-mailbox/bin => tests}/contract-check.mjs`、`docs/contract-mailbox.md`、`pi-taskboard/src/core/lifecycle.mjs`(1518)、`src/boot/*.mjs`、`web-search/src/keyring.ts`、`pi-session-integrity/src/guard-utils.mjs`、`pi-mailbox/package.json`（`- "bin"` → `+ "bin/mailbox-send"`）✅
- `git show --stat b96324d` 含：`pi-mailbox/src/delivery/{plan,drain}.ts`、`delivery-barrel.test.mjs`(26)、`pi-agent-handoff/extensions/parts/*.ts` ✅
- `pi-session-integrity/src/guard.mjs`：`:15` import、`:18` 重导出、`createGuard` `:27`、6 个 `pi.on` 在 `421/456/467/477/484/519`、`salvage.test.mjs:42-60` 源码文本断言 ✅
- `pi-session-integrity/src/owner.mjs`=510、22 个顶层声明、函数区间（212-290/291-352/380-405/406-499/132-171/102-131）全部精确 ✅
- `pi-mailbox/index.ts`=266；`pi-peer-agent/src/spawn-api.mjs`=615（spawn 208-437=230、notifyPeers 438-472=35、capability 473 起、gatherFacts 118-207=90）✅

### 1.4 审计未做、我补做的可行性实证

**(a) G5 切分模拟（纯内存，不改盘）**：把 `pi-plugin-kit/index.mjs` 按审计的 9 个区间切片，逐片跑 `CAPABILITIES` 全部正则：
```
paths-23-130    => path-json-io
atomic-131-209  => atomic-rename
log-210-341     => audit-log,log-rotate
proc-342-411    => pid-alive
time-412-565    => duration-parse,schedule-handles
identity-566-683=> (none)
merge-tag-684-871=> (none)
dispatch-872-901=> settle-dispatch
helpers-902-1051=> glob-match,hash-canonical-json,session-id,spawn-count,cli-tokenize
```
- 与审计 L2 表的对应关系一致，**未发现漏登记 capability**；切片也不会误命中其他 capability（如 `time.mjs` 不碰 `path-json-io`）。
- 补充事实：`clamp-goal`/`env-positive-ms` 的 pattern（`boundary-gates.mjs:703-723`）在当前树**没有任何文件命中**（全量 `index.mjs` 只命中 13 个 capability，owners 是 15 行）。把它们的 owners 改到 `src/helpers.mjs` 无害（G5 不校验 owner 文件是否命中），也不是必须。
- kit 9 个模块之间**无运行期交叉调用**（`mergeBatch` 里 `deliverAsOf` 是 `:730` 的本地 opts 闭包，不是 identity 导出的函数），拆分后依赖图极简。

**(b) L1 分类后的模块依赖（脚本按函数名扫描）**：
```
tx    <- state.hostName（defaults :153-156 调用 hostName :41）   # 审计依赖图漏了这条
state <- (none)                                                # 不依赖 tx/tasks/board/notify/reap ✅
tasks <- state.*(appendEvent/decorate/requireTask/.../validateNotifyOverride/safeJson/waitingOn/...)
         + tx.*(defaults/refreshPointers/runWrite) + reap.reapInTx
board <- state.nextMarkerFor/waitingOn + tx.refreshPointers
```
- 无环（DAG）成立；`state` 区间 204-366、612-645 实测不调用 `runWrite/flushNotifications/reapInTx/withTx/withRead/syncPointers`。
- `state` 里 17-152 段用的 `nextMarkerDir/realCwd/parseNotifyInput/inputError/stateError/sha256Hex` 均为外部合法依赖。
- 除 `notify/reap/format` 三处外，仓内无其他文件 import `core/lifecycle.mjs`（`grep` 全仓确认）；`tests/`、`contract-check` 均不读该文件源码文本。

**(c) 源码文本读取面排查**：`pi-plugin-kit/test/`、`web-search/test/`、`pi-taskboard/test/` 内均**没有**读取 `index.mjs` / `providers.ts` / `lifecycle.mjs` 源码文本的断言（读源码文本的只有 guard.mjs 与 taskboard boot/run.mjs 两处，本批 3 lane 均不动它们），barrel 化不会误伤文本断言。

**(d) 命令/脚本存在性**：`npm --prefix pi-taskboard test`、`npm --prefix pi-plugin-kit run check`（输出 exports=39）、`npm --prefix web-search run validate`（=test）、`npm run typecheck`、`bash tools/verify.sh`（`:4` 自述默认 12 腿，`:87-98` 12 条 `run`）均存在 ✅。

---

## 2. Findings（全部 P2；无 P0/P1）

### P2-1（施工清单遗漏）L1 `tx.mjs` 依赖图漏 `state.mjs`
- 位置：audit §2 L1「依赖方向目标」行（audit.md 约 :159 附近）。
- 证据：`lifecycle.mjs:153-156` 的 `defaults()` 调用 `hostName()`（`lifecycle.mjs:41`，按方案属 `state.mjs` 区间 `17–152`）。审计写「`tx.mjs` import `notify.mjs`/`pointer.mjs`/`db.mjs`」未列 `state.mjs`。
- 最小修正：worker 施工时 `tx.mjs` 需 `import { hostName } from "./state.mjs"`（并在导入表里补上）；不影响无环结论（tx→state 单向）。

### P2-2（清单遗漏）L3 `shared.ts` 的 8 个 helper 目前是模块私有，搬出后需补 `export`
- 位置：audit §2 L3 表 `src/providers/shared.ts` 行。
- 证据：`web-search/src/providers.ts:73-146` 的 `asRecord/asArray/str/num/joinHighlights/curlPost/curlJsonError/collectResults` 均为无 `export` 的私有函数；搬入 `src/providers/shared.ts` 后各 provider 文件需 import 它们。
- 最小修正：worker 在 `shared.ts` 给这 8 个 helper 加 `export`（并按各 provider 实际使用逐项 import）；不导出到 `src/providers.ts` barrel（保持运行时导出仍为 `providers/getProvider` 2 名）。

### P2-3（数字）lifecycle → core 的重导出名数应为 **38** 而非 37
- 位置：audit §2 L1「`core.mjs` 当前 47 导出中来自 lifecycle 的 37 名 + lifecycle 额外 3 名」（§4 同处亦写 37）。
- 证据：`core.mjs:2-41` 显式列 **38** 名；实测 `lifecycle` 41 − 3（`appendEvent/notifyOfTask/runWrite`）= 38；`core` 47 = 38 + `flushNotifications` + `reapForPump/reapExpired` + 5 个 format + `openDb`。审计 §1 C2 自己写「41 名（其中 3 名不进 core）」，与 37 自相矛盾。
- 最小修正：把 37 改为 38；验收仍以 `node -e` 导出名集合对拍（`core=47 lifecycle=41`）。

### P2-4（清单描述不准）上游 import 改写「两处」标注错误
- 位置：audit §2 L1「现状循环」句（「`notify.mjs:4` import `./lifecycle.mjs`（两处）、`reap.mjs:5` …（两处）、`format.mjs:2` …（两处）」）。
- 证据：`notify.mjs:4` 是 **2 个符号**（`appendEvent, notifyOfTask`）；`reap.mjs:5` 是 **4 个符号**（`appendEvent, hostName, iso, runWrite`）；`format.mjs:2` 只有 **1 个符号**（`TERMINAL`）。
- 最小修正（worker 直接照抄）：
  - `notify.mjs` → `import { appendEvent, notifyOfTask } from "./state.mjs";`
  - `reap.mjs` → `import { appendEvent, hostName, iso } from "./state.mjs";` + `import { runWrite } from "./tx.mjs";`
  - `format.mjs` → `import { TERMINAL } from "./state.mjs";`

### P2-5（行号小偏差，非阻塞）
| 审计写法 | 实测 |
|---|---|
| `web-search/src/config.ts:39-46` 重导出 keyring | 块从 `:35` 到 `:46`（`export {` 在 35 行） |
| `scripts/plugin-review.mjs:762` helperDef | 实际 `:763`（`:780`/`:783` 正确） |
| `pi-project-rules/src/gate.mjs` `createGuard :122-433`（312 行） | 实际 `:118-432`（315 行），§3.8 延后项论据不受影响 |
| `pi-taskboard/src/pump.mjs` `pumpOnce :303-555（253 行）` | 实际 `:303-553`（251 行）；动态导入块 `:555-560`、`moduleHooks :556` 正确 |
| §2 L2「pi-plugin-kit 有 17 个仓内消费包」 | `grep -rl '"pi-plugin-kit":' --include=package.json --exclude-dir=node_modules . \| grep -v '^./pi-plugin-kit/' \| wc -l` = **18**（根 `package.json` 只是 workspaces 行） |
| §2 L3「顶层声明 14 个（5 个 interface + 9 个函数/const 组）」 | 该 `grep -cE` 的 14 = 11 function + 3 const（`export interface` 不匹配；`const x: Provider = {` 也不匹配）；真实顶层声明 ≥22。行号分块表不受影响 |
| §4 表 `L3 相对路径 web-search/src/providers.ts:450` | 正确（`HELPER_PATH` 在 450） |

### P2-6（方法论提示，不阻塞）区间边界按「声明起始行」给，JSDoc 会被划到前一文件
- 实例：kit `writeJsonAtomic` 的 JSDoc 在 `index.mjs:124-130`，落在 paths 区间 `23–130`，函数体从 131 起；`shellQuote` JSDoc `408-411` 落在 proc 区间 `342–411`，函数 412 起；`inChildProcess` JSDoc `562-565` 落进 time 区间；`mergeBatchHeader` JSDoc `680-683` 落进 identity 区间。L1 的 `nextMarkerFor` JSDoc `lifecycle.mjs:611` 落在 tasks 区间 `367–611`；L3 的分节注释行（145-146、187-188、…）会落在前一文件。
- 影响：仅搬移时注释跟着函数走即可；验收以导出集合、测试与 G5 为准。审计 §6 已声明「以行号区间为起点」，符合。

### P2-7（理由表述）`web-search/tsconfig.json:5` 改 `src/**/*.ts` 不是「必改」
- 证据：TypeScript 会沿 `src/index.ts` → `./providers.ts` → `./providers/*.ts` 的 import 链把新文件纳入编译，`include` 只决定根文件集合；不改 `include`，`npm --prefix web-search run typecheck` 也不会漏检这 9 个被 import 的新文件。
- 建议：仍按报告改成 `src/**/*.ts`（防未来不被 import 的新文件漏检、更稳妥），但不作为阻塞项。另外根 `tsconfig.json:45` 已含 `web-search/**/*.ts`，根 typecheck 本来就覆盖。

### P2-8（自述小出入）「git status 输出 0 行」
- 位置：audit 头部与 §5 基线。
- 证据：复核时 `git status --porcelain -uall` 有 `?? .pi/plans/split-layers-next-20261219/evidence/audit.md`；该自述只在写盘审计报告前成立。含义应理解为「除本计划 evidence 文件外为 0 行」。

---

## 3. 约束核对（C32 / 版本 / 写面）

- **C32 禁 `export *`**：三 lanes 均明确「显式列名」，且 `tests/contracts/contract-check.mjs:1447-1465` 扫所有 workspace 非 test 目录的 `.ts/.mjs/...`（`/^\s*export\s+\*\s+from/m`），新 barrel 与新 `src/*.mjs` 都不会违规。（复核确认 C32 实现行号 `:1447` 起。）
- **不 bump 版本 / 不写 CHANGELOG**：三 lane 写面清单均未含 `package.json` 版本号、CHANGELOG；L2 只改 `files` 加 `"src"`，L3 不改 `package.json`，L1 不改 `package.json`（`pi-taskboard/package.json:41-49` 的 `files` 已含 `"src"` 目录，新子模块自动随包发布）✅。
- **写面互斥**：L1 全在 `pi-taskboard/src/`；L2 在 `pi-plugin-kit/` + `tools/boundary-gates.mjs` + `docs/{capabilities,ownership}.md`；L3 在 `web-search/`。三者无交集 ✅。
- **验收命令覆盖度**：三 lane 的验收都包含 `npm test`、导出集合对拍、`contract-check` 34/0、`boundary-gates g5` 21/0、`npm run typecheck`、`tools/verify.sh` 12 腿；足以捕获上面 P2-1/P2-2 这类遗漏。建议 L2 落地后按审计 §6 补一条 G5 临时 root 阴性控制（新 owner 命中必绿、旧实现注入必红），复核认为该建议合理。

## 4. 其他复核确认

- 报告「不建议」项（§3）与数字复核无误：`guard.mjs` 6 钩子/闭包、`owner.mjs` 510 行、`cli.mjs` 634 行（51 个 `case`）、`pump.mjs` 560、`pi-mailbox/index.ts` 266、`spawn-api.mjs` 615、`pi-project-rules/engine.mjs` 730（54 顶层声明，`validateRegistry` 起于 `:206`）、`gate.mjs` 436、`bin/project-rules.mjs` 339、`pi-wechat-gateway/{gateway.ts,main.ts}` 486/454。
- `pi-taskboard` 仓内真消费方 = 0（唯一 `"pi-taskboard"` 命中是根 `package.json:30` 的 workspaces 列表）；`pi-plugin-kit` 消费包 = 18（见 P2-5），「必须留在 L0 包内不能拆包」结论成立。
- 交付物路径：`.pi/plans/split-layers-next-20261219/evidence/review.md`（本文件）。
