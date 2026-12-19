# audit-and-handoff-dispatch-20261219 PLAN —— handoff 检查点缺陷 + 前轮审计问题的子代理派发计划

**最后核实**：2026-12-19｜**状态**：done（6 条 worker + reviewer PASS-WITH-NOTES + P2 收尾；gate 9/9 pass；已合并脏树、发版 6 包并 dual-push）
**BASE** = `463961a`｜工作树存在并发会话未提交改动，见 `baseline-dirty.txt`（S 腿放行，不得混入本轮修改）
**扁平**：1 层（8 条 lane：A/B/C/D/E/F/R/S，文件互斥）

## 本轮目标

按用户口径把两类待办规划成可派发的子代理 lane：
1. 刚收到的 mailbox 通知：`~/pi-plugins/.pi/plans/handoff-checkpoint-defect-20261219/EVIDENCE.md`（handoff next marker + taskboard「全有或全无、无阶段检查点」）。
2. 前轮审计报告里的插件/提示词问题（P0/P1/P2：handoff brief N2–N6、提示词矛盾重复、常驻噪音、死配置/死包等）。

**重复/矛盾处置口径（用户 2026-12-19）**：**直接删掉其中一方**，一条规矩只留一个 owner：

| 冲突/重复 | 保留方（owner） | 删掉的一方 |
|---|---|---|
| 规则 3 timeout ↔ 规则 14 timeout | 规则 3 | 规则 14 的 timeout 子句（14 只留远端 HTTPS 限制） |
| 规则 20 自主推进 ↔ 规则 23 能自决 | 规则 20 | 规则 23 的「能自决的不等用户」 |
| 规则 7 复核 ↔ 规则 39 reviewer | 规则 7 | 规则 39 的复核句（39 只留立刻派） |
| 规则 15 auto 工具 ↔ 规则 23 交接/收尾 | 15 管 auto 工具/等待件；23 管交接与报备 | 两条里重复的部分各删一遍 |
| 规则 8 模型 ↔ 规则 24 标签/工具面 | 8 管模型选路；24 管标签与工具面 | 重复的 model/标签混写 |
| AGENTS 15/session-loop「auto_switch 默认开」↔ 代码默认关 | 代码（默认关） | 提示词里的「默认开/on」 |
| AGENTS 15/session-loop 推广 `off+next` ↔ watcher timer disabled + 仅 6 仓白名单 | 普通仓用 `session_handoff` | 常驻规则与 session-loop 里的 `off+next` 引导（只在 pi-auto README 保留实现说明并注明需 watcher 启用） |
| session-loop「阈值默认 35 / 30% 出头」↔ 代码 35/45/60 + 默认 off + env manual | 代码口径（35/45/60，默认 off，本机 manual） | 旧单阈值与「30% 出头」句 |
| session-loop「夜间提醒默认 23:30」↔ 代码默认关 | 代码（默认关） | 旧句 |
| session-loop `switchPolicy` 真源 ↔ README 标 deprecated | `sessionSwitch.{promptTimeoutMs,timeoutAnswer}` | `switchPolicy/switchPromptTimeoutMs/switchTimeoutAnswer`（含 agent-handoff.json 死键） |
| publish-ci 先教 `npm unpublish` ↔ 本账号无法 unpublish | 「无法 unpublish，终态 = 全版本 deprecate」置顶 | 先试 unpublish 的第 1 步 |
| AGENTS 空号 10/12/13/40/41 带正文 ↔ 只留编号 | 只留编号（`10.` 等） | 空号里的正文（含不存在的 `ustcnet`） |
| 规则 30「十–十三类」↔ 技能正文「十至十二类 + 十三类」/cross-project「第十–十二类」 | 技能 `criterion-self-proof` 正文口径 | 两处不一致写法 |
| AGENTS/rules 提到 `deepseek 官网` provider ↔ models.json 无此 provider | 实际 provider 名列表 | 不存在的禁派残留 |
| SKILLS-INDEX「description ≤120」↔ 34 个超长描述 | 本地技能裁到 ≤120；第三方包技能不改源，索引注明豁免 | 超长本地描述/误导性总规则 |
| `pi-project-rules` 装入 settings.packages ↔ 全局 `enabled:false` 且无任何 `.pi/rules` | 不装 | 从 settings.packages 摘掉该项 |
| 遗留 `state/auto/config.json defaultOn:true` ↔ 代码默认关 | 代码默认关 | 删 `defaultOn` 死键 |
| `script-exec-warn` 扩展 ↔ 误报噪音（用户点名移除） | — | **父会话已删软链** `~/.pi/agent/extensions/script-exec-warn.ts`；门禁板块完成前不得加回 |

