# 审计报告 · Lane C —— 工具独立唯一（只读、按 BASE 快照取证）

BASE=68977aa58a4933d795f7218eb15eec1ca6ee0bcd（HEAD 即 BASE）。工作树有并发未提交改动（含 `.pi/responsibility/registration.tsv` 相对 BASE 20 insertions / 21 deletions），本报告所有结论一律取自 `git show BASE:<path>` / `git grep BASE -- ...`，不读工作树内容作判据。

## 0 摘要（数字结论 + verdict）

- 注册面台账 BASE 快照共 **110** 条数据行（`registration.tsv` 文件总 126 行，含 15 行注释与 1 空行），分布：**tool=11 · command=26 · event=52 · provider=2 · skill=4 · cli=9 · none=6**；非 event/none 面的重名键 `dupSurface=0`。
- 源码侧：`registerTool` 调用 **11** 处、唯一工具名 **11** 个；`registerCommand` 字面量调用唯一名 **14** 个，加 `pi-session-integrity/src/commands.mjs` 两处循环动态注册 12 个别名，台账合计 **26** 个命令名且无重名/别名冲突；`Symbol.for` provider 键 **4** 个（`pi.auto.runtime.v1`、`pi.handoff.provider`、`pi.session.spawn.provider`、`pi.settleDispatch.v1`）。
- 台账双向机检 `scripts/check-registration-matrix.mjs --check` 在 BASE 快照上 PASS（rows=110 packages=24 no-surface=6 dup-keys=0）；G1 工具名唯一 PASS（names=11 dup=0）；G4 settle 派发 PASS（dispatchers=2 listed=2 violations=0）。
- **Verdict：仓内“工具名唯一 / 命令名唯一 / 无互相代注册”成立（P0=0），但“注册面完整性”有缺口：4 个全局 provider 键只有 2 个进台账/机检；仓外 MCP 面（web-search MCP 3 个同名工具 + wechat MCP 3 个工具）不在 G1 视野内，重新挂载 web-search MCP 即凭空多出 3 个同名注入；另有 4 个包的 prompt 文案跨包引用别包工具，以及 deferred 工具兜底可发现性不一致。判 P1 风险 2 组、P2 风险若干，详见 §3。**
- 关于 MCP 的核实结论：当前 `~/.pi/agent/mcp.json`（mtime 2026-12-14 13:39）**没有**挂载 `web-search` MCP server（只启用 `wechat`、禁用 `coolapk`），所以“web-search 扩展 vs MCP 双面同名注入”当前是**潜在 3 个同名工具（web_search / web_fetch / web_providers）**、现存重复=0；`docs/ownership.md:103` 把它写成“已知重名源在仓外”，与现行 mcp.json 不同步。

## 1 方法与复算命令

1) 在仓根运行指定计量腿：

`node .pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-unique.mjs`

实测输出（原样）：
`rev=68977aa5…  regRows=110  kind={tool:11,command:26,event:52,provider:2,skill:4,cli:9,none:6}  dupSurface=0  registerToolCalls=11  registerToolUnique=11  registerCommandCalls=14  providerSymbols=[pi.auto.runtime.v1, pi.handoff.provider, pi.session.spawn.provider, pi.settleDispatch.v1]`

2) 从 BASE 导出只读快照到 /tmp（不动仓内状态）后跑机检：

`git archive 68977aa58a4933d795f7218eb15eec1ca6ee0bcd | tar -x -C /tmp/c-base`
`cd /tmp/c-base && node scripts/check-registration-matrix.mjs --check` → `PASS … rows=110 packages=24 no-surface=6(pi-auto-core,pi-plugin-kit,mcp-stdio-server,pi-session-inject,pi-hub-client,pi-source-gate) dup-keys=0 warn=0`
`node tools/boundary-gates.mjs g1` → `G1 names=11 dup=0`
`node tools/boundary-gates.mjs g4` → `G4 dispatchers=2 listed=2 violations=0`

3) 源码锚点复算：`git grep -n 'registerTool' BASE -- '*.ts' '*.mjs' | grep -v test`（11 个真调用点）、`git grep -n 'pi\.on(' BASE -- '*.ts' '*.mjs'`（52 个事件注册点）、`git grep -n 'Symbol\.for' BASE -- '*.ts' '*.mjs'`（4 个 key）。

4) 台账/owner 表对拍：`git show BASE:.pi/responsibility/registration.tsv`（110 行数据）与 `git show BASE:docs/ownership.md`（§1 事件表、§3 工具/命令表、§4 契约表）。

