# 功能性拆分审计——六大重包（lane A，只读）

**BASE**：`94f2607`｜**日期**：2026-12-19｜**范围**：pi-taskboard、pi-auto、pi-mailbox、pi-session-integrity、web-search、pi-agent-handoff（其余包一笔带过）｜**性质**：只读调研，不改任何源码/配置。

## 0. 口径（可复算）

- **LOC 口径**：递归 `.ts/.mjs/.cjs/.js`，排除 `test/`、`node_modules/`、`dist/`、`archive/`、`*.d.*`；按 `content.split("\n").length` 计（比 `wc -l` 多 1 行尾空行，下文所有数字均取此口径）。
- 复算命令：`node -e` 遍历包目录读文件后 `split("\n").length` 求和；六包实测合计 **22705** 行，全仓 21 个包合计 **34930** 行（六包占 **65.0%**）。
- `file:line` 锚点均按盘上当前文件行号；函数/导出计数按顶层声明正则统计（含 `export const foo =`）。

## 1. 体量地图

### 1.1 六重包总览

| 包 | LOC | 文件数 | 测试文件 | 测试 LOC | 最大文件（LOC） | 主要职责簇 |
|---|---:|---:|---:|---:|---|---|
| pi-taskboard | 5591 | 12 | 13 | 3779 | src/core.mjs 1753 | 任务板 core / boot 调度 / CLI / pump / pointer / db / extension |
| pi-auto | 5083 | 27 | 11 | 4404 | units/bg/index.ts 491 | units（bg/timer/session/boot/lease/night）+ kit + policy + contract |
| pi-mailbox | 3824 | 12 | 17 | 4245 | bin/contract-check.mjs 1910 | 契约 gate（非产品）+ delivery + gc + contract 出口 + index 装配 |
| pi-session-integrity | 2885 | 12 | 10 | 2098 | src/guard.mjs 609 | guard 状态机 / owner 指针 / claim / inspect / salvage / commands / bin |
| web-search | 2818 | 10 | 5 | 881 | src/config.ts 579 | config+keyring / providers / client / tools / CLI bin / MCP |
| pi-agent-handoff | 2504 | 13 | 12 | 3697 | extensions/pi-agent-handoff.ts 491 | extension 装配 / provider / brief-compose / handoff-api / hub provider |

### 1.2 Top 文件与职责簇（含盘上对拍 LOC）

