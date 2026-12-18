# 自研插件审计 · 2026-12-08（第 6 轮：原生复用 / systemd 衔接 / 跨插件依赖 / 抽象拆分）

范围：`~/pi-plugins` 10 个自研包（9 插件 + 1 独立服务），外加与本仓有实际交互的两个外部仓
（`~/pi-hub-suite/pi-hub`、systemd user 层）。**本轮只审计，未改产品代码、未提交。**

判据（用户本轮要求）：
① 能复用 pi 原生接口的尽量复用；② 需要 systemd 的保持衔接良好；③ 跨插件依赖必须显式、无隐式依赖；
④ 值得抽象/拆分处给建议与理由。

## 0. 基线（可复核）

| 项 | 结果 | 命令 |
|---|---|---|
| 代码量（不含 test） | 10 包 **15,619 行**：pi-auto 2798 / write-guard 2431 / wechat 2370 / web-search 1977 / session-integrity 1735 / mailbox 807 / handoff 738 / context-meter 331 / undo 248 / reload-queue 196 | `find … -name '*.ts' -o -name '*.mjs' \| xargs wc -l` |
| 契约门 | **pass=18 fail=0** | `node pi-mailbox/bin/contract-check.mjs` |
| monorepo 门 | **pass=27 fail=13 skip=0** | `bash .pi/plans/monorepo-20261206/gate.sh` |
| 原生 API 使用面 | 10 包全部只用 `@earendil-works/*` 的类型/宿主对象，无自带宿主副本；`registerMcpServer`、`pi.exec` 尚未用到（见 §2.6） | `grep -rn "pi\.\(on\|register\|sendUser\|exec\|getCommands\|appendEntry\)"` |
| systemd 面 | 只有 1 个单元来自本仓（`pi-wechat-gateway.service`）；`Linger=yes`、unit `enabled`+`active` | `loginctl show-user xuqianhui -p Linger`、`systemctl --user is-enabled/is-active pi-wechat-gateway` |
| 工作区 | 有在飞的 pi-auto（error-nudge）+ pi-reload-queue 未提交改动，与本报告无关 | `git status --porcelain` |

**monorepo 门 13 条 FAIL 的构成**（本轮新发现，见 §1.1）：10 条来自 12-07 已退役的
`pi-session-lock` / `pi-session-follow` 仍在基线里；2 条是 `pi-wechat-gateway/src/mailbox.ts`
（按设计删除）与 `pi-auto.files` 快照文件缺失；1 条是工作区未提交。

---

## 1. P1（先修）

### 1.1 monorepo 门已不是门：13 FAIL 里有 12 条是「基线陈旧」，只有 1 条真问题

- 证据（上表命令）：`FAIL A:files:pi-session-lock`、`A:blob:pi-session-lock`、`A:files:pi-session-follow`、
  `A:blob:pi-session-follow`、`B:settings/path/pack:pi-session-lock/follow`（共 10 条，目录 12-07 已 rm）；
  `A:files:pi-wechat-gateway`（`src/mailbox.ts` 按 wechat 0.5.0「不再写信箱」删除）；
  `A:files:pi-auto`（缺快照 `/home/xuqianhui/backups/monorepo-20261206/pi-auto.files`）。
- 为什么是 P1：门红了三个月，人就开始「看退出码再决定信不信」，第 5 轮 REPORT §1.3 已经点过同一件事
  （当时 3 条），这轮变成 13 条 ⇒ 该门实际已失去判据力。而 CI 只跑 per-package test + contract gate，不跑它。
- 修法：把退役包与两个按设计删除的文件加进 `DELIBERATELY_REMOVED`（脚本内已有该机制），
  补 `pi-auto.files` 新快照并写理由；CI 增一步 `gate.sh --fast`。验收：干净工作树 rc=0，
  故意删一个快照文件 rc=1（阴性控制）。

### 1.2 `pi-undo` 的「首条消息撤销」走 `ReadonlySessionManager` 之外的接口，且留下脑裂状态

- 位置：`pi-undo/extensions/undo.ts:100-106`（`(ctx.sessionManager as unknown as { resetLeaf })`）、
  `:135`（`"Undone on disk. In-memory view not refreshed — restart or /new to apply."`）。