5) 仓外 MCP 面核实：读 `~/.pi/agent/mcp.json`（含 servers 清单）、`~/.pi/agent/settings.json`（packages 与 defaultSubagentOnlyExtensions），对照 `web-search/mcp-server.mjs` 与 `pi-wechat-gateway/src/mcp.ts` 的工具名表。

## 2 注册面全量核对表（kind / name / 包 / 位置 / 唯一性 / 备注）

唯一性判据：同 kind 同名出现次数（event 多 owner 属有意，单列）；位置为 BASE 路径:行；tsv 行号为 BASE `registration.tsv` 行号。

### 2.1 tool（11 行，11 唯一，重名 0）

| # | name | 包 | 位置 | 唯一性 | tsv 行 | 备注 |
|---|---|---|---|---|---|---|
| 1 | `session_handoff` | pi-agent-handoff | pi-agent-handoff/extensions/parts/tools.ts:8 | 唯一 | tsv:17 | 子进程早退不注册（pi-agent-handoff.ts:59） |
| 2 | `context_usage` | context-meter | context-meter/extensions/pi-context-readout.ts:89 | 唯一 | tsv:25 | promptSnippet 含“查上下文占用” |
| 3 | `auto_switch` | pi-auto | pi-auto/src/units/session/switch.ts:70 | 唯一 | tsv:63 | prompt 引用 session_handoff/auto_timer/auto_bg |
| 4 | `auto_bg` | pi-auto-bg | pi-auto-bg/src/index.ts:276 | 唯一 | tsv:73 | 子进程不早退（无 inChildProcess 守卫） |
| 5 | `auto_timer` | pi-auto-timer | pi-auto-timer/src/index.ts:210 | 唯一 | tsv:76 | prompt 引用 auto_bg |
| 6 | `reload_runtime` | pi-reload-queue | pi-reload-queue/extensions/pi-reload-queue.ts:144 | 唯一 | tsv:94 | `exposure:"deferred"`（:147） |
| 7 | `web_search` | web-search | web-search/src/index.ts:73 | 唯一（仓内） | tsv:87 | MCP server 同名（mcp-server.mjs:47） |
| 8 | `web_fetch` | web-search | web-search/src/index.ts:96 | 唯一（仓内） | tsv:85 | MCP server 同名（mcp-server.mjs:48） |
| 9 | `web_providers` | web-search | web-search/src/index.ts:113 | 唯一（仓内） | tsv:86 | MCP server 同名（mcp-server.mjs:49） |
| 10 | `spawn_peer_session` | pi-peer-agent | pi-peer-agent/extensions/pi-peer-agent.ts:134 | 唯一 | tsv:103 | 子进程早退（:132） |
| 11 | `taskboard` | pi-taskboard | pi-taskboard/extensions/pi-taskboard.ts:43 | 唯一 | tsv:114 | `exposure:"deferred"` + namespace（:52-55） |

工具名面核对：`registerToolCalls=11`、`registerToolUnique=11`，与台账 tool 11 行一一对应，G1 复核 `dup=0`。

### 2.2 command（26 行，26 唯一，重名/别名冲突 0）

| 名字组 | 包 | 位置 | 条数 | 唯一性 | tsv 行 |
|---|---|---|---|---|---|
| `handoff-new` | pi-agent-handoff | pi-agent-handoff/extensions/parts/commands.ts:13 | 1 | 唯一 | tsv:18 |
| `context` | context-meter | context-meter/extensions/pi-context-readout.ts:110 | 1 | 唯一 | tsv:26 |
| `auto` | pi-auto | pi-auto/src/units/session/switch.ts:241 | 1 | 唯一 | tsv:64 |
| `timer` | pi-auto-timer | pi-auto-timer/src/index.ts:342 | 1 | 唯一 | tsv:77 |
| `mailbox` | pi-mailbox | pi-mailbox/index.ts:238 | 1 | 唯一 | tsv:53 |
| `reload-later` / `rl` | pi-reload-queue | pi-reload-queue/extensions/pi-reload-queue.ts:124 / :128 | 2 | 唯一 | tsv:95-96 |
| `board` | pi-taskboard | pi-taskboard/extensions/pi-taskboard.ts:396 | 1 | 唯一 | tsv:115 |
| `spawn` / `peers` | pi-peer-agent | pi-peer-agent/extensions/pi-peer-agent.ts:193 / :249 | 2 | 唯一 | tsv:104-105 |
| `websearch` | web-search | web-search/src/index.ts:130 | 1 | 唯一（同包另有 CLI 同名，见 §2.4） | tsv:88 |
| `undo` | pi-undo | pi-undo/extensions/undo.ts:128 | 1 | 唯一 | tsv:81 |
| `ecosystem` | pi-plugins-ecosystem | pi-plugins-ecosystem/extensions/pi-plugins-ecosystem.ts:13 | 1 | 唯一 | tsv:111 |
| `hub` | pi-hub-status | pi-hub-status/extensions/pi-hub-status.ts:42 | 1 | 唯一 | tsv:101 |
| `session-guard{,-check,-fork,-conflicts,-legacy,-audit}`（6） | pi-session-integrity | pi-session-integrity/src/commands.mjs:223（for 循环，:126-196 的 names 表）| 6 | 唯一 | tsv:34,36-39,35 |
| `session-integrity{,-check,-fork,-conflicts,-legacy,-audit}`（6） | pi-session-integrity | pi-session-integrity/src/commands.mjs:223 / 审计别名 :247 | 6 | 唯一 | tsv:40-45,41 |

