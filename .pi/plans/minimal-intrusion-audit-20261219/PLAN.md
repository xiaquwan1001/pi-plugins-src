# minimal-intrusion-audit-20261219 PLAN —— 最小侵入与干扰主题只读审计

**最后核实**：2026-12-19｜**状态**：active
**BASE** = `05dcdf7`｜**扁平**：1 层（3 条只读调研 lane，文件互斥：各写各的 evidence 报告）

## 本轮目标

按用户口径「最小侵入和干扰」审计仓内全部已装/自研插件，只读落报告，不改产品代码：

| 项 | 本轮 | 判据（腿） |
|---|---|---|
| ① 预注入提示词审计：工具 description / promptSnippet / promptGuidelines / 参数描述等常驻上下文面；重点核对 handoff 是否仍在「塞一堆提示词」 | 只读审计，落报告（lane A） | `A1` |
| ② 运行时消息注入审计：每条注入通道（sendUserMessage / injectCommand / custom_message / sendMessage / tool_result 追加）的触发、开关、默认值、频次；标出缺开关/默认过度打扰（尤其 auto 系） | 只读审计，落报告（lane B） | `B1` |
| ③ 索引 + 懒加载审计与整改设计：哪些注入是全文、哪些是索引/指针、指针化收益与残留缺口；给可机检门禁候选与分步整改路线 | 只读审计，落报告（lane C） | `C1` |
| ④ 写面/产物核对 | 父会话收口 | `D1` |

- 本轮**不改产品代码**（只读审计 + 三份报告 + reviewer 复核）；修复落地留给后续批次按报告裁定。
- 写面：三条 lane 各只写自己的 evidence 报告；`expected-paths.txt` 列出全部产物路径。

## lane 表（文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | `.pi/plans/minimal-intrusion-audit-20261219/evidence/a-prompt-injection-audit.md` | 预注入提示词盘点、字符预算、违规项与整改建议 | `A1` |
| **B** | `.pi/plans/minimal-intrusion-audit-20261219/evidence/b-runtime-injection-audit.md` | 运行时注入通道表（开关/默认/频次/判级）+ 默认最小化建议 | `B1` |
| **C** | `.pi/plans/minimal-intrusion-audit-20261219/evidence/c-index-lazy-audit.md` | 索引+懒加载现状、实测收益、缺口、门禁与整改路线 | `C1` |
| **R** | `.pi/plans/minimal-intrusion-audit-20261219/evidence/reviewer-report.md` | 产出方之外的 reviewer 独立重跑 gate + 抽核数字 | `D1` |

## 硬约束

- 腿一律 `legs/<域><n>-<名>.sh` 一个文件，不在 `gate.sh` 里内联长脚本。
- 不自抄 PASS/FAIL 计数：`gate.sh` 只 `source` `~/.pi/agent/bin/gatekit.sh`。
- 写面已声明在 `expected-paths.txt`；不碰产品源码/配置/生成物（`D1` 只读核对）。
- 数字必须可复算（给命令或文件:行）；判断必须带证据锚点（file:line / 实测数字）；不许编造。
- 报告里的「常驻」指宿主把非 deferred 工具的 promptSnippet/promptGuidelines/description 放进模型可见上下文；deferred 工具单独标注。
- 复核下沉：报告产出后派产出方之外的 `reviewer` 独立重跑 gate 并抽核数字。

## 验收

1. `bash .pi/plans/minimal-intrusion-audit-20261219/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/minimal-intrusion-audit-20261219` 无 FAIL（WARN 要能说出理由）。
3. 仓内产品代码/配置/生成物零改动（仅新增本计划目录）。
