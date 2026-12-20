# OWNERSHIP — 事件 / 状态根 / 注册名 的 owner 矩阵（2026-12-16）

**新增 handler / 新状态目录 / 新工具名时先改这张表**，再改代码。表的用途有三件事：
① 回答「这件事归谁」，避免同一事件上悄悄堆第四个 handler、同一目录长出第二个写方；
② 给 `tools/verify.sh` 的边界四条腿当人可读的真源（G1 工具名唯一 / G2 状态根唯一写方 /
G3 skip 上限棘轮 / G4 settle 派发者↔表，判据与白名单在 `tools/boundary-gates.mjs`）；
③ 让审计能对照代码复核，而不是靠记忆。数字与路径以**代码里的 `path:line`** 为准；代码改了这里必须同改。

约定：**「唯一写者」= 只有该包可以写这个状态根**；读者可以多（下表单独列），读者不得升级成写者。
一行写不下的边界理由写在表格下方，不塞进单元格。

## 1. 事件 → owner

| 事件 | handler（path:line） | 该 handler 的职责 |
|---|---|---|
| `agent_before_settle` | `pi-auto/extensions/pi-auto.ts:138`（身体 `pi-auto/src/units/session/settle.ts`，loop 判据 `pi-auto/src/policy/loop.ts`） | 收工判定：idle 排程 / 交接提醒（阈值单次）/ 自动交棒 / 最简续轮 loop（keepAlive + completed + 无等待件 + 未到交接线 ⇒ 返回 `custom_message` 续轮草稿 + `continue:true`，非 nudge/wake 消息；`PI_AUTO_LOOP=off` 关）；**唯一 owner** |
| `agent_settled` | `pi-auto/extensions/pi-auto.ts:139` | 错误轻推（仅 gateway，默认一次）、交接工具派发后置处理 |
| `agent_settled` | `pi-agent-handoff/extensions/parts/events.ts:17` | pending brief ⇒ `injectCommand(pi, "/handoff-new", { deliverAs: "followUp" })` |
| `agent_settled` | `pi-reload-queue/extensions/pi-reload-queue.ts:185` | 兑现排队的 `/reload-later` |
| `agent_settled` | `pi-session-integrity/src/guard.mjs:504` | 写者心跳 / 告警收尾 |
| `agent_settled` | `pi-session-registry/extensions/pi-session-registry.ts:244` | 只刷新名册 `busy` / `heartbeatAt`（不派发消息、不进 settle 派发表） |
| `agent_end` | `pi-auto/extensions/pi-auto.ts:142`、`context-meter/extensions/pi-context-readout.ts:120` | 错误文本采集 / 底栏读数刷新 |
| `agent_start` | `pi-session-integrity/src/guard.mjs:493`、`pi-session-registry/extensions/pi-session-registry.ts:239` | 首次写入升 owner、写者心跳/claim；名册刷新 `busy` / `heartbeatAt`（不发消息） |
| `turn_end` | `pi-auto/extensions/pi-auto.ts:146` | 轮次计数、错误计数清零 |
| `tool_execution_start` | `pi-auto/extensions/pi-auto.ts:177` | 活动时间戳刷新（节流） |
| `tool_call` | `pi-file-write-guard/extensions/write-guard.ts:245`、`pi-project-rules/extensions/project-rules.ts` | bash 变异面（判据/档位归 L1 `pi-bash-guard`，write-guard 是唯一 `tool_call`/`tool_result` 守门链；按 kind 分档、warn 模型可见）/ 未读先写 / 截断覆盖；project-rules 准则阅读门 / 单次 confirm / 规则面写保护（可 block） |
| `tool_result` | `pi-file-write-guard/extensions/write-guard.ts:362`、`pi-project-rules/extensions/project-rules.ts` | 记录读状态（readstate）+ 追加 warn 提示（write-guard 是唯一 `tool_result` 守门链）；project-rules 写后重读校验并落审批台账 |
| `session_start` | `pi-auto/extensions/pi-auto.ts:181`、`pi-auto-boot/extensions/pi-auto-boot.ts:42`、`pi-auto-lease/extensions/pi-auto-lease.ts:34`、`pi-auto-timer/extensions/pi-auto-timer.ts:53`、`pi-auto-bg/extensions/pi-auto-bg.ts:52`、`pi-agent-handoff/extensions/parts/events.ts:52`、`pi-undo/extensions/undo.ts:156`、`pi-reload-queue/extensions/pi-reload-queue.ts:260`、`pi-session-integrity/src/guard.mjs:458`、`pi-mailbox/index.ts:178`、`pi-session-registry/extensions/pi-session-registry.ts:195`、`pi-peer-agent/extensions/pi-peer-agent.ts:290`、`pi-file-write-guard/extensions/write-guard.ts:241`、`web-search/src/index.ts:223`、`context-meter/extensions/pi-context-readout.ts:124`、`pi-taskboard/extensions/pi-taskboard.ts:391`、`pi-project-rules/extensions/project-rules.ts:13` | 各包自恢复（会话归属/名册/provider/角色判定等）；registry 写名册 + 启动自愈 GC；project-rules 初始化规则守卫上下文（`guard.init`） |
| `session_tree` | `pi-file-write-guard/extensions/write-guard.ts:242`、`pi-auto/extensions/pi-auto.ts:155`、`pi-project-rules/extensions/project-rules.ts:16` | 重建读状态 / 回滚后作废轻推；project-rules 重置会话内规则阅读/审批态 |
| `session_before_switch` | `pi-session-integrity/src/guard.mjs:521` | 拒绝切进别人在写的会话 |
| `before_agent_start` | `pi-agent-handoff/extensions/parts/events.ts:40`、`pi-undo/extensions/undo.ts:152` | 一轮一次预算复位 / 哨兵处理 |
| `session_info_changed` | `pi-mailbox/index.ts:229`、`pi-session-registry/extensions/pi-session-registry.ts:232` | pi-mailbox 只切 `ctx` 引用（不再写名册）；名册 writer 扩展刷新字段（改名/cwd） |
| `session_compact` | `pi-session-integrity/src/guard.mjs:514`、`pi-file-write-guard/extensions/write-guard.ts:243`、`pi-project-rules/extensions/project-rules.ts:19` | 压缩后重建状态；project-rules 同重建会话内规则守卫态 |
| `session_shutdown` | `pi-session-integrity/src/guard.mjs:556`、`pi-auto-boot/extensions/pi-auto-boot.ts:50`、`pi-auto-lease/extensions/pi-auto-lease.ts:38`、`pi-auto-timer/extensions/pi-auto-timer.ts:68`、`pi-auto-bg/extensions/pi-auto-bg.ts:67`、`pi-mailbox/index.ts:235`、`pi-session-registry/extensions/pi-session-registry.ts:251`、`pi-peer-agent/extensions/pi-peer-agent.ts:313`、`pi-agent-handoff/extensions/parts/events.ts:47`、`pi-auto/extensions/pi-auto.ts:230`、`pi-reload-queue/extensions/pi-reload-queue.ts:261`、`pi-undo/extensions/undo.ts:166` | 写者心跳收尾 / 名册清理（registry 先校验 token 才删自己的文件） / 注销本进程注册的 provider / 角色复位 |
| `pi.session.spawn.provider`（`globalThis` 符号， **不是** pi 事件） | `pi-peer-agent/extensions/pi-peer-agent.ts`（注册/注销口径在 `pi-peer-agent/src/spawn-api.mjs:48`） | 进程内「拉起平级会话」的能力出口；仓内消费者已随 `pi-orchestrator` 删除清零，仓外有 CLI（`handoff-watch` / `mailbox-send`） |
| `pi.auto.runtime.v1`（`globalThis` 符号，**不是** pi 事件） | `pi-auto-core/src/ports.mjs:10`（写槽 `:14` `g[AUTO_SHARED_SLOT] = …`） | 进程内共享运行时槽（`waker` / `units` / `changeHandler?` / `changeListeners`）：`pi-auto` / `pi-auto-boot` / `pi-auto-timer` / `pi-auto-bg` / `pi-auto-lease` 五个独立扩展经它协作（`changeListeners` 多播、旧 `changeHandler` 兼容）；台账 `registration.tsv` provider 行 |
| `pi.settleDispatch.v1`（`globalThis` 符号，**不是** pi 事件） | `pi-plugin-kit/src/dispatch.mjs:21`（写槽 `:32` `globalThis[SETTLE_DISPATCH_KEY] ??= …`） | settle 派发仲裁槽（周期 ID = 宿主 settle 事件引用）：派发方先 `claimSettleDispatch()`（见下表 G4）；台账 `registration.tsv` provider 行 |