对拍：台账 26 行 = 14 个字面量 `registerCommand("…")`（measure 的 registerCommandCalls=14）+ 12 个循环名（commands.mjs:223 一行注册 5 个逻辑命令×2 前缀=10，:247 注册 2 个 audit 别名）→ 26。两组 `session-guard-*` 与 `session-integrity-*` 前缀互不相交（`-audit` 只走 :247），无别名互撞。

### 2.3 provider（源码实际 4 个，台账只有 2 行 → 覆盖率 2/4）

| Symbol.for 键 | 写方包 | 位置 | 台账行 | 备注 |
|---|---|---|---|---|
| `pi.handoff.provider` | pi-agent-handoff | pi-agent-handoff/src/provider.ts:32（注册调用 extensions/pi-agent-handoff.ts:61；slot 挂载说明 runtime.ts:76） | tsv:23 | 已登记；pi-auto 只读消费（handoff-bridge.ts:15） |
| `pi.session.spawn.provider` | pi-peer-agent | pi-peer-agent/src/spawn-api.mjs:48（注册调用 pi-peer-agent.ts:129，注销 :312） | tsv:108 | 已登记；子进程早退不注册（:132） |
| `pi.auto.runtime.v1` | pi-auto-core | pi-auto-core/src/ports.mjs:9（槽位写入 :11 `g[AUTO_SHARED_SLOT] = {...}`） | **无** | **未登记**；共享 waker/waiting unit/changeHandler 槽 |
| `pi.settleDispatch.v1` | pi-plugin-kit | pi-plugin-kit/src/dispatch.mjs:21（槽位写入 :29 `globalThis[…KEY] ??= …`） | **无** | **未登记**；settle 派发仲裁槽，ownership.md:50 正文提到但 §3/§4/台账均无行 |

### 2.4 skill（4） / cli（9） / none（6）

| kind | name | 包 | 位置 | 唯一性 | tsv 行 |
|---|---|---|---|---|---|
| skill | `agent-handoff` | pi-agent-handoff | pi-agent-handoff/skills/agent-handoff/SKILL.md:1 | 唯一 | tsv:24 |
| skill | `wechat-gateway` | pi-wechat-gateway | pi-wechat-gateway/skills/wechat-gateway/SKILL.md:1 | 唯一 | tsv:92 |
| skill | `pi-plugins-catalog` | pi-plugins-ecosystem | pi-plugins-ecosystem/skills/pi-plugins-catalog/SKILL.md:1 | 唯一 | tsv:112 |
| skill | `pi-hub` | pi-hub-status | pi-hub-status/skills/pi-hub/SKILL.md:1 | 唯一 | tsv:102 |
| cli | `pi-session-integrity` | pi-session-integrity | pi-session-integrity/bin/pi-session-integrity.mjs:1 | 唯一 | tsv:52 |
| cli | `mailbox-send` | pi-mailbox | pi-mailbox/bin/mailbox-send:1 | 唯一 | tsv:57 |
| cli | `pi-web-search-mcp` | web-search | web-search/mcp-server.mjs:1 | 唯一 | tsv:90 |
| cli | `websearch` | web-search | web-search/bin/websearch.mjs:1 | 唯一（与 command `websearch` 跨 kind 同名） | tsv:91 |
| cli | `pi-wechat-gateway` | pi-wechat-gateway | pi-wechat-gateway/bin/pi-wechat-gateway.mjs:1 | 唯一 | tsv:93 |
| cli | `pi-peer-agent` | pi-peer-agent | pi-peer-agent/bin/pi-peer-agent.mjs:1 | 唯一 | tsv:109 |
| cli | `pi-ecosystem` | pi-plugins-ecosystem | pi-plugins-ecosystem/bin/pi-ecosystem.mjs:1 | 唯一 | tsv:113 |
| cli | `taskboard` | pi-taskboard | pi-taskboard/bin/taskboard.mjs:1 | 唯一（与 tool `taskboard` 跨 kind 同名） | tsv:117 |
| cli | `project-rules` | pi-project-rules | pi-project-rules/bin/project-rules.mjs:1 | 唯一 | tsv:126 |
| none | `-` | pi-auto-core | pi-auto-core/index.mjs:1 | 0 表面 | tsv:80 | 账“no-surface”，但有 `pi.auto.runtime.v1` 全局槽 |
| none | `-` | pi-plugin-kit | pi-plugin-kit/index.mjs:1 | 0 表面 | tsv:100 | 账“no-surface”，但有 `pi.settleDispatch.v1` 全局槽 |
| none | `-` | mcp-stdio-server | mcp-stdio-server/index.mjs:1 | 0 表面 | tsv:110 | 纯库，MCP 骨架 |
| none | `-` | pi-session-inject | pi-session-inject/src/inject.mjs:1 | 0 表面 | tsv:118 | 纯库 |
| none | `-` | pi-hub-client | pi-hub-client/index.mjs:1 | 0 表面 | tsv:119 | 纯库 |
| none | `-` | pi-source-gate | pi-source-gate/index.mjs:1 | 0 表面 | tsv:120 | 纯库 |

