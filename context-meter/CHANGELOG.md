# Changelog

## Unreleased

- **判读文案中性化**：`MEANING` / `verdict` / README 不再引用本机 `AGENTS.md` 的「规则 23」条款号（npm 包面向所有
  用户，条款号对别人无意义）。四档含义不变：<40% 余量充足、≥40% 开始准备交接、≥60% 优先收口、≥80% 立即收口或交接。
- **新增 `PI_CONTEXT_READOUT_ADVICE`**：`off`（或 `0`/`false`/`no`）关掉自动注入（`context_usage`、`/context`、
  状态条照旧）；JSON（如 `{"40":"…"}`）逐档覆盖文案，没写的档用默认文案；坏 JSON 按「未设」处理。
- 扩展工厂新增 `advice` 选项（测试/宿主可直接注入，优先于 env）。
- `repository` 改指 monorepo（`https://github.com/xiaquwan1001/pi-plugins` + `directory: "context-meter"`）
  并补 `exports`（`.` → 扩展入口）；`homepage`/`bugs` 同步。
- 测试 17 → 22：新增「文案不含规则号」「parseAdvice 四种输入」「advice=off 不注入」「JSON 覆盖单档」
  「options.advice 优先于 env」。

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
