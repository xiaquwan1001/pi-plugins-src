# OWNERSHIP — 事件 / 状态根 / 注册名 的 owner 矩阵（2026-12-12）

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
| `agent_before_settle` | `pi-auto/extensions/pi-auto.ts:80` | 收工判定：idle 排程 / 交接提醒 / 自动交棒；**唯一 owner** |
| `agent_settled` | `pi-auto/extensions/pi-auto.ts:81` | 错误/abort 轻推、交接工具派发后置处理 |
| `agent_settled` | `pi-agent-handoff/extensions/pi-agent-handoff.ts:417` | pending brief ⇒ `sendUserMessage("/handoff-new")` |
| `agent_settled` | `pi-reload-queue/extensions/pi-reload-queue.ts:164` | 兑现排队的 `/reload-later` |
| `agent_settled` | `pi-session-integrity/src/guard.mjs:379` | 写者心跳 / 告警收尾 |
| `agent_end` | `pi-auto/extensions/pi-auto.ts:84`、`context-meter/extensions/pi-context-readout.ts:181` | 错误文本采集 / 底栏读数刷新 |
| `turn_end` | `pi-auto/extensions/pi-auto.ts:88` | 轮次计数、错误计数清零 |
| `tool_call` | `pi-auto/extensions/pi-auto.ts:103` | 轮内 `sleep` 探针（可 block） |
| `tool_call` | `pi-file-write-guard/extensions/write-guard.ts:199` | 未读先写 / 截断覆盖（可 block） |
| `tool_result` | `pi-file-write-guard/extensions/write-guard.ts:312` | 记录读状态（readstate） |
| `session_start` | `pi-auto/extensions/pi-auto.ts:124`、`pi-agent-handoff/extensions/pi-agent-handoff.ts:438`、`pi-undo/extensions/undo.ts:155`、`pi-reload-queue/extensions/pi-reload-queue.ts:212`、`pi-session-integrity/src/guard.mjs:338`、`pi-mailbox/index.ts:327`、`web-search/index.ts:223`、`context-meter/extensions/pi-context-readout.ts:185` | 各包自恢复 |
| `session_tree` | `pi-file-write-guard/extensions/write-guard.ts:196`、`pi-auto/extensions/pi-auto.ts:99` | 重建读状态 / 回滚后作废轻推 |
| `session_before_switch` | `pi-session-integrity/src/guard.mjs:396` | 拒绝切进别人在写的会话 |
| `before_agent_start` | `pi-agent-handoff/extensions/pi-agent-handoff.ts:426`、`pi-undo/extensions/undo.ts:151` | 一轮一次预算复位 / 哨兵处理 |
| `session_info_changed` | `pi-mailbox/index.ts:384` | 在线名册换名 |
| `session_compact` | `pi-session-integrity/src/guard.mjs:389`、`pi-file-write-guard/extensions/write-guard.ts:197` | 压缩后重建状态 |
| `session_shutdown` | `pi-session-integrity/src/guard.mjs:427`、`pi-mailbox/index.ts:391`、`pi-session-spawn/extensions/pi-session-spawn.ts:249` | 写者心跳收尾 / 名册清理 / 注销本进程注册的 provider（`pi.session.spawn.provider`） |

**`agent_settled` 是 FOUR-WAY 事件，派发权由 kit 仲裁（2026-12-12 起有机制，不再只是纪律）**：
pi-auto（轻推）、pi-agent-handoff（派 `/handoff-new`）、pi-reload-queue（派 `/reload-later`）、
pi-session-integrity（心跳收尾）四方共管。现在凡是会 `sendUserMessage` 的 handler，都必须在派发前调
`pi-plugin-kit` 的 `claimSettleDispatch(event, owner)`：

