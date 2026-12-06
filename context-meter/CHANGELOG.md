# Changelog

## 0.1.4 — 2026-12-06

- 删掉扩展工厂里往宿主对象挂私有属性（`pi.__contextReadout`）的测试钩子 —— 测试并未使用它，属生产路径里的隐式副作用。
- 新增 `.github/workflows/ci.yml`（`npm test` + `npm run check`）。

## 0.1.3 — 2026-12-05

- 修**自动提示被静默吃掉**：`agent_before_settle` 原本调 `check()` 却丢掉返回值，而 `check()`
  已经把阈值写进 `fired`。于是「第一个看到阈值的钩子是 settle」的会话从此不再提示 40/60/80，
  直到百分比回落重新武装（用仓内 harness 可复现：50% 只走 settle → 注入条数 0）。
  现在观测（`observe`）与认领（`claim`）分离，`turn_end` 与 `agent_before_settle` 走同一条
  `checkAndInject`，只有真正发出提示才标记已提示。回归：新增 settle 边界用例。
- README 清理重复条目；窗口来源改为 `~/.pi/agent/models.json`（provider 原生格式）。

## 0.1.2

- 仓名/包名统一为 `pi-context-readout`（本地目录仍叫 `context-meter`）。
- 窗口跟随 provider 配置：`getContextUsage().contextWindow` 缺失/为 0 时退回 `ctx.model.contextWindow`。
- 状态条不再重复 footer 的百分比，只在跨过阈值后留 `ctx ≥N% ⚠`。

## 0.1.1 / 0.1.0

- `context_usage` 工具、`/context` 命令、40/60/80% 自动注入实测读数（替代模型自估上下文）。
