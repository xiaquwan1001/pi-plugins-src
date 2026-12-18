# 插件清理批次 1（2026-12-06）

## 已由 L0 完成（不要再做）

- `pi-archimedes` fork 工作区已删除：bundle 归档 `~/archive/pi-archimedes-fork-20261206.bundle`（verify 通过）+ 说明 `~/archive/pi-archimedes-fork-20261206.README.md`；registry.tsv 条目已删、README/sessions 已 refresh。
  - 依据：运行时装的是 npm `@pi-archimedes/sudo@2.16.0`（自包含），本地 5 个 sudo 补丁全部已在该版本里。
- registry 漂移已修：`pi-session-lock` install 列改为 settings packages；`pi-auto` 状态改 0.11.5。

## Lanes

| lane | 边界（可写文件） | gate 命令 | 资源 |
|---|---|---|---|
| `web-search-mcp` | `~/pi-plugins/web-search/**` + `~/.pi/agent/mcp.json` | `cd ~/pi-plugins/web-search && npm test && node --check mcp-server.mjs && pi mcp list` | 无外部服务 |
| `wechat-cli-mcp` | `~/pi-plugins/pi-wechat-gateway/**` | `cd ~/pi-plugins/pi-wechat-gateway && npm run validate` | 不动 systemd 运行中的服务，不重启 |
| `pi-auto-split` | 只读：只写 `.pi/plans/pi-auto-semantic-split/REPORT.md` | 报告落盘 + 每个结论有 file:line | 只读 |

互斥性：三个 lane 在不同 git 工作区，无共享文件；`mcp.json` 只由 web-search lane 改，wechat lane 只在报告里给出待接的 mcp 配置片段。

## 共同约束

- 中文沟通；结论先数字；每条主张带 file:line 或命令。
- 不改 `~/.pi/agent/settings.json`；不改 systemd unit 的启用状态；不 `npm publish`。
- 新依赖需在报告中说明理由；优先零依赖实现。
- 提交为小步 git commit（不 push）。
