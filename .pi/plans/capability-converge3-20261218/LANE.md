# LANE —— capability-converge3-20261218

- 阶段：**立项（未派发）**——用户 2026-12-18 指定把「2 hub HTTP 层」与「3 五处内联存量」立项为下一轮。
- lane：H = hub HTTP 合并（**等触发门**，见 `HUB-HTTP.md`）；I = 5 处内联存量（可随时启动）。
- 允许面：见 `expected-paths.txt`（各 lane 子集）；启动时再按实际写面收紧。
- 收口判据：`bash .pi/plans/capability-converge3-20261218/gate.sh --lane I`（或 H，触发后）rc=0；`gateplan check` 无 FAIL；`g5 violations=0`；各包测试 + `verify.sh` 绿；reviewer 独立复核 PASS。
- 子代理：尚未派发。

## 现状

- 前置：capability-converge2 已收口并已发版（commit `a2a9f5e`，kit 0.6.5 + 14 包已 publish；回填 `33e29d8`）。
- `docs/capabilities.md §5` 的 5 处内联存量即 lane I 工单来源。
