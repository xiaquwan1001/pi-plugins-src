# lane A — 注册面与重复实现（父会话代跑：lane 子代理三次 502，未产出）

口径：只统计**实际生效面** = `~/.pi/agent/settings.json` packages（12 项）+ `~/.pi/agent/mcp.json`（3 个 MCP，其中 coolapk enabled:false）。
evidence 全部来自现场 grep / 配置文件原文；未验证项已标注。

## 注册面

| 进程/包 | 工具 | 命令 | 快捷键 | 事件钩子 |
|---|---|---|---|---|
| context-meter (`context-meter/extensions/pi-context-readout.ts:149`) | `context_usage` | `/context` (`:171`) | — | `agent_end` `:181`、`session_start` `:185` |
| pi-agent-handoff (`pi-agent-handoff/extensions/pi-agent-handoff.ts:171`) | `session_handoff` | `/handoff-new` (`:242`) | — | `agent_settled` `:417`、`before_agent_start` `:426`、`session_shutdown` `:433`、`session_start` `:438` |
| pi-auto (`pi-auto/src/units/timer/index.ts:…`) | `auto_timer`、`auto_bg`、`auto_switch` | `/timer`、`/auto` | — | `agent_before_settle` `pi-auto/extensions/pi-auto.ts:80`、`agent_settled` `:81`、`agent_end` `:84`、`turn_end` `:88`、`tool_execution_start` `:97`、`tool_call` `:103`、`session_start` `:124`、`session_shutdown` `:177`、`session_tree` `:99`（本轮新增） |
| pi-undo (`pi-undo/extensions/undo.ts:127`) | — | `/undo` | `alt+u` `:138` | `before_agent_start` `:151`、`session_start` `:155`、`session_shutdown` `:165` |
| pi-reload-queue (`pi-reload-queue/extensions/pi-reload-queue.ts:126`) | `reload_runtime` | `/reload-later` `:108`、`/rl` `:112` | `ctrl+shift+r` `:180` | `agent_settled` `:164`、`session_start` `:212`、`session_shutdown` `:213` |
| pi-file-write-guard (`pi-file-write-guard/extensions/write-guard.ts:195`) | — | — | — | `session_start` `:195`、`session_tree` `:196`、`session_compact` `:197`、`tool_call` `:199`、`tool_result` `:312` |
| pi-session-integrity (`pi-session-integrity/src/guard.mjs:338`) | — | `/session-integrity*` | — | `session_start` `:338`、`agent_start` `:369`、`agent_settled` `:379`、`session_compact` `:389`、`session_before_switch` `:396`、`session_shutdown` `:427` |
| pi-mailbox (`pi-mailbox/index.ts:394`) | — | `/mailbox` | — | `session_start` `:327`、`session_info_changed` `:384`、`session_shutdown` `:391` |
| web-search (`web-search/index.ts:73/96/113`) | `web_search`、`web_fetch`、`web_providers` | `/websearch` `:130` | — | `session_start` `:223` |
| pi-wechat-gateway（daemon + MCP，非 pi 扩展） | MCP `wechat_send/wechat_pull/wechat_status`（`~/.pi/agent/mcp.json:…wechat`） | — | — | 无 pi 事件 |
| pi-hub-status（**未安装**，`registry.tsv` pi-hub-status 行「未登记 settings.json」） | — | `/hub`（`pi-hub-status/extensions/pi-hub-status.ts:46`） | — | — |

## 重复注册

