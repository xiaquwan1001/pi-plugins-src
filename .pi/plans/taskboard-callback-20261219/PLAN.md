# taskboard-callback-20261219 PLAN —— 立项：pi-taskboard 回调通知（参考已退役 orchestrator）

**最后核实**：2026-12-19｜**状态**：active（立项只写文档，不改产品代码）
**BASE** = `3afd008`（pi-plugins HEAD）｜**扁平**：单文档立项（PROJECT.md）

## 本轮目标

按 owner 口径「现在 lobcorp 的任务板规划派发以后没有回调通知，立项，参考之前被取代的 orchestrator 插件」落一份可实施立项书：

| 项 | 本轮 | 判据（腿） |
|---|---|---|
| ① 立项书：现状实测（lobcorp 板/源码锚点）+ orchestrator 可复用模式 + C1/C2/C3 方案/验收/风险 | 只写文档 | `P1` |
| ② 写面核对 | 父会话 | — |

## lane 表

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **P** | `.pi/plans/taskboard-callback-20261219/`（PROJECT.md/PLAN.md/gate/legs/expected-paths） | 立项书落盘与锚点自证 | `P1` |

## 硬约束

- 只读立项：不改 `pi-taskboard/`、`pi-plugin-kit/`、lobcorp 仓任何文件，不改 taskboard DB。
- 数字必须可复算（给出 SQL/命令或源码 `file:line`）；不编造读数。
- `gate.sh` 只 `source` `~/.pi/agent/bin/gatekit.sh`；腿落 `legs/`。

## 验收

1. `bash .pi/plans/taskboard-callback-20261219/gate.sh` PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/taskboard-callback-20261219` 无 FAIL。