- 事实：宿主类型 `ExtensionContext.sessionManager` 是 `ReadonlySessionManager`
  = `Pick<SessionManager, getCwd|getSessionId|getBranch|getLeafId|…>`（`dist/core/session-manager.d.ts:178`），
  **不含 `resetLeaf`**；`resetLeaf()` 只在 `SessionManager`（内部类）上有。同仓 `pi-session-integrity/README.md`
  也把这条当成诚实边界写明（「扩展没有持久化否决点」）。
- 后果：撤销「本会话第一条 user 消息」时盘上改了 leaf、内存树没改 ⇒ 用户看到的与会话文件不一致，
  只能重启或 `/new`。其余路径（navigateTree）走的是原生命令面，没问题。
- 修法（三选一，推荐 a）：a) 该分支改成**拒绝并提示**「首条消息请用 /tree 或 /new」，删掉 casts 与
  `reset-root` 分支（少一条不可信状态，`src/undo.ts:65` 的 `resolveUndoStep` 同步改）；
  b) 上游提 feature request `navigateTree(null)` = 回根；c) 用 `ctx.fork(id,{position:"before"})`
  折成「新会话」语义（改变用户预期，需要文档改口径）。
- 验收：`pi-undo/test/undo.test.mjs` 增一条「首条消息 ⇒ 明确提示，不改 leaf」；`grep -n "as unknown as" pi-undo` 为空。

### 1.3 上下文提示有两个主人：`context-meter` 与 `pi-auto` 各自注入，文案互相打架

- 位置：`context-meter/extensions/pi-context-readout.ts:24`（`THRESHOLDS=[40,60,80]`）、`:313-319`
  （`turn_end` + `agent_before_settle` 双入口 `checkAndInject`）；`pi-auto/src/policy/handoff-policy.ts:7`
  （`HANDOFF_DEFAULT_AT=35`）、`pi-auto/src/units/session/settle.ts:79-141`（到线 `wake(..., kind:"handoff", deliverAs:"followUp"`）。
- 事实：两处都用原生 `ctx.getContextUsage()` 取同一个数；无人值守会话（keepAlive=true）**同时**收到
  context-meter 40%「还可以继续做，只是准备交接」与 pi-auto 35%「本会话不要再开新活」两条口径。
  这是隐式耦合：既没有共享的阈值真源，也没有「谁负责催」的约定。
- 修法（推荐 A）：**催办只有一个主人** —— `pi-auto`（它知道 auto_switch/handoff 状态机）；
  context-meter 退成纯读数面（`context_usage` 工具 + `/context` + 底栏段），删掉自动注入。
  理由：AGENTS.md 规则 10 已要求「判断余量必须现查」，自动注入的事实价值本就由工具覆盖；两条并存只会让
  模型同时读两种口径。方案 B（保留注入，让 pi-auto 通过 `PI_CONTEXT_METER_THRESHOLDS`/`PI_AUTO_HANDOFF_AT`
  对齐阈值并互相让位）需要新增跨包约定，收益不如 A。
- 验收：A 落地后无人值守会话里「关于上下文的注入」只来自 pi-auto（`grep -c '【上下文实测' 会话日志` = 0，
  `grep -c 'pi-auto 交接线'` ≥1）。

---

## 2. P2（原生复用 / 依赖显式化）

