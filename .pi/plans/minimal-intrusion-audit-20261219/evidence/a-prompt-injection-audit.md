# A｜预注入提示词审计（最小侵入主题）

**审计时间**：2026-12-19｜**BASE**：`05dcdf7`｜**方式**：只读扫描仓内 workspace 源码（TS AST 重算字符数，脚本 `.pi/plans/minimal-intrusion-audit-20261219/legs/measure-prompt.mjs`）

**结论一句话**：仓内 **9 个非 deferred 工具**在模型每次启动时共预注入 **7011 字符**（description 2792 + promptSnippet 723 + promptGuidelines 3496）；其中 **session_handoff 一个工具占 2410 字符（34.4%）**，`promptGuidelines` 4 条共 **1576 字符**，仍属于「handoff 塞一堆提示词」；其次 `spawn_peer_session` 1326 字符（18.9%）、web-search 三工具合计 1796 字符（25.6%）。三处合计占 78.9%。

---

## 1. 盘点口径

- 「常驻预注入」= 非 `exposure:"deferred"` 工具的 `description`、`promptSnippet`、`promptGuidelines` 会进入模型可见的 tools / system-prompt 区（本会话系统提示已实测出现 web_search/web_fetch/web_providers/session_handoff/auto_switch/auto_timer/auto_bg/context_usage/spawn_peer_session 的 snippet 与 guidelines）。
- `exposure:"deferred"` 的工具平时只留索引（宿主 `tool_search` 按需激活完整 schema）：`taskboard`（`pi-taskboard/extensions/pi-taskboard.ts:52`，description 418、参数描述字符串 1913）、`reload_runtime`（`pi-reload-queue/extensions/pi-reload-queue.ts:147`，description 243、参数 6）——**这两项是索引+懒加载正面样本**，不计入常驻合计。
- 脚本只统计源码静态可求值字符串（拼接/无插值模板/同文件或全局 `*_DESCRIPTION` 常量）；动态文案未计入（它们不进常驻层）。
- 复核命令：`NODE_PATH=$PWD/node_modules node .pi/plans/minimal-intrusion-audit-20261219/legs/measure-prompt.mjs .`

## 2. 常驻工具提示词面（精确字符数）

| 工具 | 包 | 位置（file:line） | description | promptSnippet | promptGuidelines（条数） | 常驻合计 | 参数描述串 |
|---|---|---|---:|---:|---:|---:|---:|
| `session_handoff` | pi-agent-handoff | `pi-agent-handoff/extensions/parts/tools.ts:11,41,42` | 688 | 146 | 1576（4） | **2410** | 673 |
| `web_search` | web-search | `web-search/src/index.ts:76,77,78` + `web-search/src/tools.ts:77` | 459 | 105 | 519（4） | **1083** | — |
| `web_fetch` | web-search | `web-search/src/index.ts:99,100` + `web-search/src/tools.ts:80` | 421 | 92 | 0 | 513 | — |
| `auto_switch` | pi-auto | `pi-auto/src/units/session/switch.ts:73,76,77` | 193 | 73 | 268（3） | 534 | 318 |
| `auto_bg` | pi-auto-bg | `pi-auto-bg/src/index.ts:279,283,284` | 211 | 52 | 227（2） | 490 | 249 |
| `auto_timer` | pi-auto-timer | `pi-auto-timer/src/index.ts:213,217,218` | 168 | 65 | 119（2） | 352 | 236 |
| `spawn_peer_session` | pi-peer-agent | `pi-peer-agent/extensions/pi-peer-agent.ts:137,161,162` | 491 | 91 | 744（3） | **1326** | 570 |
| `web_providers` | web-search | `web-search/src/index.ts:116,117` + `web-search/src/tools.ts:83` | 122 | 78 | 0 | 200 | — |
| `context_usage` | context-meter | `context-meter/extensions/pi-context-readout.ts:92,94,95` | 39 | 21 | 43（1） | 103 | 0 |
| **常驻合计（9 工具）** | | | **2792** | **723** | **3496** | **7011** | — |
| `taskboard` | pi-taskboard | `pi-taskboard/extensions/pi-taskboard.ts:46,52` | 418 | 0 | 0 | deferred（不计） | 1913 |
| `reload_runtime` | pi-reload-queue | `pi-reload-queue/extensions/pi-reload-queue.ts:147,148` | 243 | 0 | 0 | deferred（不计） | 6 |