### 2.5 event（52 行，多 owner 按 ownership.md §1 对拍）

| 事件 | owner 数 | owners（包） | BASE 注册点（部分） | 与 ownership.md 结论 |
|---|---|---|---|---|
| `session_start` | 15 | pi-auto, pi-auto-timer, pi-auto-bg, pi-agent-handoff, pi-undo, pi-reload-queue, pi-session-integrity, pi-mailbox, pi-session-registry, pi-peer-agent, pi-file-write-guard, web-search, context-meter, pi-taskboard, pi-project-rules | pi-auto.ts:199、auto-timer.ts:53、auto-bg.ts:52、events.ts:52、undo.ts:156、reload:260、guard.mjs:421、mailbox:178、registry:195、peer:287、write-guard:242、web-search:223、context:124、taskboard:387、project-rules:13 | 集合一致；行号在 ownership.md 多处漂移（§3 P2-5） |
| `session_shutdown` | 10 | pi-session-integrity, pi-auto-timer, pi-auto-bg, pi-mailbox, pi-session-registry, pi-peer-agent, pi-agent-handoff, pi-auto, pi-reload-queue, pi-undo | guard.mjs:519、timer:68、bg:67、mailbox:235、registry:251、peer:310、events.ts:47、auto:253、reload:261、undo:166 | 集合一致 |
| `agent_settled` | 5 | pi-auto, pi-agent-handoff, pi-reload-queue, pi-session-integrity, pi-session-registry | auto:157、events.ts:17、reload:185、guard.mjs:467、registry:244 | 四-way（+registry）一致，派发者 2 个受 G4 仲裁 |
| `session_tree` | 3 | pi-file-write-guard, pi-auto, pi-project-rules | write-guard:243、auto:173、project-rules:16 | 一致 |
| `session_compact` | 3 | pi-session-integrity, pi-file-write-guard, pi-project-rules | guard.mjs:477、write-guard:244、project-rules:19 | 一致 |
| `tool_call` | 2 | pi-file-write-guard, pi-project-rules | write-guard:246、project-rules:22 | 一致 |
| `tool_result` | 2 | pi-file-write-guard, pi-project-rules | write-guard:363、project-rules:25 | 一致 |
| `session_info_changed` | 2 | pi-mailbox, pi-session-registry | mailbox:229、registry:232 | 一致 |
| `before_agent_start` | 2 | pi-agent-handoff, pi-undo | events.ts:40、undo:152 | 一致 |
| `agent_start` | 2 | pi-session-integrity, pi-session-registry | guard.mjs:456、registry:239 | 一致 |
| `agent_end` | 2 | pi-auto, context-meter | auto:160、context:120 | 一致 |
| `agent_before_settle` | 1 | pi-auto | auto:156 | 唯一 owner，一致 |
| `tool_execution_start` | 1 | pi-auto | auto:195 | 一致 |
| `turn_end` | 1 | pi-auto | auto:164 | 一致 |
| `session_before_switch` | 1 | pi-session-integrity | guard.mjs:484 | 一致 |

合计 15+10+5+3+3+2+2+2+2+2+2+1+1+1+1 = **52**，与计量 `kind.event=52` 一致；事件多 owner 均能在 ownership.md §1 找到登记（无未登记的第 4 个 handler），仅行号漂移。

## 3 独立性与重名冲突发现（按 优先级 P0/P1/P2）

