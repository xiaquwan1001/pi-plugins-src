# layer-next-audit-20261219 PLAN —— 下一轮四大主题只读审计（拆分 / 注释 / 契约外置 / 状态机→数据流）

**最后核实**：2026-12-19｜**状态**：active
**BASE** = `94f2607`｜**扁平**：1 层（4 条只读调研 lane，文件互斥：各写各的 evidence 报告）

## 本轮目标

| 项 | 本轮 | 判据（腿） |
|---|---|---|
| ① 功能性拆分审计：哪些包/大文件值得拆、拆的边界与成本/风险、不建议拆的理由 | 只读调研，落报告 | `A1` |
| ② 注释精简/删除审计：注释体量构成、可删/应留分类、规则与可机检候选、量化收益 | 只读调研，落报告 | `B1` |
| ③ 契约独立成测试单元审计：契约目前散在产品代码/包内 bin/tarball 的位置、迁移方案（独立测试单元/独立出口）与成本 | 只读调研，落报告 | `C1` |
| ④ 复杂状态机→数据流简单迁移设计审计：状态机清单、复杂度量化、目标数据流模型与分步迁移路线 | 只读调研，落报告 | `D1` |

- 本轮**不改产品代码**（只读审计 + 四份报告）；改造落地留给后续批次按报告裁定。
- 写面：四条 lane 各只写自己的 evidence 报告；`expected-paths.txt` 已列全部四个产物路径。

## lane 表（文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | `.pi/plans/layer-next-audit-20261219/evidence/a-split-audit.md` | 功能性拆分审计（包级 + 文件级 + 建议拆分顺序/风险） | `A1` |
| **B** | `.pi/plans/layer-next-audit-20261219/evidence/b-comments-audit.md` | 注释精简/删除审计（体量构成 + 分类规则 + 候选清单 + 机检口径） | `B1` |
| **C** | `.pi/plans/layer-next-audit-20261219/evidence/c-contract-audit.md` | 契约独立成测试单元审计（契约点清单 + 迁移设计 + 成本） | `C1` |
| **D** | `.pi/plans/layer-next-audit-20261219/evidence/d-state-dataflow-audit.md` | 状态机→数据流迁移设计审计（状态机清单 + 复杂度量化 + 目标模型 + 路线） | `D1` |
| **E** | 父会话收口（不产出新报告） | 报告汇总 + 复核抽查 + commit/双推 | `E1` |

## 硬约束

- 腿一律 `legs/<域><n>-<名>.sh` 一个文件，不在 `gate.sh` 里内联长脚本。
- 不自抄 PASS/FAIL 计数：`gate.sh` 只 `source` `~/.pi/agent/bin/gatekit.sh`。
- 写面已声明在 `expected-paths.txt`；不碰别的 lane 的文件；不改任何产品源码/配置/生成物。
- 数字必须可复算（给命令或文件:行）；判断必须带证据锚点（file:line / commit / 实测数字）；不许编造。
- 复核下沉：四份报告产出后派产出方之外的 `reviewer` 独立重跑 gate 并抽核数字。

## 验收

1. `bash .pi/plans/layer-next-audit-20261219/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/layer-next-audit-20261219` 无 FAIL（WARN 要能说出理由）。
