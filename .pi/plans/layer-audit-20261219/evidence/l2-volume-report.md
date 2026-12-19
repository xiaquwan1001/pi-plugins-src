# L2 层 15 包代码体量构成与人类可读发展史

**调研时间**：2026-12-19｜**BASE**：`04ab5e8`（release: kit 0.6.9 / registry 0.1.5 + 5 包 patch bump）｜**方式**：只读全仓（`git log`、`CHANGELOG.md`、逐文件读码 + 脚本计数）

**结论一句话**：L2 的 3 万余行不是「15 个插件各写了几千行功能」，而是「6 个重包（auto/taskboard/mailbox/session-integrity/web-search/handoff，合计 22.4k 行）+ 9 个薄包（合计 8.3k 行）」的分布；体量里真正难的是**状态机与判据**，另有约 1/3 是**契约文档、提示文案与 CLI 帮助文本**，还有约 6% 是**跨仓契约 gate 脚本**（不是运行时逻辑）。

---

## 1. 按包 LOC 表（精确数值，口径见下）

**计数口径**（与 gate 同构）：该包目录下递归所有 `.ts/.mjs/.cjs/.js`，排除 `test/`、`node_modules/`、`dist/`、`archive/` 与 `*.d.ts`/`*.d.mts`；按 `fs.readFileSync(...).split("\n").length` 计行（含空行与注释）。**总计 30725 行**（15 包），另 `test/` 下另有 25921 行用例（不计入）。

| 包（目录 · npm 名） | LOC | src 分区（行数） | 主要贡献文件 Top |
|---|---|---|---|
| pi-auto · pi-auto-unattended | 5083 | src 4856 = units/session 1633 + units/bg 830 + units/timer 667 + policy 538 + kit 492 + src 根 272 + units/boot 184 + units/lease 169 + units 根 71；extensions 227 | src/units/bg/index.ts 491 · src/units/timer/index.ts 401 · src/units/bg/store.ts 339 · src/units/session/switch.ts 275 · src/units/timer/store.ts 266 |
| pi-taskboard · pi-taskboard | 5591 | src 5165（core/boot/cli/pump/pointer 一层的平铺 .mjs）+ extensions 412 + bin 14 | src/core.mjs 1753 · src/boot.mjs 1277 · src/cli.mjs 635 · src/pump.mjs 561 · extensions/pi-taskboard.ts 412 |
| pi-mailbox · pi-mailbox | 3824 | bin 1947（含契约 gate 1909）+ src 1610 + 包根 index.ts 267 | bin/contract-check.mjs 1909 · src/delivery.ts 731 · index.ts 267 · src/gc.ts 235 · src/contract.mjs 167 |
| pi-session-integrity · pi-session-integrity | 2885 | src 2438 + bin 275 + 包根 core.mjs 101 + extensions 70 | src/guard.mjs 609 · src/owner.mjs 511 · bin/pi-session-integrity.mjs 275 · src/inspect.mjs 252 · src/commands.mjs 250 |
| web-search · pi-web-search-local | 2818 | 包根 2124（Flatten 形态，供 lane A 迁 src/）+ bin 694 | config.ts 579 · providers.ts 516 · client.ts 350 · tools.ts 349 · bin/browserfetch.mjs 345 |
| pi-agent-handoff · pi-agent-handoff | 2504 | src 1723（+provers 子目录 170 含在内）+ extensions 781 | extensions/pi-agent-handoff.ts 491 · src/provider.ts 478 · extensions/pi-subagents-support.ts 290 · src/brief-compose.ts 211 · src/handoff-api.ts 196 |
| pi-peer-agent · pi-peer-agent | 2436 | src 1863（transports/hub 278）+ extensions 315 + bin 258 | src/spawn-api.mjs 616 · src/peer-notice.mjs 382 · extensions/pi-peer-agent.ts 315 · src/transports/hub.mjs 278 · bin/pi-peer-agent.mjs 258 |
| pi-file-write-guard · pi-file-write-guard | 1758 | src 1321 + extensions 437 | extensions/write-guard.ts 437 · src/bashgate.ts 369 · src/config.ts 291 · src/readstate.ts 196 · src/shape.ts 134 |
| pi-project-rules · pi-project-rules | 1537 | src 1168 + bin 340 + extensions 29 | src/engine.mjs 731 · src/gate.mjs 437 · bin/project-rules.mjs 340 · extensions/project-rules.ts 29 |
| pi-session-registry · pi-session-registry | 723 | src 470 + extensions 253 | src/registry.mjs 470 · extensions/pi-session-registry.ts 253 |
| pi-plugins-ecosystem · pi-plugins-ecosystem | 578 | src 387 + bin 165 + extensions 26 | src/status.mjs 186 · bin/pi-ecosystem.mjs 165 · src/settings.mjs 104 · src/catalog.mjs 97 |
| pi-reload-queue · pi-reload-queue | 368 | extensions 263 + docs/rpc-commands-check.mjs 57 + src 48 | extensions/pi-reload-queue.ts 263 · docs/rpc-commands-check.mjs 57 · src/queue.ts 48 |
| pi-undo · pi-undo-stack | 241 | extensions 170 + src 71 | extensions/undo.ts 170 · src/undo.ts 71 |
| context-meter · pi-context-readout | 197 | extensions 128 + src 69 | extensions/pi-context-readout.ts 128 · src/readout.ts 69 |
| pi-hub-status · pi-hub-status | 182 | src 130 + extensions 52 | src/status.ts 130 · extensions/pi-hub-status.ts 52 |