### P0 —— 无
- 仓内 11 工具名、26 命令名、9 CLI 名、4 skill 名两两唯一（测 `dupSurface=0`、G1 `dup=0`）；11 个 `registerTool` 调用没有“A 包代 B 包注册”的情况，每个工具实现都在其所属包内（context-meter/extensions/pi-context-readout.ts:89、pi-agent-handoff/extensions/parts/tools.ts:8、pi-auto/src/units/session/switch.ts:70、pi-auto-bg/src/index.ts:276、pi-auto-timer/src/index.ts:210、pi-reload-queue/extensions/pi-reload-queue.ts:144、web-search/src/index.ts:73/96/113、pi-peer-agent/extensions/pi-peer-agent.ts:134、pi-taskboard/extensions/pi-taskboard.ts:43）。当前 MCP mcp.json 也未挂 web-search（现存注入重复=0）。

### P1-1 四个 provider 全局槽只有两个进台账，机检对 2 个槽失明（provider 覆盖 2/4）
- 位置/锚点：`pi-auto-core/src/ports.mjs:9`（`Symbol.for("pi.auto.runtime.v1")`）、`pi-auto-core/src/ports.mjs:11`（槽写入 `g[AUTO_SHARED_SLOT] = …`）；`pi-plugin-kit/src/dispatch.mjs:21`、`:29`（`globalThis[SETTLE_DISPATCH_KEY] ??= …`）；台账 tsv:80/tsv:100 都记 kind=none/`no-surface`；`docs/ownership.md:50` 只在正文提到 `pi.settleDispatch.v1`，§3/§4 无行；`pi.auto.runtime.v1` 在 ownership.md 全文 0 次。
- 证据（直接）：`scripts/check-registration-matrix.mjs:225-228` 的 provider 判据正则要求同时出现 `\[…(?:KEY|PROVIDER)…\]\s*=`；`AUTO_SHARED_SLOT` 变量名不含 KEY/PROVIDER，`SETTLE_DISPATCH_KEY` 用的是 `??=`，两条都漏匹配，所以 `--check` 仍 PASS（rows=110, provider=2）。计量腿用无差别 `Symbol.for` 扫描得到 4，二者差 = 4−2 = 2。
- 影响：这两个槽是跨包接口（pi-auto/pi-auto-timer/pi-auto-bg 经 `pi.auto.runtime.v1` 共享 waker/waiting unit，pi-agent-handoff/pi-reload-queue 经 `pi.settleDispatch.v1` 仲裁）；它们的“名字空间”不受 G1/G2 类检查覆盖，未来第三人写同名槽或版本演进不会被门禁发现，且 pi-auto-core/pi-plugin-kit 被标成“无注册面”掩盖了真实对外面。独立性上，timer/bg/auto 三包通过该槽共享进程级状态（bg 扩展 :31,47 offer/fallback ownWaker、timer 扩展 :32,48），是耦合点而非硬加载依赖（`getSharedWaker() ?? ownWaker` 兜底）。
- 最小整改建议：在 registration.tsv 为两个包补 `provider` 行（pi-auto-core / `pi.auto.runtime.v1`；pi-plugin-kit / `pi.settleDispatch.v1`），并把 matrix 的 provider 正则放宽为“同文件 Symbol.for 键 + 对该 KEY/SLOT 变量的任何写入（= 或 ??=）”，或在 ownership.md §4 登记这两个内部槽并明确其版本口径。

### P1-2 MCP 双面注入与仓外 MCP 工具名不在 G1 视野（潜在同名 3 个 + 已挂 3 个）
- 位置/锚点：`web-search/mcp-server.mjs:47-49` 的 TOOLS 表逐字复用 `web-search` 扩展的三工具名 `web_search`/`web_fetch`/`web_providers`（扩展侧 `web-search/src/index.ts:73/96/113`）；`web-search/package.json` bin `pi-web-search-mcp → mcp-server.mjs`；`archive/plans/plugin-cleanup-20261206/web-search-mcp.md` 记录过 mcp.json 片段 `"web-search": {… "exposure":"direct"}` 且 `pi mcp list` 当时显示 3 tools (direct, global)，同名工具在模型侧呈 `mcp__web_search__web_search` 形式。`pi-wechat-gateway/src/mcp.ts:64/80/85` 的 `wechat_send`/`wechat_status`/`wechat_pull` 经 `~/.pi/agent/mcp.json`（wechat enabled=true）实际挂载。`docs/ownership.md:103` 声称“~/.pi/agent/mcp.json 的 web-search MCP server 与 web-search 扩展双面注入同名工具”。
- 证据（直接+实测）：核对当前 `~/.pi/agent/mcp.json`（2026-12-14 13:39）只有两个 server：`coolapk`（enabled:false）与 `wechat`（enabled:true，含 3 个 wechat_* 工具）；**没有** `web-search` 条目。即：现存 MCP 注入重复=0；若按 ownership.md:103 或归档文档重新挂回 web-search MCP，会新增 3 个与扩展同名的工具（`web_search`/`web_fetch`/`web_providers`），双面注入面=3。另：G1 只扫 `registerTool` 源码（检出 11 个），仓外 MCP 6 个工具名（web-search 3 + wechat 3）完全不进 G1/registration.tsv（台账 kind 枚举无 mcp 类）。
- 影响：ownership.md:103 与当前 mcp.json 事实不一致（文档陈旧/误导）；MCP 侧同名冲突只能靠人纪律，机检无感；wechat MCP 3 个工具在台账里只以 cli `pi-wechat-gateway`（tsv:93）出现，未来若有插件注册同名 `wechat_send` 不会被 G1 抓到。
- 最小整改建议：① 更新 ownership.md:103 写明“当前 mcp.json 未挂 web-search；重新挂载前须删扩展侧或改 MCP 工具名”，并在 mcp.json 管理文档保留阴性控制；② 在 registration.tsv 外挂一列/一类 `mcp`（或扩 matrix 扫描 ~/.pi/agent/mcp.json 的 servers 与各包 mcp 工具表）把 6 个仓外 MCP 工具名纳入重名对拍；③ 维持红线“web-search MCP 与扩展二选一”，不要再加白名单。