1. **web-search 三工具双面注入（确认重复）**：pi 扩展在 `~/.pi/agent/settings.json:12` 注册 `web_search/web_fetch/web_providers`（`web-search/index.ts:73/96/113`）；同一实现又被 `~/.pi/agent/mcp.json:11` 以 MCP server（`web-search/mcp-server.mjs`，注释明说「tools themselves are the extension's (tools.ts)」）再暴露一遍。本会话实测工具表里同时存在 `web_search` 与 `mcp__web_search__web_search`。
2. **子代理面再叠一层**：`~/.pi/agent/settings.json:73` 的 `defaultSubagentOnlyExtensions` 又把 `web-search/index.ts` 显式塞给每个子代理。⇒ 一份实现、三条注册路径（主会话扩展 / 主会话 MCP / 子代理扩展），每条都吃 tool-schema 注入。
3. **MCP 面里没有第二个重复**：`wechat` MCP 是网关唯一入口（网关是 daemon，不是扩展）；`coolapk` enabled:false。⇒ 删 MCP 的 `web-search` 条目是零功能损失（外部 MCP 客户端自行在别处配置）。
4. 命令名/快捷键无冲突：`/undo`(alt+u)、`/reload-later`(ctrl+shift+r)、`/timer`、`/auto`、`/context`、`/handoff-new`、`/mailbox`、`/websearch`、`/hub` 互不重名。
5. **`agent_settled` 四个 handler**：`pi-agent-handoff/extensions/pi-agent-handoff.ts:417`、`pi-reload-queue/extensions/pi-reload-queue.ts:164`、`pi-auto/extensions/pi-auto.ts:81`、`pi-session-integrity/src/guard.mjs:379`。四个都可能在 settle 后派发命令/写盘，执行顺序无契约（详见 lane B）。
6. **`session_start` 八个、`session_shutdown` 六个、`tool_call` 两个**（`pi-auto/extensions/pi-auto.ts:103` 与 `pi-file-write-guard/extensions/write-guard.ts:199`，两者都能 `{block:true}`）；`session_tree` 两个（`pi-file-write-guard/extensions/write-guard.ts:196`、`pi-auto/extensions/pi-auto.ts:99`）。

## 重复原语

pi-plugin-kit 已是全仓共享层（8 个包 `package.json` 都精确依赖它），但仍有 6 处本地副本：

| 本地副本 | kit 对应 | 判断 |
|---|---|---|
| `pi-mailbox/src/paths.mjs:21` `expandHomeTilde` | `pi-plugin-kit/index.mjs:49` `expandHome` | 可迁；但见下一行 |
| `pi-mailbox/src/log.mjs:40` `rotateLog` | `pi-plugin-kit/index.mjs:113` `rotateLog` | 可迁 |
| `pi-mailbox/src/presence.mjs:46` `pidAlive` | `pi-plugin-kit/index.mjs:269` `pidAlive` | **有注释的故意例外**（`pi-mailbox/src/presence.mjs:11-13`：contract 出口必须零 kit 运行时依赖）⇒ 不迁，但两份判据要同步，目前靠人 |
| `pi-session-integrity/src/proc.mjs:12` `procStartTime` / `:36` `pidAlive` | `pi-plugin-kit/index.mjs:210` `procStart` / `:269` `pidAlive` | 无保留理由，纯副本 ⇒ 应迁 |
| `pi-agent-handoff/extensions/pi-subagents-support.ts:63` `agentDirFromEnv` | `pi-plugin-kit/index.mjs:21` `agentDir` | 0.10.2 刚修过一次 trim 语义（registry 记录）⇒ 正是复制导致的漂移，应迁 |
| `pi-file-write-guard/src/config.ts:143` `resolveAgentDir` | `pi-plugin-kit/index.mjs:21` `agentDir` | 应迁 |
| `pi-wechat-gateway/src/state-file.ts:29` `writeStateJson` | `pi-plugin-kit/index.mjs:84` `writeJsonAtomic` | 可迁（该包还有 0644 权限问题，迁 kit 一并解决） |

统计：kit 导出 15 个公开函数；被本地重写 7 个（其中 1 个有正当理由）。

## 未验证

- 未逐条核对外部 MCP 客户端是否依赖本机 `mcp.json` 的 `web-search` 条目（本机只有 pi 在用）。
- 未测「删 MCP 条目后子代理工具面 token 差」的确切数值，只确认重复注册存在。