**分布读数**：前 6 包占 73%（22307 / 30725）；最大单包 `pi-taskboard` 5591 行来自 2026-12-17 一次首发；最小 `pi-hub-status` 182 行；最大的两个非功能文件是 `pi-mailbox/bin/contract-check.mjs`（1909 行，跨仓契约 gate）与 `pi-taskboard/src/core.mjs`（1753 行，SQLite 状态机内核）。

**语句级测量（实测）**：全量 30725 行中空行 2031（6.6%）、注释行 5691（18.5%）、代码行 23003（74.9%）；模板字面量（反引号串）跨行占 5631 行（18.3%）；含中文且非注释的文案/提示行 945（3.1%）。逐包注释率：`pi-peer-agent` 30.1% > `pi-session-registry` 29.7% > `pi-agent-handoff` 28.3% > `pi-reload-queue` 27.7%；最低 `pi-project-rules` 4.4%、`pi-taskboard` 4.6%。

---

## 2. 每包人读小节

### 2.1 pi-auto / `pi-auto-unattended` — 5083 行
**解决什么**：会话内无人值守助手（README 明写「不做 loop、不拉起会话、不用 tmux、没有守护进程」）：上下文到线提醒交接、会话内计时器、后台命令完成唤醒、夜间收盘提醒、开机简报（`units/boot`）。
**为何这么多行**：是**单元化**（2026-12-07 起 2.0）的代价——`src/units/{session,bg,timer,boot,lease,night}` 六七个单元各带 `index.ts + store.ts`（拆「运行时」与「落盘」），session 单元 1633 行是最大块（`switch/boot-done/settle/idle/runtime`）；`src/policy/` 538 行是纯规则（交接阈值、夜间调度、错误分档、开机简报解析）；`src/kit/` 492 行曾是本地叶子，后逐步下沉到 `pi-plugin-kit`（2026-12-19 6.1.6 走掉 `cwdTag`/`sessionIdOf`）。中文提示/说明行 999 行（20%），`contract.ts` 只导出 27 行却串联 9 个模块，是「对外冻结面」的薄壳。
**演化节点**：`0a72675`（2026-12-06，从独立仓 `006adcc` Add 进 monorepo 快照）·`3c99fdf`（2026-12-04，续轮保活接替 pi-loop-core）·`2908f21`（2026-12-07，句柄挂载/清理收敛到 kit/schedule.ts）·`1984aaa`（2026-12-12，pi-auto 3.3.0 首发）·`6.0.0`（2026-12-18，idle 轻推废弃默认关闭）·`6.1.0`（2026-12-18，降载：boot 指针化）·`6.1.6`（2026-12-19，kit 0.6.8 消费方改薄）。

