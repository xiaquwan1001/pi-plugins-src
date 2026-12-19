# 审计报告 lane D —— 功能不相交的拆分（只读，按 BASE 快照取证）

- 计划：`.pi/plans/intrusion-sharing-split-audit-20261219`（本条为 lane D，产物逻辑路径 `evidence/d-split-audit.md`）
- BASE = `68977aa58a4933d795f7218eb15eec1ca6ee0bcd`（HEAD；工作树有并发未提交改动，**全部结论按 BASE 快照**取证，未读工作树）
- 日期：2026-12-19
- 范围：24 个 workspace 包全部；重点 18 个：pi-taskboard、pi-mailbox、pi-agent-handoff、pi-auto、pi-auto-core、pi-auto-timer、pi-auto-bg、pi-session-integrity、web-search、pi-file-write-guard、pi-project-rules、pi-peer-agent、pi-session-registry、pi-plugin-kit、pi-plugins-ecosystem、pi-reload-queue、pi-undo、context-meter（另覆盖 pi-session-inject、pi-hub-client、pi-source-gate、mcp-stdio-server、pi-wechat-gateway、pi-hub-status）

## 0. 摘要

**数字结论**（实测脚本原样输出）：`workspaces=24`、`sourceFiles=196`、`sourceLines=33592`、`crossPkgImports=132`、`bigFiles=4`、`barrelFiles=15`、`largest=989` 行 `pi-taskboard/src/core/tasks.mjs`。

**verdict：拆分整体成立、无 P0 阻断；有 5 项 P1 残留 + 12 项 P2 收敛项。**
- 包职责边界总体清晰：三层结构（L0 `pi-plugin-kit` / L1 六个纯库 / L2 插件 / L3 CLI）在依赖图上成立，**未发现跨层反向 import**（L1 库不 import 任何插件，插件之间也不互相 import 实现；非 kit 的 67 条跨包 import 全部指向 L1 库：`pi-auto-core` / `pi-session-inject` / `pi-hub-client` / `pi-source-gate` / `pi-session-registry` / `mcp-stdio-server`）。
- 但「功能不相交」在**状态根写方记账、过期谓词副本、大文件单职责、薄包装/多层 barrel** 四类上仍有可指名的残留：`docs/ownership.md` 说 pi-session-registry 只写 `presence/<pid>.json`，实际还写 `<mailboxRoot>/logs/*.log`（P1-1）；`pi-session-registry` 扩展自抄一份 stale-context 正则，与 L1 `pi-session-inject` 及 G5 `message-inject` 收口结论冲突（P1-2）；4 个 >600 行文件（989/731/635/616）仍各自承担 2–3 件职责（P1-3/P1-4/P1-5）。
- 最值得后续拆的是 `pi-taskboard`（5831 行 = 全仓 17.4%，26 文件，含 queue+CLI+pump+boot+mailbox 复用 5 个职责面）与 `pi-auto-core/contract.mjs`（与 timer/bg 两个 store 形成第 2/3 份同式解析逻辑）。

## 1. 方法与复算命令

全部命令在仓根执行；BASE 以 sha 引用（仓内没有名为 `BASE` 的 ref，`git show BASE:...` 会报 `Not a valid object name`，须写全 sha 或用 `$B`）。

```bash
B=68977aa58a4933d795f7218eb15eec1ca6ee0bcd
# 1) 关键数字（唯一口径来源，已跑）
node .pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-split.mjs
# 2) 每包文件/行数清单（按包聚合）
git ls-tree -r --name-only $B | grep -E '\.(ts|mjs|cjs|js)$' | grep -vE '\.d\.(ts|mts)$'
# 3) 跨包 import 全量（bare 包名 = 132；子路径出口另有 8 条，合计 140）
git grep -nE 'from "pi-|from "mcp-|from "web-' $B -- '*.ts' '*.mjs'
# 4) barrel / 纯转出文件（15 个：无实现体只有 export/import）
git show $B:pi-taskboard/src/core.mjs | head -50          # 双层 barrel 示例
git show $B:pi-auto-core/src/duration.mjs                 # 3 行纯转出
# 5) 大文件（>600 行 = 4 个）
#    989 pi-taskboard/src/core/tasks.mjs / 731 pi-project-rules/src/engine.mjs
#    635 pi-taskboard/src/cli.mjs / 616 pi-peer-agent/src/spawn-api.mjs
# 6) 状态根写方核对
git show $B:docs/ownership.md | sed -n '50,80p'
git show $B:tools/boundary-gates.mjs | sed -n '110,175p'
git grep -n "logs" $B -- pi-session-registry/extensions/pi-session-registry.ts
# 7) 过期谓词副本
git grep -n "stale after session replacement" $B -- '*.ts' '*.mjs'
```

方法说明：
- 「barrel」沿用 measure 脚本口径：把 `import`/`export` 行剥掉后，文件里已无 `function/const/let/class/if/for/while/switch/return` 逻辑行且含 `export` ⇒ 记 1 个 barrel（15 个）。该口径会把 ABI 转出（如 `pi-auto/src/contract.mjs:21`）也算作 barrel，下文按「barrel 类型」再分。
- 行数按 `git show` 的 `split("\n").length` 计（含尾空行），与脚本一致，复算应精确相等。
- 标注口径：**direct** = 源码/文档直引；**interpretation** = 对直引做的结构判断；**inference** = 由数字与结构推出的结论，非任一文件原文。