**bash 变异面判据的唯一 owner 是 L1 库 `pi-bash-guard`**（`index.mjs`：`detectBashMutations` / `detectBashMutation` / `bashMutationReason` / `evaluateBashFace` / `DEFAULT_BASH_KINDS`；无扩展、不注册事件、不写盘）。`pi-file-write-guard` 保留唯一的 `tool_call` / `tool_result` 守门链（`extensions/write-guard.ts`）与 `config.ts` 的配置解析/缓存/尝试计数，仅 import `pi-bash-guard`，不再保留第二份实现或默认值；`docs/capabilities.md` 同改。

**`agent_settled` 是 FOUR-WAY 事件，派发权由 kit 仲裁（2026-12-12 起有机制，不再只是纪律）**：
pi-auto（轻推）、pi-agent-handoff（派 `/handoff-new`）、pi-reload-queue（派 `/reload-later`）、
pi-session-integrity（心跳收尾）四方共管。现在凡是会 `sendUserMessage` 的 handler，都必须在派发前调
`pi-plugin-kit` 的 `claimSettleDispatch(event, owner)`：

<!-- settle-dispatch:begin -->
| 派发方（文件） | 派发内容 | 抢不到仲裁时怎么做 |
|---|---|---|
| `pi-agent-handoff/extensions/parts/events.ts` | `/handoff-new`（`deliverAs: followUp`） | 不清 pending、不发；落一条 `deferred` 审计（`reason: settle-claimed:<winner>`），下一个 settle 周期重试 |
| `pi-reload-queue/extensions/pi-reload-queue.ts` | `/reload-later` | 不 `takeOnSettle`，排期留在原地；落 `dispatch-deferred` 审计，下一个 settle 周期重试 |
<!-- settle-dispatch:end -->

周期判据是**宿主事件对象的引用**（`pi-coding-agent` 的 `extensionRunner.emit()` 对同一次 settle 的所有 handler
传同一个 `event` 对象），所以不需要时间窗、也不受注册顺序影响。仲裁槽挂 `globalThis[Symbol.for("pi.settleDispatch.v1")]`（owner = `pi-plugin-kit/src/dispatch.mjs:21`，§4 已登记）：
从 npm 装的各插件各带一份 kit 副本，模块级变量不共享。
**纪律（机器检查 `G4`）：新增 settle 派发者先加到上面这张表**，否则 `tools/verify.sh` 的 G4 腿变红。
要加第二个派发者之前先想清楚「它凭什么在本周期优先」——仲裁是**先到先得**，不是优先级。
`session_tree` 是双 owner（write-guard 重建读状态 / pi-auto 作废轻推，都不写状态文件）：重叠面小，
但回滚时要加动作同样先改这张表。