### 2.2 pi-taskboard — 5591 行
**解决什么**：机械任务领取栏（SQLite 单真源 + 原子领取租约 fencing token + 依赖门 + 命名资源互斥锁），替代 `pi-orchestrator` 的「编排 agent 规划整张 DAG 再 tick 派发」。
**为何这么多行**：`core.mjs` 1753 行、61 处 `CREATE TABLE/INSERT/UPDATE/DELETE`、45 个 `throw`、587 个 `if`——是**状态机 + 事务 + 判据**的硬复杂度（`STATES = new/todo/reserved/doing/blocked/done/failed/cancelled`、租约 TTL、reservation TTL、reapInTx、capacityCheck、锁容量）；`boot.mjs` 1277 行是启动/调度/回收侧；`cli.mjs` 635 行 23 个动作的帮助面；注释率只有 4.6%（全 L2 最低），几乎全是可执行逻辑。**这是唯一以「一次首发即 5.5k 行」进场的包**，说明它把 `pi-orchestrator` 的职责整体平移后重写。
**演化节点**：`af4f6ab`（2026-12-17，0.1.0 首发并替代 pi-orchestrator）·`0f1fb2f`（2026-12-18，boot 调度下沉）·`7304325`（2026-12-19，0.3.6 boot-minimal 名单）·`04ab5e8`（2026-12-19，0.3.8）。

### 2.3 pi-mailbox — 3824 行
**解决什么**：给正在跑的交互式 pi 会话递一句话（JSON 落盘→4 秒内 `pi.sendUserMessage(text,{deliverAs})` 注入），默认 `steer`；附带 727 行 `bin/mailbox-send` CLI、235 行 GC、157 行 attachments。
**为何这么多行**：**近一半（1909 / 3824 行）不是产品代码**，而是 `bin/contract-check.mjs`——自述「跨仓契约 gate（唯一机检真源，不含产品逻辑）」的 C1–C34 检查项（头部 50 行注释逐条记了每轮审计新增的检查，包括 4 个退役插件与 `pi-orchestrator` 的删除）。真正的投递逻辑集中在 `src/delivery.ts` 731 行（投递语义/重试/去重/清单）；中文注释 611 行 + 中文文案 316 行（合计 24%），是「契约文本与中文提示」主导的包。
**演化节点**：`45dd50b`（2026-12-06，从独立仓 `4622e30` Add 进 monorepo）·`2e63763`（2026-12-05，0.3.0 契约真源 `contract.md` + `PI_MAILBOX_DIR` 单一真源）·`6442cd6`（2026-12-05，0.6.0 `CORE_API_VERSION` 冻结面）·`d02eb62`（2026-12-07，`pi-session-lock/follow` 整体退役）·`0.12.x`（2026-12-18，名册读写收敛到 registry + 注入入口迁移）。

### 2.4 pi-session-integrity — 2885 行
**解决什么**：会话「多进程同写」风险守卫：平时不持锁、不复制、不拦输入；仅当同一会话文件可能被两个进程追加时告警一次、留分歧点快照、拒绝切进别人正在写的会话。
**为何这么多行**：**兼容与防御层最重**的包——`legacy` 出现 87 次（全 L2 最高）：0.3.0 旧影子库的探测（`inspect.mjs::legacyShadowActivity`）、迁移期「用旧影子 meta 抓无 claim 的 0.3.0 写者」、`/session-integrity-legacy purge` 命令；`guard.mjs` 609 行是 4 类钩子的告警编排，`owner.mjs` 511 行是主人指针（`owners/<key>.owner.json` + `mode` 两态 viewer/owner + 15s 心跳）；`proc.mjs` 94 行做跨进程扫描。注释率 19.5%，中文 528 行。
**演化节点**：`d16b622` / `4341d8a`（2026-12-07，包名改 `pi-session-integrity` + 0.2.0 全库基线）·`753611a`（2026-12-07，0.3.0 命令/环境变量正名、prune 影子库）·`07c7458`（2026-12-07，0.4.0 改为多进程同写守卫、停写影子副本）·`81fe315`（2026-12-07，0.5.0 主人指针）·`0.9.0`（2026-12-16，`exports["."]` 冗余 alias 退役，破坏性）。

### 2.5 web-search / `pi-web-search-local` — 2818 行
**解决什么**：多后端检索/正文抽取插件（Firecrawl/Brave/Exa/Tavily/Bright Data/AnySearch/headless-Firefox/AnySearch…），同一实现支撑三个面：pi 扩展（三工具 + `/websearch`）、`websearch` CLI、MCP stdio server。
**为何这么多行**：**多后端适配器枚举**是硬复杂度——`config.ts` 579 行（env/键来源/每 provider 的开关与默认值）、`providers.ts` 516 行（每后端一薄适配器 + 能力声明）、`client.ts` 350 行（curl 调用 + HTTP 级错误诊断）、`tools.ts` 349 行、`bin/browserfetch.mjs` 345 行（无头 Firefox 兜底）；英文注释，中文行仅 50（2%）。**与其它包的形态差异**：源码仍在包根（`web-search/*.ts`），是 lane A 要迁 `src/` 的那个包。
**演化节点**：`e0d7015`（2026-09-18，全仓最早提交：多 provider web search 首发）·`0718287`（2026-10-02，headless-Firefox 兜底）·`6f64542`（2026-10-04，WAF 感知重排序 + 每域 browser-first 重试）·`a326481`（2026-11-03，MCP stdio server 面）·`9f58551`（2026-11-12，系统 keyring 读密钥）·`0.5.4`（2026-12-18，caret 范围 + 0.5.0 起能力收敛）。