**父会话已完成（不进 lane，S 腿验）**：删除 `~/.pi/agent/extensions/script-exec-warn.ts` 软链（源在 `~/cross-project-gate/extensions/script-exec-warn.ts` 保留，供后续门禁板块加回）。

## 接口契约（lane A/B/C/F 必须一致，不得各写一份）

1. **pi-auto NextMarker（B）**：保持 `version:1` 与旧字段不变，**只增量追加可选字段**：`taskId?: string`、`attempt?: number`、`stage?: string`、`checkpoints?: Array<{id,title,status:"pending"|"doing"|"done"|"failed"|"unverified",evidence?,commit?,verifiedBy?,at?}>`。不传这些参数时落盘 JSON 与旧形状逐字节等价（旧测试的精确 keys 断言保留为阴性对照）。`auto_switch({action:"off"})` 增加可选 `taskId`、`checkpoints` 参数。**裸 `off`（next 为空）**：清掉本 cwd 旧 marker，但仅当 `marker.sessionId === 当前 sessionId`（别人的 marker 不动，须有阴性对照测试）。
2. **pi-taskboard（C）**：`SCHEMA_VERSION` 3→4，迁移给 `tasks` 加 `checkpoints_json TEXT NOT NULL DEFAULT '[]'`；`taskboard progress <id> --token T` 增加 `--checkpoints '<JSON array>'` 写口（替换式）。`brief()` 的 `active[]` 增量暴露 `progress`、`progress_note`、`attempt`、`last_error`、`needs`、`checkpoints`（数组）；`line` 计数保持兼容。旧库可读可写（迁移幂等）。
3. **pi-agent-handoff（A）**：`closingSection` 消费 taskboard `active[]` 新字段（有则显示一行进度/检查点摘要）；next marker 全文只在任务板快照出现一次，未收尾项只留指针；`acceptance` 参数为空但 brief 正文已有验收段（`## 验收`/`验收（`/heading acceptance）⇒ 不再报「未显式给出」假阴；手写 brief 路径的 `human` 参数并入 `## 卡人的项` 并进审计；脏工作区 >10 行显式写「另有 N 项」；pointer/description 改成「先读文件，再规划」。不改变 handoff 的交换/权限语义。
4. **handoff-watch（F，`~/.pi/agent/bin/handoff-watch`，跨仓不在本仓提交）**：兼容 marker v1+v2；消费前核验：`checkpoints` 全 `done` 或关联 `taskId` 在 taskboard 已 `done` ⇒ 不 spawn、写 claim/清理并审计 `skip reason=stale-done`；旧形状无新字段时保持现行为；`--selftest` 补一正一负 fixture。
5. **pi-auto-bg（B）**：唤醒正文不再内联 800 字符日志尾，改成日志路径 + 「读日志尾部」指针（`slice(-800)` 只保留给审计/超时结案需要时可查的字段，不进模型消息）；测试断言消息 <300 字符且含 `job.log` 路径。