| 文件 | LOC | 职责簇 / 可拆性判断 |
|---|---:|---|
| pi-mailbox/bin/contract-check.mjs | 1910 | **跨仓契约 gate，非产品逻辑**：文件头 `pi-mailbox/bin/contract-check.mjs:2` 自述「唯一机检真源，不含产品逻辑」；32 条检查表在 `pi-mailbox/bin/contract-check.mjs:1867`，含 C1–C34；C17/C24/C33/C34 等 `check*` 函数 32 个、导出 0。**应移出包**而不是拆模块。 |
| pi-taskboard/src/core.mjs | 1753 | 任务板机械核心，47 个 export / 70 个函数；含生命周期（create/claim/finish/block/update/rotate）、通知 flush、租约/资源锁、reap、文本格式化。单一职责过宽，**同包拆子模块**候选。 |
| pi-taskboard/src/boot.mjs | 1277 | boot 调度：cron/at 解析（`pi-taskboard/src/boot.mjs:143`、`:181`）、状态账本 v2（`:307`）、配置归一化（`:416`）、判定链 `planBootSessions`（`:517`）、桌面闸门（`:713`）、hub 薄客户端（`:789`）、runner `runBoot`（`:855`）。**同包拆子模块**候选。 |
| pi-mailbox/src/delivery.ts | 731 | 投递决策 + 收件箱消费：类型 17–80、纯函数 `planDelivery`（`pi-mailbox/src/delivery.ts:108`）、去重账本 172–269、错收件人 270–308、`drainInbox`（`:396`，单函数 335 行）。**同包拆纯/副作用两层**候选。 |
| pi-taskboard/src/cli.mjs | 635 | CLI 参数解析（`pi-taskboard/src/cli.mjs:67`）与主命令（`:245`），与 core 共用；7 函数/3 导出。中等，暂不优先。 |
| pi-session-integrity/src/guard.mjs | 609 | 会话守卫：`createGuard`（`pi-session-integrity/src/guard.mjs:64`）单函数 545 行，内嵌 6 个 `pi.on` 钩子（`:458/:493/:504/:514/:521/:556`）；3 导出。**高耦合，不建议大拆**。 |
| pi-taskboard/src/pump.mjs | 561 | 无状态派发器，`pumpOnce`（`pi-taskboard/src/pump.mjs:303`）；`pump.mjs:558` 动态 import core（内部 reap 不导出）。 |
| web-search/src/config.ts | 579 | 配置+凭据：keyring 段 115–291（约 177 行，含 `spawnKeyringRunner` `:159`、`keyringLookup` `:245`）、配置合并 292–436、`resolveRuntime`（`:455`）与 `setEnvValue`（`:524`）。28 导出。 |
| web-search/src/providers.ts | 516 | 6 个搜索适配器 + browser 兜底（`pi-web-search` providers 数组在 `web-search/src/providers.ts:511`；browser 段 `:448`），每个 provider 约 40–70 行。 |
| pi-session-integrity/src/owner.mjs | 511 | 主人指针与多写检测：`tryClaimOwner`（`pi-session-integrity/src/owner.mjs:212`）、`electOwner`（`:380`）、`detectConflicts`（`:406`）；13 导出。已是独立子模块。 |
| pi-auto/src/units/bg/index.ts | 491 | auto_bg 单元（`createBgUnit` `:88`），配 `units/bg/store.ts` 339 行；单元自包含。 |
| pi-agent-handoff/extensions/pi-agent-handoff.ts | 491 | 装配+文案：工具注册 `:157`、命令 `:240`、`agent_settled` 派发 `:448`、`session_start` `:483`；仅 1 个 default export。 |
| pi-agent-handoff/src/provider.ts | 478 | 进程内交接服务 `createHandoffProvider`（`pi-agent-handoff/src/provider.ts:166`），通过 `Symbol.for("pi.handoff.provider")`（`:32`）解耦，14 导出。 |
| web-search/src/client.ts | 350 | curl 执行 + 错误映射，25 导出；依赖 `providers.ts:7`、`config.ts:8`。 |
| pi-auto/src/units/timer/index.ts | 401 | 定时唤醒单元，`createTimerUnit`（`pi-auto/src/units/timer/index.ts:62`），配 `units/timer/store.ts` 266 行；单元自包含。 |

> 盘上对拍五探针：`pi-taskboard/src/core.mjs` = **1753**；`pi-auto/src/units/timer/index.ts` = **401**；`pi-mailbox/src/delivery.ts` = **731**；`pi-session-integrity/src/guard.mjs` = **609**；`pi-mailbox/bin/contract-check.mjs` = **1910**。

### 1.3 哪些行是「应拆/应删，而非产品复杂度」

1. **pi-mailbox 的契约 gate 随包发**：`pi-mailbox/bin/contract-check.mjs` 单文件 1910 行，加 `pi-mailbox/bin/contract-c29.mjs` 37 行、`pi-mailbox/bin/core-exports.snapshot.txt` 836 字节，合计 **1947** 行，占 pi-mailbox 总量 3824 的 **50.9%**。`pi-mailbox/package.json:39-46` 的 `files` 含 `"bin"`（`:42`），实测 `npm pack --dry-run` 打包 25 个文件、tarball 202704 字节，其中 `bin/contract-check.mjs` 92993 字节，约占 **45.9%**；它不依赖 pi-mailbox 运行时，却随 npm 包发布。
2. **pi-mailbox/index.ts 的弃用重导出**：`pi-mailbox/index.ts:52-90` 是 0.6.x 兼容 re-export（计划 1.0.0 删除），属迁移债务不是能力体量。
3. **pi-taskboard 的 boot/pump/CLI 边界已自然分离**，但 `core.mjs` 内通知/租约/reap/格式化混在同一文件，属可拆边界，不是新增产品能力。
4. **web-search 的 CLI/MCP 面**：`web-search/bin/browserfetch.mjs` 345、`web-search/bin/websearch.mjs` 268、`web-search/mcp-server.mjs` 95、`web-search/bin/exec.mjs` 48、`web-search/bin/jiti.mjs` 33，共约 789 行是 transport/CLI 薄壳，产品逻辑仍集中在 src/ 的 2029 行。
5. **pi-session-integrity 已按 `src/paths|proc|claim|owner|inspect|salvage` 拆过**（`pi-session-integrity/core.mjs:20-24` 自述），剩余复杂度主要是 `guard.mjs` 的闭包状态机。

### 1.4 其余包一笔带过