### 2.6 pi-agent-handoff — 2504 行
**解决什么**：agent 自行发起会话交接：写自包含 brief（`kickoffMode:"pointer"` 默认 32 KiB 上限），自动 `/new` 换会话，替代会话从该 brief 起步；含 provider 抽象与 hub 传输。
**为何这么多行**：扩展面 781 行（`pi-agent-handoff.ts` 491 + `pi-subagents-support.ts` 290）与库面并存；`src/provider.ts` 478 行是换会话的供给方注册表；`brief-compose.ts` 211 行做 brief 组装；`switch-bridge.ts`/`wait.ts`/`audit-log.ts`/`confirm.ts` 逐项兜住「交接停了会静默坏掉」的分支；注释率 28.3%（全 L2 第二高），中文 439 行（提示词/交接文案）。
**演化节点**：`84e7e79`（2026-11-27，首发 `session_handoff + /handoff-new`）·`4e373f8`（2026-12-06，从 `6ddb90b` Add 进 monorepo）·`28b7fe4`（2026-12-05，0.11.0 `auto_switch` handoff）·`0.13.0`（2026-12-16，包根具名导出收窄，破坏性）·`0.13.9`（2026-12-19，`clampGoal`/`waitTimeoutMs` 迁 kit）。

### 2.7 pi-peer-agent — 2436 行
**解决什么**：把「在一个项目里拉起一个平级 pi 会话」做成共享调用点：进程内 provider（`Symbol.for("pi.session.spawn.provider")` v1）+ JSON CLI + `spawn_peer_session` 工具 + `/spawn`、`/peers`。
**为何这么多行**：**策略 + 传输 + 限额账本**三层：`spawn-api.mjs` 616 行（拉起/继承/等待）、`peer-notice.mjs` 382 行（同 cwd 后来者通报）、`policy.mjs`（配额/allow，与 taskboard pump 同口径）、`transports/{local,hub}.mjs` 双通道；注释率 30.1%（全 L2 最高），大量中文行是契约说明与通报文案（329 行）；`legacy` 0 次——是少数**没有兼容包袱**的包。
**演化节点**：`f420e0c`（2026-12-14，改名强调「对等」+ 最小通报）·`e158940`（2026-12-14，0.3.0 发布 + 旧名 `pi-session-spawn` deprecate）·`0.6.0`（2026-12-18）·`0.6.8`（2026-12-19，判据迁 `pi-session-registry#pickReusablePeer`）。

### 2.8 pi-file-write-guard — 1758 行
**解决什么**：拦住「只读过一半就把整份文件写回」的破坏：pi 的内建 `read` 上限 2000 行/50 KB 且 `write` 无前置检查。
**为何这么多行**：**策略链 + 状态回放**：`write-guard.ts` 437 行（钩子编排，blocked/warn 两档）、`bashgate.ts` 369 行（bash 面独立成可选开关，0.4.4 起）、`config.ts` 291 行（每项开关/阈值）、`readstate.ts` 196 行（记录「读过什么、读到哪、是否截断」）、`replay.ts` 125 + `shape.ts` 134 + `bashface.ts`/`readkind.ts`/`glob.ts`；`compat` 词 23 次（老口径兼容），注释率 25.7%。
**演化节点**：`39abc92`（2026-11-15，0.1.0）·`c9e8941`（2026-11-15，发布名改 `pi-file-write-guard`，原名被占用）·`e94ca54`（2026-12-06，从 `c455a0d` Add 进 monorepo）·`40663f5`（2026-12-08，迁入 `pi-plugin-kit` 首批消费方）·`0.4.4`（2026-12-13，bash 面独立开关）·`0.5.5`（2026-12-19，`globToRegExp` 下沉 kit）。