## lane 表（扁平、文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | `pi-agent-handoff/`（源码/测试/README/CHANGELOG；不含其他包） | brief N2–N6 + 检查点摘要渲染 + pointer 文案 + `human`/验收识别/脏树截断提示 | `A1`（`npm run validate -w pi-agent-handoff` + 新断言） |
| **B** | `pi-auto/`、`pi-auto-bg/`、`pi-file-write-guard/`（源码/测试/README/CHANGELOG） | marker v2 可选字段、裸 off 清自己的旧 marker、bg 唤醒去 800 字日志尾、write-guard 清理过时 legacy 配置注释/字段（若影响兼容则只改注释不改行为） | `B1`（pi-auto+pi-auto-bg 测试与契约断言）、`B2`（file-write-guard 测试） |
| **C** | `pi-taskboard/`（源码/测试/README/CHANGELOG） | schema v4 + `checkpoints_json` 迁移 + `progress --checkpoints` + `brief active[]` 暴露进度/检查点/失败事实 | `C1`（`npm run validate -w pi-taskboard` + 迁移/字段断言） |
| **D** | `~/.pi/agent/AGENTS.md`、`~/.pi/agent/rules/*.md`、`~/.pi/agent/prompts/*.md`、`~/.pi/agent/agent-handoff.json`、`~/.pi/agent/state/auto/config.json`（先备份 `.bak-20261219`） | 按上表删矛盾一方、合并重复、删空号正文、阈值/默认值/行号/废弃字段改正、publish-ci 结论置顶、subagents 路径修正 | `D1`（机检：矛盾句不存在 + 唯一 owner/无重复句 + 备份存在） |
| **E** | `~/.pi/agent/SKILLS-INDEX.md`、`~/.pi/agent/bin/skills-index`、`~/.pi/agent/skills/**/SKILL.md`（仅本地技能）、`~/.pi/agent/settings.json`、`~/.pi/agent/mcp.json`（先备份 `*.bak-20261219`，至少 settings.json 与 SKILLS-INDEX.md） | 重生成技能索引；`skills-index` 生成器注明第三方包技能不受 ≤120 限制；本地 description 保持 ≤120；从 settings.packages 摘 `pi-project-rules` 并清对应版本回填键；核对微信 MCP queue 配置（不改行为，只记录核对结论） | `E1`（`skills-index` 重生成一致、本地技能描述 ≤120、settings 不再含 project-rules） |
| **F** | `~/.pi/agent/bin/handoff-watch`（先备份 `handoff-watch.bak-20261219`；跨仓，不进本仓提交） | 消费前核验 stale-done / checkpoints / taskboard done，不 spawn 过期 kickoff；selftest 补正负样例 | `F1`（`handoff-watch --selftest` rc=0 + 新 reason 断言） |
| **R** | `.pi/plans/audit-and-handoff-dispatch-20261219/evidence/reviewer-report.md` | 产出方之外的 `reviewer` 独立重跑 gate + 抽核数字 + 核对 A/B/C/F 契约一致 | `R1`（reviewer 报告落盘、verdict 明确） |
| **S** | `.pi/plans/audit-and-handoff-dispatch-20261219/{expected-paths.txt,legs/s1-surface.sh}` + 本仓写面核对 | 写面核对（只在 expected-paths 内、不碰 baseline 脏文件）；确认 `~/.pi/agent/extensions/script-exec-warn.ts` 已不存在 | `S1`（surface 腿 rc=0 + 软链缺失） |

## 硬约束

- 腿一律 `legs/<域><n>-<名>.sh` 一个文件，不在 `gate.sh` 里内联长脚本；`gate.sh` 只 source `~/.pi/agent/bin/gatekit.sh`。
- 每个 lane 一个 `worker` 子代理（R 用 `reviewer`），派单不写 `model:`、不写 `tools:`；文件边界相交的 lane 不许同批派（本表已互斥）。
- D/E/F 改的是仓外文件：先备份（`*.bak-20261219`），改完可回滚；不提交 `~/cross-project-gate` 源，不碰 `~/cross-project-gate/extensions/script-exec-warn.ts`。
- 写面：本仓只允许改 `expected-paths.txt` 列出的路径 + 本计划目录；并发会话的 baseline 脏文件（见 `baseline-dirty.txt`）一律不碰。
- 数字/结论必须可复算（命令或 file:line）；不许自报成功，复核下沉到 R。
- 每个包改完跑包内 validate；发版/提交/registry 回填由父会话在 R 通过后按 `rules/publish-ci.md` 统一收口，lane 不自行发版。

## 验收

1. 依序或并行派发 A/B/C/D/E/F 六条 worker lane（先派互斥且不依赖的 A/B/C/D/E/F；F 依赖 B/C 的契约字段名但只读接口，可与 B/C 并行实现后统一验证）。
2. 产物齐后派 R（reviewer）独立重跑 `bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh` 并抽核。
3. `gateplan check .pi/plans/audit-and-handoff-dispatch-20261219` 无 FAIL（WARN 需能解释）。
4. 本仓写面只在 `expected-paths.txt` 内且未触碰 `baseline-dirty.txt`。