其余 L2/L1/L3 包体量均低于 2500：pi-wechat-gateway 2453、pi-peer-agent 2436、pi-file-write-guard 1758、pi-project-rules 1537、pi-plugin-kit 1052、pi-session-registry 723、pi-plugins-ecosystem 578、pi-reload-queue 368、pi-hub-client 278、pi-undo 241、mcp-stdio-server 203、context-meter 197、pi-hub-status 182、pi-session-inject 122、pi-source-gate 97（合计 12225 行，占 35.0%）。本轮不列拆分候选。

## 2. 拆分候选清单

### C1 — 把跨仓契约 gate 移出 pi-mailbox（优先级 P0）

- **证据**：`pi-mailbox/bin/contract-check.mjs:2`（自述不含产品逻辑）、`:1867`（32 条 checks 表）、`:1866`（runner 段）；`pi-mailbox/bin/contract-c29.mjs:7-9` 说明单独文件服务阴性控制；`pi-mailbox/package.json:42`（`bin` 进 files）；`scripts/gate-lib.sh:112`、`tools/verify.sh:91`、`package.json:36` 均按路径调用。
- **规模**：1910 行 + 37 行 + 快照，占包 **50.9%**；32 个 check 函数、0 个导出；tarball 内 92.9 KB。
- **拆分形态**：**移出包**，落到仓级 `tools/contract/`（或独立测试单元/脚本目录），不进 npm tarball；保持命令行入口同名或更新为 `tools/contract/contract-check.mjs`，并同步 `package.json:36`、`tools/verify.sh:91`、`scripts/gate-lib.sh:109-116`、`pi-mailbox/README.md:248/275`、根 `README.md:19`、`scripts/plugin-review.mjs:710`、`pi-mailbox/package.json:39-46`（从 files 去掉 `bin` 时注意 `mailbox-send` 仍要保留）。
- **依赖方向**：gate 只读/import 其他包源码（pi-auto、pi-agent-handoff、pi-session-integrity、pi-wechat-gateway、pi-taskboard、pi-file-write-guard、pi-session-registry），不被任何产品代码 import；仓内消费者是 verify.sh / gate-lib.sh / 根 npm script。
- **成本/风险**：低代码风险、中改引用风险；`contract-check.mjs:96/1040/1251` 内仍有 `pi-mailbox/bin/core-exports.snapshot.txt` 与自身路径字符串，需要同步改；C25/C26 检查 registry/CI 与包发布面，移动后仍应保留。**验收门**：`node tools/verify.sh` 的 contract 腿（当前 34 条 PASS）、`npm pack --dry-run` 不再含 `bin/contract-check.mjs`、`bash tools/verify.sh` 的 portability 腿、C25/C26 仍过。

### C2 — pi-taskboard/src/core.mjs 同包拆子模块（优先级 P1）

- **证据**：`pi-taskboard/src/core.mjs:780`（`claimTask` 单函数 155 行）、`:501`（`createTaskInner` 144 行）、`:1006`（`finishInner` 82 行）、`:345`（`reapInTx` 76 行）、`:1576`（`brief` 74 行）、`:197`（`flushNotifications` 74 行）、`:1284`（`updateTask` 73 行）；`pi-taskboard/src/cli.mjs:39`、`pi-taskboard/src/pump.mjs:17`、`pi-taskboard/extensions/pi-taskboard.ts:9` 从 core.mjs 导入；7 个测试文件（共 13 个测试文件、3779 行）直接 import core.mjs（如 `pi-taskboard/test/core.test.mjs:27`）。
- **规模**：1753 行、70 个函数、47 个导出；占 pi-taskboard 的 **31.4%**。
- **拆分形态**：**同包内 src/ 子模块**（不新建 L1 包）：建议 `src/core/lifecycle.mjs`（create/claim/progress/finish/block/release/reopen/cancel/update/rotate/dep，约 1000 行）、`src/core/notify.mjs`（167–240，约 74 行）、`src/core/reap.mjs`（298–421，约 124 行）、`src/core/format.mjs`（1651–1731，约 81 行）；保留 `src/core.mjs` 为纯 re-export barrel，测试与消费者 import 路径不变。`pump.mjs:558` 动态 import `./core.mjs` 取内部 reap，需确认 barrel 仍暴露该入口或改指 `./core/reap.mjs`。
- **依赖方向**：core 仅依赖 `db.mjs`/`errors.mjs`/`mailbox.mjs`/`paths.mjs`/`pointer.mjs` 与 `pi-plugin-kit`；无仓内工作区包依赖 pi-taskboard（依赖图实测零消费者），因此拆模块不改发布面。
- **成本/风险**：中（事务边界与 `withTx` 闭包多，需保持 SQLite BEGIN IMMEDIATE 语义）；**验收门**：`npm --prefix pi-taskboard test`（13 文件 / 3779 行）、根 `npm run typecheck`、`bash tools/verify.sh`（G1/G2/G4/G5、contract、typecheck）；无需动 contract-check，除非改导出名。