## 2. 状态目录 → 唯一写者

本节的 8 行与 `tools/boundary-gates.mjs` 的 `STATE_ROOTS` **一一对应**（同序、同 `id`、同 writers/readers，机器判据是 G2）：
表里任何一行放宽/新增，都得同时改 `STATE_ROOTS`，否则 G2 要么漏判要么误报。

| 状态根 | 唯一写者 | 读者 | 解析入口 | 判定 |
|---|---|---|---|---|
| `<agentDir>/state/auto/**`（session / next / boot-consumed / boot-done / timers / bg / audit / waiting + waiting/by-session） | **pi-auto**（`session-<pid>.json`、`next/`、`boot-done/`、`audit.log`）+ **pi-auto-timer**（只写 `timers/**`）+ **pi-auto-bg**（只写 `bg/**`）+ **pi-auto-boot**（只写 `boot-consumed/**`；审计经 core `audit()` 落同一 `audit.log`） | pi-auto；pi-auto-core（共享运行时库：根解析/状态 helpers）；pi-auto-lease（只读 `session-<pid>.json` 的 `keepAlive`/`sessionId`，不写盘）；pi-peer-agent、pi-taskboard、pi-source-gate（只读 `takeover/allow.json` 无值守白名单） | 根解析唯一 owner = `pi-auto-core/src/paths.mjs#autoRoot(opts)`（env `PI_AUTO_AGENT_STATE` 优先；`pi-auto-core/contract.mjs#autoRoot(opts)` 与 `waitingRoot(opts)` 薄委托；`pi-auto/src/contract.mjs` 按原 ABI 转出）；`pi-auto-timer`/`pi-auto-bg`/`pi-auto-boot`/`pi-auto-lease` 经 core 取根 | 按子目录分工的四个写方（G2 `allowMultipleWriters` 显式登记），多读者 |
| `<agentDir>/state/agent-handoff/**` | **pi-agent-handoff** | pi-agent-handoff | `pi-agent-handoff/src/handoff-api.ts`、`pi-agent-handoff/src/switch-bridge.ts:79` | 单 owner（好边界） |
| `<agentDir>/state/reload-queue/audit.log` | **pi-reload-queue** | 人 | `pi-reload-queue/extensions/pi-reload-queue.ts:37,43` | 单 owner（轮转口径另有第二份，见下） |
| mailbox 根 `presence/<pid>.json`、`inbox/<pid>/`、`logs/` | **pi-mailbox**（写 `inbox/<pid>/` 与 `logs/*.log`：delivered/dropped/expired/error/teardown/presence/contract-selfcheck-note）+ **pi-session-registry**（写 `presence/<pid>.json` 与 `logs/*.log`：presence/error/teardown/presence-gc） | pi-mailbox；pi-wechat-gateway（只读 presence 名册，`pi-wechat-gateway/src/presence.ts`）；pi-peer-agent（只读 presence 找同 cwd 活会话，投递归 `mailbox-send` CLI） | **唯一解析 owner：`pi-session-registry/src/registry.mjs#registryRoot()`**（D2；`PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `<agent dir>/mailbox`）；`pi-mailbox/src/paths.mjs#mailboxRoot()` 只留薄包装转出 registryRoot（保留旧 env 别名 `warnDeprecated` 副作用） | 按子目录/文件分工的两个写方（G2 `allowMultipleWriters` 显式登记），多读者 |
| `<agentDir>/state/session-spawn/**`（`spawns/<sessionId>.json` + `audit.log` + `peer-notices/<pid>/*.json`，默认关 opt-in） | **pi-peer-agent** | 人（`pi-peer-agent --list`）；同包的其它会话进程只读自己的 `peer-notices/<本 pid>/`（读到即删，跨进程但不跨包）；pi-taskboard（只读 `spawns/*.json` 现算每小时配额） | `pi-peer-agent/src/state.mjs`（`agentDir(PI_CODING_AGENT_DIR)` 拼 `state/session-spawn`；没有 `PI_SESSION_SPAWN_STATE` 这个 env） | 单 owner（成功才写；失败路径零写盘；落账失败会在结果里带 `persisted:false`，不静默） |
| `~/.pi/wechat/inbox-queue`（env `PI_WECHAT_STATE`） | **pi-wechat-gateway** | `wechat_pull`（MCP，同包 `src/mcp.ts`） | `pi-wechat-gateway/src/deliver.ts`（`:30`；2026-12-07 删掉 mailbox 直投后入站只剩这一条路） | 单 owner（好边界） |
| session-integrity 根 `owners/<key>.owner.json` + `owners/<key>.lock/`（临界区）+ `claims/` + `runtime/`（`core-<hash>.mjs/` 内容寻址副本） | **pi-session-integrity** | **无仓内读者**（hub 在仓外经 `core.mjs` 只读 claim/owner 视图，不算本仓读方） | `pi-session-integrity/src/owner.mjs:39`（`ownersDir()`）、`pi-session-integrity/src/paths.mjs:63`（`claimsDir()`）、`pi-session-integrity/src/core-loader.mjs:80`（`runtime/`） | 单 owner（`readers` 空是 **有意**的：仓内跨包读者一旦出现必须登记进 `STATE_ROOTS` 并写理由；`runtime/` 为 `/reload` 穿透 jiti 模块缓存的只写副本） |
| `<agentDir>/state/taskboard/**`（`board.db` WAL + `briefs/`） | **pi-taskboard** | pi-taskboard（同包 CLI/工具/pump）；人（`taskboard` CLI） | `pi-taskboard/src/paths.mjs`（`stateRoot()`：`PI_TASKBOARD_STATE` > `<agentDir>/state/taskboard`） | 单 owner（SQLite 事务；失败路径零写盘） |
| `<agentDir>/state/project-rules/**`（`approval-ledger.jsonl` + `audit.jsonl`） | **pi-project-rules** | pi-project-rules（CLI `audit`/`diff` 只读台账；无仓内跨包读者；另只读自身配置 `<agentDir>/project-rules/config.json`，`src/config.mjs:16`） | `pi-project-rules/src/engine.mjs`（`stateRoot()`：`<agentDir>/state/project-rules`） | 单 owner（台账只作提示与审计，不作同 uid 授权边界） |
| board 配置的指针文件（`board_config.pointer_file` 或 `PI_TASKBOARD_POINTER_FILE`，任意项目路径） | **pi-taskboard** | pi-taskboard（`src/pointer.mjs` 生成块自动刷新 / `taskboard index --write`）；人/项目文档只读（仅 `<!-- BEGIN/END generated:taskboard-pointer -->` 块内由板写，块外逐字不动） | `pi-taskboard/src/pointer.mjs:resolvePointerFile` | 单 owner（原子替换；块外不动） |