### P1-3 跨包 prompt 文案承诺别包工具，单装一包时模型会被指向不存在的工具（独立性文案越界）
- 位置/锚点：`pi-auto/src/units/session/switch.ts:79` 的 `promptGuidelines` “到交接线或换会话 → `session_handoff(...)`（唯一交棒入口）”、`:80` “等 CI/长命令 → `auto_timer`/`auto_bg`”；`pi-auto-timer/src/index.ts:220` “等命令真的结束 ⇒ 用 `auto_bg`”；`pi-agent-handoff/extensions/parts/tools.ts:44` “Use `auto_switch({action:"off", next, todo, human})`”；`pi-agent-handoff/src/brief-compose.ts:183-184` 注入 brief 的文案同时提到 `session_handoff`、`auto_switch`、`auto_timer`、`auto_bg`。
- 证据（直接）：`pi-auto` 的 package.json 依赖只有 pi-plugin-kit / pi-session-inject / pi-auto-core（不含 handoff/timer/bg）；`pi-auto` 对 handoff 为“可选 provider、没装报 no-provider”（`pi-auto/src/units/session/handoff-bridge.ts:15,51-58`）；timer/bg 各自是独立 `pi.extensions`。因此代码层可独立加载（不硬依赖），但工具声明/prompt 层互相点名 5 处，装单包时 promptSnippet/promptGuidelines 会要求不存在的能力，形成“宣传面耦合”。
- 影响：独立性“不依赖另一插件先加载”在运行期成立（无 provider 时返回明确 no-provider），在提示词面不成立（会误导模型调用未装工具）；也容易在拆包/裁剪安装时留下悬空指令。
- 最小整改建议：跨包引用改为条件文案（检测对应工具/能力存在再拼 guidelines），或统一收口到 `agent-handoff` skill / 由 host 注入；至少在 4 个 README 写明互操作矩阵（单装各自能力边界）。

### P2-1 两个 deferred 工具兜底可发现性不一致，`reload_runtime` 无 tool_search 时不可见
- 锚点：`pi-reload-queue/extensions/pi-reload-queue.ts:147`（`exposure:"deferred"`）与 `:239-251`（仅当注册表有 `tool_search` 才 `setActiveTools`，没有就“什么都不做”）；`pi-taskboard/extensions/pi-taskboard.ts:52`（deferred + namespace）与 `:385-393`（没有 tool_search 时自我激活 `["taskboard"]`）。
- 证据（直接）：deferred 工具共 2/11（reload_runtime、taskboard）；两者兜底策略相反：taskboard 无 tool_search 仍可见，reload_runtime 在 `--no-extensions` 或宿主无 tool_search 时始终 deferred ⇒ 模型无入口。命令 `/reload-later`（reload:124）与快捷键仍可用，属降级可发现性缺口。
- 最小整改建议：reload-queue 在 session_start 兜底照 taskboard 逻辑，无 tool_search 时把 `reload_runtime` 加入 active；或改回非 deferred。

