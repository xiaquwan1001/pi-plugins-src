# CHANGELOG

## 0.1.1 — 2026-12-19（剥离工具注册的预注入提示字段）

- `auto_bg` 工具注册对象删除 `promptSnippet` / `promptGuidelines`（预注入提示字段已剥离）；`description` / `parameters` / 执行行为不变。

## 0.1.0 — 2026-12-19

- 首发：从 pi-auto 拆出的后台命令独立 L2 插件包（`auto_bg` 工具：run/list/tail/cancel；schema/超时/轮询语义与拆分前一致）。
- 状态根 `<agentDir>/state/auto/bg/**` 唯一写方；依赖 `pi-auto-core`（共享运行时/waiting port）、`pi-session-inject`、`pi-plugin-kit`。
- 迁移：`pi-auto/src/units/bg/*` 的 store/tool 实现与 bg 相关用例。