## 2. 包职责 / 拆分边界总表（24 包）

形态定义：**L0**=零依赖叶子库；**L1**=领域库（仅依赖 kit）；**L2**=pi 扩展（`pi.extensions` 或 `exports["."]` 指向扩展）；**L3**=独立 CLI/服务/MCP。入口列按 `package.json` 的 `exports["."]` / `bin` / `pi.extensions`（可复核：`git show $B:<pkg>/package.json`）。

| # | 包（目录） | 形态 | 入口（BASE） | 职责（实测主文件） | 与其他包边界 |
|---|---|---|---|---|---|
| 1 | pi-taskboard | L2+L3（ext+bin）+SQLite | `extensions/pi-taskboard.ts`；`bin/taskboard.mjs` | 任务板队列、租约围栏、pump 派发、boot 调度、POINTER 索引（5831 行/26 文件） | 读 `pi-hub-client`、`pi-source-gate`、`pi-session-registry/lib`、kit；不 import 插件实现 |
| 2 | pi-mailbox | L2+L3（ext+bin）+契约出口 | `index.ts`；`bin/mailbox-send`；出口 `contract`/`addressing` | 收件箱 drain、投递决策、附件、GC、日志（1929 行/12 文件） | 写 `inbox/`、`logs/`；根解析转出 registry；投递转 `pi-session-inject` |
| 3 | pi-agent-handoff | L2 | `extensions/pi-agent-handoff.ts`（装配在 `extensions/parts/*`） | provider（`src/provider.ts:1` 478 行）、brief 合成、hub 提交（2583 行/17 文件） | 依赖 hub-client / session-inject / kit；与 pi-auto 只经 `globalThis` 符号耦合 |
| 4 | pi-auto | L2 | `extensions/pi-auto.ts` | session/night/boot/lease 单元 + 策略纯函数（2962 行/19 文件） | 写 `state/auto` 除 `timers/`、`bg/` 外子目录；共享运行时全在 pi-auto-core |
| 5 | pi-auto-core | L1（非扩展） | `index.mjs`；`contract.mjs` | 状态根/审计/唤醒/句柄/共享槽/判活契约 v2（721 行/9 文件） | 仅依赖 kit；不注册工具/命令；被 auto/timer/bg 三包消费 |
| 6 | pi-auto-timer | L2 | `extensions/pi-auto-timer.ts` | `auto_timer` + `/timer`，`timers/<pid>.json` 唯一写方（729 行/3 文件） | 经 core 取根与 waker；`store.ts:1` 自带 v1/v2 信封语义 |
| 7 | pi-auto-bg | L2 | `extensions/pi-auto-bg.ts` | `auto_bg`，`bg/<pid>.json` + `bg/<id>/` 唯一写方（901 行/3 文件） | 同上；超时保底口径与 core `contract.mjs:123` 各写一份 |
| 8 | pi-session-integrity | L1 契约 + L2 + L3 | `core.mjs`（85 行 barrel）；`bin/pi-session-integrity.mjs` | owner 指针/claim 心跳/`/proc` 写 fd 检测（2877 行/13 文件） | 仅依赖 kit；`guard.mjs`←`commands.mjs`←`core-loader.mjs` 靠内容寻址副本载入 |
| 9 | web-search | L2+L3+MCP | `src/index.ts`；`bin/websearch`；`mcp-server.mjs` | 三工具（`src/tools.ts` 单一实现）、provider 表、keyring（2829 行/20 文件） | 依赖 `mcp-stdio-server` + kit；扩展与 MCP 共用 `tools.ts` |
| 10 | pi-file-write-guard | L2 | `extensions/write-guard.ts` | 读前写门/截断/栅格 glob/bash 变异面（1734 行/9 文件） | 仅 kit；`src/glob.ts:10` 转出 kit `globToRegExp` |
| 11 | pi-project-rules | L1 引擎出口 + L2 + L3 | `extensions/project-rules.ts`（29 行薄装配）；`src/engine.mjs`；`bin/project-rules.mjs` | 规则校验/快照/单次 confirm/审批台账（1537 行/4 文件） | 仅 kit；`engine.mjs` 无仓内跨包消费方（仅对外） |
| 12 | pi-peer-agent | L2+L3+provider | `extensions/pi-peer-agent.ts`；`bin/pi-peer-agent.mjs` | 拉起平级会话：判定链+hub 传输+ledger+点名（2436 行/9 文件） | 读 `pi-session-registry/lib`（名册/复用判据）、`pi-source-gate`、`pi-hub-client`；投递走 `mailbox-send` CLI |
| 13 | pi-session-registry | L1 + writer 扩展 | `extensions/pi-session-registry.ts`；出口 `lib`=`src/registry.mjs` | 名册根唯一 owner、presence 读写/GC、可复用判据（711 行/2 文件） | 仅 kit；被 mailbox/peer-agent/wechat/taskboard 消费 lib |
| 14 | pi-plugin-kit | L0 | `index.mjs`（42 行显式列名 barrel） | 原子写/日志/路径/proc/时间/合并标签/派发仲裁（1093 行/10 文件） | 零依赖；被 18 个包引用（65 条 import） |
| 15 | pi-plugins-ecosystem | L2+L3 | `extensions/pi-plugins-ecosystem.ts`（26 行）；`bin/pi-ecosystem.mjs` | catalog + 只读 status/doctor（578 行/5 文件） | 仅 kit；扩展与 CLI 共用 `src/status.mjs` |
| 16 | pi-reload-queue | L2 | `extensions/pi-reload-queue.ts` | 忙时排队 `/reload-later`，纯状态机 `src/queue.ts`（368 行/3 文件） | 仅 kit + session-inject；`docs/rpc-commands-check.mjs` 是端到端脚本（不计入运行面但计入 196） |
| 17 | pi-undo | L2 | `extensions/undo.ts` | `/undo` 回退一步（241 行/2 文件） | 仅依赖 `pi-session-inject`（0 kit） |
| 18 | context-meter | L2 | `extensions/pi-context-readout.ts` | `context_usage` 工具 + `/context` 读数（197 行/2 文件） | 零 workspace 依赖 |
| 19 | pi-session-inject | L1 | `src/inject.mjs`（122 行） | `sendUserMessage` 唯一调用面 + stale-context 谓词 | 零依赖；7 处薄调用点 |
| 20 | pi-hub-client | L1 | `index.mjs`（278 行） | hub 端点解析 + HTTP 传输面 | 仅 kit；被 handoff/peer-agent/taskboard/hub-status 消费 |
| 21 | pi-source-gate | L1 | `index.mjs`（97 行） | `takeover/allow.json` 判据唯一实现 | 仅 kit；被 peer-agent/taskboard 消费 |
| 22 | mcp-stdio-server | L1（配套库） | `index.mjs`（203 行） | MCP stdio 骨架（换行 JSON-RPC 2.0） | 零依赖；被 web-search / wechat-gateway 消费 |
| 23 | pi-wechat-gateway | L3（CLI+服务+MCP，**无扩展**） | `bin/pi-wechat-gateway.mjs`；`src/main.ts`；MCP `src/mcp.ts` | 微信通道守护、路由、文件队列、配对（2453 行/22 文件） | 依赖 `mcp-stdio-server`、kit、`pi-session-registry/lib`（只读名册）；不依赖 mailbox |
| 24 | pi-hub-status | L2 参考包 | `extensions/pi-hub-status.ts`（52 行） | 只读 `/hub`：listen 地址 + `/v1/health`（182 行/2 文件） | 仅依赖 `pi-hub-client`；无状态根、无写盘 |