边界补充：
- mailbox 根自 2026-12-18 起由两个写方按子目录/文件分工：**pi-mailbox** 写 `inbox/<pid>/` 与 `logs/*.log`（delivered/dropped/expired/error/teardown/presence/contract-selfcheck-note）；
  **pi-session-registry** 写 `presence/<pid>.json` 与 `logs/*.log`（presence/error/teardown/presence-gc）（writer 扩展 + 依赖零依赖 kit 的库；根解析唯一 owner 是 `registryRoot()`，
  `pi-mailbox/src/paths.mjs#mailboxRoot()` 只是薄包装转出它并保留旧 env 别名弃用警告，D2 裁定）。
  `tools/boundary-gates.mjs` 的 `mailbox 根` 行以 `writers: ["pi-mailbox","pi-session-registry"]` + `allowMultipleWriters: true` 显式登记；
  除此之外没有第三写方。
- **2026-12-19 lane B 拆分**：`pi-auto` 只留 session/night（+ `boot-done`）；共享运行时（状态根/会话状态/唤醒/句柄/判活契约/进程内共享槽）在 `pi-auto-core`；`units/timer` → `pi-auto-timer`（`timers/**` 唯一写方，`auto_timer` + `/timer`）；`units/bg` → `pi-auto-bg`（`bg/**` 唯一写方，`auto_bg`）；`units/lease` → `pi-auto-lease`（等待件心跳/hub lease，只读会话状态 + 共享槽 waiting port，经 `addWaitingChangeListener` 跟随变化）；`units/boot` + `policy/boot-brief` → `pi-auto-boot`（开机简报，`boot-consumed/**` 唯一写方 + 经 core `audit()` 落同一 `audit.log`，共享 waker + `pi-session-inject#injectUserMessage`）。各包各自是独立 `pi.extensions`，同一宿主进程里经 `pi-auto-core` 的共享槽协作；`pi-auto-unattended/contract` 出口 ABI 不变（当时为契约 v2；2026-12-20 已按 v3 additive 加 `waiting`/`expectWake[]`，现行版本见 §4 契约表）；`state/auto` 现为四个按子目录分工的写方（pi-auto / timer / bg / boot，`allowMultipleWriters: true` 显式登记）。
- **2026-12-20 等待箱 waiting 双轨（keepalive-align-r2 P-1，`pi-auto-core@0.4.0` 未发布）**：`<agentDir>/state/auto/waiting/` 下两轨并存——`waiting/by-session/<sessionId>.json`（离线/跨进程真源，信封 `{contractVersion:3, sessionId, entries}`）与 `waiting/<pid>.json`（在线投影，身份 `pid+procStart+sessionId`）。读写只经 `pi-auto-core/contract` 的 `writeWaitingForSession` / `removeWaitingForSession` / `readWaitingEntriesForSession` / `pruneWaiting`（双写/双撤/读合并+读剪枝；`deadline=null` 按 `since + WAITING_GRACE_MS`（30min）失效；`WAITING_SOURCES = ["mailbox","taskboard"]`，`subagent` 已移除）。仓内写方：`pi-mailbox`（`bin/mailbox-send` 离线排队 + `src/delivery/pending.ts` 认领/GC 撤，`source:"mailbox"`、`deadline=queuedAt+7d`）与 `pi-taskboard`（`src/core/notify.mjs` + `src/core/tx.mjs`，`notify.deferred` 时写、sent/清租约时撤）；读者：`pi-auto-core/contract.mjs#describeSession` 与仓外 `pi-hub`（只经 contract，不直读目录）。G2 `STATE_ROOTS` 的 writers 集合本轮未改（`tools/boundary-gates.mjs` 为真源）。
- pi-auto 2.0 起**不再当信箱写方**（自唤醒走 pi 原生 `sendUserMessage`）⇒ 除上述两个按子目录分工的写方外，没有第三个写者。
- pi-wechat-gateway 只**读** mailbox 的 presence（`status` / `wechat_send pid=`）。2026-12-18 名册独立成
  `pi-session-registry` 后不再自带实现：`src/config.ts` 的 `mailboxRoot()` 转出 registry 的 `registryRoot()`、
  `src/presence.ts` 薄包装调 registry 库的 `listPresence`（保留旧形参签名）。C1（根解析）与 C27（名册扫描）
  仍机检两侧同式；网关对 registry 的依赖已写在 package.json 与 catalog.requires。