### 2.9 pi-project-rules — 1537 行
**解决什么**：项目内规则注册表（版本化 `.pi/rules/registry.json` + `docs/*.md`）+ 工具调用前引导 + 单次人工确认 + 规则面写保护；CLI 与扩展共用 `src/engine.mjs`。
**为何这么多行**：**纯策略引擎**，注释率仅 4.4%（L2 最低）——`engine.mjs` 731 行（schema/matcher/哈希/漂移判据/realpath 全文比对）、`gate.mjs` 437 行（门禁/审计/台账）、`bin/project-rules.mjs` 340 行（diff/audit/确认台账）；`legacy` 0 次，无兼容包袱，中文行 140。
**演化节点**：`ddfc5e4`（2026-12-19，0.1.0 P0 MVP：engine/CLI/扩展 + workspace/registry/CI 集成）·`c864da9`（2026-12-19，kit 下沉消费）·`a27b8af`（2026-12-19，0.1.1）。**全 L2 历史最短**（3 个 commit），也是体量/年龄比最高的包。

### 2.10 pi-session-registry — 723 行
**解决什么**：在线会话名册（presence）的唯一运行时实现：纯 Node 库 + 极小 writer 扩展；`<root>/presence/<pid>.json`，每 15s 心跳；`contractVersion: 2` 与 pi-mailbox 磁盘布局完全兼容。
**为何这么多行**：`registry.mjs` 470 行是「读写名册 + 判活 + 可复用判据」（2026-12-19 收 `pickReusablePeer` 成全仓唯一实现），`extension` 253 行只做 writer；注释率 29.7%，中文 109 行。
**演化节点**：`0f4fa6d` / `e7742df`（2026-12-18，0.1.0 独立成库，mailbox/peer/wechat 收敛为读方）·`4108e71`（2026-12-19，`pickReusablePeer` 下沉）·`04ab5e8`（2026-12-19，0.1.5）。

### 2.11 pi-plugins-ecosystem — 578 行
**解决什么**：全家族入口（15 包的 catalog + 只读 `list`/`status`/`doctor` CLI + `/ecosystem` + skill），让只装了部分包的机器看得到全部。
**为何这么多行**：体量主要来自**数据编排与 CLI 输出模板**（模板字面量 72 行、注释率 12.6%）：`status.mjs` 186 行、`bin/pi-ecosystem.mjs` 165 行、`settings.mjs` 104 行、`catalog.mjs` 97 行。**每次别包发版它都要 bump**（catalog 刷新），所以它的版本号（0.3.17）涨得最快。
**演化节点**：`cc1accb`（2026-12-14，0.1.0）·`439733d`（2026-12-14，0.1.1 把「元包形态」结论写准）·`0.3.15`（2026-12-19，catalog 新增 pi-project-rules 0.1.0）·`0.3.17`（2026-12-19）。

### 2.12 pi-reload-queue — 368 行
**解决什么**：内置 `/reload` 在活跃会话会被 warn 并丢弃命令文本；本包是它的「排队壳」，忙时排队、本轮结束后自动执行原生 reload。
**为何这么多行**：`extensions/pi-reload-queue.ts` 263 行几乎全是**钩子编排与文本**（中文 76 行，21%），`src/queue.ts` 只有 48 行是真队列；另有 `docs/rpc-commands-check.mjs` 57 行审计脚本。
**演化节点**：`f775b78`（2026-12-09，首发 0.1.2）·`3492efa`（2026-12-18，正常路径遥测 + 写门热点复核）·`0.3.5`（2026-12-18，caret 依赖）。

### 2.13 pi-undo / `pi-undo-stack` — 241 行
**解决什么**：`/undo`（alt+u）作为原生 `/tree` 的快捷入口，按栈序撤回当前分支最后一条 user 消息；不做 redo、不回滚文件副作用。
**为何这么多行**：`extensions/undo.ts` 170 行是命令注册 + 通知文案（中文 46 行，19%），`src/undo.ts` 71 行纯栈逻辑。
**演化节点**：`6325e17`（2026-12-07，复活栈式撤销为 `/undo` 并入 monorepo）·`6c32b98`（2026-12-08，只走原生 `navigateTree`）·`0.1.9`（2026-12-18）。**名字不一致的原因**：npm 上 `pi-undo` 属第三方（README 明写）。