<!-- settle-dispatch:begin -->
| 派发方（文件） | 派发内容 | 抢不到仲裁时怎么做 |
|---|---|---|
| `pi-agent-handoff/extensions/pi-agent-handoff.ts` | `/handoff-new`（`deliverAs: followUp`） | 不清 pending、不发；落一条 `deferred` 审计（`reason: settle-claimed:<winner>`），下一个 settle 周期重试 |
| `pi-reload-queue/extensions/pi-reload-queue.ts` | `/reload-later` | 不 `takeOnSettle`，排期留在原地；落 `dispatch-deferred` 审计，下一个 settle 周期重试 |
<!-- settle-dispatch:end -->

周期判据是**宿主事件对象的引用**（`pi-coding-agent` 的 `extensionRunner.emit()` 对同一次 settle 的所有 handler
传同一个 `event` 对象），所以不需要时间窗、也不受注册顺序影响。仲裁槽挂 `globalThis[Symbol.for("pi.settleDispatch.v1")]`：
从 npm 装的各插件各带一份 kit 副本，模块级变量不共享。
**纪律（机器检查 `G4`）：新增 settle 派发者先加到上面这张表**，否则 `tools/verify.sh` 的 G4 腿变红。
要加第二个派发者之前先想清楚「它凭什么在本周期优先」——仲裁是**先到先得**，不是优先级。
`session_tree` 是双 owner（write-guard 重建读状态 / pi-auto 作废轻推，都不写状态文件）：重叠面小，
但回滚时要加动作同样先改这张表。

## 2. 状态目录 → 唯一写者

| 状态根 | 唯一写者 | 读者 | 解析入口 | 判定 |
|---|---|---|---|---|
| `<agentDir>/state/auto/**` | **pi-auto** | pi-auto | `pi-auto/src/kit/paths.ts:48`（`autoRoot()`，env `PI_AUTO_AGENT_STATE` 优先） | 单 owner |
| `<agentDir>/state/agent-handoff/**` | **pi-agent-handoff** | pi-agent-handoff | `pi-agent-handoff/src/handoff-api.ts`、`src/switch-bridge.ts:70` | 单 owner（好边界） |
| `<agentDir>/state/reload-queue/audit.log` | **pi-reload-queue** | 人 | `pi-reload-queue/extensions/pi-reload-queue.ts:37,43` | 单 owner（轮转口径另有第二份，见下） |
| mailbox 根 `presence/<pid>.json`、`inbox/<pid>/`、`logs/` | **pi-mailbox** | pi-mailbox；pi-wechat-gateway（只读 presence 名册，`pi-wechat-gateway/src/presence.ts`）；pi-session-spawn（只读 presence 找同 cwd 活会话，投递归 `mailbox-send` CLI） | `pi-mailbox/src/paths.mjs`（`mailboxRoot()`：`PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`） | 单写者，多读者 |
| `~/.pi/wechat/inbox-queue`（env `PI_WECHAT_STATE`） | **pi-wechat-gateway** | `wechat_pull`（MCP，同包 `src/mcp.ts`） | `pi-wechat-gateway/src/deliver.ts`（`:30`；2026-12-07 删掉 mailbox 直投后入站只剩这一条路） | 单 owner（好边界） |
| session-integrity `owners/<key>.owner.json` + `claims/` | **pi-session-integrity** | hub CLI、它自己 | `pi-session-integrity/src/claim.mjs` | 单 owner |
| `<agentDir>/state/session-spawn/**`（`spawns/<sessionId>.json` + `audit.log`） | **pi-session-spawn** | 人（`pi-session-spawn --list`） | `pi-session-spawn/src/state.mjs`（`agentDir(PI_CODING_AGENT_DIR)` 拼 `state/session-spawn`；没有 `PI_SESSION_SPAWN_STATE` 这个 env） | 单 owner（成功才写；失败路径零写盘；落账失败会在结果里带 `persisted:false`，不静默） |

边界补充：
- pi-auto 2.0 起**不再当信箱写方**（自唤醒走 pi 原生 `sendUserMessage`）⇒ mailbox 根只有 pi-mailbox 一个写者。
- pi-wechat-gateway 只**读** mailbox 的 presence（`status` / `wechat_send pid=`），并且自带第二份
  `mailboxRoot()` resolver（`pi-wechat-gateway/src/config.ts:46`）与名册扫描（`src/presence.ts`）。
  这**不是**待还的债，而是它的硬约束（「不装 pi-mailbox 也能用」），由 `bin/contract-check.mjs`
  C1（根解析同式）+ C27（名册扫描同式）机检；读方的单一入口是 `pi-mailbox/addressing`（C28 禁止第三份拼路径）。
