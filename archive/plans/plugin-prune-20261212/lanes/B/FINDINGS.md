# lane B — 事件与状态路径的 owner 矩阵（父会话代跑：lane 子代理三次 502，未产出）

## owner 矩阵

### 事件

| 事件 | handler（path:line） | 该 handler 的职责 |
|---|---|---|
| `agent_before_settle` | `pi-auto/extensions/pi-auto.ts:80` | 收工判定：idle 排程 / 交接提醒 / 自动交棒；唯一 owner |
| `agent_settled` | `pi-auto/extensions/pi-auto.ts:81` | 错误/abort 轻推、交接工具派发后置处理 |
| `agent_settled` | `pi-agent-handoff/extensions/pi-agent-handoff.ts:417` | pending brief ⇒ `sendUserMessage("/handoff-new")` |
| `agent_settled` | `pi-reload-queue/extensions/pi-reload-queue.ts:164` | 兑现排队的 `/reload-later` |
| `agent_settled` | `pi-session-integrity/src/guard.mjs:379` | 写者心跳/告警收尾 |
| `agent_end` | `pi-auto/extensions/pi-auto.ts:84`、`context-meter/extensions/pi-context-readout.ts:181` | 错误文本采集 / 底栏读数刷新 |
| `turn_end` | `pi-auto/extensions/pi-auto.ts:88` | 轮次计数、错误计数清零 |
| `tool_call` | `pi-auto/extensions/pi-auto.ts:103` | 轮内 `sleep` 探针（可 block） |
| `tool_call` | `pi-file-write-guard/extensions/write-guard.ts:199` | 未读先写 / 截断覆盖（可 block） |
| `tool_result` | `pi-file-write-guard/extensions/write-guard.ts:312` | 记录读状态（readstate） |
| `session_start` | `pi-auto/extensions/pi-auto.ts:124`、`pi-agent-handoff/extensions/pi-agent-handoff.ts:438`、`pi-undo/extensions/undo.ts:155`、`pi-reload-queue/extensions/pi-reload-queue.ts:212`、`pi-session-integrity/src/guard.mjs:338`、`pi-mailbox/index.ts:327`、`web-search/index.ts:223`、`context-meter/extensions/pi-context-readout.ts:185` | 各包自恢复 |
| `session_tree` | `pi-file-write-guard/extensions/write-guard.ts:196`、`pi-auto/extensions/pi-auto.ts:99` | 重建读状态 / 回滚后作废轻推（本轮新增） |
| `session_before_switch` | `pi-session-integrity/src/guard.mjs:396` | 拒绝切进别人在写的会话 |
| `before_agent_start` | `pi-agent-handoff/extensions/pi-agent-handoff.ts:426`、`pi-undo/extensions/undo.ts:151` | 一轮一次预算复位 / 哨兵处理 |
| `session_info_changed` | `pi-mailbox/index.ts:384` | 在线名册换名 |
| `session_compact` | `pi-session-integrity/src/guard.mjs:389`、`pi-file-write-guard/extensions/write-guard.ts:197` | 压缩后重建状态 |

### 状态路径

| 路径 | 写方 | 读方 | 判定 |
|---|---|---|---|
| `<agentDir>/state/auto/**`（`pi-auto/src/kit/paths.ts:48`） | pi-auto 独占 | pi-auto | 单 owner |
| `<agentDir>/state/agent-handoff/**`（`pi-agent-handoff/src/handoff-api.ts:8`、`switch-bridge.ts:70`） | pi-agent-handoff | pi-agent-handoff；pi-auto 只经 provider 调用，不读文件 | 单 owner（好边界） |
| `<agentDir>/state/reload-queue/audit.log`（`pi-reload-queue/extensions/pi-reload-queue.ts:37,43`） | pi-reload-queue | 人 | 单 owner（但轮转口径第二份） |
| mailbox 根 `presence/<pid>.json`、`inbox/<pid>/` | pi-mailbox | pi-mailbox、pi-wechat-gateway（只读展示，`pi-wechat-gateway/src/presence.ts:1-6`）、pi-auto（写 inbox，见 2.0 已改 native sendUserMessage：registry 记「不再当信箱写方」） | 单写者，多读者 |
| `~/.pi/wechat/inbox-queue`（`~/.pi/agent/mcp.json` env `PI_WECHAT_STATE`） | pi-wechat-gateway（`src/deliver.ts`，注释 `:7` 记 2026-12-07 删除 mailbox 直投） | `wechat_pull`（MCP）/ 任何读文件的程序 | 单 owner（好边界） |
| session-integrity `owners/<key>.owner.json` + `claims/` | pi-session-integrity | hub CLI、它自己 | 单 owner |