- `pi-peer-agent`（`src/state.mjs`）的 presence 判活/枚举也转出 `pi-session-registry/lib`（保留旧导出名以兼容
  同包调用与测试）；它仍只读自己 `state/session-spawn` 的 ledger/配额，并走 `mailbox-send` CLI 投递。
  它是**登记在案的读方**（C28 白名单逐文件列出；新增读方必须同时加进白名单与对拍），读方统一
  `import "pi-session-registry/lib"`（纯 Node、仅依赖零依赖 kit；`pi-mailbox/addressing` 转出同一份），不要再加第三份。
- **pi-project-rules 还读 `<agentDir>/project-rules/config.json`**（`src/config.mjs:16`，只读开关/确认超时；它是配置读取面，不是状态根写面，不列入 `STATE_ROOTS` 写根）。
- **session-integrity 的 `runtime/` 子目录写面归 pi-session-integrity**（`src/core-loader.mjs:80` 写 `<agentDir>/session-integrity/runtime/core-<hash>.mjs/` 内容寻址副本与旁挂 `node_modules/pi-plugin-kit`，供 `/reload` 穿透 jiti 缓存；旧副本只保留最近 5 份）。
- **boot 调度判定/状态归 pi-taskboard**（`taskboard boot` + `<agentDir>/state/taskboard/boot-state.json`，与 hub `boot-state.json` 兼容）；hub 只留 `/v1/sessions`、`/v1/workspaces`、`/v1/usage`、`/prompt` 等薄接口，不再承担白名单判定/去重/配额。
- `pi-orchestrator` 已于 2026-12-17 退役（由 `pi-taskboard` 替代），并已从本机彻底删除目录/注册行/契约对拍
  （不再是 workspace / catalog / ci-matrix / 活跃注册面的一部分；`state/orchestrator` 也不再登记为活跃状态根）。
- `state/session-spawn/**` 是「拉起平级会话」的唯一账本：只有真 spawn 成功（或复用投递成功）才写；
  失败（hub 不可达/白名单/配额/深度）**零写盘**，这是阴性控制。它读 `state/auto/takeover/allow.json`
  （无值守白名单唯一真源）与 mailbox presence，两者都只读。
- `state/reload-queue` 的轮转用 `rotateLogUnique`（唯一名 + 保留期 prune），kit 同时提供单代 `rotateLog`；
  选错的后果是多会话时静默丢日志（见 REPORT §2「audit 轮转口径两份」）。

## 3. 工具名 / 命令名 → 包

`registerTool` 的名字全仓必须唯一（G1）——**重名即红**，白名单机制不开口子。当前 mcp.json 未挂 web-search
（`<agent dir>/mcp.json` 只启用 `wechat`，3 个工具 `wechat_send` / `wechat_pull` / `wechat_status`；`coolapk` 禁用），
现存 MCP 同名注入重复 = 0；但 `web-search/mcp-server.mjs` 与 `web-search` 扩展共用 3 个工具名
（`web_search` / `web_fetch` / `web_providers`），**重挂 web-search MCP 会立刻与扩展 3 工具同名双面注入**。
MCP 配置不进本仓代码，所以 G1 在仓内应恒绿；要恢复 web-search MCP 须先删一侧注册（或改 MCP 工具名），
不是加白名单。

| 注册名 | 类型 | 包 | 注册点 |
|---|---|---|---|
| `context_usage` | tool | context-meter | `context-meter/extensions/pi-context-readout.ts:89` |
| `session_handoff` | tool | pi-agent-handoff | `pi-agent-handoff/extensions/parts/tools.ts:8` |
| `auto_bg` | tool | pi-auto-bg | `pi-auto-bg/src/index.ts:276` |
| `auto_switch` | tool | pi-auto | `pi-auto/src/units/session/switch.ts:70` |
| `auto_timer` | tool | pi-auto-timer | `pi-auto-timer/src/index.ts:210` |
| `reload_runtime` | tool | pi-reload-queue | `pi-reload-queue/extensions/pi-reload-queue.ts:144` |
| `web_search` | tool | web-search | `web-search/src/index.ts:73` |
| `web_fetch` | tool | web-search | `web-search/src/index.ts:96` |
| `web_providers` | tool | web-search | `web-search/src/index.ts:113` |
| `spawn_peer_session` | tool | pi-peer-agent | `pi-peer-agent/extensions/pi-peer-agent.ts:134` |
| `taskboard` | tool | pi-taskboard | `pi-taskboard/extensions/pi-taskboard.ts:43` |
| `board` | command | pi-taskboard | `pi-taskboard/extensions/pi-taskboard.ts:396` |
| `mailbox` | command | pi-mailbox | `pi-mailbox/index.ts:238` |
| `context` | command | context-meter | `context-meter/extensions/pi-context-readout.ts:110` |
| `auto` | command | pi-auto | `pi-auto/src/units/session/switch.ts:241` |
| `timer` | command | pi-auto-timer | `pi-auto-timer/src/index.ts:342` |
| `session-integrity` / `session-guard`（+ `-check` `-fork` `-conflicts` `-legacy` `-audit` 两组别名） | command | pi-session-integrity | `pi-session-integrity/src/commands.mjs:223,247` |
| `handoff-new` | command | pi-agent-handoff | `pi-agent-handoff/extensions/parts/commands.ts:13` |
| `reload-later` / `rl` | command | pi-reload-queue | `pi-reload-queue/extensions/pi-reload-queue.ts:124,128` |
| `undo` | command | pi-undo | `pi-undo/extensions/undo.ts:128` |
| `hub` | command | pi-hub-status | `pi-hub-status/extensions/pi-hub-status.ts:42` |
| `spawn` | command | pi-peer-agent | `pi-peer-agent/extensions/pi-peer-agent.ts:193` |
| `peers` | command | pi-peer-agent | `pi-peer-agent/extensions/pi-peer-agent.ts:249` |
| `websearch` | command | web-search | `web-search/src/index.ts:130` |
| `ecosystem` | command | pi-plugins-ecosystem | `pi-plugins-ecosystem/extensions/pi-plugins-ecosystem.ts:13` |
| `wechat_send` / `wechat_pull` / `wechat_status` | MCP tool（仓外 `mcp.json` 挂载） | pi-wechat-gateway | `pi-wechat-gateway/src/mcp.ts` |