### 2.14 context-meter / `pi-context-readout` — 197 行
**解决什么**：真实上下文读数：`context_usage` 工具 + `/context` 命令 + 底栏阈值标记（对抗模型凭感觉报告「上下文快满了」）。
**为何这么多行**：`extensions/pi-context-readout.ts` 128 行是工具/命令/提示面，`src/readout.ts` 69 行是算术；中文 51 行（26%，L2 最高占比），说明这是「口径与文案」型包。
**演化节点**：`82813c9`（2026-11-28，pi-context-meter 0.1.0 首发）·`dcac79a` / `c9d0406`（2026-12-05，改名 `pi-context-readout`）·`0.7.0`（2026-12-16，包根具名导出收窄，破坏性）。

### 2.15 pi-hub-status — 182 行
**解决什么**：`/hub` 把本机 pi-hub（HTTP+SSE 会话后端）状态摊成两行给人看：只读 `listen.json` + 一次 `GET /v1/health`。
**为何这么多行**：`src/status.ts` 130 行（解析/格式化/降级），扩展 52 行；`legacy` 0、无兼容层。
**演化节点**：`a3552fa`（2026-12-11，0.1.0 首发 + wechat 0.8.1 skill）·`3f73527`（2026-12-18，`configDir` 合并到 `pi-hub-client`、`canonPath` 下沉 kit）·`0.2.4`（2026-12-18）。

---

## 3. 横向结论：3 万行的构成

**硬事实（可复核的测量）**
1. 总量 30725 行，注释 18.5%（5691）、空行 6.6%（2031）、代码 74.9%（23003）。注释率跨度极大：`pi-peer-agent` 30.1% ↔ `pi-project-rules` 4.4%。
2. **跨仓契约 gate 占 6.3%（含 c29）**：`pi-mailbox/bin/contract-check.mjs` 1909 行（6.2%）+ `bin/contract-c29.mjs` 36 行（合计 1945 行 = 6.3%）自述「不含产品逻辑」，是 C1–C34 的机检真源，且头部注释承载了整部「退役插件 / 审计批」年表。它落在 `bin/` 所以不进 `test/` 分母，被算进了本表体量。
3. 模板/文案占比高：模板字面量跨行 5631 行（18.3%），其中 `pi-mailbox` 1413、`pi-auto` 860、`pi-agent-handoff` 630、`pi-file-write-guard` 600、`pi-taskboard` 517；中文非注释文案行共 945（3.1%）。
4. 真正「重」的代码集中在少数文件：`pi-taskboard/src/core.mjs`（1753 行 / 61 条 SQL / 45 个 throw / 587 个 if）、`pi-taskboard/src/boot.mjs`（1277）、`pi-project-rules/src/engine.mjs`（731）、`pi-mailbox/src/delivery.ts`（731）、`pi-session-integrity/src/guard.mjs`（609+`owner.mjs` 511）、`pi-auto` 的 units 合计 3785 行。
5. 兼容/防御词的密度（`compat|兼容|降级|fallback|deprecated|已废弃` + `legacy`）：`pi-session-integrity`（6 + 87）、`pi-auto`（42 + 45）、`pi-mailbox`（49 + 15）、`pi-file-write-guard`（23 + 12）是重灾区；`pi-project-rules`/`pi-peer-agent`/`pi-hub-status`/`pi-undo` 为 0。

**判断（interpretation，非测量）**
- **策略复杂度 ~40%**：状态机与判据（taskboard 的租约/fencing/依赖门、project-rules 的 matcher/哈希/台账、session-integrity 的主人指针、auto 的会话单元、handoff 的 provider 与 32 KiB 上限）——依据抽样文件：`pi-taskboard/src/core.mjs`、`pi-project-rules/src/engine.mjs`、`pi-session-integrity/src/owner.mjs`、`pi-auto/src/units/session/switch.ts`。
- **防御/兼容 ~20%**：多进程探测与旧影子库迁移（`pi-session-integrity/src/{inspect,guard}.mjs`）、多后端降级链与 WAF 重排（`web-search/{config,providers,client}.ts`）、`readstate/replay` 三档判定（`pi-file-write-guard/src/{readstate,replay}.ts`）、`pi-auto/src/kit/*` 与各包 `legacy*` 退役分支。
- **模板/文案/文档注释 ~30%**：注释 18.5% + 模板文案（`pi-taskboard/src/cli.mjs` 635 行动作帮助、`pi-auto/src/policy/reminder.ts`、`pi-agent-handoff/src/brief-compose.ts`、`pi-reload-queue/extensions/pi-reload-queue.ts`、`pi-mailbox/src/delivery.ts` 的中文通知）。
- **纯搬运 ~10%**：契约 gate 脚本（`pi-mailbox/bin/contract-check.mjs` 1909 行 = 6.2%）+ 包根薄壳重导出（`pi-auto/src/contract.ts` 27 行、`pi-session-integrity/core.mjs` 101 行）+ 从独立仓 Add 进来时原样保留的骨架（`0a72675`/`45dd50b`/`4e373f8`/`e94ca54`/`a775307`/`6f3f299` 这批 2026-12-06 的 Add 提交）。
- **一句话判断**：L2 的体量不是「过度设计」，而是**（a）状态机真的多、（b）每轮审计新增的判据都被固化成代码与 gate 检查、（c）中文契约/提示文本被写进了源码**。若压体量，收益最大的三处是：契约 gate 挪出产品目录（-1909 行/6.2%）、多包重复的通知/帮助模板下沉 kit（估 -800~1200 行）、`legacy*` 迁移期分支按版本清理（`pi-session-integrity` 单包即可减数百行）。