| # | 位置 | 问题 | 修法 |
|---|---|---|---|
| 2.1 | `~/pi-hub-suite/pi-hub/src/session-owner.mjs`（243 行） | **跨仓隐式依赖**：整份复制 `pi-session-integrity` 的主人指针协议（目录名、`sha256(realpath)[:32]` key、`{v,token,pid,startTime,sessionFile,cwd,mode}` 字段、`OWNER_TTL_MS=45_000`、startTime 判活），本仓改了它不知道；`v` 读到了也不校验 | 二选一：a) hub 声明 `pi-session-integrity` 依赖并 import 已导出的 `pi-session-integrity/core`（`sessionKey`/`readOwner`/`ownerAlive` 皆为 export，`CORE_API_VERSION=3` 可在调用点校验）；b) 保留只读副本 + 加跨仓契约门（用真插件在子进程写一份指针，逐字节/逐判据对拍，形态照抄 `pi-mailbox/bin/contract-check.mjs`）。推荐 a，b 作为兜底 |
| 2.2 | `pi-session-integrity` 内部 | 同一件事三份心跳登记：`claims/<key>.json`（0.4）、`owners/<key>.owner.json`（0.5）、`pi-mailbox/presence/<pid>.json`（另一个包）。前两者是本包内的迁移期双轨 | 给 `claims/` 定退役线（0.3.0 进程清零后删读侧），README 写明「liveness 只有 owner 一份；presence 属于信箱，不互相替代」 |
| 2.3 | `pi-auto` 启动面 | README 只说「会话由你自己开（终端/任何启动器）」，而现实里的开机常驻面已经是 `pi-hub boot`（`~/.config/systemd/user/pi-hub-boot.{service,timer}` + `pi-hub-suite` 的 `boot-sessions.json`）。启动面属外部仓 ⇒ 隐式 | `pi-auto/README.md` + `registry.tsv` 各加一行「开机/常驻启动面 = pi-hub boot（外部项目 `~/pi-hub-suite`），本包只驱动自己所在会话」；③ 的判据就从「读者猜」变成「文档指名」 |
| 2.4 | `pi-agent-handoff/extensions/pi-agent-handoff.ts`（555 行） | 单文件同时装：配置读写、去抖/同会话窗口状态机、brief 落盘、pi-subagents 桥提示、tool、command、事件订阅。落盘用 `fs.writeFileSync`（`stampLastHandoff`，非原子） | 拆 `src/config.ts` + `src/last-handoff.ts`（含原子写与回滚，`Pending.debounceBefore` 的 rollback 语义单独可测）+ 入口只装配；这是纯内部拆分，导出面不动 |
| 2.5 | `pi-session-integrity/core.mjs`（983 行） | 一份文件里有 paths / proc 取证 / claim / owner / conflict 快照 / salvage（zlib）/ inspect 六类职责，而它是**对外导出面**（`./core`，`CORE_API_VERSION`） | 拆 `src/{paths,proc,claim,owner,inspect,salvage}.mjs`，`core.mjs` 只做 re-export 并保持 `CORE_API_VERSION` 不变；验收 = 现有 test 全绿 + `exports["./core"]` 导出名逐条不变 |
| 2.6 | `pi-wechat-gateway/src/mcp.ts`(251) + `web-search/mcp-server.mjs`(186) | 两个 stdio MCP server 各自手写 JSON-RPC framing、错误码表、`tools/list`/`tools/call` 分发。宿主 `@earendil-works/pi-mcp` 已导出 `parseJsonRpcMessage` / `JSON_RPC_ERROR_CODES` / `SUPPORTED_PROTOCOL_VERSIONS`，但它是宿主包（standalone bin 里不可假定存在） | 版本表已有 C18 对拍（干得对）；剩余可抽象的是**分发骨架**：monorepo 内抽一个 `mcp-stdio-server` 内部包（工作区依赖、零宿主依赖），两个 bin 共用；或把 `@earendil-works/pi-mcp` 提成真依赖（它是公开 npm 包）后直接复用其 protocol 模块。二者取其一，不要继续各写一份 |
| 2.7 | 全仓（5 处） | 同一批 10 行纯函数各写一遍：agentDir 解析 ×4（`pi-auto/src/kit/paths.ts:12`、`pi-agent-handoff:47`、`pi-file-write-guard/src/config.ts:143`、`pi-session-integrity/core.mjs:71`）、`/proc/<pid>/stat` starttime ×2（`pi-auto/src/kit/state.ts`、`pi-session-integrity/core.mjs:176`）、原子 JSON 写 ×6 文件、日志轮转 ×2（`pi-auto/src/kit/paths.ts:65` 与 `pi-mailbox/src/log.mjs`，注释自称「与 mailbox 同值」= 手工同步常量） | 见 §3.1：抽 `pi-plugin-kit`（叶子工具包，零宿主依赖、零状态），各包显式声明依赖；同时保留 contract-check 里已有的「路径口径同源」检查 |
| 2.8 | `pi-undo/package.json` | 9/10 包有 `exports`，`pi-undo` **没有**（`grep -L '"exports"' */package.json`）；包名 `pi-undo-stack` 与目录/registry 名 `pi-undo` 不一致（`pi-context-readout` vs 目录 `context-meter` 也一样，但两处都写了说明，`pi-undo` 没有） | 补 `exports:{".":"./extensions/undo.ts","./package.json":"./package.json"}`；registry 的 name 列改成包名或在 summary 写明二者关系 |
| 2.9 | `pi-reload-queue/extensions/pi-reload-queue.ts` | 对内置 `/reload` 的忙时丢弃做了绕行（另起命令名 + `sendUserMessage(expandPromptTemplates)` 派发），做法本身与官方 `examples/extensions/reload-runtime.ts` 一致；但 `registerShortcut(SHORTCUT as never)` 是类型缺口 | 快捷键字符串收进 `src/queue.ts` 的常量并给 `as never` 写一句理由（或等宿主导出 `Keybinding` 类型）；顺手把「内置 /reload 忙时只 warn」作为上游 issue 记录，避免本包被当成永久方案 |