注册面另有台账真源 `.pi/responsibility/registration.tsv`（`scripts/check-registration-matrix.mjs --check` 双向差集）；
本表是**人读的 owner 视图**，两处漂移都要同改。

## 4. 对外契约面（import 出口 / `globalThis` provider / 版本常量）

**这里是「发布出去、别人会 import 或读全局符号」的面。加一条出口或加一个 provider 符号先改这张表**
（判据：`grep` 全仓 + 外部仓有真消费，或明确写清「仅对外」的理由）。版本常量的规范名统一为
`<面>_API_VERSION`（2026-12-14）；旧名保留为同值 alias 一个 minor。

| 契约面 | 入口（`path:line`） | 版本常量（规范名 / 旧名 alias） | 消费方（真消费，不是「可能有」） |
|---|---|---|---|
| 叶子库 `pi-plugin-kit` | `pi-plugin-kit/index.mjs`（显式列名 barrel；实现分域 `pi-plugin-kit/src/`） | 无（纯函数导出，破坏性变更由 semver 表达） | 本仓 14 个消费包（另 kit 自身；`pi-auto` / `pi-agent-handoff` / `pi-mailbox` / `pi-reload-queue` / `pi-file-write-guard` / `pi-session-integrity` / `pi-wechat-gateway` / `web-search` / `pi-peer-agent` / `pi-taskboard` / `pi-session-registry` / `pi-hub-client` / `pi-source-gate` / `pi-plugins-ecosystem` 等） |
| 信箱写方面 | `pi-mailbox/src/contract.mjs`（出口 `pi-mailbox/contract`） | `MAILBOX_API_VERSION` / `CONTRACT_VERSION`（2） | 外部 14 文件（`pi-hub` 的 `session-owner.mjs` 等）+ `pi-mailbox/bin/mailbox-send` |
| 信箱读方面 | `pi-mailbox/src/addressing.mjs`（出口 `pi-mailbox/addressing`） | 同上（同一份契约） | **保留的「仅对外」出口**：`contract-check.mjs` C28 明令读方只 import 它；本仓用例 `pi-mailbox/test/presence.test.mjs:600,621` 是机检；外部读方（hub 侧只读名册）按 C28 用它而不是自己拼 `presence/<pid>.json` |
| 在线名册面 | `pi-session-registry/src/registry.mjs`（出口 `pi-session-registry/lib`；writer 扩展 `extensions/pi-session-registry.ts` 经 `pi.extensions` 加载） | `REGISTRY_API_VERSION`（1，无旧名 alias） | 仓内消费方：`pi-mailbox` / `pi-peer-agent` / `pi-wechat-gateway`（三包 `dependencies` 用 caret 范围 `^0.1.3`；不再精确 pin） |
| 会话完整性面 | `pi-session-integrity/core.mjs`（唯一出口 `pi-session-integrity/core`；`exports["."]` 同文件冗余 alias 于 2026-12-16 退役，pi 扩展加载走 `pi.extensions: ./extensions/session-guard.ts`） | `SESSION_INTEGRITY_API_VERSION` / `CORE_API_VERSION`（3） | 外部 29 文件（`pi-hub` 经 `core.mjs` 只读 claim/owner 视图） |
| 生态台账（数据） | `pi-plugins-ecosystem/src/catalog.mjs`（出口 `pi-plugins-ecosystem/catalog`） | 无（数据面，形状由 `scripts/check-catalog.mjs` 对拍） | `scripts/check-catalog.mjs` |
| 项目规则引擎 | `pi-project-rules/src/engine.mjs`（出口 `pi-project-rules/engine`；包根 `exports["."]` 已对齐插件约定指向 `./extensions/project-rules.ts`） | 无（规则引擎，破坏性变更由 semver 表达） | **仅对外**：仓内无跨包消费方（扩展/CLI 用同包相对 import `../src/engine.mjs`）；包根语义变更后保留显式子路径供仓外 import 与复核对拍 |
| 判活视图（只读） | `pi-auto/src/contract.mjs`（出口 `pi-auto-unattended/contract`，显式转出 `pi-auto-core/contract`；实现已迁 `pi-auto-core/contract.mjs`，并把新增 waiting 导出（`writeWaitingForSession` / `readWaitingEntriesForSession` / `pruneWaiting` / `WAITING_SOURCES` / `WAITING_GRACE_MS` 等）按原 ABI 转出） | `AUTO_API_VERSION` / `CONTRACT_VERSION`（**3**，additive：v2 字段保留（`pendingWork`/`inactive`/`nextWakeAt`）+ v3 新增 `waiting`/`expectWake[]`（`reasons` 增 `waiting`，`parked = keepAlive \|\| pendingWork \|\| waiting`）） | 仓外 `pi-hub`（`pi-auto-status.mjs`/`registry.mjs` 的判活与空闲回收：`describeSession`/`sessionParked` 取 `parked`/`inactive`/`nextWakeAt`/`waiting`/`expectWake`，消费方按 v2/v3 双读；fail-open 到 `parked=false`/`inactive`）。只读视图：不写 autoRoot（`pi-auto-core` 的 waiting 写助手只供写方调用，hub 只读）、不参与 attach owner 判活；等待箱双轨（`waiting/<pid>.json` 在线投影 + `waiting/by-session/<sessionId>.json` 离线真源）只经该出口观察，不直读目录 |
| 交接 provider | `pi-agent-handoff/src/provider.ts`（注册处 `createHandoffProvider()`） | `HANDOFF_API_VERSION`（1） | `pi-auto/src/units/session/handoff-bridge.ts`（镜像常量 `HANDOFF_PROVIDER_API_VERSION`；允许出现在 `globalThis[Symbol.for("pi.handoff.provider")]` 的**任何**实现，含仓外 hub provider） |
| 拉起平级会话 provider | `pi-peer-agent/src/spawn-api.mjs`（注册见 `pi-peer-agent/extensions/pi-peer-agent.ts:131`，注销见同文件 `:285`） | `SPAWN_API_VERSION` / `SPAWN_PROVIDER_VERSION`（1） | 仓外：`handoff-watch` / `mailbox-send`。仓内消费者已随 `pi-orchestrator` 删除清零。改形状/版本 = 改对外契约 |
| 共享运行时槽（内部 provider） | `pi-auto-core/src/ports.mjs:10`（写槽 `:14` `g[AUTO_SHARED_SLOT] = …`） | 无版本常量（键字面量 `pi.auto.runtime.v1`；形状 `{ waker, units, changeHandler?, changeListeners }`） | 仓内：`pi-auto` / `pi-auto-boot` / `pi-auto-timer` / `pi-auto-bg` / `pi-auto-lease` 五扩展进程内共享（waker 后 offer 覆盖前，`getSharedWaker() ?? ownWaker` 兜底，pi-auto-core `createSharedWake(ownWaker)` 统一该 wake 入口；waiting units / changeListeners 多播 + 旧 changeHandler 兼容）；台账 `registration.tsv` provider 行 |
| settle 派发仲裁槽（内部 provider） | `pi-plugin-kit/src/dispatch.mjs:21`（写槽 `:32` `globalThis[SETTLE_DISPATCH_KEY] ??= …`） | 无版本常量（键字面量 `pi.settleDispatch.v1`；状态 `{ cycle, owner }`） | 仓内：`pi-agent-handoff` / `pi-reload-queue` 的 `agent_settled` 派发方经 `claimSettleDispatch` 访问（G4 表）；仓外 settle 派发者按同键访问；台账 `registration.tsv` provider 行 |