## 双重 owner

1. **`agent_settled` 四方共管**（上表 4 个 handler）。现实耦合：pi-auto 在 settle 里可能 `wake`（`sendUserMessage`），pi-agent-handoff 在 settle 里 `sendUserMessage("/handoff-new")`，pi-reload-queue 在 settle 里 `sendUserMessage("/reload-later")`；三者都是「settle 后投一条消息」，顺序取决于宿主注册顺序，**无契约、无测试**。2026-12-10 的「35.4% 只闪在 footer」就是这类面里的时序事故。
2. **存活判据三套**：kit `pidAlive(pid,start)`（`pi-plugin-kit/index.mjs:269`，带 procStart 防 pid 复用）、mailbox presence 的 `heartbeatAt`（`pi-mailbox/src/presence.mjs:24`，90s 判 stale）、session-integrity claim 的 TTL（`pi-session-integrity/src/claim.mjs:25` `claimTtlMs`，`:96` `age <= claimTtlMs`）。三者语义不同（进程活 / 名册新鲜 / 写权租约），但**判据实现各自演化**，没有任何对拍。
3. **`session_tree` 双 owner（本轮新增后）**：write-guard 重建读状态（正确），pi-auto 作废轻推（正确）。两个都不写状态文件，重叠面小；但以后若有人想在回滚时做别的重置，会继续往同一个事件上堆。

## 隐式耦合

1. **pi-auto ⇄ pi-agent-handoff：`globalThis[Symbol.for("pi.handoff.provider")]`**（`pi-auto/src/units/session/handoff-bridge.ts:24` 与 handoff 侧注册）。契约有版本号（`version === 1`）且有测试（`pi-agent-handoff/test/handoff.test.mjs`）⇒ **这是正面样板**，不算隐式。
2. **pi-wechat-gateway 的 slug 声称与 pi-auto 同源，但同源对象已不存在**：`pi-wechat-gateway/src/slug.ts:2-4` 注释「与 pi-auto（extensions/pi-auto.ts:slugFor）同一份算法」，而对拍用例 `pi-wechat-gateway/test/router.test.mjs:66` 动态 `import(".../pi-auto/extensions/pi-auto.ts")` 找 `slugFor` —— pi-auto 2.0 已删 `slugFor`（现只 `pi-auto/src/kit/paths.ts:87` 的 boot-consumed 私有 slug，算法不同）。实测该用例 **skipped 1 / pass 0**：跨包契约门永久空转，而注释还在声称同源。⇒ 要么删掉这条对拍并改写注释（slug 已是 gateway 自有语义），要么把算法提进 kit 由两边 import。
3. **pi-reload-queue 注册的工具名 `reload_runtime`**（`pi-reload-queue/extensions/pi-reload-queue.ts:127`）覆盖/并存于宿主同名能力，其描述里还硬编码了 pi-auto 的行为（「when auto_switch is on, pi-auto re-arms its idle timer…」）⇒ 两包互相知道对方语义，靠文案而不是接口。
4. **pi-undo 的哨兵条目与宿主 resume 语义**：`pi-undo/extensions/undo.ts` 写 `pi-undo-pin` 条目，依赖「resume 按文件末条重建 leaf」。宿主升级若改重建规则，undo 会静默失效；无跨版本测试。
5. **pi-file-write-guard 的 config 双消费点**：`src/config.ts` 同时喂 `src/readstate.ts` 与 `src/bashgate.ts`，两处对「临时根/放行」的口径必须一致（2026-12-06 审计 §2.6 就是这两处不一致）。
6. **audit 轮转口径两份**：pi-reload-queue 用 `rotateLogUnique`（`pi-reload-queue/extensions/pi-reload-queue.ts:43` 注释解释为何不用单代轮转），kit 同时提供 `rotateLog`（`pi-plugin-kit/index.mjs:113`）与 `rotateLogUnique`（`:150`）；新包选错不会报错，只会多会话时丢日志。
