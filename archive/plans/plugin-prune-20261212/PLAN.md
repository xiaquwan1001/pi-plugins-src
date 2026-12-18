# 插件精简与边界审计 — 2026-12-12

背景：用户要「评估本地插件哪些可以再精简，以及边界设计得更清晰」。仓 `/home/xuqianhui/pi-plugins`（monorepo，每目录一个 npm 包）；
实际生效面 = `~/.pi/agent/settings.json` 的 `packages`（12 项）+ `~/.pi/agent/mcp.json`（3 个 MCP）。
本轮只读审计，产出证据与建议，不改代码（pi-auto 回滚 bug 已单独修完）。

## lane 表

| lane | 边界（只写自己目录） | 内容 | gate | 依赖 |
|---|---|---|---|---|
| A | `.pi/plans/plugin-prune-20261212/lanes/A/` | 机检面：每个包注册的工具/命令/快捷键/事件钩子/状态目录；重复注册与重复原语清单 | `gate.sh A` | 无 |
| B | `.pi/plans/plugin-prune-20261212/lanes/B/` | 边界面：事件与状态路径的 owner 矩阵、双重 owner、隐式耦合 | `gate.sh B` | 无 |
| C | `.pi/plans/plugin-prune-20261212/lanes/C/` | 裁剪面：逐包 keep/trim/merge/retire 判定 + 证据 + 风险与验收 | `gate.sh C` | 无 |

资源：纯只读，零 CPU/内存槽；不派嵌套子代理之外的东西；不写仓内其它路径。

## 收口判据

`bash .pi/plans/plugin-prune-20261212/gate.sh` 三 lane 全 PASS（文件存在 + 必填节 + 每条结论带 `path:line` 证据）
⇒ 父会话合并成 `.pi/plans/plugin-prune-20261212/REPORT.md`。