**内部槽（不承诺对外 ABI）**：`pi.auto.runtime.v1`（pi-auto-core）与 `pi.settleDispatch.v1`（pi-plugin-kit）已登记在
`registration.tsv` 的 provider 行；机检 `scripts/check-registration-matrix.mjs` 识别同文件 `Symbol.for("…")` 键被任意声明变量以 `=` / `??=` 写槽。
改名/换形状按破坏性变更走；两者都只在进程内共享，不落盘。

**失配口径（两个 provider 一致）**：查找失败必须分 `no-provider`（没装/已注销）与
`version-mismatch:<got>:<want>`（装了但版本不认）。把后者说成「没加载」等于把诊断指向
`settings.packages`，方向是错的；`pi-auto` 的审计行/提醒文案按 reason 分支。

**2026-12-14 摘掉的出口（零消费方；源码文件保留，只收窄发布面）**：`pi-agent-handoff/handoff-api`、`pi-peer-agent/api`、`pi-reload-queue/queue`、`pi-hub-status/status`、
`pi-web-search-local/tools`、`pi-plugins-ecosystem/status`。要再加回来，先在本表登记消费方，
再在 `package.json` 加 `exports` 并抬 minor。

**2026-12-16 包根具名导出收窄 / alias 退役（零仓外消费方；均未登记在本表，源码文件保留）**：
`pi-agent-handoff` 包根去掉 `readConfig/saveBrief/isBootSession/notifySwitchBridge/buildKickoff/switchBridgeHint`
（只留插件 `default`；实现仍在 `src/config.ts` / `src/brief.ts` / `src/switch-bridge.ts`，对外面只有上面的 provider 符号）；
`context-meter` 包根去掉 `THRESHOLDS/crossed/verdict/report`（只留插件 `default`，实现收进 `src/readout.ts`）；
`pi-wechat-gateway` 包根去掉 CLI 内部 helper（`src/unit.ts` / `src/crash.ts` / `src/exit-codes.ts`，
仅 `renderUnit`/`parseExecStart` 留在 `src/main.ts` 供 contract-check C19 读）；`pi-session-integrity` 的
`exports["."]`（与 `./core` 同指 `core.mjs`）退役。要对外先在本表登记消费方、在 `package.json` 写出口并抬 minor。