---

## 3. 值得抽象 / 拆分（按投入产出排序）

### 3.1 抽 `pi-plugin-kit`（叶子工具包）——建议做

- **抽什么**：`agentDir()` / `readJson` / `writeJsonAtomic` / `rotateLog` / `procStart(pid)` / `pidAlive(pid,start)` /
  `shellQuote` / `once(ms,fn)` / `localDate()`。约 150 行，零依赖、零状态、不 import 宿主。
- **为什么**：§2.7 的 5 类重复里，已经出现过**真实漂移**（`pi-auto` 的 `audit.log` 缺轮转是上轮 P3，
  补的时候只能跟 `pi-mailbox` 手工对齐 2 MiB；`/proc stat` 解析两处各写一次）；而这些函数没有语义争议，
  不存在「各包要独立演进」的理由。这跟「pi-auto 不依赖 pi-mailbox」的立场不冲突 —— 那条讲的是**功能耦合**
  （唤醒不能绕信箱），不是禁止一个无状态工具库。
- **落地**：`pi-plugin-kit/`（新 workspace 包，`exports` 分路径），各包 `dependencies` 里**精确版本**，
  旧实现删除；`contract-check` 增一条「只有 kit 里能出现 `/proc/self/stat` 解析」的静态检查（防回流）。
- **风险**：10 个包从此多一个共同上游；用「精确 pin + 该包只做加法（删改要 bump major）」压住。

### 3.2 把 MCP stdio 骨架抽出来（§2.6）——建议做，排在 3.1 之后

- 理由：协议版本已有门（C18），但 framing/错误码/分发仍是两份手写实现；下次 MCP 规范变（例如
  `notifications/cancelled` 的语义）要改两处、且只有一处有测试（`pi-wechat-gateway/test/mcp.test.mjs`
  11 例 vs web-search 的 `test/mcp-server.test.mjs` 5 例，薄的那边正好是手写骨架改动最容易漏测的地方）。
  抽成内部包后单测集中在骨架 + 各自 tools 表。
- 不推荐抽的：两个 server 的 **tool 定义**（wechat 的 3 个与 web-search 的 3 个毫无共性，合并只会造出万能参数）。

### 3.3 `pi-session-integrity` 主文件拆分（§2.5）——建议做

- 理由：983 行里只有约 120 行是扩展要用的（claim + owner + openWriters）；salvage/inspect/legacy
  是 CLI 面（`bin/pi-session-integrity.mjs` 的 `audit`/`legacy`）。拆开后扩展加载面变小，
  `CORE_API_VERSION` 语义（外部消费者契约）也更清楚。
- 不做的事：不要去动 `claims` 与 `owners` 双轨本身（有迁移函数和用例），只拆文件。

### 3.4 `pi-agent-handoff` 状态机外移（§2.4）——建议做

- 理由：去抖 / 同会话窗口 / 失败回滚三件事是纯函数 + 一次原子写，现在混在 555 行扩展里，
  测试只能整扩展跑；外移后可以像 `pi-auto` 的 `policy/*` 一样离线测（对照写法：`pi-auto/src/policy/handoff-policy.ts`）。
  顺带把 `fs.writeFileSync` 换成 `writeJsonAtomic`（3.1 的产物）。

