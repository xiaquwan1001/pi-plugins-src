# intrusion-sharing-split-audit-20261219 PLAN —— 最小化侵入与干扰（续）+ 依赖库共享 + 工具独立唯一 + 功能不相交拆分 只读审计

**最后核实**：2026-12-19｜**状态**：active
**BASE** = `68977aa58a4933d795f7218eb15eec1ca6ee0bcd`（HEAD；工作树存在并发会话未提交改动，本审计一律按 BASE 快照取证，不把未提交态当判据面）
**扁平**：1 层（4 条只读调研 lane，文件互斥：各写各的 evidence 报告）

## 本轮目标

按用户口径「最小化侵入与干扰 + 依赖库共享，工具独立唯一，功能不相交的拆分」审计仓内全部插件，只读落报告，不改产品代码：

| 项 | 本轮 | 判据（腿） |
|---|---|---|
| ① 最小化侵入与干扰（续）：文件系统/进程/网络/计时器/宿主事件/环境变量/状态根等运行时侵入面；默认值与 opt-in 行为；上一轮未覆盖的副作用与资源占用 | 只读审计，落报告（lane A） | `A1` |
| ② 依赖库共享：L0/L1 共享面、包间依赖边、重复实现与本地副本、依赖方向/版本口径、导入图与共享库消费覆盖 | 只读审计，落报告（lane B） | `B1` |
| ③ 工具独立唯一：tool/command/event/provider/skill/cli 注册名唯一性、跨包/MCP 重名、工具可独立使用与描述自洽、重名/别名风险 | 只读审计，落报告（lane C） | `C1` |
| ④ 功能不相交的拆分：包/模块职责边界、功能重叠与缺口、拆分后 barrel/薄包装/死副本、跨包 import 方向与状态根唯一写者 | 只读审计，落报告（lane D） | `D1` |
| ⑤ 写面/产物核对 + reviewer 独立复核 | 父会话 + 产出方之外 reviewer | `E1` |

- 本轮**只读审计**（只写本计划目录内报告），不改产品源码/配置/台账/生成物；修复落地留给后续批次按报告裁定。
- 取证一律以 BASE 快照为准（`git show BASE:<path>` / `git grep BASE`）；工作树预存脏改动只作为并发施工事实备注，不当作审计对象。
- 写面：四条 lane 各只写自己的 evidence 报告；`expected-paths.txt` 列出全部产物路径。

## lane 表（文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | `.pi/plans/intrusion-sharing-split-audit-20261219/evidence/a-intrusion-audit.md` | 运行时侵入面盘点（副作用/默认值/资源）+ 整改建议与优先级 | `A1` |
| **B** | `.pi/plans/intrusion-sharing-split-audit-20261219/evidence/b-sharing-audit.md` | 依赖库共享现状、重复实现、消费覆盖与方向问题 + 建议 | `B1` |
| **C** | `.pi/plans/intrusion-sharing-split-audit-20261219/evidence/c-unique-audit.md` | 注册面唯一性与工具独立性核对、重名/跨面冲突 + 建议 | `C1` |
| **D** | `.pi/plans/intrusion-sharing-split-audit-20261219/evidence/d-split-audit.md` | 功能边界与拆分形状、重叠/缺口/薄包装/死副本 + 建议 | `D1` |
| **R** | `.pi/plans/intrusion-sharing-split-audit-20261219/evidence/reviewer-report.md` | 产出方之外的 reviewer 独立重跑 gate + 抽核数字 | `E1` |

## 硬约束

- 腿一律 `legs/<域><n>-<名>.sh` 一个文件，不在 `gate.sh` 里内联长脚本。
- 不自抄 PASS/FAIL 计数：`gate.sh` 只 `source` `~/.pi/agent/bin/gatekit.sh`。
- 写面已声明在 `expected-paths.txt`；不碰产品源码/配置/生成物（`E1` 核对）。
- 数字必须可复算（给命令或 BASE file:line）；判断必须带证据锚点（file:line / 实测数字）；不许编造。
- 复核下沉：报告产出后派产出方之外的 `reviewer` 独立重跑 gate 并抽核数字。

## 验收

1. `bash .pi/plans/intrusion-sharing-split-audit-20261219/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/intrusion-sharing-split-audit-20261219` 无 FAIL（WARN 要能说出理由）。
3. 仓内产品代码/配置/生成物零新增改动（仅新增本计划目录；预存并发脏工作树按 `baseline-dirty.txt` 放行）。