---

## 4. 矛盾与缺证

1. **口径与 README 不一致**：`pi-session-integrity/README.md` 写「本仓 0.6.0（未发布；npm latest = 0.5.7）」，而 `package.json` 是 `0.10.6` 且 tag `pi-session-integrity@0.10.6` 存在——README 版本段是旧文本（漂移），非本报告误差。
2. **历史断点**：除 `web-search`（可追到 `e0d7015` 2026-09-18）与少数包（`pi-agent-handoff` `84e7e79` 2026-11-27、`context-meter` `82813c9` 2026-11-28、`pi-file-write-guard` `39abc92` 2026-11-15）之外，多数包的早于 2026-12-06 的历史是**单条 Add 提交**（`Add '<pkg>/' from commit <sha>`），即子树合并进来的快照，看不到逐日演化；因此本报告的里程碑以「入仓后」为主。
3. **体量分类的比例是推估**：注释率、模板行、legacy 密度是可复算的，但「策略 vs 防御 vs 文案 vs 搬运」的四分类没有机械判据（同一文件内混合），只能给区间与抽样依据。
4. **`pi-plugins-ecosystem` 的 `src/catalog.mjs` 依赖外部 catalog 数据文件**，其真实体量随别包发版漂移；表中 578 行是当刻快照。
5. 未做：跨包重复代码定量（重复块 token 级检测）未测；若要「下沉 kit 能省多少行」的精确数字，需额外做 clone 检测。

## 5. 建议的下一步（只读 follow-up）

- 用 `git log -p` 对 `pi-mailbox/bin/contract-check.mjs` 做一次「每条 C 检查对应 commit」映射，验证「判据固化」假设（本报告只做了头部注释抽样）。
- 若要支撑 lane A 的重构决策，可测 `pi-auto/src/kit/*` 与 `pi-plugin-kit` 的重复块，给出可下沉行数的下界。
- 修正 `pi-session-integrity/README.md` 的版本段（不属本 lane，交父会话）。

---

**历史锚点索引（择要）**：`e0d7015` 2026-09-18 web-search 首发 · `39abc92` 2026-11-15 write-guard 0.1.0 · `84e7e79` 2026-11-27 handoff 首发 · `82813c9` 2026-11-28 context-meter 0.1.0 · `545e6d6` 2026-12-06 monorepo 根初始化 · `0a72675` 2026-12-06 pi-auto 入仓 · `6325e17` 2026-12-07 undo 复活 · `d16b622` 2026-12-07 session-integrity 正名 · `f775b78` 2026-12-09 reload-queue 首发 0.1.2 · `a3552fa` 2026-12-11 hub-status 0.1.0 · `1984aaa` 2026-12-12 pi-auto 3.3.0 · `cc1accb` 2026-12-14 ecosystem 0.1.0 · `f420e0c` 2026-12-14 peer-agent 改名 · `af4f6ab` 2026-12-17 taskboard 0.1.0 替代 pi-orchestrator · `0f4fa6d` 2026-12-18 session-registry 0.1.0 · `ddfc5e4` 2026-12-19 project-rules 0.1.0 · `c864da9`/`4108e71` 2026-12-19 kit 下沉收口 · `04ab5e8` 2026-12-19 BASE（kit 0.6.9 / registry 0.1.5）。