**2026-12-16 加回 `pi-auto/contract`**：`pi-hub` 的判活/回收需要 pi-auto 的 parked 视图（见上表「判活视图」行），
源码为纯 Node 的 `pi-auto/src/contract.mjs`（与 12-14 摘掉的 TS 面 `src/contract.ts` 不同文件），抬 minor 5.1.0。

## 5. 协作链与 kickoff 三层（2026-12-18）

**kickoff 不是可独立成包的概念**：它是三层同名物，各自 owner 不同；共享的只有 `pi-plugin-kit` 的 `notifyTag`。

| 层 | 定义 | owner | 位置 |
|---|---|---|---|
| 信封（`【pi:handoff:kickoff】 # goal` + 尾巴） | 投递面，机械区分来源 | 投递方：TUI 路径 pi-agent-handoff；hub 路径 pi-hub（仓外，2026-12-18 确认维持） | `pi-agent-handoff/src/brief.ts`（`buildKickoff`/`buildPointerKickoff`/`POINTER_HINT`）；hub 侧 `pi-hub-server@0.59.0 src/handoff.mjs:52 kickoffText`（首行 tag、次行 `[交接] 来自会话 <from\|unattached>（cwd: …）`、有 goal 时第三行 `目标：<goal>`、空行后 brief 原样） |
| 正文（brief） | 自包含任务正文；长度/归档归它 | 各触发源自己 | handoff `src/brief.ts`+`src/brief-compose.ts`；taskboard `src/pump.mjs:186 buildBrief`；mailbox `bin/mailbox-send` 原文 |
| 传输字段 `kickoff` | 纯字符串，校验+透传，**不拼标签** | pi-peer-agent | `src/policy.mjs:77 kickoffText`；`src/spawn-api.mjs` |

长度口径分属三层：hub 下限 40 字符（peer-agent `src/transports/hub.mjs:47 HUB_MIN_BRIEF_CHARS`，handoff `src/config.ts` 默认 `minBriefChars:40`）；
brief 32 KiB（handoff，contract-check C15）；`maxKickoffBytes`（peer-agent env）。
hub 侧 `GET /v1/handoff` 能力面固定 `{available:true, provider:"hub", mode:"rpc", minBriefChars:40, maxBriefBytes:32768}`
（2026-12-18 依 `pi-hub-server@0.59.0 src/handoff.mjs handoffCapability` 核实）；`POST /v1/handoff` 契约
「信封由 hub 拼、brief 原文透传」由 hub 侧确认，改头/改尾会先通知本仓。

协作链：`pi-auto（到线提醒）/ 手工 / handoff-new → pi-agent-handoff（产 brief+换会话）`；
`pi-taskboard pump / mailbox-send / handoff-watch（仓外）→ pi-peer-agent（拉平级会话）→ POST /v1/handoff（pi-hub，仓外）`；
`pi-taskboard pump → mailbox-send → pi-mailbox inbox → 同 cwd 空闲活会话（复用路径）`；
`pi-auto off+next → state/auto/next/<sha8>.json → handoff-watch（仓外）`。

**端点解析三份，只有前两份是同式重复（已对拍）**：`pi-agent-handoff/src/providers/hub.ts:87 resolveHubEndpoint` 与
`pi-peer-agent/src/transports/hub.mjs:87 resolveHubEndpoint` 同式独立实现（`PI_HUB_URL` > `listen.json` > 回环；
token `PI_HUB_TOKEN` > `token` 文件）——保持两包独立实现（PLAN §10），行为对拍由 contract-check C33 机检；
`pi-hub-status/src/status.ts:53 resolveHubTarget` 口径不同（`PI_HUB_HOST`/`PI_HUB_PORT`，对齐 hub 监听面，只读展示），不合并、不算重复。
2026-12-18 hub 侧确认：hub 监听面优先级 = serve flag > `PI_HUB_HOST`/`PI_HUB_PORT` > `listen.json` > 默认；
`PI_HUB_URL` / `PI_HUB_TOKEN` 是 hub **spawn 时注入子进程**的（`pi-hub-server@0.59.0 src/pi-session.mjs:116-121`，
真实绑定地址通配归一回环 + 会话窄令牌），所以客户端 `PI_HUB_URL` > `listen.json`、`PI_HUB_TOKEN` > token 文件的优先级与 hub 语义一致
（`listen.json` 在装 systemd/写 hub.env 后可能不反映实际监听，子进程内应优先信 `PI_HUB_URL`；attach 会话不注入窄令牌，回退主 token 文件）。
contract-check C33 已覆盖这两条（客户端优先级 + attach 回退），并核对 `minBriefChars/maxBriefBytes` 常量 40/32768 与 hub capability 一致。

**复用空闲会话判据唯一（2026-12-18 已裁定落地）**：唯一可复用判据 = `busy === false` 严格空闲（缺失/`undefined` 不算）+
排除子代理 run 归档会话 + 排除自动化托管会话（`boot:true` / `bootSession` 非空）+ 同 cwd realpath。
pi-peer-agent `src/state.mjs:282 pickReusablePeer` 已对齐该判据（另排除 `self:true` 与无效 pid）；
taskboard `src/mailbox.mjs:190 reusableSessionFor` 同口径。
复用投递 `src/state.mjs:325 deliverViaMailboxSend`：有 `sessionId` 走 `mailbox-send --session-id`（无则回退 `--pid`，
身份选择器互斥），并带幂等 `--id`（`src/state.mjs:308 reuseDeliveryId`：同目标同正文同键，防重试重复投递）；
taskboard 自己的复用投递仍走 `src/mailbox.mjs:221 sendReuseDispatch`。