**单看显式 prompt 字段（`promptSnippet` + `promptGuidelines`）**：合计 **4219 字符**；handoff 1722（40.8%）、peer-agent 835（19.8%）、web 794（18.8%）、auto 系 804（19.1%）、context-meter 64（1.5%）。

> 参数 schema 注：表中 auto/handoff/peer 的「参数描述串」是 `parameters` 内字符串字面量之和；web 三工具因 `parameters` 走 `Type.Unsafe(WEB_*_PARAMETERS)` 未进上表，其 `web-search/src/tools.ts` 参数表字符串另计约 **949 字符**（复核实测 520/269/160，不计入 7011）。

**非工具型预注入核查（结论：干净）**：全仓无 `appendSystemPrompt` / `systemPrompt` 注入；两个 `before_agent_start` handler 都只做状态复位，不返回上下文——`pi-agent-handoff/extensions/parts/events.ts:40`（清本轮交接预算/pending）、`pi-undo/extensions/undo.ts:152`（清撤销填充标记）。`pi-taskboard/extensions/pi-taskboard.ts:391` 在 `session_start` 只激活 `tool_search`（索引）而非把 taskboard schema 塞进上下文；`pi-file-write-guard` / `pi-project-rules` 只在 tool_result/tool_call 反应式出现文案，不预注入。

## 3. 违规项与判级

### A-1（P0，违反「禁止预注入一堆提示词 / 尤其 handoff」）：`session_handoff` 仍塞满提示词

- **位置**：`pi-agent-handoff/extensions/parts/tools.ts:11`（description 688）、`:41`（snippet 146）、`:42-46`（4 条 guidelines 共 1576 字符）。
- **内容性质**：4 条 guideline 把「何时交接 / 交接线/off+next 出口 / kickoffMode pointer vs full / 结束本 run 与后台子代理归属」整段塞进每次系统提示；与 `AGENTS.md` 规则 15/23、技能 `agent-handoff`、`pi-agent-handoff/README.md:76-93` 重复。参数描述另占 673 字符（`tools.ts:22-37`）。
- **测试锁死**：`pi-agent-handoff/test/handoff.test.mjs:40` 明确要求 `tool.promptGuidelines.length >= 2`，把「多写 guideline」固化成回归口径；`pi-auto/test/inject-budget.test.mjs` 只约束运行时短消息，不约束工具常驻字段。
- **数字**：该工具常驻 2410 字符，占全部常驻工具提示 34.4%；显式 snippet+guidelines 1722 字符，占 40.8%；是第一名 `spawn_peer_session` 的 1.82 倍。
- **最小整改**：snippet 压到 ≤120 字符（一行索引）；guidelines 收到 1–2 条、总长 ≤200 字符，只保留「触发条件 + 出口名 + 见 `agent-handoff` 技能/README」；把 kickoffMode/full 细节、后台子代理归属移到技能/README（已有内容，删重复）；测试改为断言「指向技能 + 不重复整段规则」，并纳入预算门。

### A-2（P1）：`spawn_peer_session` guidelines 744 字符 / 总 1326

- **位置**：`pi-peer-agent/extensions/pi-peer-agent.ts:137`（description 491）、`:161`（snippet 91）、`:162-166`（3 条 guidelines 共 744）、参数 570（`:145-160`）。
- **问题**：3 条 guideline 复述 `spawn_peer_session` 何时用、brief 要求、与 `subagent` 的边界；这些已写在工具 description 与技能 `subagent-dispatch`/`pi-peer-agent` README。常驻占比 18.9%。
- **最小整改**：guidelines 压到 1 条 ≤120 字符（「跨仓独立会话用本工具，不要 subagent 带外部 cwd；见技能」），description 压到 ≤250 字符。

### A-3（P1）：web-search 三工具常驻 1796 字符，4 条 guidelines 占 519

