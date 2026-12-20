# PLAN: 风险点收口（审计批 2/3）+ 项目元层降噪 — 2026-12-21

**状态**：done（2026-12-21 收口；3 个 worker lane 合并 + reviewer PASS-with-notes；P2-1 已修 `dcc3087`）
**基线**：`~/pi-plugins` HEAD `6996eae`（工作树干净）
**上游依据**：`.pi/plans/refactor-audit-20261221/AUDIT.md`（批 1 已落地；剩余 R5 大函数拆分 + R6 契约导出漂移机检）
**用户裁定（本轮）**：
1. 派子代理处理上一会话审计出的风险点（AUDIT.md 剩余项）。
2. 另派一个子代理删减项目元层噪音：删除各种带时间的记录和指向别处的 stub，元层文档只保留 README（以及 AGENTS.md，本仓当前无则不新建）。

## 目标与验收

- 目标：R5 大函数拆分（行为不变，测试保持/补齐）+ R6 pi-auto contract 导出漂移机检；元层噪音删除且 `tools/verify.sh` 与 `proj-audit --check` 保持绿。
- 全局 gate：`.pi/plans/risk-prune-20261221/gate.sh`（退出码 0 才算过；非 0 一律未验收）
- 不改动声明：不推送、不发版、不改三份机器真源判据降绿；跨 lane 文件边界互斥，lane 之间不碰对方文件。

## lane 表

| lane | 角色 | 文件边界（只许改这些） | gate 命令 | 依赖 lane | 资源槽 |
|---|---|---|---|---|---|
| r1 | worker | `pi-taskboard/src/**`、`pi-taskboard/test/**`、`pi-auto/src/**`、`pi-auto/test/**`、`registry.tsv`（仅测试计数行）、`.pi/plans/risk-prune-20261221/LANE-r1.md` | `bash .pi/plans/risk-prune-20261221/gate.sh --lane r1` | — | 无 |
| r2 | worker | `pi-session-integrity/src/**`、`pi-session-integrity/test/**`、`pi-mailbox/src/**`、`pi-mailbox/test/**`、`pi-agent-handoff/src/**`、`pi-agent-handoff/test/**`、`registry.tsv`（仅测试计数行）、`.pi/plans/risk-prune-20261221/LANE-r2.md` | `bash .pi/plans/risk-prune-20261221/gate.sh --lane r2` | — | 无 |
| n1 | worker | `.pi/plans/**`（保留本次 `risk-prune-20261221/**`）、`.pi/evidence/**`、`.pi/memory/**`、`.pi/boot/pointers`、`archive/**`、`sessions.md`、`docs/**`、`*/docs/**`、`*/CHANGELOG.md`、根 `README.md`/`build.py`（仅链接/生成修正）、`scripts/README.md`（仅补 `gate-docs.sh`/`docs-manifest.sh` 两行索引，父会话裁定 A 放行）、`.pi/plans/risk-prune-20261221/LANE-n1.md` | `bash .pi/plans/risk-prune-20261221/gate.sh --lane n1` | — | 无 |

## 复核安排（规则 7）

| 产出 lane | 复核者 | 复核方式 | 必须回报 |
|---|---|---|---|
| r1 | reviewer（产出方之外） | 合并后同 gate 独立重跑 + diff 审阅 | 退出码 + 日志 20 行 + 产物哈希 |
| r2 | reviewer（产出方之外） | 合并后同 gate 独立重跑 + diff 审阅 | 退出码 + 日志 20 行 + 产物哈希 |
| n1 | reviewer（产出方之外） | 合并后同 gate 独立重跑 + 删除清单抽查 | 退出码 + 删除/保留清单核对 |

## 裁定记录

| 时间 | lane | 决定 | 依据（锚点） |
|---|---|---|---|
| 2026-12-21 | r1/r2/n1 | 放行（reviewer PASS with notes，无 P0/P1；3 条 P2，其中 `contract.d.mts` 已修） | 合并 `439d7ab`/`4eec2e0`/`f7763a0`；父会话 + reviewer 独立复跑 gate=3/3、verify --tests=16/16、proj-audit rc=0、build.py --check rc=0；HEAD `dcc3087` |