### P2-2 四个包在子代理进程整包早退，工具/命令在子会话消失（可发现性 & 跨模式差异）
- 锚点：`pi-agent-handoff/extensions/pi-agent-handoff.ts:59`、`pi-auto/extensions/pi-auto.ts:76`、`pi-peer-agent/extensions/pi-peer-agent.ts:132`、`pi-taskboard/extensions/pi-taskboard.ts:41` 均 `if (inChildProcess()) return;`；对照 `pi-auto-bg/src/index.ts:276`、`pi-auto-timer/src/index.ts:210`、`web-search/src/index.ts:73`、`context-meter/extensions/pi-context-readout.ts:89` 无此守卫。
- 证据（直接）：4 个包在子会话里连工具/命令注册都不发生（4 工具：session_handoff/auto_switch/spawn_peer_session/taskboard；若干命令），而其余 7 工具仍注册。设计注释写明“子代理要用就调 CLI”/“一手 spawn 绕过深度语义”，属有意，但两套规则并存且未在 ownership/台账标注模式维度。
- 最小整改建议：在 ownership.md §3 加“subagent 模式可用性”一列或在 registration.tsv 备注统一写明；避免审计口径把“台账有 tool 行=所有模式可发现”当默认假设。

### P2-3 `pi-auto-core` / `pi-plugin-kit` 标 none/no-surface 与“有全局契约面”矛盾
- 锚点：tsv:80（pi-auto-core none/no-surface）、tsv:100（pi-plugin-kit none/no-surface）；实测两者分别持有 `pi.auto.runtime.v1`（ports.mjs:9）与 `pi.settleDispatch.v1`（dispatch.mjs:21），且 ownership.md §4 把 pi-plugin-kit 列为“叶子库契约面”（ownership.md:146 行附近）。
- 证据（直接）：台账“no-surface”定义仅“没有任何 pi 注册面”，但这两个包有进程级全局面；对外契约面与注册面口径混淆。最小整改：区分 `no-surface` 与 `contract-only`，或按 P1-1 增 provider 行后撤掉误导性 no-surface。

### P2-4 内存/进程级共享槽“后者覆盖前者”，多包 reload 顺序敏感
- 锚点：`pi-auto-bg/extensions/pi-auto-bg.ts:31,47`（offerSharedWaker → wake 取 `getSharedWaker() ?? ownWaker`）、`:50` registerWaitingUnit、`pi-auto-timer/extensions/pi-auto-timer.ts:32,48`（同形）、`pi-auto/extensions/pi-auto.ts:79-80`（`offerSharedWaker(ownWaker)`，`resolveWaker = getSharedWaker() ?? ownWaker`）；槽实现 `pi-auto-core/src/ports.mjs:13-16` 单字段 `slot().waker`。
- 证据（直接）：三个扩展都调用 `offerSharedWaker`，槽只存一个 waker（后 offer 覆盖前）；unload 时只有 `getSharedWaker() === ownWaker` 才清（timer :71、bg :70、auto 同上）。当前 `?? ownWaker` 兜底避免功能性失效，但唤醒经最后加载者的 waker 注入，某包卸载/reload 期间谁在槽上取决于注册顺序 ⇒ 独立可用性上的顺序耦合。
- 最小整改建议：槽内按 owner id 存多 waker 或记录 offer 顺序并每个 offer 方保留 fallback 校验；至少在 README 写清“共享 waker 最后 offer 生效，仅合并窗口/off 清场用”。

### P2-5 文档/台账陈旧与行号漂移（不影响判据但误导审计）
- 锚点：`docs/ownership.md` 事件表行号 vs BASE 源码至少 15 处不一致：ownership:28 `pi-auto.ts:198` ↔ 实际 `:199`、`guard.mjs:458` ↔ `:421`；ownership:22（agent_settled）`guard.mjs:504` ↔ `:467`；ownership:35 spawn provider 注册 `pi-peer-agent.ts`（引 `spawn-api.mjs:48`，实际注册调用 `:129`、注销 `:312`，ownership 同段写注销 `:285`）；ownership:17-19 几个 auto/peer/taskboard 行号偏移 1–4 行。`pi-session-integrity/src/commands.mjs:6` 注释“6 条命令”实际注册 12 条台账行（5 逻辑命令×2 前缀 + 2 audit）；`registration.tsv:13-14` 注释“13 个 workspace 包中的 9 个”与 BASE package.json workspaces=24、settings.json 实列 14 个 workspace 包（4,5 行所列）不符；`docs/ownership.md:103` 关于 mcp.json 的现状描述与现 mcp.json 不一致（见 P1-2）。
- 证据（直接）：以 `git show BASE:…` 对拍得到上述差异；行号仅人工定位（tsv 头注释与 matrix 对行号只 WARN），但 ownership 声明“数字与路径以代码 path:line 为准”。
- 最小整改建议：重生成/校对 ownership.md 的 path:line 与 commands.mjs 头注释，更新 tsv 注释块包数与 settings 现状，随下次改代码同步修，不单独开“只改文档”大包。