边界总评（interpretation）：24 包中 6 个纯库（1/5/19/20/21/22）、1 个库+writer 扩展（13）、16 个扩展/CLI（含 7 个同时带 bin/MCP）。依赖方向单调（L2/L3 → L1 → L0），无「插件 import 插件」；这条与 `docs/capabilities.md` §2 规则 2 一致，属**好边界**。

## 3. 实测数字表

| 指标 | 值 | 复算来源 | 备注 |
|---|---|---|---|
| workspaces | 24 | 根 `package.json:workspaces` | measure 输出一致 |
| sourceFiles | 196 | 按 measure 的 `isSource` 过滤 | 不含 test/tests/archive/dist/node_modules/*.d.* |
| sourceLines | 33592 | 同上逐文件行数求和 | 24 包合计 |
| crossPkgImports | 132 | bare 包名 import 计数 | +8 条子路径出口 import（`pi-session-registry/lib` 6 条、`pi-auto-core/contract` 1 条…合计 140 条语句）；36 条包对 |
| → `pi-plugin-kit` | 65 | 132 中 65 条 | 其余 67 条指向 6 个 L1 库 |
| bigFiles (>600) | 4 | 989 / 731 / 635 / 616 | `tasks.mjs` / `engine.mjs` / `cli.mjs` / `spawn-api.mjs` |
| barrelFiles | 15 | measure 口径 | 见 P2-4 拆分类型 |
| largest | 989 | `pi-taskboard/src/core/tasks.mjs` | 占全仓 2.9% |
| >500 行文件 | 8 | 脚本统计 | 另 4 个：`guard.mjs` 572、`pump.mjs` 552、`drain.ts` 525、`owner.mjs` 511 |
| >400 行文件 | 17 | 同上 | — |
| >300 行文件 | 28 | 同上 | — |
| ≤40 行文件 | 28 | 同上 | 薄包装/薄装配/常量表 |
| ≤60 行文件 | 51 | 同上 | 占 196 的 26.0% |
| 测试文件（`*/test/*.mjs`） | 129 | `git ls-tree` 计数 | 不入 196；契约门在包外 |
| `tests/contracts/contract-check.mjs` | 1894 行 | `git show \| wc -l` | 交叉契约验证器（外置） |
| `tools/boundary-gates.mjs` | 791 行 | 同上 | G1–G5 机检（外置） |
| 包行数 Top6 | 5831 / 2962 / 2877 / 2829 / 2583 / 2453 | 脚本聚合 | taskboard 一家 17.4% |
| 小包（≤3 源文件） | 11 个包 | 同上 | 其中 9 个 ≤700 行 |
| 状态根登记行 | 9 行 `STATE_ROOTS` | `tools/boundary-gates.mjs:110-210` | 与 ownership.md §2 的 8 行表**不等长**（见表下注） |

表注（direct）：`docs/ownership.md` 写「本节的 8 行与 STATE_ROOTS 一一对应」，而 `tools/boundary-gates.mjs` 的 `STATE_ROOTS` 实测 **9 项**（含 `state/project-rules`；ownership.md §2 表里对应行在 `docs/ownership.md:72`，但位于表末被前文「8 行」的计数口径漏算）。属文档计数漂移，`P2`。

## 4. 功能相交 / 拆分残留清单

### P0（阻断级）

无。未发现同一能力两份**在写路径上互相覆盖**的实现、未发现跨层反向 import、未发现同一注册名双注册（G1 仓内无重名，`docs/ownership.md:102-104` 记的 web-search MCP 重名源在仓外 `mcp.json`）。

### P1（应在本轮后尽快收敛：边界记账矛盾 / 过期谓词副本 / 大文件单文件多职责）

**P1-1 mailbox 根写方子目录记账与代码矛盾（registry 也写 `logs/`）**
- 证据（direct）：`docs/ownership.md:67` 行写「`pi-mailbox`（`inbox/<pid>/`、`logs/`）+ `pi-session-registry`（只写 `presence/<pid>.json`）」；`tools/boundary-gates.mjs:135-139` 注释同样写「pi-mailbox → inbox/<pid>/ 与 logs/；pi-session-registry → presence/<pid>.json」。但 `pi-session-registry/extensions/pi-session-registry.ts:66-68` 的 `logFile()` 直接写 `path.join(root, "logs", `${kind}.log`)`，实测落 `error.log`（`:87`）、`teardown.log`（`:127`）、`presence-gc.log`（`:142`）、`presence.log`；`pi-session-registry/README.md:96` 自己也写「只写 `<root>/presence/<pid>.json` 与 `<root>/logs/*.log`」。
- 影响：ownership.md 的「按子目录分工的两个写方」口径对 logs 子目录失真；G2 因 `allowMultipleWriters:true` 只判到「根」级，抓不到子目录重叠（同一 `logs/` 下两个包都写 `error.log`，`pi-mailbox/src/log.mjs:50` 与 registry 的 `appendAuditLine` 轮转口径同源但写方是两个）。
- 最小整改：把 ownership.md:67 与 boundary-gates.mjs:135 注释改成「pi-mailbox → `inbox/<pid>/`；pi-session-registry → `presence/<pid>.json` **与 `logs/*.log`**；pi-mailbox 仅在 `logs/` 写 `delivered.log`；必要时统一 `logs/` 归 registry 或拆 `logs/registry-*.log`」，并把该口径补进 `docs/contract-mailbox.md`。

**P1-2 `pi-session-registry` 扩展自带第 2 份 stale-context 正则，绕过 L1 `pi-session-inject`**
- 证据（direct）：`pi-session-registry/extensions/pi-session-registry.ts:62-64` 定义 `function isStaleCtx(error){ return /stale after session replacement or reload/i.test(String(error)); }`，与 `pi-session-inject/src/inject.mjs:26` 的 `STALE_CONTEXT_RE = /stale after session replacement or reload/i` 逐字同式；`pi-session-registry/package.json:61-63` 的 `dependencies` 只有 `pi-plugin-kit`，**没有** `pi-session-inject`。`docs/capabilities.md` 的 `message-inject` 行声称「legacy 已清空、唯一 owner = pi-session-inject/src/inject.mjs」。
- 影响：现状是**第 2 份**（改 host 错误文案时两份会各自漂；G5 pattern 按函数体动作判，未覆盖这个 1 行正则，属机检盲区）。
- 最小整改：registry 扩展改 `import { isStaleContextError } from "pi-session-inject"`，并把依赖写进 `package.json`/catalog requires；或若坚持库面零依赖，在 G5 `message-inject` 的 pattern 里补「正则字面量 `stale after session replacement or reload`」并把该文件记入白名单+理由。

**P1-3 `pi-taskboard` 单包 5 个职责面（5831 行 / 26 文件 / 17.4%）**
- 证据（direct）：`pi-taskboard/src/core/tasks.mjs:1` 989 行（生命周期写路径+查询）、`src/cli.mjs:1` 635 行（CLI 主体）、`src/pump.mjs:1` 552 行（无状态派发器）、`src/boot/run.mjs:1` 468 行（boot 执行体）、`extensions/pi-taskboard.ts:1` 412 行（工具+命令适配），另有 `boot-list.mjs:1` 199 行（第二套启动名单 `boot-list.txt`/`boot-aliases.tsv`）与 `boot/config.mjs:1` 213 行（`boot-sessions.json` 配置）。
- 影响：包内**两套 boot 配置格式**（`boot-list.mjs:1-10` vs `boot/config.mjs`）并存，职责归属模糊；`core/tasks.mjs` 989 行单文件同时含事务迁移与查询，违反「单文件单职责」的可读性边界（虽然代码里用 `withTx` 分层）。
- 最小整改（不改行为）：把 `src/boot/`（`run/config/decide/schedule/ledger/hub`，合计 1253 行）拆成独立 L2 包或至少 `pi-taskboard/src/boot` 子包化；`boot-list.mjs` 与 `boot/config.mjs` 合成一个「启动名单解析」入口并在 README 明确两种格式的优先级；`core/tasks.mjs` 按「写路径（claim/complete/block）」与「查询（list/show/brief）」切两文件，经 `core.mjs` barrel 保持导出面。

**P1-4 `pi-project-rules` 731 行引擎 + 未登记的第二状态目录**
- 证据（direct）：`pi-project-rules/src/engine.mjs:1` 731 行同时含 config 加载（`:102`）、规则/schema 校验、快照 diff、matcher、台账读写（`:60-98`）；`engine.mjs:102` 读 `<agentDir>/project-rules/config.json`，而 `docs/ownership.md:72` 只登记 `<agentDir>/state/project-rules/**`（单 owner），`docs/ownership.md` 全文未提 `<agentDir>/project-rules/config.json`（只在 `pi-project-rules/README.md:22` 写）。
- 影响：状态/配置根口径在 ownership.md 出现未登记的第二个目录（G2 因 markers 含裸串 `project-rules` 才勉强覆盖）；引擎 731 行跨 5 个职责。
- 最小整改：ownership.md §2 增一行或在项目规则行补「另读 `<agentDir>/project-rules/config.json`（只读、无写方）」；`engine.mjs` 切 `config.mjs` / `snapshot.mjs` / `engine.mjs` 三文件，导出仍经 `engine.mjs`。

**P1-5 `pi-peer-agent/src/spawn-api.mjs` 616 行 = 判定装配 + 传输 + 落账 + provider 注册**
- 证据（direct）：`pi-peer-agent/src/spawn-api.mjs:1-18` 文件头自称「判定链装配 + 传输 + 落账」，调用方三类（扩展/进程内 provider/CLI）；同文件 `:473 capability()`、`:73 resolveAllowFile()` wrapper、`:48` 处 provider 注册口径。包内另有 `src/policy.mjs:1` 166 行（判定链）、`src/transports/hub.mjs:1` 278 行（传输）、`src/peer-notice.mjs:1` 382 行（点名）。
- 影响：616 行跨 4 职责且是唯一 >600 行的 L1/L2 服务面文件；与 `pi-taskboard/src/pump.mjs:1` 通过**字符串理由表**耦合（`pump.mjs:26-27` 的 `CAPACITY_REASONS = new Set(["too_many_peer","too_many_live"])` vs `policy.mjs:27,31`、`transports/hub.mjs:77,83`），跨包无共享常量/类型。
- 最小整改：`spawn-api.mjs` 拆 `api-contract.mjs`（provider 装配 + capability）与 `spawn.mjs`（调用编排）；`too_many_peer/too_many_live` 等 reason 词表下沉 `pi-plugin-kit` 常量或由 peer-agent 发布只读 reason 表（不进 pi-source-gate，避免语义混淆）。

### P2（收敛/整洁项：薄包装过多、多层 barrel、过时描述、死/半死文件）

**P2-1 `pi-auto-core/contract.mjs` 与 timer/bg 两个 store 的第 2/3 份同式解析**
- 证据（direct）：`pi-auto-core/contract.mjs:101-116` 的 `readTimerEntries`/`readBgEntries` 自行解析 v1 数组/v2 信封并做 `holderMatches`（`:81-87`），与 `pi-auto-timer/src/store.ts:35-40`（`TimerFile` v2 + v1 兼容读）、`pi-auto-bg/src/store.ts:45-50`（`BgIndexFile`）同式；`contract.mjs:123` 的 `DEFAULT_BG_TIMEOUT_MS` 与 `pi-auto-bg/src/store.ts:58` 同值各写一份（`6 * 3_600_000`），`bgDeadlineAt` 同样两份（`contract.mjs:127+` vs `store.ts:66+`）；`auditLegacyOnce` 在 `store.ts:84` 与 `store.ts:151` 逐字重复。
- 最小整改：把「信封/pid 复用/holder 匹配/默认超时」纯函数收到 `pi-auto-core`（如 `src/envelope.mjs`），contract 与两个 store 都 import 它（都已是 L1/L2 允许依赖关系）；`auditLegacyOnce` 提公共 helper。

**P2-2 `pi-undo` / `context-meter` 之外的「薄包装/薄装配」总量偏大**
- 证据（direct）：≤40 行源文件 28 个、≤60 行 51 个（占 196 的 26.0%）；典型：`pi-auto-core/src/duration.mjs:1`（3 行纯转出）、`pi-auto-core/src/schedule.mjs:1`（16 行，仅 `guard` 注入审计）、`pi-mailbox/src/presence.mjs:11`（1 行 export）、`pi-mailbox/src/delivery.ts:1`（32 行 barrel）、`pi-mailbox/src/addressing.mjs:1`（27 行纯转出）、`pi-taskboard/src/boot.mjs:1`（87 行 60+ 名字导出）、`pi-wechat-gateway/src/presence.ts:16`、`pi-hub-status/extensions/pi-hub-status.ts:1`（52 行）、`pi-project-rules/extensions/project-rules.ts:1`（29 行）。
- 判断（interpretation）：这些多为「对外契约/ABI 稳定面」或「跨包唯一解析 owner 的保留旧名薄包装」，属**有意保留**（capabilities §4 逐条登记），但数量已到 28/196，后续新增前应先查是否可直连 L1 库，避免继续堆层。

**P2-3 多层 barrel：`core.mjs` → `lifecycle.mjs` 两层转出 + 2 个纯转出 barrel**
- 证据（direct）：`pi-taskboard/src/core.mjs:1-46`（导出 40+ 名字）→ `core/lifecycle.mjs:1-43`（再导出 state/tx/tasks/board）→ 实现文件；即同一批名字过 2 层 barrel。`pi-auto-core/src/duration.mjs`、`pi-auto-core/src/schedule.mjs` 是「barrel 但无实现」的 2/15。`pi-session-integrity/core.mjs:1-85` 是 85 行显式契约 barrel（合理，CORE_API_VERSION 留在此），`pi-plugin-kit/index.mjs:1-42` 42 行显式列名 barrel（合理）。
- 最小整改：`core/lifecycle.mjs` 直接合并进 `core.mjs`（或反过来让 `core.mjs` 直转 state/tx/tasks/board），去掉一层；`auto-core/src/{duration,schedule}.mjs` 若只剩 1–16 行纯转出，可让 `index.mjs` 直接 `export { parseAfter } from "pi-plugin-kit"`（保留旧导出名即可），barrel 计数可降到 ~12–13。

**P2-4 barrel 清单（15 个）与「真 barrel / ABI 转出 / 纯转出」分类**
- 15 = `pi-plugin-kit/index.mjs`（显式列名，真 barrel）、`pi-auto-core/index.mjs`（真 barrel）、`pi-auto-core/src/duration.mjs`（纯转出）、`pi-auto-core/src/schedule.mjs`（薄转出）、`pi-auto/src/contract.mjs`（ABI 转出）、`pi-auto/src/contract.ts`（ABI 转出，测试与契约门用）、`pi-mailbox/src/addressing.mjs`（纯转出）、`pi-mailbox/src/delivery.ts`（真 barrel）、`pi-mailbox/src/presence.mjs`（纯转出）、`pi-session-integrity/core.mjs`（ABI barrel）、`pi-taskboard/src/boot.mjs`（真 barrel）、`pi-taskboard/src/core.mjs`（真 barrel）、`pi-taskboard/src/core/lifecycle.mjs`（真 barrel，第 2 层）、`pi-wechat-gateway/src/exit-codes.ts`（常量导出）、`web-search/src/providers.ts`（真 barrel）。
- 注（direct）：`web-search` 另有 `src/providers/index.ts:1-15` 汇总 7 个 provider 并导出 `providers`/`getProvider`，两层（`providers.ts` → `providers/index.ts`）叠一层薄 barrel（P2）。

**P2-5 L2 工具/命令注册放在 `src/` 而非 `extensions/`（pi-auto 家族 3 包）**
- 证据（direct）：`pi-auto-bg/src/index.ts:276` 调 `pi.registerTool`（`auto_bg`）、`pi-auto-timer/src/index.ts:210`（`auto_timer`）、`pi-auto/src/units/session/switch.ts:70`（`auto_switch`）与 `:241`（`/auto`）；对应 `extensions/pi-auto-bg.ts`（74 行）、`extensions/pi-auto-timer.ts`（75 行）只是装配。capabilities §1 口径是「L2 插件只留编排」，工具注册（宿主 API）实际留在 src 单元里。
- 影响：拆分后「扩展/单元」边界反了——`src/index.ts` 同时是单元工厂和宿主注册面，单元无法纯 node 单测（registerTool 需 mock）。
- 最小整改（可选）：把 `registerTool/registerCommand` 搬到 `extensions/pi-auto-{timer,bg}.ts`，`src/index.ts` 只导出 `createTimerUnit/createBgUnit`（与 `pi-auto-timer/src/index.ts:41` 的 `createTimerUnit` 签名已有）。

**P2-6 `pi-auto` 拆分后包描述仍写旧归属**
- 证据（direct）：`pi-auto/package.json` 的 `description` 仍写「context-threshold handoff reminders, auto_timer /timer, auto_bg completion, nightly wrap-up」，而 `auto_timer`/`auto_bg` 已迁出（`pi-auto/CHANGELOG.md:12` 记破坏性迁移；`docs/ownership.md:81` 记 2026-12-19 拆分）。同包 `src/units/` 已无 timer/bg 目录（实测 `pi-auto` 19 文件列表）。
- 最小整改：改 description 去掉 auto_timer/auto_bg 字面量，避免安装面误导。

**P2-7 `pi-reload-queue/docs/rpc-commands-check.mjs` 是端到端测试脚本，却在 `docs/` 且计入 196 / 随包 `files` 发布**
- 证据（direct）：`pi-reload-queue/docs/rpc-commands-check.mjs:1-11` 是 `spawn("pi", ["--mode","rpc",…])` 的端到端检查；`pi-reload-queue/package.json` 的 `files` 含 `"docs"`。它被 measure 计入 sourceFiles（196）与 368 行中的 57 行。
- 最小整改：移到 `test/`（不入发布面、也不计入 196），或若确为文档示例则移出 `files`。

**P2-8 `pi-session-integrity` 的运行时副本装载器与 `core-loader` 副作用面**
- 证据（direct）：`pi-session-integrity/src/core-loader.mjs:1-30` 把 `core.mjs` + `src/*.mjs` + kit 拷到 `<agentDir>/session-integrity/runtime/`（`:36-49` `ensureKitRuntime`），`extensions/session-guard.ts:57` 走它载入 `src/commands.mjs`；`src/proc.mjs:36` `pidAlive` 薄包 kit、`src/paths.mjs:169` `readJson` 薄包 kit（语义差分 `undefined → null`）。职责归位正确（`guard.mjs` 只做状态机、`owner.mjs` 只做 owner 指针），但 `core-loader` 承担了「往 agentDir 写副本」这一隐式写方，未出现在 `STATE_ROOTS`（G2 markers 无 `session-integrity/runtime`）。
- 最小整改：把 `session-integrity/runtime/` 这一写面在 ownership.md §2 或 boundary-gates 注释里显式标注（它属 `pi-session-integrity` 自身根下的子目录，不违背单 owner，但审计面应可见）。

**P2-9 端点解析器三份+1（已知并已登记，无需再合）**
- 证据（direct）：`pi-agent-handoff/src/providers/hub.ts:80` 与 `pi-peer-agent/src/transports/hub.mjs:66` 已改薄委托 `pi-hub-client`（capabilities `hub-endpoint` 行）；`pi-taskboard/src/boot/hub.mjs:15-16` 委托 hub-client；余下 `pi-auto/src/units/lease/index.ts:66 resolveLeaseEndpoint`（严格门槛安全阀，G5 legacy 唯一保留）与 `pi-hub-status/src/status.ts:53 resolveHubTarget`（监听面只读，口径不同）。**均为文档明示的有意保留**，不计违规，仅列此备查（interpretation：边界清晰）。

**P2-10 `pi-mailbox/index.ts` 旧名 re-export 块（计划 1.0.0 移除）**
- 证据（direct）：`pi-mailbox/index.ts:55-...` 的 `@deprecated 弃用 export:pi-mailbox-index-legacy-names` 块（自 0.10.3 起）；`src/deprecations.mjs:1` 133 行登记 1.0.0 移除项。属计划内过渡，不计 P1；提醒拆包时别把它当第二实现。

**P2-11 `pi-mailbox` `ensureDirs` 仍建 `presence/` 目录（写方是 registry）**
- 证据（direct）：`pi-mailbox/src/paths.mjs:88-90` `for (const dir of [presenceDir(root), inboxRoot(root), logsDir(root)]) fs.mkdirSync(...)`；`docs/ownership.md:67` 把 `presence/` 归 registry。mkdir 非写文件、影响低，但「谁建目录」与「谁写文件」仍不一致，可在 registry 侧建或保留并注明。

**P2-12 24 包中「形态边界」小结（薄库/CLI/扩展）**
- 证据（direct）：纯库 6 个（`pi-plugin-kit`、`pi-session-inject`、`pi-hub-client`、`pi-source-gate`、`pi-auto-core`、`mcp-stdio-server`）均无 `pi.extensions`、不进 `settings.packages`；`pi-session-registry` 是唯一「L1 库 + writer 扩展」双面；`pi-wechat-gateway` 是唯一「无 pi 扩展」的 L3 服务（`package.json` 的 `pi` 只有 `skills`，`:61-65`）；`pi-hub-status`/`pi-plugins-ecosystem` 是文档标注「仅参考/本机未安装」的薄扩展；`pi-undo`/`context-meter` 是最薄 L2（241/197 行、2 文件）。边界干净，无「库冒充扩展」或「扩展带 L0 库身份」的错位。

## 5. 结论与后续拆分建议

1. **结论**：24 包 / 196 源文件 / 33592 行 / 132 条跨包 bare import / 4 个 >600 行 / 15 个 barrel / 最大 989 行的结构下，**依赖分层与包级职责边界成立**（L0→L1→L2/L3 单调、无插件互 import、G1/G2/G4/G5 机检已接）。功能不相交上的问题是**局部残留**而非结构性重叠，全部可用「改文档记账 + 去副本 + 切大文件」收敛，无需再大拆包。
2. **优先顺序（后续批次建议）**：
   - 第 1 批（P1-1、P1-2、P2-6、P2-7、P2-8）：只改文档/一处 import/两处文件位置，零行为风险；把 ownership.md:67 与 boundary-gates 注释对齐 `logs/` 实情，registry 改 import `isStaleContextError`，auto description 去旧工具名，rpc 检查脚本迁 `test/`。
   - 第 2 批（P1-3、P1-4、P1-5）：纯函数搬运式拆分——`pi-taskboard/src/boot/` 收成独立包或子包、`boot-list` 并入 boot 名单解析、`core/tasks.mjs` 读写二分；`pi-project-rules/src/engine.mjs` 拆 config/snapshot/engine；`pi-peer-agent/src/spawn-api.mjs` 拆 API 面与编排面，reason 词表下沉。
   - 第 3 批（P2-1、P2-3、P2-4、P2-5）：`pi-auto-core` 收 envelope/default 超时公共 helper，消掉 2 份 `DEFAULT_BG_TIMEOUT_MS`、2 份 `auditLegacyOnce`、2 份额外解析；去 `core/lifecycle.mjs` 一层 barrel；auto 家族工具注册迁回 `extensions/`。
3. **不建议做的**：不要在 `pi-taskboard` 与 `pi-peer-agent` 之间引入直接 import（当前经 `mailbox-send` CLI + reason 字符串解耦是刻意的跨进程边界，改动成本大于收益）；不要把 `pi-hub-status`/`lease` 的端点解析并进 `pi-hub-client`（文档已裁定口径不同）；不要为「减少 barrel 数」拆显式契约 barrel（`pi-plugin-kit/index.mjs`、`pi-session-integrity/core.mjs`、`pi-auto/src/contract.ts` 是发布面/ABI，动它们要抬版本）。
4. **残余风险**：`tools/verify.sh` 与 `.githooks/pre-push` 在 BASE 快照里是**仓库外软链**（`git ls-tree` mode `120000` → `/home/xuqianhui/cross-project-gate/projects/pi-plugins/tools/verify.sh`），因此 `G1–G5` 入口在本快照内不可自足复算，只能单跑 `tools/boundary-gates.mjs`；本报告未执行任何 gate（只读 lane，避免写仓内状态）。这本身是一条应登记的边界/可移植性债（建议 P2 升级为 P1 在 portability 审计里处理）。

## Sources

- kept：`docs/ownership.md`（BASE）— 状态根/事件/注册名 owner 矩阵，第 54 行与代码矛盾见 P1-1。
- kept：`docs/capabilities.md`（BASE）— L0/L1/L2 能力归属与 G5 收口记录，P1-2/P2-1 的判据面。
- kept：`tools/boundary-gates.mjs:110-210,400-470`（BASE）— G2 `STATE_ROOTS`（9 项）与 G5 CAPABILITIES 白名单。
- kept：`package.json:workspaces`（BASE）— 24 包真源；各包 `package.json` 的 exports/bin/pi.extensions/dependencies。
- kept：`.pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-split.mjs` + `measure-lib.mjs` — 关键数字唯一复算口径。
- kept：源码锚点 `pi-taskboard/src/core/tasks.mjs:1`、`pi-taskboard/src/core.mjs:1`、`pi-taskboard/src/core/lifecycle.mjs:1`、`pi-taskboard/src/boot.mjs:1`、`pi-taskboard/src/boot/hub.mjs:1`、`pi-taskboard/src/boot-list.mjs:1`、`pi-taskboard/src/pump.mjs:1`、`pi-taskboard/src/cli.mjs:1`、`pi-taskboard/src/mailbox.mjs:7`、`pi-taskboard/extensions/pi-taskboard.ts:1`、`pi-project-rules/src/engine.mjs:1,102`、`pi-project-rules/extensions/project-rules.ts:1`、`pi-project-rules/src/gate.mjs:1`、`pi-peer-agent/src/spawn-api.mjs:1,473`、`pi-peer-agent/src/policy.mjs:27,31`、`pi-peer-agent/src/state.mjs:45,55,121`、`pi-session-registry/src/registry.mjs:67,173,422,432`、`pi-session-registry/extensions/pi-session-registry.ts:62,66,127,142`、`pi-session-inject/src/inject.mjs:26,119`、`pi-mailbox/index.ts:46,55`、`pi-mailbox/src/paths.mjs:40,79,88`、`pi-mailbox/src/presence.mjs:11`、`pi-mailbox/src/gc.ts:17,73,182`、`pi-mailbox/src/delivery/drain.ts:1,133`、`pi-auto/src/units/lease/index.ts:66`、`pi-auto/src/units/session/handoff-bridge.ts:15,20`、`pi-auto-timer/src/store.ts:1,84`、`pi-auto-timer/src/index.ts:210`、`pi-auto-bg/src/store.ts:58,151`、`pi-auto-bg/src/index.ts:276`、`pi-auto-core/contract.mjs:28,101,123`、`pi-auto-core/src/duration.mjs:1`、`pi-auto-core/src/schedule.mjs:1`、`pi-plugin-kit/index.mjs:1`、`pi-hub-client/index.mjs:1`、`pi-source-gate/index.mjs:1`、`mcp-stdio-server/index.mjs:1`、`web-search/src/index.ts:1`、`web-search/src/tools.ts:1`、`web-search/mcp-server.mjs:22`、`web-search/src/providers.ts:1`、`pi-wechat-gateway/src/mcp.ts:44`、`pi-wechat-gateway/src/gateway.ts:1`、`pi-wechat-gateway/src/main.ts:1`、`pi-wechat-gateway/src/presence.ts:16`、`pi-wechat-gateway/src/config.ts:46`、`pi-file-write-guard/src/glob.ts:10`、`pi-session-integrity/core.mjs:1`、`pi-session-integrity/src/core-loader.mjs:1,36`、`pi-session-integrity/src/proc.mjs:36`、`pi-session-integrity/src/paths.mjs:169`、`pi-reload-queue/docs/rpc-commands-check.mjs:1`、`pi-reload-queue/src/queue.ts:1`、`pi-plugins-ecosystem/src/status.mjs:1`、`pi-plugins-ecosystem/extensions/pi-plugins-ecosystem.ts:1`、`pi-hub-status/src/status.ts:53`、`context-meter/extensions/pi-context-readout.ts:1`、`pi-undo/extensions/undo.ts:1`、`pi-agent-handoff/src/provider.ts:1`、`pi-agent-handoff/src/providers/hub.ts:80`。
- kept：`pi-session-registry/README.md:96` — 自证写 `<root>/logs/*.log`，与 ownership.md 矛盾（P1-1）。
- rejected：`docs/plugin-review.md` — 评审流程文档，与拆分边界无直接判据。
- rejected：`archive/plans/**`（含 `mailbox-duplicate-20261209`、`monorepo-20261206`）— 历史计划，按 PLAN 约定不作本轮判据面。
- rejected：各包 `CHANGELOG.md`（除 `pi-auto/CHANGELOG.md:12` 用于证明拆分事实）— 历史叙述多、非当前结构真源。
- rejected：`docs/contract-mailbox.md` — 字段契约细节属 lane B/C 关注，本 lane 只引其边界结论。

## 后续可做（仅本 lane 视角）

- 让 reviewer 复算 P1-1：`git grep -n "logs" $B -- pi-session-registry/` 与 `git show $B:docs/ownership.md | sed -n '54p'` 对照即可（无需跑运行时）。
- 若第 2 批拆分立项，建议先做 `pi-taskboard/src/boot/` 的包化评估（它是唯一在包内堆了第二套配置格式的地方，也是单包 5831 行的最大来源）。
- P2-9 的租约端点解析与 hub-status 展示解析是否值得并库，留给 lane B（共享）裁定，本 lane 只标记「有意保留、边界清晰」。