### C3 — pi-taskboard/src/boot.mjs 同包拆子模块（优先级 P1）

- **证据**：`pi-taskboard/src/boot.mjs:143`（`cronField`）、`:181`（`parseCronSchedule`）、`:322`（`readBootLedger`）、`:416`（`normalizeBootSession` 43 行）、`:517`（`planBootSessions`）、`:713`（`bootTimeMs`）、`:789`（`hubRequest`）、`:855`（`runBoot`）；消费方 `pi-taskboard/src/cli.mjs:42`、`pi-taskboard/test/boot.test.mjs:8`、`pi-taskboard/test/boot.test.mjs:592`（直接读 boot.mjs 源码文本断言）；`pi-mailbox/bin/contract-check.mjs:1677` 的 C34 直接 `load("pi-taskboard/src/boot.mjs")` 并断言 `hubRequest`。
- **规模**：1277 行、47 个函数、62 个导出；占 pi-taskboard 的 **22.8%**。
- **拆分形态**：**同包内 src/boot/**：`schedule.mjs`（126–306，约 180 行）、`ledger.mjs`（307–413，约 107 行）、`config.mjs`（414–514，约 101 行）、`decide.mjs`（515–712，约 198 行）、`hub.mjs`（778–828，约 51 行）、`run.mjs`（829–1277，约 449 行）；`boot.mjs` 保留 re-export barrel（含 `hubRequest`）。
- **成本/风险**：中；`boot.test.mjs:592` 的源码字符串断言与 C34 的路径耦合需要同步改（或让 barrel 保持文本可达）；`boot-list.mjs:80` 注释只引用 `parseAtLocal` 无硬依赖。**验收门**：`pi-taskboard/test/boot.test.mjs`、`boot-list.test.mjs`、C34（contract-check 34 条全过）、typecheck。

### C4 — pi-mailbox/src/delivery.ts 同包拆「纯决策 / 副作用 drain」（优先级 P2）

- **证据**：`pi-mailbox/src/delivery.ts:108`（`planDelivery` 52 行，纯函数）、`:396`（`drainInbox` 335 行）、`:172`（delivered ledger TTL）、`:277`（`WRONG_RECIPIENT_REASONS`）；消费者 `pi-mailbox/index.ts:46`、`:80/:89/:90`（re-export）、`pi-mailbox/src/attachments.ts:18`（仅 type）、`pi-mailbox/test/async-reject-deadletter.test.mjs:16`；契约 C24 在 `pi-mailbox/bin/contract-check.mjs:1154` 以路径字符串列 consumer。
- **规模**：731 行、21 导出、21 函数；占 pi-mailbox 的 **19.1%**。
- **拆分形态**：**同包内** `src/delivery/plan.ts`（17–171，约 155 行，纯函数）与 `src/delivery/drain.ts`（172–731，约 560 行），`delivery.ts` 保留 re-export；注意 `.ts` 运行时由 Node 剥离，需保持扩展名与 tsconfig 覆盖。
- **成本/风险**：低-中；C24 的路径字符串和 deprecation 出口需同步。**验收门**：`npm --prefix pi-mailbox test`（17 文件 / 4245 行）、contract 34 条、typecheck、portability。

### C5 — web-search/src/config.ts 提取 keyring 子模块（优先级 P2）

- **证据**：`web-search/src/config.ts:115`（keyring 段起）、`:159`（`spawnKeyringRunner` 30 行）、`:245`（`keyringLookup` 29 行）、`:276`（`keyringStore`）、`:455`（`resolveRuntime` 60 行）、`:524`（`setEnvValue` 32 行）；消费者 `web-search/src/index.ts:29`、`web-search/src/client.ts:8`、`web-search/src/tools.ts:25`、`web-search/bin/websearch.mjs:38`、`web-search/test/keyring.test.mjs:10`（从 config.ts import keyring 符号）。
- **规模**：config.ts 579 行（28 导出）；keyring 段约 177 行，占 config.ts **30.6%**；包测试仅 5 文件 / 881 行（对 2818 行代码偏低）。
- **拆分形态**：**同包内** `src/keyring.ts`，`config.ts` 重导出 keyring 符号以保持 5 个消费者/测试不变；`providers.ts` 516 行可再按 provider 拆（6 个适配器各约 40–70 行），但**不建议本轮做**（测试覆盖低，收益仅是文件小）。
- **成本/风险**：低；需保持 `web-search/bin/websearch.mjs:37-38` 的 jiti 动态导入路径与包 files。**验收门**：`npm --prefix web-search test`（5 文件）、typecheck、C18 MCP 协议检查（`contract-check.mjs:921` 读 `web-search/mcp-server.mjs:947`）。

### C6 — pi-agent-handoff/extensions/pi-agent-handoff.ts 拆分（优先级 P2，低优先）

- **证据**：`pi-agent-handoff/extensions/pi-agent-handoff.ts:157`（registerTool）、`:240`（handoff-new 命令）、`:448`（agent_settled 派发）、`:471`（before_agent_start）、`:483`（session_start）；`pi-agent-handoff/src/provider.ts:32`（全局 symbol 解耦）、`:166`（`createHandoffProvider`）；契约 C14/C15 在 `pi-mailbox/bin/contract-check.mjs:624`、`:641` 校验命令名与 32 KiB 上限。
- **规模**：491 行、仅 1 个 default export；占包 **19.6%**；已有 `src/config.ts|last-handoff.ts|brief.ts|brief-compose.ts|handoff-api.ts|provider.ts` 等 12 个源文件。
- **拆分形态**：**同包内**可把工具 schema/命令装配/事件钩子拆成 `extensions/parts/*.ts`，但入口 export 不变；可维护性收益有限。
- **成本/风险**：低-中（测试 12 文件 / 3697 行较厚，改 import 面容易触发）；**验收门**：`npm --prefix pi-agent-handoff test`、`:check`、C11/C12/C14/C15、C33/C34。

### C7 — pi-session-integrity/src/guard.mjs 拆分（优先级 P2；建议仅做小步）

- **证据**：`pi-session-integrity/src/guard.mjs:64`（`createGuard` 545 行闭包）、`:458`（session_start）、`:493`（agent_start）、`:504`（agent_settled）、`:514`（session_compact）、`:521`（session_before_switch）、`:556`（session_shutdown）；测试 `pi-session-integrity/test/salvage.test.mjs:42`、`:67` 直接读 guard.mjs 源码文本；`pi-session-integrity/test/guard.test.mjs:9`、`peek-semantics.test.mjs:13` import `createGuard`。
- **规模**：609 行、3 导出、5 函数；占包 **21.1%**。
- **拆分形态**：**不建议大拆**（见 §3）；若要动，只把纯 helper（`fmtBytes` `:16`、`notify` `:24`、`statSize` `:33`、`normalizeGuardInstance` `:43`）移到 `src/guard-utils.mjs`，保留 `guard.mjs` 的 `createGuard` 与源码文本断言可满足。

## 3. 不建议拆的候选与理由

1. **pi-auto 的 units 结构（27 个文件）不再细分**：`units/bg/index.ts` 491 + `units/bg/store.ts` 339、`units/timer/index.ts` 401 + `units/timer/store.ts` 266、`units/session/*` 已按事件/单元自包含；契约 C6/C8/C17/C23（`contract-check.mjs:383/450/887/1105`）与 G1/G2/G4 按路径/能力面断言，拆只会增加跨文件 import 与契约对拍成本，无复用收益。
2. **pi-session-integrity 不拆包、不激进拆文件**：`core.mjs:20-24` 已声明按 paths/proc/claim/owner/inspect/salvage 分层，`core.mjs:36` 的 `CORE_API_VERSION` 是冻结面（`contract-check.mjs:334-342` 读字面量、`:1037` 对导出快照），拆文件不改变导出名才安全；guard 的闭包状态机拆开反而让源码断言（`salvage.test.mjs:42`）和状态时序更难维护。
3. **pi-taskboard 不把 core/boot 提成独立 L1 包**：依赖图实测没有任何仓内 workspace 包依赖 pi-taskboard（`package.json` 依赖扫描结果为空消费者），外部入口是 CLI/extension；提包会新增版本、发布顺序、npm tarball、README/registry 面与 C25/C26 对拍成本，收益仅是同包内复用（同包子模块已满足）。
4. **pi-mailbox 不按功能再拆包**：`src/` 已有 12 个文件、`contract.mjs` 作为纯 Node 出口（`pi-mailbox/package.json:31` 的 `./contract`、`./addressing`），再拆 L1 只会多出导出面；先移走 1947 行契约 gate 才是最大收益。
5. **pi-agent-handoff 不拆 provider 成 L1 包**：`provider.ts` 已通过 `globalThis[Symbol.for("pi.handoff.provider")]` 解耦，pi-auto 不 import 本包（依赖图除外）；拆包只增加发布面与 C33/C34 对拍路径。
6. **web-search providers.ts 不按 provider 拆**：6 家适配器共享同一 `CurlSpec`/错误解析函数（`providers.ts:95/102/115`），拆成 6 文件只增加 import 面；且仅 5 个测试文件覆盖 2818 行，先补测试再谈拆。

## 4. 优先级排序与建议落地批次（每批 <= 一个 reviewer 可验收范围）

- **P0（批次 1，最小且最高收益）**：C1 移出 `pi-mailbox/bin/contract-check.mjs` + `contract-c29.mjs` + `core-exports.snapshot.txt` 到仓级 tools/contract（或独立测试单元），同步 `pi-mailbox/package.json:39-46`（保留 `mailbox-send`）、`package.json:36`、`tools/verify.sh:91`、`scripts/gate-lib.sh:109-116`、README/plugin-review 引用。验收：contract 34 条 PASS、portability PASS、`npm pack --dry-run` 不再含 92993 字节契约文件、verify.sh 快跑无 FAIL。预计直接从 pi-mailbox 产品体量减 **1947 行（50.9%）**。
- **P1（批次 2）**：C2 `pi-taskboard/src/core.mjs` 同包拆 `src/core/*.mjs` + barrel。验收：13 个测试文件全过、typecheck、verify.sh 快跑、`pi-taskboard/src/core.mjs` 导出名不变（可加导出快照或 diff export 列表）。
- **P1（批次 3）**：C3 `pi-taskboard/src/boot.mjs` 同包拆 `src/boot/*.mjs` + barrel（保留 `hubRequest` 供 C34），同步 `boot.test.mjs:592` 源文本断言。验收：boot/boot-list 测试、C34、typecheck。
- **P2（批次 4）**：C4 `delivery.ts` 纯/drain 分离；C5 `config.ts` 抽 `keyring.ts`；C6 handoff 入口按可读性小拆；C7 guard 仅抽纯 helper。每项独立提交、单独 reviewer，验收各自 `npm test` + contract + typecheck。
- **不做**：§3 列出的提新包/过度拆 units/providers/guard 大拆。

## 5. 证据复算命令（节选）

- 六包 LOC：`node -e` 递归遍历上述 6 目录，`split("\n").length`（详见 §0 口径）；实测 `pi-taskboard` 5591、`pi-auto` 5083、`pi-mailbox` 3824、`pi-session-integrity` 2885、`web-search` 2818、`pi-agent-handoff` 2504。
- 依赖消费者：扫描各 `*/package.json` 的 dependencies/peerDependencies，六包均无仓内 workspace 消费者（pi-auto 的 npm 名是 `pi-auto-unattended`、web-search 是 `pi-web-search-local`，均无入边）。
- 测试数：`ls pi-*/test/*.test.mjs | wc -l`（taskboard 13、auto 11、mailbox 17、session-integrity 10、web-search 5、handoff 12）。
- tarball 体积：`cd pi-mailbox && npm pack --dry-run --json` → 25 文件、202704 B，`bin/contract-check.mjs` 92993 B。

## 6. 局限与未决

- LOC 口径按 `split("\n").length`，与 `wc -l` 相差 1（例如 core.mjs 1753 vs wc 1752），本报告统一用 split 口径并已与 gate 探针口径一致。
- 测试 LOC 为 `test/*.mjs` 全文行数，含 fixture/helper，仅用于规模对比，不是断言数。
- `pi-mailbox/bin/contract-check.mjs` 移动后的最佳归属（`tools/contract/` vs 独立包/独立测试单元）需与 C lane（契约外置审计）对齐后由父会话裁定；本报告只给出「移出 pi-mailbox 包」的明确结论与成本。
- 未执行任何写代码/重构/测试全量运行（只读审计）；所有 gate 覆盖判断来自现有 `tools/verify.sh`、`scripts/gate-lib.sh`、`pi-mailbox/bin/contract-check.mjs` 与测试文件盘点。