## 4 实测数字表（全部可复算）

| 指标 | BASE 实测 | 来源/口径 |
|---|---|---|
| regRows | **110** | measure-unique.mjs（tsv 数据行） |
| kind.tool | **11** | measure + G1 names=11 dup=0 |
| kind.command | **26** | 14 字面量（measure registerCommandCalls）+ 12 动态（commands.mjs:223/247） |
| kind.event | **52** | measure + 逐包 `pi.on` 计数 15+10+5+…=52 |
| kind.provider | **2**（源码实际 4） | tsv 2 行；Symbol.for 唯一键 4 个（差值 2） |
| kind.skill | **4** | 4 个 SKILL.md frontmatter name 与 tsv 一致 |
| kind.cli | **9** | package.json bin 9 个名字唯一 |
| kind.none | **6** | pi-auto-core/pi-plugin-kit/mcp-stdio-server/pi-session-inject/pi-hub-client/pi-source-gate |
| dupSurface | **0** | 非 event/none 的 kind+name 重复数 |
| registerToolCalls / Unique | **11 / 11** | 11 调用点，11 唯一名 |
| registerCommand 字面量 / 总命令名 | **14 / 26** | 见 §2.2 |
| providerSymbols | **4**：pi.auto.runtime.v1、pi.handoff.provider、pi.session.spawn.provider、pi.settleDispatch.v1 | measure |
| registration.tsv 覆盖率 | **2/4** provider（缺口 2） | tsv provider 行 2 |
| G1 / G4 / matrix gate | PASS / PASS / PASS（rows=110, packages=24, dup-keys=0） | /tmp/c-base 复算 |
| deferred 工具 | **2**（reload_runtime、taskboard）/ 11 | reload:147、taskboard:52 |
| inChildProcess 早退包 | **4** | handoff:59、auto:76、peer:132、taskboard:41 |
| 仓外 MCP 工具名 | **6**（web-search 3 潜在 + wechat 3 已挂） | mcp-server.mjs:47-49、mcp.ts:64/80/85 |
| 当前 mcp.json 挂载 | 2 servers：wechat enabled、coolapk disabled；web-search 0 | ~/.pi/agent/mcp.json |
| 当前 MCP 同名注入重复 | **0**（重新挂 web-search 则 +3） | 同上 |
| 跨包 prompt 引用处 | 5 处（switch.ts:79/80、timer:220、tools.ts:44、brief-compose.ts:183-184） | 直读 |
| workspace 包 / settings 实列 | 24 / 14 | BASE package.json、~/.pi/agent/settings.json |
| ownership 行号漂移 | ≥15 处 | ownership §1 vs BASE 源码 |

## 5 门禁/后续建议

1. 把 provider 槽纳入门禁（P1-1）：matrix 增 `provider` 行（pi-auto-core、pi-plugin-kit）并放宽判据匹配 `g[AUTO_SHARED_SLOT] = …` / `??=`；G1 之外可加一条“全仓 `Symbol.for("…")` 键集合 == 台账 provider 集合”的只读断言（当前会差 2）。
2. MCP 面加阴性控制（P1-2）：在 verify/contract-check 里加“若 ~/.pi/agent/mcp.json 含 web-search server 则与扩展同名 → 红/告警”，并把 6 个 MCP 工具名登记到仓库侧的 `mcp` 清单（或 ownership.md 附表 + 机检对拍）；在 ownership.md:103 把“已双面注入”改成“历史上曾注入，当前未挂，重挂即冲突”。
3. prompt 跨包引用解耦（P1-3）：优先在 pi-auto/timer/bg/handoff 的工具描述中把“别包工具名”改成能力描述或条件注入，避免单包装载时出现悬空指令。
4. deferred 兜底对齐（P2-1）：reload-queue 参照 taskboard 的无 tool_search 自我激活；补一条“ --no-extensions 下工具可见性”阴性用例。
5. 文档/台账清理（P2-5）：用一个小的只读脚本重新生成 ownership.md §1/§3 的 path:line 与 commands.mjs 注释，登记 subagent 模式可用性列（P2-2），并把 `no-surface` 与“有全局契约槽”区分（P2-3）。
6. 共享 waker 槽语义（P2-4）：单槽多 waker 或 owner 优先级写清；加跨包 reload/卸载顺序的集成用例（当前仅靠 `?? ownWaker` 兜底）。
7. 不建议的“修复”：不要把 MCP 同名工具加进 G1 白名单；不要在两个插件间建立直接 import 来消 prompt 耦合（会破坏独立发布，pi-auto 对 handoff 的 duck-type provider 模式是正确方向，可沿用该模式做能力探测文案）。
