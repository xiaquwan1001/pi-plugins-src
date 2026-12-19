# polling-trigger-investigation-20261219 PLAN —— 轮询改事务触发/数据流可行性只读调查

**最后核实**：2026-12-19｜**状态**：active
**BASE** = `68977aa58a4933d795f7218eb15eec1ca6ee0bcd`｜**扁平**：1 层（单条只读调研 lane P）

## 本轮目标

回答「各种轮询能否改造成事务触发或数据流形」：盘点仓内全部轮询/周期扫描（setInterval、递归 setTimeout、心跳、systemd timer、长轮询），逐项评估改为事件/事务触发或数据流（文件监听、SQLite 事务/触发器、宿主事件、fd/pipe、Promise/await、systemd path unit 等）的可行性、约束、风险、最小整改设计与优先级；只读落报告，不改产品代码。

| 项 | 本轮 | 判据（腿） |
|---|---|---|
| ① 轮询清单 + 事务/数据流改造可行性矩阵（逐项：现状/触发源/可改方案/约束/风险/判级） | 只读调查，落报告（lane P） | `P1` |
| ② 写作面核对 | 父会话收口 | — |

## lane 表（文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **P** | `.pi/plans/polling-trigger-investigation-20261219/evidence/polling-trigger-investigation.md` | 轮询盘点、可行性/优先级矩阵、逐项改造设计 | `P1` |

## 硬约束

- 腿一律 `legs/<域><n>-<名>.sh` 一个文件；`gate.sh` 只 `source` 共享 `gatekit.sh`。
- 写面已声明在 `expected-paths.txt`；不碰产品源码/配置/生成物。
- 一律按 BASE 快照取证（`git show BASE:<path>`），数字可复算、判断带 file:line。

## 验收

1. `bash .pi/plans/polling-trigger-investigation-20261219/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/polling-trigger-investigation-20261219` 无 FAIL。