- **位置**：`web-search/src/index.ts:76-78`、`:99-100`、`:116-117`，描述常量 `web-search/src/tools.ts:77,80,83`。
- **问题**：`web_search` 的 4 条 guidelines（519 字符）逐条复述工具描述里已有的 provider 列表与降级顺序；三个 snippet 合计 275 字符；描述常量合计 1002 字符。且三条规则分别注入，合计 1796 字符（全部常驻的 25.6%）。
- **最小整改**：guidelines 归零或压成 1 行索引（「失败时用 `web_providers` 诊断；细节见 web-search 技能/README」）；snippet 各 ≤60 字符；provider 顺序/降级细节留在 description 或延迟到 `web_providers` 输出。

### A-4（P1）：auto 系三工具 guidelines 重复且与 AGENTS.md 双写

- **位置**：`pi-auto/src/units/session/switch.ts:77-81`（3 条，268 字符，含 `auto_timer`/`auto_bg` 用法）、`pi-auto-timer/src/index.ts:218-221`（2 条，119 字符，含「等命令用 auto_bg」）、`pi-auto-bg/src/index.ts:284-287`（2 条，227 字符，含「等批次不要 sleep」）。
- **问题**：同一条常驻规矩（不要 `bash sleep`、长命令用 auto_bg、交接/收工出口）在三处 + AGENTS.md 规则 15/19 重复；三工具常驻 1376 字符（19.6%）。
- **最小整改**：每条规矩只留一个 owner（建议留在 `auto_switch` 的 1 条 guideline 或 AGENTS.md），timer/bg 只留自身一句话说明；guidelines 总长 ≤120 字符/工具。

### A-5（P2）：`taskboard` 在 `session_start` 无条件激活 `tool_search`

- **位置**：`pi-taskboard/extensions/pi-taskboard.ts:391-397`。
- **判断**：它只激活索引工具 `tool_search`（不展开 taskboard schema），属于索引+懒加载正面实现；但这是一个无开关的工具面注入（每会话 `setActiveTools` 追加 `tool_search`）。若 `tool_search` 已由宿主默认激活则无实际增量。
- **建议**：加 `PI_TASKBOARD_ACTIVATE=off` 逃生开关（默认保持现状即可，因只是索引）。

## 4. 预算门禁候选（后续批次落地，不在本轮改代码）

1. **静态预算脚本**（扩展现有 `pi-auto/test/inject-budget.test.mjs` 思路）：按工具目录设上限——`description ≤ 400`、`promptSnippet ≤ 100`、`promptGuidelines` 总长 `≤ 200` 且条数 `≤ 2`；全仓常驻工具字段总和 `≤ 2500` 字符（当前 7011，需压 64%）。
2. **阴/阳控制**：把 `session_handoff` 旧文案（1576 字符）注入临时 fixture ⇒ 门必红；把 snippet/guidelines 压到索引 + 技能指针 ⇒ 门必绿。空字符串/缺字段必须判红（禁止空 guideline 假绿）。
3. **禁止跨文件复制同一规矩**：对预算门加「同一句规则关键字最多出现在一个工具的 guidelines」检查（或以 owner 登记表白名单）。
4. 涉及测试面：`pi-agent-handoff/test/handoff.test.mjs:40` 的 `promptGuidelines.length >= 2` 需随整改改写（本轮只读，未动）。

## 5. 优先级汇总

| 判级 | 项 | 当前字符 | 目标上限 | 主要动作 |
|---|---|---:|---:|---|
| P0 | `session_handoff` 常驻提示 | 2410 | ≤600（含 desc） | 删重复 4 条 guideline，改指针指向技能；解绑 length>=2 测试 |
| P1 | `spawn_peer_session` | 1326 | ≤450 | guidelines 收到 1 条，desc 减半 |
| P1 | web-search 三工具 | 1796 | ≤700 | guidelines 归零/一行，snippet 缩短 |
| P1 | auto 三工具 | 1376 | ≤500 | 去重规矩，timer/bg 只留自述一句 |
| P2 | taskboard 自动激活 tool_search | 0（deferred） | 保持索引 | 加 opt-out 开关 |

**合计可压**：至少 7011 → ≤2250 字符（约 −68%）；`promptGuidelines` 3496 → ≤600 字符（约 −83%）。