- `state/session-spawn/**` 是「拉起平级会话」的唯一账本：只有真 spawn 成功（或复用投递成功）才写；
  失败（hub 不可达/白名单/配额/深度）**零写盘**，这是阴性控制。它读 `state/auto/takeover/allow.json`
  （无值守白名单唯一真源）与 mailbox presence，两者都只读。
- `state/reload-queue` 的轮转用 `rotateLogUnique`（唯一名 + 保留期 prune），kit 同时提供单代 `rotateLog`；
  选错的后果是多会话时静默丢日志（见 REPORT §2「audit 轮转口径两份」）。

## 3. 工具名 / 命令名 → 包

`registerTool` 的名字全仓必须唯一（G1）——**重名即红**，白名单机制不开口子。当前唯一的已知重名源在仓外：
`~/.pi/agent/mcp.json` 的 web-search MCP server 与 web-search 扩展双面注入同名工具；MCP 配置不进本仓代码，
所以 G1 在仓内应恒绿，处理方式是删一侧注册而不是加白名单。

| 注册名 | 类型 | 包 | 注册点 |
|---|---|---|---|
| `context_usage` | tool | context-meter | `context-meter/extensions/pi-context-readout.ts:150` |
| `session_handoff` | tool | pi-agent-handoff | `pi-agent-handoff/extensions/pi-agent-handoff.ts:172` |
| `auto_bg` | tool | pi-auto | `pi-auto/src/units/bg/index.ts:300` |
| `auto_switch` | tool | pi-auto | `pi-auto/src/units/session/switch.ts:61` |
| `auto_timer` | tool | pi-auto | `pi-auto/src/units/timer/index.ts:229` |
| `reload_runtime` | tool | pi-reload-queue | `pi-reload-queue/extensions/pi-reload-queue.ts:127` |
| `web_search` | tool | web-search | `web-search/index.ts:74` |
| `web_fetch` | tool | web-search | `web-search/index.ts:97` |
| `web_providers` | tool | web-search | `web-search/index.ts:114` |
| `mailbox` | command | pi-mailbox | `pi-mailbox/index.ts:394` |
| `context` | command | context-meter | `context-meter/extensions/pi-context-readout.ts:171` |
| `auto` | command | pi-auto | `pi-auto/src/units/session/switch.ts:234` |
| `session-integrity` / `session-guard`（+ `-check` `-fork` `-conflicts` `-legacy` `-audit` 两组别名） | command | pi-session-integrity | `pi-session-integrity/src/commands.mjs:119,124,157,164,187,238` |
| `handoff-new` | command | pi-agent-handoff | `pi-agent-handoff/extensions/pi-agent-handoff.ts:242` |
| `reload-later` / `rl` | command | pi-reload-queue | `pi-reload-queue/extensions/pi-reload-queue.ts:108,112` |
| `undo` | command | pi-undo | `pi-undo/extensions/undo.ts:127` |
| `hub` | command | pi-hub-status | `pi-hub-status/extensions/pi-hub-status.ts:46` |
| `spawn_peer_session` | tool | pi-session-spawn | `pi-session-spawn/extensions/pi-session-spawn.ts:135` |
| `spawn` | command | pi-session-spawn | `pi-session-spawn/extensions/pi-session-spawn.ts:194` |
| `websearch` | command | web-search | `web-search/index.ts:130` |
| `wechat_send` / `wechat_pull` / `wechat_status` | MCP tool（仓外 `mcp.json` 挂载） | pi-wechat-gateway | `pi-wechat-gateway/src/mcp.ts` |

注册面另有台账真源 `.pi/responsibility/registration.tsv`（`scripts/check-registration-matrix.mjs --check` 双向差集）；
本表是**人读的 owner 视图**，两处漂移都要同改。