### 3.5 不建议做的事（避免过度抽象）

- **不要**把 `pi-mailbox` 与 `pi-session-integrity` 的 liveness 合并成新服务：一个是「给活会话递话」，
  一个是「谁的会话文件是权威」，判据不同（pid 名册 vs 会话文件 key），现在的关系是**文档化重叠**而不是重复实现。
  建议的只是 §2.2 的「退役 claims 双轨」。
- **不要**把 `pi-wechat-gateway` 改造成 pi 插件：它是独立 npm CLI + 长轮询单通道，pi 进程不给它生命周期，
  MCP 通道已是一次干净的桥（`mcp.json` 的 wechat）。
- **不要**把 `context-meter` 的阈值做成跨包共享常量（§1.3 的方案 B）：那会把「读数」与「催办策略」绑死。

---

## 4. systemd 衔接现状（结论：唯一需要的单元做得对，缺一条机检）

| 项 | 事实 | 判据 |
|---|---|---|
| 是否该上 systemd | 只有 wechat 需要（单通道长轮询、必须常在）；pi-auto 的服务侧（CLI/daemon/systemd/tmux）在 1.0 已删、2.0 不回头 | `pi-auto/README.md:121`、contract-check C17（无 tmux/守护进程残留） |
| 单元可移植 | 仓库里只有模板（`@NODE@`/`@PKG_ROOT@`/`@BIN@` 占位符），`install` 用 `process.execPath` + 包根渲染，写完自检 `ExecStart` 目标存在，失败即回滚（删单元 + disable） | `pi-wechat-gateway/src/main.ts:223,233,259`（`renderUnit`/`missingExecStartTargets`/`install`） |
| 首装引导 | `installNextSteps()` 明写 `login → start → status` 与 `loginctl enable-linger $USER`；本机 `Linger=yes`、unit enabled+active | `src/main.ts:242`、`loginctl show-user` |
| 崩溃语义 | `Restart=always` + `RestartPreventExitStatus=3 78` + `StartLimitBurst=10/300s`（配置类失败不空转） | `~/.config/systemd/user/pi-wechat-gateway.service` |
| 缺失 | 仓库模板与**已装单元**的一致性没有机检：模板改了、install 没重跑 ⇒ 两边悄悄漂移（本轮 diff 显示注释段与 `PI_WECHAT_DELIVER` 就有漂移） | 建议 contract-check 增 C19：用假路径 `renderUnit()` → 断言无 `@…@` 残留、`ExecStart` 是 `bin/*.mjs`、`RestartPreventExitStatus` 存在；再加一条「本机已装单元 ⊇ 模板全部 `Environment=` 键」的告警（非硬门，允许本机覆盖） |
| 跨天调度衔接 | `pi-auto/docs/schedules.md` 把「systemd timer + mailbox-send」写成了唯一范式；`mailbox-send` 投不进时返回 4（不是 0）⇒ timer 会进 failed，不会被静默吞掉 | `pi-mailbox/bin/mailbox-send:43`（`EXIT={ok:0,usage:2,precondition:3,environment:4}`）、`:253` |

---

## 5. 建议执行顺序

| 批 | 内容 | 验收 |
|---|---|---|
| A（判据先可信） | §1.1 门基线 + CI；§4 C19；§2.8 exports/命名 | `gate.sh` rc=0（阴性控制 rc=1）、`contract-check` ≥19 PASS |
| B（去不可信状态） | §1.2 undo 首条消息改成拒绝；§1.3 context-meter 退成纯读数 | undo 用例 + 无人值守会话日志里只剩一种上下文提醒 |
| C（依赖显式化） | §2.1 hub 指针改用 `pi-session-integrity/core`（或对拍门）；§2.3 启动面写进 README/registry | `pi-hub`（当前 0.16.2）attach 用例全绿；两仓 README 互指 |
| D（抽象/拆分） | §3.1 kit → §3.4 handoff 拆分 → §3.3 session-integrity 拆分 → §3.2 MCP 骨架 | 每包 `npm test` 全绿 + `npm run typecheck` + `npm pack --dry-run`（发布面无意外新增/丢失） |
