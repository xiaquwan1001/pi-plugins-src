# wake-mechanism-r1 —— plugin↔hub 会话失活「唤醒」机制设计（商议稿 + 内部设计）

**状态**：active（只读调研/设计，不改产品代码）｜**来源**：用户 2026-12-20 需求——hub 侧保活机制尚未真正接线，会话失活后其他 agent 联系不上；设计 plugin 侧「唤醒」机制，涉及 hub 侧协定，内部交子代理；切入点 mailbox / peer / auto boot inject 唤醒等底层工具。
**基线**：plugin `~/pi-plugins` HEAD（P-4 运行中）｜hub `~/pi-hub`（只读，不改）
**上游依据**：`/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/DECISIONS-R2.md`（Q3/Q6/Q10 已冻结口径可复用，但不假设其已接线）、本仓 `.pi/plans/keepalive-align-r2/`（P-4 wake-offline pump）。

## lane 表（文件互斥，只写计划目录）

| lane | 范围（文件边界：只许改这些） | 做什么 | 验收 / gate | 依赖 |
|---|---|---|---|---|
| **A** | `.pi/plans/wake-mechanism-r1/{evidence/plugin-wake-audit.md,PLUGIN-WAKE-DESIGN.md}` | plugin 侧唤醒现状盘点（mailbox pending/drain、peer-agent transports/spawn、auto-boot inject、taskboard pump/wake-offline、handoff、lease/waiting）+ 设计草案（触发源/准入/身份预检/唤醒协议/防重防环/审计/分阶段实现与验收） | `bash .pi/plans/wake-mechanism-r1/gate.sh --lane a` | 无（只读） |
| **B** | `.pi/plans/wake-mechanism-r1/{evidence/hub-wake-audit.md,HUB-WAKE-AGREEMENT.md}` | hub 侧现状与接线缺口（resume/prompt/会话列表/权限/幂等/限流/回收/backing store/运行态）+ 与 hub 的协定草案（契约、错误码、待拍问题、双方职责） | `bash .pi/plans/wake-mechanism-r1/gate.sh --lane b` | 无（只读） |
| **C** | `.pi/plans/wake-mechanism-r1/evidence/reviewer-report.md` | 产出方之外的 reviewer 独立复核两份草案实证锚点与一致性，给 verdict | `bash .pi/plans/wake-mechanism-r1/gate.sh --lane c` | A/B |

## 硬约束

- 只读调研与设计落盘，不改产品代码/配置/状态，不改 hub 仓；不 commit/tag/push；不动生产状态。
- 数字/结论可复算（命令或 `file:line`）；不得编造读数。
- 设计必须覆盖 plugin 侧与 hub 侧职责、双方待拍问题、与 DECISIONS-R2 Q3/Q6/Q10 的关系（复用/扩展/冲突）。
- 受控演练若需写状态，须用户授权（本轮只设计）。

## 验收

1. `bash .pi/plans/wake-mechanism-r1/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/wake-mechanism-r1` FAIL=0。
3. reviewer verdict 明确；提交/派实现由父会话另做。
